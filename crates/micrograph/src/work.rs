use std::collections::HashMap;
use std::hash::{BuildHasher, Hash};
use std::ops::Deref;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::cache::{Cost, Ledger, Part, next_entry};
use crate::util::bytes::{HeapBytes, exact, grown_table, table_bytes};
use crate::util::hybrid::{Chunk, Chunks, Words};
use crate::util::js::number;
use crate::util::lists::Pacer;
use rustc_hash::{FxHashMap, FxHashSet};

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
const TICKS_PER_CLOCK: u32 = STEPS_PER_CLOCK as u32;

const MEMORY_FLOOR: f64 = 64e6;
const MEMORY_CEILING: f64 = 500e6;
const MEMORY_PER_DOCUMENT_BYTE: f64 = 8.0;

pub fn default_memory_limit(document_bytes: usize) -> f64 {
    (MEMORY_PER_DOCUMENT_BYTE * document_bytes as f64).clamp(MEMORY_FLOOR, MEMORY_CEILING)
}

pub fn default_cache_limit(document_bytes: usize) -> f64 {
    (document_bytes as f64)
        .max(MEMORY_FLOOR)
        .min(default_memory_limit(document_bytes))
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
/// bytes of the cache entries it kept (B5).
#[derive(Serialize)]
pub struct Stats {
    pub ms: f64,
    pub steps: f64,
    pub held: f64,
    pub built: f64,
}

/// A run's meter: steps, wall time from when the run was asked for, the most
/// it held at once (what its tickets take while alive, and the cache entries
/// it uses), and the bytes of the entries it kept for later runs.
pub struct Work {
    pub operator: String,
    pub limit: f64,
    pub time_limit_ms: f64,
    pub spent: f64,
    pub built: f64,
    live: Arc<Live>,
    started: Instant,
    paused_ms: f64,
    paused_at: Option<Instant>,
    clock_at: f64,
    ticks: u32,
    run: u64,
    chunks: Chunks,
    ledger: Arc<Ledger>,
    used: FxHashSet<u64>,
    holding: Ticket,
    frames: Vec<Building>,
}

/// The build of a cache entry a run is making, to end with [`crate::cache::Cache::keep`].
#[must_use]
pub struct Frame {
    depth: usize,
}

// Levels count from where the build started, less the entries it used,
// whose bytes the run holds apart.
struct Building {
    held: i64,
    holding: i64,
    steps: f64,
    open: bool,
    parts: Vec<Part>,
    seen: FxHashSet<u64>,
    // Its own, so what a build holds never depends on the run around it.
    chunks: Vec<Chunks>,
}

// Each entry a run uses also takes a slot in its set of them: past a few
// entries, at most this many bytes each, as hashbrown grows a set of `u64`.
const USED_BYTES: usize = 24;

fn pushed(parts: &mut Vec<Part>, part: Part) {
    if let (
        Some(Part::Own { steps, peak, end }),
        Part::Own {
            steps: more,
            peak: higher,
            end: after,
        },
    ) = (parts.last_mut(), &part)
    {
        *steps += more;
        *peak = (*peak).max(*higher);
        *end = *after;
        return;
    }
    parts.push(part);
}

// What using an entry the run has not used costs it: the steps, the most
// it would hold, and the bytes it would hold after, of the entry and each
// entry its build used that the run has not.
#[derive(Default)]
struct Replay {
    steps: f64,
    peak: i64,
    added: i64,
    new: Vec<u64>,
    seen: FxHashSet<u64>,
}

impl Replay {
    fn of(
        &mut self,
        ledger: &Ledger,
        used: &FxHashSet<u64>,
        id: u64,
        cost: &Cost,
        level: i64,
    ) -> bool {
        self.seen.insert(id);
        self.new.push(id);
        let start = self.added;
        let mut own = 0;
        for part in &cost.parts {
            match part {
                Part::Own { steps, peak, end } => {
                    self.steps += steps;
                    self.peak = self.peak.max(level + self.added - start + peak);
                    own = *end;
                }
                Part::Uses(dep, built) => {
                    if used.contains(dep) || self.seen.contains(dep) {
                        continue;
                    }
                    let at = level + self.added - start + own;
                    if !ledger.alive(*dep) || !self.of(ledger, used, *dep, built, at) {
                        return false;
                    }
                }
            }
        }
        self.added += cost.held;
        true
    }
}

fn millis(elapsed: Duration) -> f64 {
    elapsed.as_secs_f64() * 1000.0
}

static RUNS: AtomicU64 = AtomicU64::new(0);

/// What the run being metered counts at this moment, for an allocator to check its allocations against.
#[cfg(feature = "measure")]
pub mod audit {
    use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};

    pub(super) static LIVE: AtomicPtr<super::Live> = AtomicPtr::new(std::ptr::null_mut());
    pub(super) static BUILT: AtomicUsize = AtomicUsize::new(0);

    /// The longest stretches between two charges of steps, as where each charge was made and how much it charged.
    pub struct Gap {
        pub ms: f64,
        pub from: &'static std::panic::Location<'static>,
        pub charged: f64,
        pub to: &'static std::panic::Location<'static>,
        pub charging: f64,
    }

    struct Last {
        at: std::time::Instant,
        location: &'static std::panic::Location<'static>,
        charged: f64,
    }

    static GAPS: std::sync::Mutex<(Option<Last>, Vec<Gap>)> =
        std::sync::Mutex::new((None, Vec::new()));
    pub static TIMING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    const KEPT: usize = 6;

    #[track_caller]
    pub(super) fn stepped(count: f64) {
        if !TIMING.load(Ordering::Relaxed) {
            return;
        }
        let location = std::panic::Location::caller();
        let at = std::time::Instant::now();
        let mut gaps = GAPS.lock().expect("gaps");
        let (last, kept) = &mut *gaps;
        if let Some(last) = last {
            let ms = at.duration_since(last.at).as_secs_f64() * 1000.0;
            let least = kept.iter().map(|gap| gap.ms).fold(f64::INFINITY, f64::min);
            if kept.len() < KEPT || ms > least {
                let same = kept.iter().position(|gap| {
                    std::ptr::eq(gap.from, last.location) && std::ptr::eq(gap.to, location)
                });
                let gap = Gap {
                    ms,
                    from: last.location,
                    charged: last.charged,
                    to: location,
                    charging: count,
                };
                match same {
                    Some(at) if kept[at].ms < ms => kept[at] = gap,
                    Some(_) => {}
                    None if kept.len() < KEPT => kept.push(gap),
                    None => {
                        let at = kept.iter().position(|gap| gap.ms == least).expect("kept");
                        kept[at] = gap;
                    }
                }
            }
        }
        *last = Some(Last {
            at,
            location,
            charged: count,
        });
    }

    /// The gaps since the last call, longest first.
    pub fn gaps() -> Vec<Gap> {
        let mut gaps = GAPS.lock().expect("gaps");
        gaps.0 = None;
        let mut kept = std::mem::take(&mut gaps.1);
        kept.sort_by(|a, b| b.ms.total_cmp(&a.ms));
        kept
    }

    /// The bytes the latest run counts, its own, its tickets' and the cache entries it built; none between runs.
    ///
    /// # Safety
    ///
    /// No run may end on another thread while this reads it.
    pub unsafe fn counted() -> Option<usize> {
        let live = LIVE.load(Ordering::Relaxed);
        if live.is_null() {
            return None;
        }
        // SAFETY: the run clears the pointer before its counter is freed, and the caller keeps it on this thread.
        let live = unsafe { (*live).now() };
        Some(live + BUILT.load(Ordering::Relaxed))
    }
}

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

/// What a run holds, shared with its tickets so each can refuse before it counts more.
#[derive(Debug)]
struct Live {
    // The tickets', then the run's own: its chunk tables.
    bytes: AtomicUsize,
    own: AtomicUsize,
    held: AtomicUsize,
    // The most since a build's part began.
    mark: AtomicUsize,
    limit: f64,
    operator: String,
}

impl Live {
    fn now(&self) -> usize {
        self.bytes.load(Ordering::Relaxed) + self.own.load(Ordering::Relaxed)
    }

    /// Refuses `more` bytes that would take the run past its limit, else records the peak they make; the caller counts them.
    fn admit(&self, more: usize) -> Done<()> {
        let now = self.now() + more;
        if now as f64 > self.limit {
            return Err(budget_error(&self.operator, self.limit, Budget::Memory));
        }
        if now > self.mark.load(Ordering::Relaxed) {
            self.raise(now);
        }
        Ok(())
    }

    fn raise(&self, peak: usize) {
        self.mark.fetch_max(peak, Ordering::Relaxed);
        self.held.fetch_max(peak, Ordering::Relaxed);
    }
}

/// Bytes a value takes from the run that made it, given back when the ticket
/// is dropped.
#[derive(Debug)]
pub struct Ticket {
    live: Arc<Live>,
    bytes: usize,
}

impl Ticket {
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Counts `bytes` from now, refusing before it counts more than the run's limit allows.
    pub fn resize(&mut self, bytes: usize) -> Done<()> {
        if bytes <= self.bytes {
            self.shrink(bytes);
            return Ok(());
        }
        self.live.admit(bytes - self.bytes)?;
        self.live
            .bytes
            .fetch_add(bytes - self.bytes, Ordering::Relaxed);
        self.bytes = bytes;
        Ok(())
    }

    pub fn add(&mut self, more: usize) -> Done<()> {
        self.resize(self.bytes + more)
    }

    /// Room for `more` entries in `room`, which the ticket counts, counted
    /// before it is made: the block a growth makes, and the one it leaves
    /// while it copies.
    pub fn room<R: Room>(&mut self, room: &mut R, more: usize) -> Done<()> {
        let Some(capacity) = room.grown(more) else {
            return Ok(());
        };
        let had = room.bytes_at(room.capacity());
        let made = room.bytes_at(capacity);
        let kept = self.bytes - had.min(self.bytes);
        self.add(made)?;
        room.grow_to(capacity);
        let grown = room.bytes_at(room.capacity());
        if grown > made {
            self.add(grown - made)?;
        }
        self.shrink(kept + grown);
        Ok(())
    }

    pub fn shrink(&mut self, bytes: usize) {
        if bytes < self.bytes {
            self.live
                .bytes
                .fetch_sub(self.bytes - bytes, Ordering::Relaxed);
            self.bytes = bytes;
        }
    }

    /// A ticket counting `bytes` more of the same run.
    pub fn split(&self, bytes: usize) -> Done<Ticket> {
        let mut ticket = Ticket {
            live: self.live.clone(),
            bytes: 0,
        };
        ticket.resize(bytes)?;
        Ok(ticket)
    }

    /// Counts what `other` counted, which it no longer does.
    pub fn join(&mut self, mut other: Ticket) {
        debug_assert!(Arc::ptr_eq(&self.live, &other.live), "tickets of one run");
        self.bytes += other.bytes;
        other.bytes = 0;
    }

    pub fn release(&mut self, less: usize) {
        self.shrink(self.bytes - less.min(self.bytes));
    }
}

/// A collection a run grows, whose next block is known before it is made.
pub trait Room {
    fn capacity(&self) -> usize;

    /// The capacity holding `more` entries more grows to, or none if it holds them.
    fn grown(&self, more: usize) -> Option<usize>;

    fn bytes_at(&self, capacity: usize) -> usize;

    fn grow_to(&mut self, capacity: usize);
}

// Doubling, as `Vec` grows, so a list grown one entry at a time copies each entry a bounded number of times.
fn doubled(len: usize, capacity: usize, more: usize) -> Option<usize> {
    let need = len.checked_add(more).expect("a list within memory");
    (need > capacity).then(|| need.max(2 * capacity).max(4))
}

impl<T> Room for Vec<T> {
    fn capacity(&self) -> usize {
        self.capacity()
    }

    fn grown(&self, more: usize) -> Option<usize> {
        doubled(self.len(), self.capacity(), more)
    }

    fn bytes_at(&self, capacity: usize) -> usize {
        capacity * size_of::<T>()
    }

    fn grow_to(&mut self, capacity: usize) {
        self.reserve_exact(capacity - self.len());
    }
}

impl<T: Ord> Room for std::collections::BinaryHeap<T> {
    fn capacity(&self) -> usize {
        self.capacity()
    }

    fn grown(&self, more: usize) -> Option<usize> {
        doubled(self.len(), self.capacity(), more)
    }

    fn bytes_at(&self, capacity: usize) -> usize {
        capacity * size_of::<T>()
    }

    fn grow_to(&mut self, capacity: usize) {
        self.reserve_exact(capacity - self.len());
    }
}

impl<K, V, S: BuildHasher> Room for HashMap<K, V, S>
where
    K: Eq + Hash,
{
    fn capacity(&self) -> usize {
        self.capacity()
    }

    fn grown(&self, more: usize) -> Option<usize> {
        grown_table(self.len(), self.capacity(), more)
    }

    fn bytes_at(&self, capacity: usize) -> usize {
        table_bytes::<(K, V)>(capacity)
    }

    fn grow_to(&mut self, capacity: usize) {
        self.reserve(capacity - self.len());
    }
}

impl<T: Eq + Hash, S: BuildHasher> Room for std::collections::HashSet<T, S> {
    fn capacity(&self) -> usize {
        self.capacity()
    }

    fn grown(&self, more: usize) -> Option<usize> {
        grown_table(self.len(), self.capacity(), more)
    }

    fn bytes_at(&self, capacity: usize) -> usize {
        table_bytes::<T>(capacity)
    }

    fn grow_to(&mut self, capacity: usize) {
        self.reserve(capacity - self.len());
    }
}

/// A walk over a graph metered as a run's: `per` steps a node or edge, its
/// scratch counted by `held`.
pub struct Paced<'a> {
    pub work: &'a mut Work,
    pub held: &'a mut Ticket,
    pub per: usize,
}

impl Pacer for Paced<'_> {
    fn pay(&mut self, units: usize) -> Done<()> {
        self.work.steps(self.per * units)
    }

    fn take(&mut self, bytes: usize) -> Done<()> {
        self.held.add(bytes)
    }

    fn room(&mut self, list: &mut Vec<i32>) -> Done<()> {
        self.held.room(list, 1)
    }
}

/// A list copied to fit, the copy counted by the ticket that counts the list while both live.
pub fn fit<T: Copy>(list: &mut Vec<T>, ticket: &mut Ticket) -> Done<()> {
    if list.capacity() > list.len() {
        let before = ticket.bytes();
        let spare = (list.capacity() - list.len()) * size_of::<T>();
        ticket.resize(before + list.len() * size_of::<T>())?;
        exact(list);
        ticket.shrink(before - spare);
    }
    Ok(())
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.live.bytes.fetch_sub(self.bytes, Ordering::Relaxed);
        }
    }
}

/// A list whose bytes count toward the run that makes it, item by item as it grows.
pub struct Held<T: HeapBytes> {
    items: Vec<T>,
    ticket: Ticket,
}

impl<T: HeapBytes> Held<T> {
    pub fn new(work: &Work) -> Held<T> {
        Held {
            items: Vec::new(),
            ticket: work.ticket(),
        }
    }

    /// Room for `capacity` items, counted before it is made.
    pub fn with_capacity(capacity: usize, work: &mut Work) -> Done<Held<T>> {
        let ticket = work.take(capacity * size_of::<T>())?;
        Ok(Held {
            items: Vec::with_capacity(capacity),
            ticket,
        })
    }

    /// Adds `item`, whose own heap is the caller's to have counted until now.
    pub fn push(&mut self, item: T) -> Done<()> {
        self.ticket.room(&mut self.items, 1)?;
        self.ticket.add(item.heap_bytes())?;
        self.items.push(item);
        Ok(())
    }

    /// Adds the item `make` builds, its heap of `bytes` counted before it is built.
    pub fn push_with(&mut self, bytes: usize, make: impl FnOnce() -> T) -> Done<()> {
        let counted = self.ticket.split(bytes)?;
        self.push_held(make(), counted)
    }

    /// Adds `item`, whose own heap `counted` counts until the list does.
    pub fn push_held(&mut self, item: T, counted: Ticket) -> Done<()> {
        self.ticket.room(&mut self.items, 1)?;
        let (within, had) = (item.heap_bytes(), counted.bytes());
        self.ticket.join(counted);
        match within.checked_sub(had) {
            Some(more) => self.ticket.add(more)?,
            None => self.ticket.release(had - within),
        }
        self.items.push(item);
        Ok(())
    }

    pub fn sort_unstable_by_key<B: Ord>(&mut self, key: impl FnMut(&T) -> B) {
        self.items.sort_unstable_by_key(key);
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
    pub fn extend_from_slice(&mut self, items: &[T]) -> Done<()> {
        self.ticket.room(&mut self.items, items.len())?;
        self.ticket
            .add(items.iter().map(HeapBytes::heap_bytes).sum::<usize>())?;
        self.items.extend_from_slice(items);
        Ok(())
    }
}

/// Lists by key whose bytes count toward the run that makes them before they grow.
pub struct Groups<K, V> {
    groups: FxHashMap<K, Vec<V>>,
    ticket: Ticket,
}

impl<K: Copy + Eq + Hash, V: Copy> Groups<K, V> {
    pub fn new(work: &Work) -> Groups<K, V> {
        Groups {
            groups: FxHashMap::default(),
            ticket: work.ticket(),
        }
    }

    pub fn push(&mut self, key: K, value: V) -> Done<()> {
        self.extend(key, [value])
    }

    pub fn extend<I>(&mut self, key: K, values: I) -> Done<()>
    where
        I: IntoIterator<Item = V>,
        I::IntoIter: ExactSizeIterator,
    {
        let values = values.into_iter();
        if !self.groups.contains_key(&key) {
            self.ticket.room(&mut self.groups, 1)?;
            self.groups.insert(key, Vec::new());
        }
        let group = self.groups.get_mut(&key).expect("inserted above");
        self.ticket.room(group, values.len())?;
        group.extend(values);
        Ok(())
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

    /// The value `make` builds, its heap of at most `bytes` counted before it is built.
    pub fn build(bytes: usize, make: impl FnOnce() -> T, work: &mut Work) -> Done<Counted<T>> {
        let mut ticket = work.take(bytes)?;
        let value = make();
        ticket.resize(value.heap_bytes())?;
        Ok(Counted { value, ticket })
    }

    /// Grows the value, whose growth `change` counts on the ticket before it makes it.
    pub fn grow<R>(
        &mut self,
        work: &mut Work,
        change: impl FnOnce(&mut T, &mut Ticket, &mut Work) -> Done<R>,
    ) -> Done<R> {
        let out = change(&mut self.value, &mut self.ticket, work)?;
        self.ticket.resize(self.value.heap_bytes())?;
        Ok(out)
    }

    /// Changes the value within room counted before; what it grows past that is counted after.
    pub fn update<R>(
        &mut self,
        work: &mut Work,
        change: impl FnOnce(&mut T, &mut Work) -> Done<R>,
    ) -> Done<R> {
        self.grow(work, |value, _, work| change(value, work))
    }

    /// Room for `more` entries, counted before it is made.
    pub fn room(&mut self, more: usize) -> Done<()>
    where
        T: Room,
    {
        self.ticket.room(&mut self.value, more)
    }

    pub fn into_inner(self) -> T {
        self.value
    }

    /// The value and the ticket that still counts it.
    pub fn into_parts(self) -> (T, Ticket) {
        (self.value, self.ticket)
    }
}

impl<T: HeapBytes> Counted<Vec<T>> {
    /// Adds `item`, whose own heap is the caller's to have counted until now.
    pub fn push(&mut self, item: T) -> Done<()> {
        self.room(1)?;
        self.ticket.add(item.heap_bytes())?;
        self.value.push(item);
        Ok(())
    }

    /// At most `most` items, their room counted before it is made.
    pub fn collect(
        most: usize,
        items: impl IntoIterator<Item = T>,
        work: &mut Work,
    ) -> Done<Counted<Vec<T>>> {
        let mut list = Counted::new(Vec::new(), work)?;
        list.extend(most, items)?;
        Ok(list)
    }

    /// Adds at most `most` items, their room counted before it is made.
    pub fn extend(&mut self, most: usize, items: impl IntoIterator<Item = T>) -> Done<()> {
        self.room(most)?;
        let before = self.value.len();
        self.value.extend(items);
        debug_assert!(self.value.len() - before <= most, "at most `most` items");
        self.ticket.resize(self.value.heap_bytes())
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
    /// A run of no engine: what it keeps, its caches' owner keeps.
    pub fn new(operator: &str, meter: &Meter) -> Self {
        static DETACHED: LazyLock<Arc<Ledger>> = LazyLock::new(|| Ledger::new(f64::INFINITY));
        Work::of(operator, meter, DETACHED.clone())
    }

    /// A run of an engine whose cache entries `ledger` keeps.
    pub fn of(operator: &str, meter: &Meter, ledger: Arc<Ledger>) -> Self {
        let live = Arc::new(Live {
            bytes: AtomicUsize::new(0),
            own: AtomicUsize::new(0),
            held: AtomicUsize::new(0),
            mark: AtomicUsize::new(0),
            limit: meter.memory_limit,
            operator: operator.to_string(),
        });
        let work = Work {
            operator: operator.to_string(),
            limit: meter.budget,
            time_limit_ms: meter.time_limit_ms,
            spent: 0.0,
            built: 0.0,
            holding: Ticket {
                live: live.clone(),
                bytes: 0,
            },
            live,
            started: meter.asked,
            paused_ms: 0.0,
            paused_at: None,
            clock_at: if meter.time_limit_ms == f64::INFINITY {
                f64::INFINITY
            } else {
                STEPS_PER_CLOCK
            },
            ticks: TICKS_PER_CLOCK,
            run: RUNS.fetch_add(1, Ordering::Relaxed),
            chunks: Chunks::default(),
            ledger,
            used: FxHashSet::default(),
            frames: Vec::new(),
        };
        #[cfg(feature = "measure")]
        {
            audit::BUILT.store(0, Ordering::Relaxed);
            audit::LIVE.store(Arc::as_ptr(&work.live).cast_mut(), Ordering::Relaxed);
        }
        work
    }

    #[cfg(feature = "measure")]
    fn audited(&self) {
        audit::BUILT.store(self.built as usize, Ordering::Relaxed);
    }

    #[cfg(not(feature = "measure"))]
    fn audited(&self) {}

    pub fn run(&self) -> u64 {
        self.run
    }

    pub fn stats(&self) -> Stats {
        Stats {
            ms: self.ms(),
            steps: self.spent,
            held: self.held(),
            built: self.built,
        }
    }

    /// Counts bytes the engine keeps for later runs.
    pub fn keep(&mut self, bytes: usize) {
        self.built += bytes as f64;
        self.audited();
    }

    /// The run's chunk of `words`, a new one's room counted first.
    pub(crate) fn chunk(&mut self, words: &Words, count: u32) -> Done<Arc<Chunk>> {
        let live = &self.live;
        let table = match self.frames.last_mut() {
            Some(building) => building.chunks.last_mut().expect("a build's table"),
            None => &mut self.chunks,
        };
        let (found, _) = table.get(words, count, |more| live.admit(more))?;
        self.owned();
        Ok(found)
    }

    #[cfg(test)]
    pub(crate) fn chunks(&self) -> &Chunks {
        &self.chunks
    }

    #[cfg(test)]
    pub(crate) fn holding(&self) -> f64 {
        self.live.now() as f64
    }

    #[cfg(test)]
    pub(crate) fn prune_chunks(&mut self) {
        self.chunks.prune();
        self.owned();
    }

    // The run holds its chunk tables until it ends.
    fn owned(&self) {
        let builds: usize = self
            .frames
            .iter()
            .flat_map(|building| &building.chunks)
            .map(Chunks::bytes)
            .sum();
        self.live
            .own
            .store(self.chunks.bytes() + builds, Ordering::Relaxed);
        self.audited();
    }

    pub(crate) fn uses(&self, id: u64) -> bool {
        self.used.contains(&id)
    }

    pub(crate) fn ledger(&self) -> &Arc<Ledger> {
        &self.ledger
    }

    /// Whether the run may use the kept entry `id`: once it is charged what
    /// building it cost, unless it used it before. A run that cannot pay
    /// builds it again instead, failing as that build would, and so does one
    /// whose entry's build used another that is gone.
    pub(crate) fn found(&mut self, id: u64, cost: &Arc<Cost>) -> Done<bool> {
        let seen = self
            .frames
            .last()
            .is_none_or(|building| building.seen.contains(&id));
        if self.used.contains(&id) {
            if !seen {
                self.interrupt();
                self.resumed(id, cost.clone());
            }
            return Ok(true);
        }
        let level = self.live.now() as i64;
        let mut replay = Replay {
            peak: level,
            ..Replay::default()
        };
        let whole = replay.of(&self.ledger, &self.used, id, cost, level);
        if !whole || self.spent + replay.steps > self.limit || replay.peak as f64 > self.live.limit
        {
            return Ok(false);
        }
        self.interrupt();
        self.step(replay.steps)?;
        self.live.raise(replay.peak as usize);
        self.holding.add(replay.added as usize)?;
        self.ledger.pin(&replay.new);
        self.used.extend(replay.new);
        if !seen {
            self.resumed(id, cost.clone());
        }
        Ok(true)
    }

    /// Begins building an entry, within the build of any entry under way.
    pub(crate) fn open(&mut self) -> Frame {
        self.interrupt();
        let now = self.live.now();
        self.frames.push(Building {
            held: now as i64,
            holding: self.holding.bytes() as i64,
            steps: self.spent,
            open: true,
            parts: Vec::new(),
            seen: FxHashSet::default(),
            chunks: vec![Chunks::default()],
        });
        self.live.mark.store(now, Ordering::Relaxed);
        Frame {
            depth: self.frames.len() - 1,
        }
    }

    // Ends the part of the innermost build under way, before another entry's.
    fn interrupt(&mut self) {
        let now = self.live.now() as i64;
        let mark = self.live.mark.load(Ordering::Relaxed) as i64;
        let holding = self.holding.bytes() as i64;
        let spent = self.spent;
        if let Some(building) = self.frames.last_mut()
            && building.open
        {
            let base = building.held + holding - building.holding;
            pushed(
                &mut building.parts,
                Part::Own {
                    steps: spent - building.steps,
                    peak: mark - base,
                    end: now - base,
                },
            );
            building.open = false;
        }
    }

    // The innermost build used entry `id`, and goes on.
    fn resumed(&mut self, id: u64, cost: Arc<Cost>) {
        let now = self.live.now();
        if let Some(building) = self.frames.last_mut() {
            building.parts.push(Part::Uses(id, cost));
            building.seen.insert(id);
            building.steps = self.spent;
            building.open = true;
            self.live.mark.store(now, Ordering::Relaxed);
        }
    }

    // A build that failed but whose run went on is part of the one around it.
    fn abandon(&mut self, depth: usize) {
        while self.frames.len() > depth + 1 {
            self.interrupt();
            let inner = self.frames.pop().expect("deeper");
            let outer = self.frames.last_mut().expect("outer");
            let offset = inner.held - outer.held - (inner.holding - outer.holding);
            for part in inner.parts {
                let part = match part {
                    Part::Own { steps, peak, end } => Part::Own {
                        steps,
                        peak: peak + offset,
                        end: end + offset,
                    },
                    uses => uses,
                };
                pushed(&mut outer.parts, part);
            }
            outer.seen.extend(inner.seen);
            outer.chunks.extend(inner.chunks);
            outer.steps = self.spent;
            outer.open = true;
            self.live.mark.store(self.live.now(), Ordering::Relaxed);
        }
    }

    /// Ends the build `frame` began, the run holding `bytes` for the entry
    /// besides what its tickets count, and what that build cost.
    pub(crate) fn close(&mut self, frame: Frame, bytes: usize) -> Done<(u64, Arc<Cost>)> {
        self.abandon(frame.depth);
        let building = self.frames.last_mut().expect("a build under way");
        let chunks: usize = building.chunks.iter().map(Chunks::named).sum();
        building.chunks.clear();
        self.owned();
        self.interrupt();
        let mut building = self.frames.pop().expect("a build under way");
        let added = bytes + chunks + USED_BYTES;
        if let Err(fail) = self.holding.add(added) {
            if let Some(outer) = self.frames.last_mut() {
                outer.steps = self.spent;
                outer.open = true;
                self.live.mark.store(self.live.now(), Ordering::Relaxed);
            }
            return Err(fail);
        }
        let end = match building.parts.last() {
            Some(Part::Own { end, .. }) => *end,
            _ => 0,
        } + added as i64;
        pushed(
            &mut building.parts,
            Part::Own {
                steps: 0.0,
                peak: end,
                end,
            },
        );
        let cost = Arc::new(Cost {
            parts: building.parts.into_boxed_slice(),
            held: end,
        });
        let id = next_entry();
        self.used.insert(id);
        self.resumed(id, cost.clone());
        Ok((id, cost))
    }

    /// Ends the run's use of the cache: what it used may go.
    pub fn unpin(&mut self) {
        self.ledger.unpin(self.used.drain());
    }

    pub fn held(&self) -> f64 {
        self.live.held.load(Ordering::Relaxed) as f64
    }

    pub fn ticket(&self) -> Ticket {
        Ticket {
            live: self.live.clone(),
            bytes: 0,
        }
    }

    pub fn take(&mut self, bytes: usize) -> Done<Ticket> {
        let mut ticket = self.ticket();
        ticket.resize(bytes)?;
        Ok(ticket)
    }

    #[inline]
    #[cfg_attr(feature = "measure", track_caller)]
    pub fn step(&mut self, count: f64) -> Done<()> {
        #[cfg(feature = "measure")]
        audit::stepped(count);
        let spent = self.spent + count;
        if spent > self.limit || spent >= self.clock_at {
            return self.check_budget(count);
        }
        self.spent = spent;
        Ok(())
    }

    // Out of line, so the steps that pass both checks cost no call. Steps
    // the budget left cannot pay are refused before their work, unspent.
    #[inline(never)]
    fn check_budget(&mut self, count: f64) -> Done<()> {
        if self.spent + count > self.limit {
            return Err(budget_error(&self.operator, self.limit, Budget::Steps));
        }
        self.spent += count;
        self.clock_at = self.spent + STEPS_PER_CLOCK;
        self.check_clock()
    }

    fn check_clock(&mut self) -> Done<()> {
        if self.ms() > self.time_limit_ms {
            return Err(budget_error(
                &self.operator,
                self.time_limit_ms,
                Budget::Time,
            ));
        }
        Ok(())
    }

    /// A unit of work that steps paid for in advance, so the clock is still read once per fixed amount of work.
    #[inline]
    #[cfg_attr(feature = "measure", track_caller)]
    pub fn tick(&mut self) -> Done<()> {
        self.ticks -= 1;
        if self.ticks == 0 {
            return self.ticked();
        }
        Ok(())
    }

    #[inline(never)]
    #[cfg_attr(feature = "measure", track_caller)]
    fn ticked(&mut self) -> Done<()> {
        #[cfg(feature = "measure")]
        audit::stepped(0.0);
        self.ticks = TICKS_PER_CLOCK;
        if self.time_limit_ms == f64::INFINITY {
            return Ok(());
        }
        self.check_clock()
    }

    #[inline]
    #[cfg_attr(feature = "measure", track_caller)]
    pub fn steps(&mut self, count: usize) -> Done<()> {
        self.step(count as f64)
    }

    #[inline]
    #[cfg_attr(feature = "measure", track_caller)]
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

impl Drop for Work {
    fn drop(&mut self) {
        self.unpin();
        #[cfg(feature = "measure")]
        self.unaudited();
    }
}

impl Work {
    #[cfg(feature = "measure")]
    fn unaudited(&self) {
        let mine = Arc::as_ptr(&self.live).cast_mut();
        let _ = audit::LIVE.compare_exchange(
            mine,
            std::ptr::null_mut(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::{Meter, Work};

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
        assert_eq!(work.held(), 150.0);
        drop(second);
        first.resize(120).expect("resize");
        assert_eq!(work.held(), 150.0);
        first.resize(200).expect("resize");
        assert_eq!(work.held(), 200.0);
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
    fn refuses_before_it_counts_past_the_limit() {
        let mut work = work(100.0);
        let _kept = work.take(60).expect("take");
        assert!(work.take(41).is_err());
        assert_eq!(work.held(), 60.0);
    }

    #[test]
    fn counts_both_blocks_while_a_list_grows() {
        let mut list: Vec<u64> = Vec::with_capacity(4);
        list.extend([1, 2, 3, 4]);
        let mut grown = work(f64::INFINITY);
        let mut ticket = grown.take(32).expect("take");
        ticket.room(&mut list, 1).expect("room");
        assert_eq!((list.capacity(), ticket.bytes()), (8, 64));
        assert_eq!(grown.held(), 96.0);
        let mut list: Vec<u64> = Vec::with_capacity(4);
        list.extend([1, 2, 3, 4]);
        let mut tight = work(95.0);
        let mut ticket = tight.take(32).expect("take");
        assert!(ticket.room(&mut list, 1).is_err());
        assert_eq!(
            (list.capacity(), ticket.bytes(), tight.held()),
            (4, 32, 32.0)
        );
    }

    #[test]
    fn refuses_steps_past_the_budget_unspent() {
        let mut work = Work::new(
            "test",
            &Meter {
                budget: 10.0,
                time_limit_ms: f64::INFINITY,
                memory_limit: f64::INFINITY,
                asked: Instant::now(),
            },
        );
        work.steps(7).expect("steps");
        assert!(work.steps(4).is_err());
        assert_eq!(work.stats().steps, 7.0);
        work.steps(3).expect("steps");
    }

    #[test]
    fn reads_the_clock_once_per_fixed_number_of_ticks() {
        let mut work = Work::new(
            "test",
            &Meter {
                budget: f64::INFINITY,
                time_limit_ms: 0.0,
                memory_limit: f64::INFINITY,
                asked: Instant::now() - std::time::Duration::from_millis(1),
            },
        );
        for _ in 1..super::TICKS_PER_CLOCK {
            work.tick().expect("tick");
        }
        assert!(work.tick().is_err());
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
    fn stops_its_clock_while_paused() {
        let mut work = work(f64::INFINITY);
        work.pause();
        std::thread::sleep(std::time::Duration::from_millis(30));
        assert!(work.ms() < 30.0);
        work.resume();
        assert!(work.ms() < 30.0);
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
        assert_eq!(second.held(), 5.0);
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
