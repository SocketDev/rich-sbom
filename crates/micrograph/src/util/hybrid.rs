use std::hash::BuildHasher;
use std::sync::{Arc, Weak};

use foldhash::fast::RandomState;
use hashbrown::HashTable;

use crate::util::bytes::{HeapBytes, arc_bytes, grown_table, table_bytes};
use crate::work::{Done, Ticket, Work};

const WORDS: usize = 16;
const CHUNK: u32 = (WORDS * 64) as u32;
const FEW: usize = 8;

pub(crate) type Words = [u64; WORDS];

pub struct Chunk {
    words: Words,
    count: u32,
}

/// A chunk no set holds keeps its room until the table prunes it, so the
/// table counts every chunk it names.
pub struct Chunks {
    table: HashTable<Weak<Chunk>>,
    // A seed per table keeps a document from choosing colliding chunks.
    seed: RandomState,
}

impl Default for Chunks {
    fn default() -> Self {
        Chunks {
            table: HashTable::new(),
            seed: RandomState::default(),
        }
    }
}

impl Chunks {
    pub fn bytes(&self) -> usize {
        self.table.len() * arc_bytes::<Chunk>() + self.slot_bytes()
    }

    fn slot_bytes(&self) -> usize {
        self.table.allocation_size()
    }

    /// The bytes of the chunks some set still holds.
    pub fn named(&self) -> usize {
        let live = self.table.iter().filter(|known| known.strong_count() > 0);
        live.count() * arc_bytes::<Chunk>()
    }

    /// The most `get` adds to `bytes`: a chunk, and a grown table beside the
    /// one it copies, of at most twice the buckets a sweep's tombstones keep.
    fn most_one_more(&self) -> usize {
        let (len, capacity) = (self.table.len(), self.table.capacity());
        let grown = match len == capacity {
            true => grown_table(len, capacity, len.max(1))
                .map_or(0, table_bytes::<Weak<Chunk>>)
                .max(2 * self.slot_bytes()),
            false => 0,
        };
        arc_bytes::<Chunk>() + grown
    }

    // Room live chunks still use was grown, and paid for, by earlier runs.
    pub fn prune(&mut self) {
        self.table.retain(|known| known.strong_count() > 0);
        if self.table.is_empty() {
            self.table.shrink_to(0, rehash(&self.seed));
        }
    }

    /// The chunk of `words`, made if new once `admit` takes the most it adds.
    pub(crate) fn get(
        &mut self,
        words: &Words,
        count: u32,
        admit: impl FnOnce(usize) -> Done<()>,
    ) -> Done<(Arc<Chunk>, bool)> {
        let hash = self.seed.hash_one(words);
        let mut found = None;
        self.table.find(hash, |known| {
            found = known.upgrade().filter(|known| known.words == *words);
            found.is_some()
        });
        if let Some(found) = found {
            return Ok((found, false));
        }
        admit(self.most_one_more())?;
        if self.table.len() == self.table.capacity() {
            let before = self.table.len();
            self.table.retain(|known| known.strong_count() > 0);
            // Grows unless the sweep freed a quarter, so a full table is not swept on every insert.
            let room = match 4 * (before - self.table.len()) < before {
                true => before.max(1),
                false => 1,
            };
            self.table.reserve(room, rehash(&self.seed));
        }
        let chunk = Arc::new(Chunk {
            words: *words,
            count,
        });
        let reserved = |_: &Weak<Chunk>| unreachable!("reserved above");
        self.table
            .insert_unique(hash, Arc::downgrade(&chunk), reserved);
        Ok((chunk, true))
    }
}

fn rehash(seed: &RandomState) -> impl Fn(&Weak<Chunk>) -> u64 + '_ {
    |known| {
        known
            .upgrade()
            .map_or(0, |known| seed.hash_one(known.words))
    }
}

fn intern(
    words: &Words,
    count: u32,
    kept: Option<&mut Chunks>,
    work: &mut Work,
) -> Done<Arc<Chunk>> {
    match kept {
        Some(chunks) => {
            let slots = chunks.slot_bytes();
            let (chunk, new) = chunks.get(words, count, |_| Ok(()))?;
            let made = if new { arc_bytes::<Chunk>() } else { 0 };
            work.keep(made + chunks.slot_bytes().saturating_sub(slots));
            Ok(chunk)
        }
        None => work.chunk(words, count),
    }
}

// The chunks of ascending `positions`.
fn grouped(positions: &[u32]) -> impl Iterator<Item = (u32, Words)> + '_ {
    positions
        .chunk_by(|x, y| x / CHUNK == y / CHUNK)
        .map(|group| {
            let mut words = [0; WORDS];
            for &position in group {
                set_bit(&mut words, position);
            }
            (group[0] / CHUNK, words)
        })
}

fn count_of(words: &Words) -> u32 {
    words.iter().map(|word| word.count_ones()).sum()
}

fn set_bit(words: &mut Words, position: u32) {
    let within = position % CHUNK;
    words[within as usize / 64] |= 1 << (within % 64);
}

fn has_bit(words: &Words, position: u32) -> bool {
    let within = position % CHUNK;
    words[within as usize / 64] & (1 << (within % 64)) != 0
}

#[derive(Clone)]
struct Slot {
    at: u32,
    chunk: Arc<Chunk>,
}

struct Chunked {
    count: u32,
    slots: Box<[Slot]>,
    _ticket: Ticket,
}

/// Distinct positions: up to eight sorted in place, more as the 1024-position
/// chunks that hold any, each chunk shared by the sets that hold it and made
/// once per table.
#[derive(Clone)]
pub struct HybridSet(Repr);

#[derive(Clone)]
enum Repr {
    Few { len: u8, items: [u32; FEW] },
    Chunked(Arc<Chunked>),
}

impl PartialEq for HybridSet {
    fn eq(&self, other: &HybridSet) -> bool {
        match (&self.0, &other.0) {
            (Repr::Few { .. }, Repr::Few { .. }) => self.few() == other.few(),
            (Repr::Chunked(x), Repr::Chunked(y)) => {
                Arc::ptr_eq(x, y)
                    || (x.count == y.count
                        && x.slots.len() == y.slots.len()
                        && x.slots.iter().zip(&y.slots).all(|(x, y)| {
                            x.at == y.at
                                && (Arc::ptr_eq(&x.chunk, &y.chunk)
                                    || x.chunk.words == y.chunk.words)
                        }))
            }
            _ => false,
        }
    }
}

impl Eq for HybridSet {}

impl std::fmt::Debug for HybridSet {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.debug_set().entries(self.iter()).finish()
    }
}

// Its chunks are shared, so their table counts them.
impl crate::cache::Shared for HybridSet {
    fn shared(&self) -> bool {
        match &self.0 {
            Repr::Few { .. } => false,
            Repr::Chunked(chunked) => crate::cache::Shared::shared(chunked),
        }
    }
}

impl HeapBytes for HybridSet {
    fn heap_bytes(&self) -> usize {
        match &self.0 {
            Repr::Few { .. } => 0,
            Repr::Chunked(chunked) => {
                arc_bytes::<Chunked>() + chunked.slots.len() * size_of::<Slot>()
            }
        }
    }
}

enum View<'a> {
    Shared(&'a Arc<Chunk>),
    Owned(Words),
}

impl View<'_> {
    fn words(&self) -> &Words {
        match self {
            View::Shared(chunk) => &chunk.words,
            View::Owned(words) => words,
        }
    }

    fn made(self) -> Made {
        match self {
            View::Shared(chunk) => Made::Kept(chunk.clone()),
            View::Owned(words) => Made::New(words, count_of(&words)),
        }
    }
}

enum Made {
    Kept(Arc<Chunk>),
    New(Words, u32),
}

impl Made {
    fn words(&self) -> &Words {
        match self {
            Made::Kept(chunk) => &chunk.words,
            Made::New(words, _) => words,
        }
    }

    fn count(&self) -> u32 {
        match self {
            Made::Kept(chunk) => chunk.count,
            Made::New(_, count) => *count,
        }
    }
}

#[derive(Clone, Copy)]
enum Op {
    Union,
    Intersect,
    Except,
}

impl HybridSet {
    fn few(&self) -> &[u32] {
        match &self.0 {
            Repr::Few { len, items } => &items[..*len as usize],
            Repr::Chunked(_) => &[],
        }
    }

    /// The set of `positions` below `below`, in any order, repeated or not.
    pub fn below(
        positions: impl IntoIterator<Item = u32>,
        below: u32,
        work: &mut Work,
    ) -> Done<HybridSet> {
        HybridSet::below_in(positions, below, None, work)
    }

    /// The set of `positions` below `below` for a cache: its chunks go in the
    /// engine's table `chunks`, and it charges the run nothing while alive, so
    /// the cache counts its bytes.
    pub fn built(
        positions: impl IntoIterator<Item = u32>,
        below: u32,
        chunks: &mut Chunks,
        work: &mut Work,
    ) -> Done<HybridSet> {
        HybridSet::below_in(positions, below, Some(chunks), work)
    }

    fn below_in(
        positions: impl IntoIterator<Item = u32>,
        below: u32,
        kept: Option<&mut Chunks>,
        work: &mut Work,
    ) -> Done<HybridSet> {
        let mut positions = positions.into_iter().filter(|&at| at < below);
        let mut first = [0; FEW];
        let mut len = 0;
        let past = loop {
            match positions.next() {
                Some(at) if len < FEW => {
                    first[len] = at;
                    len += 1;
                }
                past => break past,
            }
        };
        let Some(past) = past else {
            let first = &mut first[..len];
            first.sort_unstable();
            let distinct = first.chunk_by(|x, y| x == y).map(|same| same[0]);
            return Ok(HybridSet::few_of(distinct));
        };
        let words = below.div_ceil(64) as usize;
        let _marking = work.take(words * size_of::<u64>())?;
        let mut bits = vec![0u64; words];
        for position in first.into_iter().chain([past]).chain(positions) {
            bits[position as usize / 64] |= 1 << (position % 64);
        }
        let parts = bits.chunks(WORDS).enumerate().filter_map(|(at, part)| {
            let mut words = [0; WORDS];
            words[..part.len()].copy_from_slice(part);
            let count = count_of(&words);
            (count > 0).then_some((at as u32, Made::New(words, count)))
        });
        let count = parts.clone().count();
        let _making = work.take(count * size_of::<(u32, Made)>())?;
        let mut made = Vec::with_capacity(count);
        made.extend(parts);
        HybridSet::made(made, kept, work)
    }

    // The first `FEW` of `positions`, which ascend.
    fn few_of(positions: impl IntoIterator<Item = u32>) -> HybridSet {
        let mut items = [0; FEW];
        let len = items
            .iter_mut()
            .zip(positions)
            .map(|(item, at)| *item = at)
            .count();
        HybridSet(Repr::Few {
            len: len as u8,
            items,
        })
    }

    fn made(
        made: Vec<(u32, Made)>,
        mut kept: Option<&mut Chunks>,
        work: &mut Work,
    ) -> Done<HybridSet> {
        let count: u32 = made.iter().map(|(_, made)| made.count()).sum();
        if count as usize <= FEW {
            let positions = made
                .iter()
                .flat_map(|(at, made)| each_in(made.words(), *at));
            return Ok(HybridSet::few_of(positions));
        }
        let mut ticket = work.take(arc_bytes::<Chunked>() + made.len() * size_of::<Slot>())?;
        let building = match kept {
            Some(_) => std::mem::replace(&mut ticket, work.ticket()),
            None => work.ticket(),
        };
        let mut slots = Vec::with_capacity(made.len());
        for (at, made) in made {
            let chunk = match made {
                Made::Kept(chunk) => chunk,
                Made::New(words, count) => intern(&words, count, kept.as_deref_mut(), work)?,
            };
            slots.push(Slot { at, chunk });
        }
        let set = HybridSet(Repr::Chunked(Arc::new(Chunked {
            count,
            slots: slots.into_boxed_slice(),
            _ticket: ticket,
        })));
        drop(building);
        Ok(set)
    }

    /// The chunks the set holds, shared or not.
    pub fn chunks(&self) -> usize {
        match &self.0 {
            Repr::Few { .. } => 0,
            Repr::Chunked(chunked) => chunked.slots.len(),
        }
    }

    pub fn len(&self) -> u32 {
        match &self.0 {
            Repr::Few { len, .. } => u32::from(*len),
            Repr::Chunked(chunked) => chunked.count,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn contains(&self, position: u32) -> bool {
        match &self.0 {
            Repr::Few { .. } => self.few().contains(&position),
            Repr::Chunked(chunked) => chunked
                .slots
                .binary_search_by_key(&(position / CHUNK), |slot| slot.at)
                .is_ok_and(|found| has_bit(&chunked.slots[found].chunk.words, position)),
        }
    }

    pub fn iter(&self) -> Iter<'_> {
        Iter(match &self.0 {
            Repr::Few { .. } => Each::Few(self.few().iter()),
            Repr::Chunked(chunked) => Each::Chunked {
                slots: chunked.slots.iter(),
                words: &[],
                base: 0,
                bits: 0,
            },
        })
    }

    fn views(&self) -> Vec<(u32, View<'_>)> {
        match &self.0 {
            Repr::Few { .. } => grouped(self.few())
                .map(|(at, words)| (at, View::Owned(words)))
                .collect(),
            Repr::Chunked(chunked) => chunked
                .slots
                .iter()
                .map(|slot| (slot.at, View::Shared(&slot.chunk)))
                .collect(),
        }
    }

    fn combine(&self, other: &HybridSet, op: Op, work: &mut Work) -> Done<HybridSet> {
        match (&self.0, &other.0, op) {
            (Repr::Few { .. }, _, Op::Intersect) => {
                return Ok(HybridSet::few_of(
                    self.iter().filter(|&at| other.contains(at)),
                ));
            }
            (_, Repr::Few { .. }, Op::Intersect) => {
                return Ok(HybridSet::few_of(
                    other.iter().filter(|&at| self.contains(at)),
                ));
            }
            (Repr::Few { .. }, _, Op::Except) => {
                return Ok(HybridSet::few_of(
                    self.iter().filter(|&at| !other.contains(at)),
                ));
            }
            _ => {}
        }
        if let (Repr::Few { .. }, Repr::Few { .. }) = (&self.0, &other.0) {
            let mut found = Vec::with_capacity(2 * FEW);
            found.extend_from_slice(self.few());
            found.extend_from_slice(other.few());
            found.sort_unstable();
            found.dedup();
            if found.len() <= FEW {
                return Ok(HybridSet::few_of(found));
            }
            let made = grouped(&found)
                .map(|(at, words)| (at, Made::New(words, count_of(&words))))
                .collect();
            return HybridSet::made(made, None, work);
        }
        let (xs, ys) = (self.views(), other.views());
        let _reading = work.take((xs.capacity() + ys.capacity()) * size_of::<(u32, View)>())?;
        let most = match op {
            Op::Union => xs.len() + ys.len(),
            Op::Intersect => xs.len().min(ys.len()),
            Op::Except => xs.len(),
        };
        let _making = work.take(most * size_of::<(u32, Made)>())?;
        let mut made: Vec<(u32, Made)> = Vec::with_capacity(most);
        let (mut xs, mut ys) = (xs.into_iter().peekable(), ys.into_iter().peekable());
        loop {
            let (x, y) = match (xs.peek(), ys.peek()) {
                (None, None) => break,
                (Some((x, _)), Some((y, _))) if x == y => (xs.next(), ys.next()),
                (Some((x, _)), Some((y, _))) if x < y => (xs.next(), None),
                (Some(_), Some(_)) | (None, Some(_)) => (None, ys.next()),
                (Some(_), None) => (xs.next(), None),
            };
            match (x, y, op) {
                (Some((at, x)), Some((_, y)), op) => made.extend(both(x, y, op).map(|x| (at, x))),
                (Some((at, x)), None, Op::Union | Op::Except)
                | (None, Some((at, x)), Op::Union) => made.push((at, x.made())),
                _ => {}
            }
        }
        HybridSet::made(made, None, work)
    }

    pub fn union(&self, other: &HybridSet, work: &mut Work) -> Done<HybridSet> {
        self.combine(other, Op::Union, work)
    }

    pub fn intersect(&self, other: &HybridSet, work: &mut Work) -> Done<HybridSet> {
        self.combine(other, Op::Intersect, work)
    }

    pub fn except(&self, other: &HybridSet, work: &mut Work) -> Done<HybridSet> {
        self.combine(other, Op::Except, work)
    }

    pub fn complement(&self, below: u32, work: &mut Work) -> Done<HybridSet> {
        let views = self.views();
        let _reading = work.take(views.capacity() * size_of::<(u32, View)>())?;
        let mut views = views.into_iter().peekable();
        let chunks = below.div_ceil(CHUNK);
        let _making = work.take(chunks as usize * size_of::<(u32, Made)>())?;
        let mut made = Vec::with_capacity(chunks as usize);
        for at in 0..chunks {
            let left = below - at * CHUNK;
            let mut words: Words =
                std::array::from_fn(|index| match left.saturating_sub(index as u32 * 64) {
                    0 => 0,
                    some @ 1..64 => (1 << some) - 1,
                    _ => u64::MAX,
                });
            if let Some((_, view)) = views.next_if(|(known, _)| *known == at) {
                for (word, held) in words.iter_mut().zip(view.words()) {
                    *word &= !held;
                }
            }
            match count_of(&words) {
                0 => {}
                count => made.push((at, Made::New(words, count))),
            }
        }
        HybridSet::made(made, None, work)
    }
}

// What `op` makes of two chunks at one place, kept from an input where it equals one.
fn both(x: View, y: View, op: Op) -> Option<Made> {
    if let (View::Shared(x), View::Shared(y)) = (&x, &y)
        && Arc::ptr_eq(x, y)
    {
        return match op {
            Op::Union | Op::Intersect => Some(Made::Kept((*x).clone())),
            Op::Except => None,
        };
    }
    let words: Words = std::array::from_fn(|index| {
        let (x, y) = (x.words()[index], y.words()[index]);
        match op {
            Op::Union => x | y,
            Op::Intersect => x & y,
            Op::Except => x & !y,
        }
    });
    for view in [x, y] {
        if let View::Shared(chunk) = view
            && chunk.words == words
        {
            return Some(Made::Kept(chunk.clone()));
        }
    }
    match count_of(&words) {
        0 => None,
        count => Some(Made::New(words, count)),
    }
}

fn each_in(words: &Words, at: u32) -> impl Iterator<Item = u32> + '_ {
    words.iter().enumerate().flat_map(move |(index, &word)| {
        let base = at * CHUNK + index as u32 * 64;
        let mut left = word;
        std::iter::from_fn(move || {
            (left != 0).then(|| {
                let bit = left.trailing_zeros();
                left &= left - 1;
                base + bit
            })
        })
    })
}

pub struct Iter<'a>(Each<'a>);

enum Each<'a> {
    Few(std::slice::Iter<'a, u32>),
    Chunked {
        slots: std::slice::Iter<'a, Slot>,
        words: &'a [u64],
        // The position of the first bit of `bits`.
        base: u32,
        bits: u64,
    },
}

impl Iterator for Iter<'_> {
    type Item = u32;

    fn next(&mut self) -> Option<u32> {
        match &mut self.0 {
            Each::Few(items) => items.next().copied(),
            Each::Chunked {
                slots,
                words,
                base,
                bits,
            } => loop {
                if *bits != 0 {
                    let bit = bits.trailing_zeros();
                    *bits &= *bits - 1;
                    return Some(*base + bit);
                }
                match words.split_first() {
                    Some((&word, rest)) => {
                        *words = rest;
                        *bits = word;
                        *base = base.wrapping_add(64);
                    }
                    None => {
                        let slot = slots.next()?;
                        *words = &slot.chunk.words;
                        *base = (slot.at * CHUNK).wrapping_sub(64);
                    }
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Arc;

    use super::{CHUNK, Chunks, HybridSet, Repr};
    use crate::util::bytes::HeapBytes;
    use crate::work::{Work, unmetered};

    fn listed(set: &HybridSet) -> Vec<u32> {
        set.iter().collect()
    }

    fn of(positions: &[u32], work: &mut Work) -> HybridSet {
        let below = positions.iter().max().map_or(0, |&most| most + 1);
        HybridSet::below(positions.iter().copied(), below, work).expect("set")
    }

    #[test]
    fn agrees_with_sets_of_positions() {
        let work = &mut unmetered();
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = |bound: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % bound
        };
        for _ in 0..2000 {
            let below = 1 + next(5000) as u32;
            let mut picked = || -> Vec<u32> {
                let size = [0, 1, 8, 9, 30, 400, u64::from(below)][next(7) as usize];
                let span = match next(3) {
                    0 => below.min(2 * CHUNK),
                    _ => below,
                };
                (0..size).map(|_| next(u64::from(span)) as u32).collect()
            };
            let (x, y) = (picked(), picked());
            let as_set = |list: &[u32]| list.iter().copied().collect::<BTreeSet<u32>>();
            let (sx, sy) = (as_set(&x), as_set(&y));
            let want = |set: BTreeSet<u32>| set.into_iter().collect::<Vec<u32>>();
            let (hx, hy) = (of(&x, work), of(&y, work));
            assert_eq!(listed(&hx), want(sx.clone()));
            assert_eq!(hx.len() as usize, sx.len());
            let union = hx.union(&hy, work).expect("union");
            assert_eq!(listed(&union), want(&sx | &sy));
            assert_eq!(union.len() as usize, (&sx | &sy).len());
            assert_eq!(union, of(&want(&sx | &sy), work));
            let both = hx.intersect(&hy, work).expect("intersect");
            assert_eq!(listed(&both), want(&sx & &sy));
            assert_eq!(both.len() as usize, (&sx & &sy).len());
            let only = hx.except(&hy, work).expect("except");
            assert_eq!(listed(&only), want(&sx - &sy));
            let rest = hx.complement(below, work).expect("complement");
            let all = as_set(&(0..below).collect::<Vec<u32>>());
            assert_eq!(listed(&rest), want(&all - &sx));
            assert_eq!(rest.len() + hx.len(), below);
            assert!((0..below).all(|at| hx.contains(at) == sx.contains(&at)));
            assert!(hx.except(&hx, work).expect("except").is_empty());
            assert_eq!(hx.union(&hx, work).expect("union"), hx);
        }
    }

    #[test]
    fn holds_few_in_place_and_more_in_chunks() {
        let work = &mut unmetered();
        let few = of(&[9, 3, 3000, 3], work);
        assert!(matches!(few.0, Repr::Few { len: 3, .. }));
        assert_eq!(few.heap_bytes(), 0);
        let many = of(&(0..9).collect::<Vec<u32>>(), work);
        assert!(matches!(many.0, Repr::Chunked(_)));
        let back = many.except(&of(&[0], work), work).expect("except");
        assert!(matches!(back.0, Repr::Few { len: 8, .. }));
    }

    #[test]
    fn makes_each_distinct_chunk_once_and_shares_it() {
        let work = &mut unmetered();
        let first: Vec<u32> = (0..CHUNK).chain(5 * CHUNK..5 * CHUNK + 20).collect();
        let second: Vec<u32> = (3 * CHUNK..4 * CHUNK).collect();
        let (x, y) = (of(&first, work), of(&second, work));
        let union = x.union(&y, work).expect("union");
        let (Repr::Chunked(cx), Repr::Chunked(cy), Repr::Chunked(cu)) = (&x.0, &y.0, &union.0)
        else {
            panic!("chunked");
        };
        assert!(Arc::ptr_eq(&cx.slots[0].chunk, &cy.slots[0].chunk));
        let read = || cx.slots.iter().chain(cy.slots.iter());
        assert!(
            cu.slots
                .iter()
                .all(|slot| read().any(|known| Arc::ptr_eq(&known.chunk, &slot.chunk)))
        );
        assert_eq!(work.chunks().table.len(), 2);
    }

    #[test]
    fn keeps_the_room_of_a_table_while_any_chunk_lives() {
        let work = &mut unmetered();
        let mut chunks = Chunks::default();
        let mut built = |from: u32| {
            let positions = (from * CHUNK..from * CHUNK + 20).collect::<Vec<u32>>();
            HybridSet::built(positions, 40 * CHUNK, &mut chunks, work).expect("built")
        };
        let sets: Vec<HybridSet> = (0..30).map(&mut built).collect();
        let kept = built(30);
        drop(sets);
        let room = chunks.slot_bytes();
        chunks.prune();
        assert_eq!(chunks.table.len(), 1);
        assert_eq!(chunks.slot_bytes(), room);
        drop(kept);
        chunks.prune();
        assert_eq!(chunks.slot_bytes(), 0);
    }

    #[test]
    fn charges_chunks_while_the_run_names_them() {
        let work = &mut unmetered();
        let set = of(&(0..2 * CHUNK).step_by(3).collect::<Vec<u32>>(), work);
        assert!(work.held() >= work.chunks().bytes() as f64);
        let named = work.chunks().bytes();
        drop(set);
        assert_eq!(work.chunks().bytes(), named);
        for step in 4..40 {
            of(&(0..4 * CHUNK).step_by(step).collect::<Vec<u32>>(), work);
        }
        assert!(work.chunks().table.len() < 36 * 4);
    }
}
