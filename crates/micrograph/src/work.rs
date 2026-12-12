use std::any::Any;
use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hash};
use std::ops::Deref;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::util::bytes::{HeapBytes, exact, shared_bytes, table_bytes};
use crate::util::hybrid::Chunks;
use crate::util::js::number;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Budget {
    Steps,
    Time,
    Memory,
}

impl Budget {
    pub fn name(self) -> &'static str {
        match self {
            Budget::Steps => "steps",
            Budget::Time => "time",
            Budget::Memory => "memory",
        }
    }
}

#[derive(Debug)]
pub enum Fail {
    Budget { budget: Budget, message: String },
    // A path search's own cap, reported as a steps failure.
    Steps(String),
    Unanswerable(String),
    Query { rule: Rule, message: String },
    // Thrown, not reported: a document or spec the engine cannot read.
    Record { rule: String, message: String },
    // Thrown: a document's text that is not I-JSON.
    Text(String),
    // Thrown: a host's value the builder cannot take, the host's type error.
    Type(String),
    Error(String),
}

pub type Done<T> = Result<T, Fail>;

pub fn error<T>(message: impl Into<String>) -> Done<T> {
    Err(Fail::Error(message.into()))
}

/// The rule a query breaks; the wrapper names each one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    Sort,
    Overlay,
    Ref,
    Limit,
    Param,
    Spec,
    Value,
}

impl Rule {
    pub const ALL: [Rule; 7] = [
        Rule::Sort,
        Rule::Overlay,
        Rule::Ref,
        Rule::Limit,
        Rule::Param,
        Rule::Spec,
        Rule::Value,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Rule::Sort => "sort",
            Rule::Overlay => "overlay",
            Rule::Ref => "ref",
            Rule::Limit => "limit",
            Rule::Param => "param",
            Rule::Spec => "spec",
            Rule::Value => "value",
        }
    }
}

pub fn query_error<T>(rule: Rule, message: String) -> Done<T> {
    Err(Fail::Query { rule, message })
}

pub fn budget_error(operator: &str, limit: f64, budget: Budget) -> Fail {
    let over = match budget {
        Budget::Steps => format!("needs more than {} steps", number(limit)),
        Budget::Time => format!("takes more than {} ms", number(limit)),
        Budget::Memory => format!("holds more than {} bytes", number(limit)),
    };
    Fail::Budget {
        budget,
        message: format!("{operator} {over}"),
    }
}

const STEPS_PER_CLOCK: f64 = 4096.0;

const MEMORY_FLOOR: f64 = 64e6;
const MEMORY_CEILING: f64 = 500e6;
const MEMORY_PER_DOCUMENT_BYTE: f64 = 8.0;

pub fn default_memory_limit(document_bytes: usize) -> f64 {
    (MEMORY_PER_DOCUMENT_BYTE * document_bytes as f64).clamp(MEMORY_FLOOR, MEMORY_CEILING)
}

/// The limits a run is metered against, its time counted from when it was asked for.
pub struct Meter {
    pub budget: f64,
    pub time_limit_ms: f64,
    pub memory_limit: f64,
    pub asked: Instant,
}

impl Meter {
    pub fn checked(&self) -> Done<()> {
        for (name, limit) in [
            ("budget", self.budget),
            ("time limit", self.time_limit_ms),
            ("memory limit", self.memory_limit),
        ] {
            if limit.is_nan() {
                return query_error(Rule::Limit, format!("The {name} is no number"));
            }
        }
        Ok(())
    }
}

/// What a run took: its time, steps, the most bytes it held at once, and the
/// bytes of the cache entries it built (B5).
#[derive(Serialize)]
pub struct Stats {
    pub ms: f64,
    pub steps: f64,
    pub held: f64,
    pub built: f64,
}

/// A run's meter: steps, wall time from when the run was asked for, the most
/// it held at once (its log of the entries it built or wrote into, and what
/// its tickets take while alive), and the cache entries it built, which its
/// memory limit leaves out.
pub struct Work {
    pub operator: String,
    pub limit: f64,
    pub time_limit_ms: f64,
    pub memory_limit: f64,
    pub spent: f64,
    pub held: f64,
    pub built: f64,
    logged: f64,
    live: Arc<AtomicUsize>,
    started: Instant,
    paused_ms: f64,
    paused_at: Option<Instant>,
    clock_at: f64,
    run: u64,
    wrote: FxHashMap<u64, Box<dyn Any + Send>>,
    chunks: Chunks,
}

fn millis(elapsed: Duration) -> f64 {
    elapsed.as_secs_f64() * 1000.0
}

static RUNS: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
pub fn unmetered() -> Work {
    Work::new(
        "test",
        &Meter {
            budget: f64::INFINITY,
            time_limit_ms: f64::INFINITY,
            memory_limit: f64::INFINITY,
            asked: Instant::now(),
        },
    )
}

/// Bytes a value takes from the run that made it, given back when the ticket
/// is dropped.
#[derive(Debug)]
pub struct Ticket {
    live: Arc<AtomicUsize>,
    bytes: usize,
}

impl Ticket {
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn resize(&mut self, work: &mut Work, bytes: usize) -> Done<()> {
        if bytes == self.bytes {
            return Ok(());
        }
        match bytes > self.bytes {
            true => self.live.fetch_add(bytes - self.bytes, Ordering::Relaxed),
            false => self.live.fetch_sub(self.bytes - bytes, Ordering::Relaxed),
        };
        self.bytes = bytes;
        work.peaked()
    }

    pub fn shrink(&mut self, bytes: usize) {
        if bytes < self.bytes {
            self.live.fetch_sub(self.bytes - bytes, Ordering::Relaxed);
            self.bytes = bytes;
        }
    }
}

/// A list copied to fit, the copy counted by the ticket that counts the list while both live.
pub fn fit<T: Copy>(list: &mut Vec<T>, ticket: &mut Ticket, work: &mut Work) -> Done<()> {
    if list.capacity() > list.len() {
        let before = ticket.bytes();
        let spare = (list.capacity() - list.len()) * size_of::<T>();
        ticket.resize(work, before + list.len() * size_of::<T>())?;
        exact(list);
        ticket.shrink(before - spare);
    }
    Ok(())
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.live.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

static CACHES: AtomicU64 = AtomicU64::new(0);

// Kept only for the later runs' entries it holds.
const ORPHAN: u64 = u64::MAX;

/// A cache whose entries name the run that built them, so a failed run's can be dropped (B6).
pub struct Cache<K, V> {
    table: HashMap<K, (u64, V), FxBuildHasher>,
    id: u64,
}

impl<K, V> Default for Cache<K, V> {
    fn default() -> Self {
        Cache {
            table: HashMap::default(),
            id: CACHES.fetch_add(1, Ordering::Relaxed),
        }
    }
}

/// What a run wrote into one cache, to undo if it fails.
struct Wrote<K> {
    capacity: usize,
    grown: usize,
    built: Vec<K>,
    entered: FxHashSet<K>,
}

impl<K: Eq + Hash, V> Cache<K, V> {
    pub fn get<Q: Eq + Hash + ?Sized>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
    {
        self.table.get(key).map(|(_, value)| value)
    }

    pub fn contains_key<Q: Eq + Hash + ?Sized>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
    {
        self.table.contains_key(key)
    }

    pub fn remove<Q: Eq + Hash + ?Sized>(&mut self, key: &Q)
    where
        K: Borrow<Q>,
    {
        self.table.remove(key);
    }

    pub fn clear(&mut self) {
        self.table.clear();
    }

    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.table.keys()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.table.iter().map(|(key, (_, value))| (key, value))
    }

    pub fn len(&self) -> usize {
        self.table.len()
    }

    pub fn slot_bytes(&self) -> usize {
        table_bytes::<(K, (u64, V))>(self.table.capacity())
    }

    pub fn is_empty(&self) -> bool {
        self.table.is_empty()
    }

    #[cfg(feature = "measure")]
    pub fn into_values(self) -> impl Iterator<Item = V> {
        self.table.into_values().map(|(_, value)| value)
    }
}

impl<K: HeapBytes + Clone + Eq + Hash + Send + 'static, V> Cache<K, V> {
    /// The value under `key`, to write into: a failed run's drop finds it.
    pub fn entered<Q: Eq + Hash + ?Sized>(
        &mut self,
        work: &mut Work,
        key: &Q,
    ) -> Done<Option<&mut V>>
    where
        K: Borrow<Q>,
    {
        let Some((known, (built, _))) = self.table.get_key_value(key) else {
            return Ok(None);
        };
        if *built != work.run {
            work.log_entered(self.id, self.table.capacity(), known)?;
        }
        Ok(self.table.get_mut(key).map(|(_, value)| value))
    }

    /// Makes room for `more` entries, keeping the slots it adds.
    pub fn reserve(&mut self, work: &mut Work, more: usize) {
        work.wrote::<K>(self.id, self.table.capacity());
        work.keep_room(&mut self.table, more, 0);
        work.grew::<K>(self.id, self.table.capacity());
    }

    /// Inserts into room `reserve` kept.
    pub fn insert(&mut self, work: &mut Work, key: K, value: V) -> Done<()> {
        work.log_built(self.id, self.table.capacity(), &key)?;
        let room = self.table.capacity();
        self.table.insert(key, (work.run, value));
        debug_assert_eq!(self.table.capacity(), room, "inserted past the room kept");
        Ok(())
    }

    /// Caches `value`, keeping its slot, its key and the `bytes` it holds.
    pub fn keep(&mut self, work: &mut Work, key: K, value: V, bytes: usize) -> Done<()> {
        work.log_built(self.id, self.table.capacity(), &key)?;
        let run = work.run;
        work.keep_room(&mut self.table, 1, key.heap_bytes() + bytes);
        self.table.insert(key, (run, value));
        work.grew::<K>(self.id, self.table.capacity());
        Ok(())
    }

    pub fn drop_run(&mut self, work: &Work) {
        self.drop_run_nested(work, |_| false);
    }

    /// Drops the entries `work`'s run built, after `drain` drops its writes
    /// from each value it wrote into and says whether the value still holds
    /// other runs' entries; such a value is kept for them (B6).
    pub fn drop_run_nested(&mut self, work: &Work, mut drain: impl FnMut(&mut V) -> bool) {
        let Some(wrote) = work.wrote_in::<K>(self.id) else {
            return;
        };
        let mut orphans = false;
        for key in &wrote.entered {
            if let Some((built, value)) = self.table.get_mut(key)
                && !drain(value)
                && *built == ORPHAN
            {
                self.table.remove(key);
                orphans = true;
            }
        }
        for key in &wrote.built {
            if let Some((built, value)) = self.table.get_mut(key)
                && *built == work.run
            {
                if drain(value) {
                    *built = ORPHAN;
                } else {
                    self.table.remove(key);
                }
            }
        }
        // An orphan's room was its failed builder's. Room a later run grew
        // stays: shrinking it would cost what that run built.
        if orphans && self.table.is_empty() {
            self.table.shrink_to(0);
        } else if self.table.capacity() == wrote.grown {
            self.table.shrink_to(wrote.capacity);
        }
    }
}

impl<K: HeapBytes + Clone + Eq + Hash + Send + 'static, T: HeapBytes> Cache<K, Arc<T>> {
    /// Caches a shared value, keeping its allocation and the bytes it holds.
    pub fn keep_arc(&mut self, work: &mut Work, key: K, value: Arc<T>) -> Done<()> {
        let bytes = shared_bytes(&value);
        self.keep(work, key, value, bytes)
    }
}

impl<K, J, V> Cache<K, Cache<J, V>>
where
    K: HeapBytes + Clone + Eq + Hash + Send + 'static,
    J: HeapBytes + Clone + Eq + Hash + Send + 'static,
{
    /// Caches `value` under `inner` in the cache under `outer`, keeping that
    /// cache too when it is new.
    pub fn keep_within<Q: ToOwned<Owned = K> + Eq + Hash + ?Sized>(
        &mut self,
        work: &mut Work,
        outer: &Q,
        inner: J,
        value: V,
        bytes: usize,
    ) -> Done<()>
    where
        K: Borrow<Q>,
    {
        if let Some(within) = self.entered(work, outer)? {
            return within.keep(work, inner, value, bytes);
        }
        let mut within = Cache::default();
        within.keep(work, inner, value, bytes)?;
        self.keep(work, outer.to_owned(), within, 0)
    }

    pub fn drop_run_within(&mut self, work: &Work) {
        self.drop_run_nested(work, |within| {
            within.drop_run(work);
            !within.is_empty()
        });
    }
}

/// A list whose bytes count toward the run that makes it, item by item as it grows.
pub struct Held<T: HeapBytes> {
    items: Vec<T>,
    within: usize,
    ticket: Ticket,
}

impl<T: HeapBytes> Held<T> {
    pub fn new(work: &Work) -> Held<T> {
        Held {
            items: Vec::new(),
            within: 0,
            ticket: work.ticket(),
        }
    }

    /// Room for `capacity` items, counted before it is made.
    pub fn with_capacity(capacity: usize, work: &mut Work) -> Done<Held<T>> {
        let ticket = work.take(capacity * size_of::<T>())?;
        Ok(Held {
            items: Vec::with_capacity(capacity),
            within: 0,
            ticket,
        })
    }

    pub fn push(&mut self, item: T, work: &mut Work) -> Done<()> {
        self.within += item.heap_bytes();
        self.items.push(item);
        self.counted(work)
    }

    pub fn sort_unstable_by_key<B: Ord>(&mut self, key: impl FnMut(&T) -> B) {
        self.items.sort_unstable_by_key(key);
    }

    fn counted(&mut self, work: &mut Work) -> Done<()> {
        self.ticket
            .resize(work, self.items.capacity() * size_of::<T>() + self.within)
    }

    /// The list, no longer counted.
    pub fn into_vec(self) -> Vec<T> {
        self.items
    }

    /// The list and the ticket that still counts it.
    pub fn into_parts(self) -> (Vec<T>, Ticket) {
        (self.items, self.ticket)
    }
}

impl<T: HeapBytes> Deref for Held<T> {
    type Target = [T];

    fn deref(&self) -> &[T] {
        &self.items
    }
}

impl<T: HeapBytes + Copy> Held<T> {
    pub fn extend_from_slice(&mut self, items: &[T], work: &mut Work) -> Done<()> {
        self.within += items.iter().map(HeapBytes::heap_bytes).sum::<usize>();
        self.items.extend_from_slice(items);
        self.counted(work)
    }
}

/// Lists by key whose bytes count toward the run that makes them as they grow.
pub struct Groups<K, V> {
    groups: FxHashMap<K, Vec<V>>,
    within: usize,
    ticket: Ticket,
}

impl<K: HeapBytes + Eq + Hash, V: HeapBytes> Groups<K, V> {
    pub fn new(work: &Work) -> Groups<K, V> {
        Groups {
            groups: FxHashMap::default(),
            within: 0,
            ticket: work.ticket(),
        }
    }

    pub fn push<Q>(&mut self, key: &Q, value: V, work: &mut Work) -> Done<()>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ToOwned<Owned = K> + ?Sized,
    {
        self.extend(key, [value], work)
    }

    pub fn extend<Q>(
        &mut self,
        key: &Q,
        values: impl IntoIterator<Item = V>,
        work: &mut Work,
    ) -> Done<()>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ToOwned<Owned = K> + ?Sized,
    {
        if !self.groups.contains_key(key) {
            let key = key.to_owned();
            self.within += key.heap_bytes();
            self.groups.insert(key, Vec::new());
        }
        let group = self.groups.get_mut(key).expect("inserted above");
        let had = group.heap_bytes();
        group.extend(values);
        self.within += group.heap_bytes() - had;
        self.counted(work)
    }

    /// Sorts each group and drops its repeats, which frees no room.
    pub fn sort_dedup(&mut self)
    where
        V: Ord,
    {
        for group in self.groups.values_mut() {
            group.sort_unstable();
            group.dedup();
        }
    }

    fn counted(&mut self, work: &mut Work) -> Done<()> {
        let slots = table_bytes::<(K, Vec<V>)>(self.groups.capacity());
        self.ticket.resize(work, slots + self.within)
    }
}

impl<K, V> Deref for Groups<K, V> {
    type Target = FxHashMap<K, Vec<V>>;

    fn deref(&self) -> &FxHashMap<K, Vec<V>> {
        &self.groups
    }
}

/// A value whose heap bytes count toward the run that made it while it lives.
pub struct Counted<T: HeapBytes> {
    value: T,
    ticket: Ticket,
}

impl<T: HeapBytes> Counted<T> {
    pub fn new(value: T, work: &mut Work) -> Done<Counted<T>> {
        let ticket = work.take(value.heap_bytes())?;
        Ok(Counted { value, ticket })
    }

    pub fn update<R>(
        &mut self,
        work: &mut Work,
        change: impl FnOnce(&mut T, &mut Work) -> Done<R>,
    ) -> Done<R> {
        let out = change(&mut self.value, work)?;
        self.ticket.resize(work, self.value.heap_bytes())?;
        Ok(out)
    }

    pub fn into_inner(self) -> T {
        self.value
    }
}

impl<T: HeapBytes> Counted<Vec<T>> {
    pub fn push(&mut self, item: T, work: &mut Work) -> Done<()> {
        self.update(work, |items, _| {
            items.push(item);
            Ok(())
        })
    }
}

impl<T: HeapBytes> Deref for Counted<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.value
    }
}

impl<T: HeapBytes> HeapBytes for Counted<T> {
    const FLAT: bool = true;

    fn heap_bytes(&self) -> usize {
        0
    }
}

impl Work {
    pub fn new(operator: &str, meter: &Meter) -> Self {
        Work {
            operator: operator.to_string(),
            limit: meter.budget,
            time_limit_ms: meter.time_limit_ms,
            memory_limit: meter.memory_limit,
            spent: 0.0,
            held: 0.0,
            built: 0.0,
            logged: 0.0,
            live: Arc::default(),
            started: meter.asked,
            paused_ms: 0.0,
            paused_at: None,
            clock_at: if meter.time_limit_ms == f64::INFINITY {
                f64::INFINITY
            } else {
                STEPS_PER_CLOCK
            },
            run: RUNS.fetch_add(1, Ordering::Relaxed),
            wrote: FxHashMap::default(),
            chunks: Chunks::default(),
        }
    }

    fn wrote<K: Eq + Hash + Send + 'static>(
        &mut self,
        cache: u64,
        capacity: usize,
    ) -> &mut Wrote<K> {
        self.wrote
            .entry(cache)
            .or_insert_with(|| {
                Box::new(Wrote::<K> {
                    capacity,
                    grown: capacity,
                    built: Vec::new(),
                    entered: FxHashSet::default(),
                })
            })
            .downcast_mut()
            .expect("a cache's keys are of one type")
    }

    fn wrote_in<K: 'static>(&self, cache: u64) -> Option<&Wrote<K>> {
        let wrote = self.wrote.get(&cache)?;
        Some(
            wrote
                .downcast_ref()
                .expect("a cache's keys are of one type"),
        )
    }

    fn grew<K: 'static>(&mut self, cache: u64, capacity: usize) {
        let wrote: &mut Wrote<K> = self
            .wrote
            .get_mut(&cache)
            .and_then(|wrote| wrote.downcast_mut())
            .expect("logged before it grew");
        wrote.grown = capacity;
    }

    // The run holds its log of what it built until it ends.
    fn log_built<K: HeapBytes + Clone + Eq + Hash + Send + 'static>(
        &mut self,
        cache: u64,
        capacity: usize,
        key: &K,
    ) -> Done<()> {
        let built = &mut self.wrote(cache, capacity).built;
        let had = built.capacity();
        built.push(key.clone());
        let slots = (built.capacity() - had) * size_of::<K>();
        self.log(slots + key.heap_bytes())
    }

    fn log_entered<K: HeapBytes + Clone + Eq + Hash + Send + 'static>(
        &mut self,
        cache: u64,
        capacity: usize,
        key: &K,
    ) -> Done<()> {
        let entered = &mut self.wrote(cache, capacity).entered;
        if entered.contains(key) {
            return Ok(());
        }
        let had = table_bytes::<K>(entered.capacity());
        entered.insert(key.clone());
        let slots = table_bytes::<K>(entered.capacity()) - had;
        self.log(slots + key.heap_bytes())
    }

    pub fn run(&self) -> u64 {
        self.run
    }

    pub fn stats(&self) -> Stats {
        Stats {
            ms: self.ms(),
            steps: self.spent,
            held: self.held,
            built: self.built,
        }
    }

    /// Counts a shared build the engine keeps: the engine's bytes, not the run's.
    pub fn keep(&mut self, bytes: usize) {
        self.built += bytes as f64;
    }

    pub(crate) fn with_chunks<R>(&mut self, use_them: impl FnOnce(&mut Chunks) -> R) -> Done<R> {
        let found = use_them(&mut self.chunks);
        self.peaked()?;
        Ok(found)
    }

    #[cfg(test)]
    pub(crate) fn chunks(&mut self) -> &mut Chunks {
        &mut self.chunks
    }

    // The run holds its chunk table until it ends, like its log.
    fn own(&self) -> f64 {
        self.logged + self.chunks.bytes() as f64
    }

    fn log(&mut self, bytes: usize) -> Done<()> {
        let logged = self.logged + bytes as f64;
        let own = self.own() + bytes as f64;
        if own + self.live.load(Ordering::Relaxed) as f64 > self.memory_limit {
            return Err(self.over_memory());
        }
        self.logged = logged;
        self.peaked()
    }

    /// Makes room for `more` entries, keeping the slots it adds and `bytes` besides.
    fn keep_room<K: Eq + Hash, V, S: BuildHasher>(
        &mut self,
        table: &mut HashMap<K, V, S>,
        more: usize,
        bytes: usize,
    ) {
        let capacity = table.capacity();
        table.reserve(more);
        let slots = table_bytes::<(K, V)>(table.capacity()) - table_bytes::<(K, V)>(capacity);
        self.keep(slots + bytes);
    }

    pub fn ticket(&self) -> Ticket {
        Ticket {
            live: self.live.clone(),
            bytes: 0,
        }
    }

    pub fn take(&mut self, bytes: usize) -> Done<Ticket> {
        let mut ticket = self.ticket();
        ticket.resize(self, bytes)?;
        Ok(ticket)
    }

    fn peaked(&mut self) -> Done<()> {
        let now = self.own() + self.live.load(Ordering::Relaxed) as f64;
        self.held = self.held.max(now);
        if now > self.memory_limit {
            return Err(self.over_memory());
        }
        Ok(())
    }

    fn over_memory(&self) -> Fail {
        budget_error(&self.operator, self.memory_limit, Budget::Memory)
    }

    #[inline]
    pub fn step(&mut self, count: f64) -> Done<()> {
        self.spent += count;
        if self.spent > self.limit || self.spent >= self.clock_at {
            return self.check_budget();
        }
        Ok(())
    }

    // Out of line, so the steps that pass both checks cost no call.
    #[inline(never)]
    fn check_budget(&mut self) -> Done<()> {
        if self.spent > self.limit {
            return Err(budget_error(&self.operator, self.limit, Budget::Steps));
        }
        self.clock_at = self.spent + STEPS_PER_CLOCK;
        if self.ms() > self.time_limit_ms {
            return Err(budget_error(
                &self.operator,
                self.time_limit_ms,
                Budget::Time,
            ));
        }
        Ok(())
    }

    #[inline]
    pub fn steps(&mut self, count: usize) -> Done<()> {
        self.step(count as f64)
    }

    #[inline]
    pub fn one(&mut self) -> Done<()> {
        self.step(1.0)
    }

    /// Since the run was asked for, less its pauses.
    pub fn ms(&self) -> f64 {
        let pausing = self.paused_at.map_or(0.0, |at| millis(at.elapsed()));
        millis(self.started.elapsed()) - self.paused_ms - pausing
    }

    pub fn pause(&mut self) {
        self.paused_at.get_or_insert_with(Instant::now);
    }

    pub fn resume(&mut self) {
        if let Some(at) = self.paused_at.take() {
            self.paused_ms += millis(at.elapsed());
        }
    }

    pub fn left(&self) -> f64 {
        (self.limit - self.spent).max(0.0)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::{Cache, Meter, Work};
    use crate::util::bytes::HeapBytes;

    fn work(memory_limit: f64) -> Work {
        Work::new(
            "test",
            &Meter {
                budget: f64::INFINITY,
                time_limit_ms: f64::INFINITY,
                memory_limit,
                asked: Instant::now(),
            },
        )
    }

    #[test]
    fn holds_the_most_live_at_once() {
        let mut work = work(f64::INFINITY);
        let mut first = work.take(100).expect("take");
        let second = work.take(50).expect("take");
        assert_eq!(work.held, 150.0);
        drop(second);
        first.resize(&mut work, 120).expect("resize");
        assert_eq!(work.held, 150.0);
        first.resize(&mut work, 200).expect("resize");
        assert_eq!(work.held, 200.0);
        drop(first);
        work.take(30).expect("take");
        assert_eq!(work.stats().held, 200.0);
    }

    #[test]
    fn fails_past_the_limit_and_gives_back_what_failed() {
        let mut work = work(100.0);
        let kept = work.take(60).expect("take");
        assert!(work.take(41).is_err());
        drop(kept);
        assert!(work.take(100).is_ok());
    }

    #[test]
    fn counts_shared_builds_apart_from_the_limit() {
        let mut work = work(100.0);
        work.keep(60);
        work.keep(41);
        let _held = work.take(100).expect("take");
        let stats = work.stats();
        assert_eq!((stats.held, stats.built), (100.0, 101.0));
        assert!(work.take(1).is_err());
    }

    #[test]
    fn drops_a_run_s_entries_after_a_later_run_touched_the_cache() {
        let mut cache: Cache<i32, i32> = Cache::default();
        let (mut first, mut later) = (work(f64::INFINITY), work(f64::INFINITY));
        cache.keep(&mut first, 1, 1, 0).expect("keep");
        cache.keep(&mut later, 2, 2, 0).expect("keep");
        cache.drop_run(&first);
        assert!(!cache.contains_key(&1));
        assert!(cache.contains_key(&2));
    }

    #[test]
    fn keeps_an_outer_entry_while_another_run_s_entries_live_in_it() {
        let both = |drop_first: bool| {
            let mut cache: Cache<String, Cache<i32, u32>> = Cache::default();
            let (mut first, mut later) = (work(f64::INFINITY), work(f64::INFINITY));
            cache
                .keep_within(&mut first, "walk", 1, 10, 0)
                .expect("keep");
            cache
                .keep_within(&mut later, "walk", 2, 20, 0)
                .expect("keep");
            cache.drop_run_within(if drop_first { &first } else { &later });
            let within = cache.get("walk").expect("kept");
            (within.get(&1).copied(), within.get(&2).copied())
        };
        assert_eq!(both(true), (None, Some(20)));
        assert_eq!(both(false), (Some(10), None));
        let mut cache: Cache<String, Cache<i32, u32>> = Cache::default();
        let mut failed = work(f64::INFINITY);
        cache
            .keep_within(&mut failed, "walk", 1, 10, 0)
            .expect("keep");
        cache.drop_run_within(&failed);
        assert!(cache.is_empty());
    }

    #[test]
    fn drops_an_outer_entry_once_each_run_with_entries_in_it_failed() {
        let mut cache: Cache<String, Cache<i32, u32>> = Cache::default();
        let (mut first, mut later) = (work(f64::INFINITY), work(f64::INFINITY));
        cache
            .keep_within(&mut first, "walk", 1, 10, 0)
            .expect("keep");
        cache
            .keep_within(&mut later, "walk", 2, 20, 0)
            .expect("keep");
        cache.drop_run_within(&first);
        assert!(cache.contains_key("walk"));
        cache.drop_run_within(&later);
        assert!(!cache.contains_key("walk"));
        assert_eq!(cache.slot_bytes(), 0);
    }

    #[test]
    fn charges_a_retry_as_if_the_failed_run_never_ran() {
        let retried = |fail_first: bool| {
            let mut cache: Cache<i32, i32> = Cache::default();
            if fail_first {
                let mut failed = work(f64::INFINITY);
                for key in 0..40 {
                    cache.keep(&mut failed, key, key, 0).expect("keep");
                }
                cache
                    .keep(&mut work(f64::INFINITY), 100, 0, 0)
                    .expect("keep");
                cache.drop_run(&failed);
            } else {
                cache
                    .keep(&mut work(f64::INFINITY), 100, 0, 0)
                    .expect("keep");
            }
            let mut retry = work(f64::INFINITY);
            for key in 0..40 {
                cache.keep(&mut retry, key, key, 0).expect("keep");
            }
            (retry.held, retry.built, cache.slot_bytes())
        };
        assert_eq!(retried(true), retried(false));
    }

    #[test]
    fn stops_its_clock_while_paused() {
        let mut work = work(f64::INFINITY);
        work.pause();
        std::thread::sleep(std::time::Duration::from_millis(30));
        assert!(work.ms() < 30.0);
        work.resume();
        assert!(work.ms() < 30.0);
    }

    #[test]
    fn keeps_within_a_new_or_known_cache() {
        let mut work = work(f64::INFINITY);
        let mut cache: Cache<String, Cache<i32, u32>> = Cache::default();
        for (at, value) in [(1, 10), (2, 20)] {
            cache
                .keep_within(&mut work, "walk", at, value, 0)
                .expect("keep");
        }
        assert_eq!(cache.keys().count(), 1);
        assert_eq!(
            cache.get("walk").and_then(|within| within.get(&2)),
            Some(&20)
        );
    }

    #[test]
    fn drops_only_the_entries_of_the_run_dropped() {
        let mut cache: Cache<String, u32> = Cache::default();
        let mut earlier = work(f64::INFINITY);
        cache.keep(&mut earlier, "kept".into(), 1, 0).expect("keep");
        let mut failed = work(f64::INFINITY);
        cache
            .keep(&mut failed, "dropped".into(), 2, 0)
            .expect("keep");
        cache.drop_run(&failed);
        assert_eq!(cache.get("kept"), Some(&1));
        assert_eq!(cache.get("dropped"), None);
    }

    #[test]
    fn keeps_the_room_earlier_runs_paid_for() {
        let mut cache: Cache<String, u32> = Cache::default();
        cache.reserve(&mut work(f64::INFINITY), 8);
        let paid = cache.slot_bytes();
        let mut failed = work(f64::INFINITY);
        cache
            .keep(&mut failed, "dropped".into(), 1, 0)
            .expect("keep");
        cache.drop_run(&failed);
        assert_eq!(cache.slot_bytes(), paid);
    }

    #[test]
    fn gives_back_the_room_a_failed_run_reserved() {
        let mut cache: Cache<String, u32> = Cache::default();
        let mut failed = work(f64::INFINITY);
        cache.reserve(&mut failed, 8);
        assert!(cache.slot_bytes() > 0);
        cache.drop_run(&failed);
        assert_eq!(cache.slot_bytes(), 0);
    }

    #[test]
    fn drops_no_later_run_s_entry_under_a_key_the_failed_run_built() {
        let mut cache: Cache<String, u32> = Cache::default();
        let (mut failed, mut later) = (work(f64::INFINITY), work(f64::INFINITY));
        cache.keep(&mut failed, "key".into(), 1, 0).expect("keep");
        cache.remove("key");
        cache.keep(&mut later, "key".into(), 2, 0).expect("keep");
        cache.drop_run(&failed);
        assert_eq!(cache.get("key"), Some(&2));
    }

    #[test]
    fn keeps_room_earlier_runs_paid_for_after_removals() {
        let mut cache: Cache<i32, i32> = Cache::default();
        let mut earlier = work(f64::INFINITY);
        for key in 0..40 {
            cache.keep(&mut earlier, key, key, 0).expect("keep");
        }
        for key in 1..40 {
            cache.remove(&key);
        }
        let paid = cache.slot_bytes();
        let mut failed = work(f64::INFINITY);
        cache.keep(&mut failed, 100, 0, 0).expect("keep");
        cache.drop_run(&failed);
        assert_eq!(cache.slot_bytes(), paid);
        cache.drop_run(&work(f64::INFINITY));
        assert_eq!(cache.slot_bytes(), paid);
    }

    #[test]
    fn keeps_the_room_a_later_run_grew() {
        let mut cache: Cache<i32, i32> = Cache::default();
        let (mut failed, mut later) = (work(f64::INFINITY), work(f64::INFINITY));
        cache.keep(&mut failed, -1, 0, 0).expect("keep");
        cache.reserve(&mut later, 1000);
        for key in 0..40 {
            cache.insert(&mut later, key, key).expect("insert");
        }
        let grown = cache.slot_bytes();
        cache.drop_run(&failed);
        assert_eq!(cache.slot_bytes(), grown);
        assert!(!cache.contains_key(&-1));
    }

    #[test]
    fn holds_nothing_a_failed_log_would_have_held() {
        let mut cache: Cache<String, u32> = Cache::default();
        let mut work = work(1.0);
        assert!(cache.keep(&mut work, "key".into(), 1, 0).is_err());
        assert_eq!((work.held, work.built), (0.0, 0.0));
        assert!(!cache.contains_key("key"));
        cache.drop_run(&work);
    }

    #[test]
    fn holds_the_keys_it_logs() {
        let mut cache: Cache<String, u32> = Cache::default();
        let mut logged = work(f64::INFINITY);
        let key = "a long enough key to own heap bytes".to_string();
        let bytes = key.heap_bytes();
        cache.keep(&mut logged, key, 1, 0).expect("keep");
        assert!(logged.held >= bytes as f64);
        assert!(logged.built >= bytes as f64);
    }

    #[test]
    fn counts_a_ticket_toward_its_own_run_only() {
        let mut first = work(f64::INFINITY);
        let ticket = first.take(70).expect("take");
        drop(first);
        let mut second = work(f64::INFINITY);
        second.take(5).expect("take");
        drop(ticket);
        assert_eq!(second.take(0).map(|ticket| ticket.bytes()).ok(), Some(0));
        assert_eq!(second.held, 5.0);
    }

    #[test]
    fn default_memory_limit_scales_within_its_bounds() {
        use super::default_memory_limit;
        assert_eq!(default_memory_limit(0), 64e6);
        assert_eq!(default_memory_limit(8_000_000), 64e6);
        assert_eq!(default_memory_limit(10_000_000), 80e6);
        assert_eq!(default_memory_limit(62_500_000), 500e6);
        assert_eq!(default_memory_limit(usize::MAX), 500e6);
    }
}
