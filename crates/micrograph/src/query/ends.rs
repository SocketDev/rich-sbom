use std::sync::Arc;

use crate::util::bytes::arc_bytes;
use crate::util::hybrid::{self, HybridSet};
use crate::work::{Done, Ticket, Work};

/// Positions in an end list: every one, or some.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ends {
    Every,
    Some(Positions),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Positions {
    set: Arc<Body>,
    len: u32,
}

#[derive(Debug)]
struct Body {
    set: HybridSet,
    _ticket: Ticket,
}

impl PartialEq for Body {
    fn eq(&self, other: &Body) -> bool {
        self.set == other.set
    }
}

impl Eq for Body {}

const WORD: usize = 64;

/// The words a list of `len` positions takes as bits, which steps count.
pub fn words_for(len: usize) -> usize {
    len.div_ceil(WORD)
}

impl Positions {
    fn made(set: HybridSet, len: u32, work: &mut Work) -> Done<Option<Ends>> {
        Ok(match set.len() {
            0 => None,
            count if count == len => Some(Ends::Every),
            _ => Some(Ends::Some(Positions {
                set: Arc::new(Body {
                    set,
                    _ticket: work.take(arc_bytes::<Body>())?,
                }),
                len,
            })),
        })
    }

    /// Positions below `len`; none is `None`, all is `Every`.
    pub fn of(
        positions: impl IntoIterator<Item = u32>,
        len: u32,
        work: &mut Work,
    ) -> Done<Option<Ends>> {
        let set = HybridSet::below(positions, len, work)?;
        Positions::made(set, len, work)
    }
}

impl Ends {
    pub fn count(&self, len: u32) -> u32 {
        match self {
            Ends::Every => len,
            Ends::Some(positions) => positions.set.set.len(),
        }
    }

    pub fn words(&self) -> usize {
        match self {
            Ends::Every => 0,
            Ends::Some(positions) => words_for(positions.len as usize),
        }
    }

    /// Whether both are the same ends without reading them.
    pub fn shares(&self, other: &Ends) -> bool {
        match (self, other) {
            (Ends::Every, Ends::Every) => true,
            (Ends::Some(x), Ends::Some(y)) => Arc::ptr_eq(&x.set, &y.set),
            _ => false,
        }
    }

    pub fn contains(&self, at: u32) -> bool {
        match self {
            Ends::Every => true,
            Ends::Some(positions) => positions.set.set.contains(at),
        }
    }

    pub fn union(&self, other: &Ends, work: &mut Work) -> Done<Ends> {
        Ok(match (self, other) {
            (Ends::Every, _) | (_, Ends::Every) => Ends::Every,
            _ if self.shares(other) => self.clone(),
            (Ends::Some(x), Ends::Some(y)) => {
                let set = x.set.set.union(&y.set.set, work)?;
                Positions::made(set, x.len, work)?.unwrap_or(Ends::Every)
            }
        })
    }

    pub fn intersect(&self, other: &Ends, work: &mut Work) -> Done<Option<Ends>> {
        match (self, other) {
            (Ends::Every, ends) | (ends, Ends::Every) => Ok(Some(ends.clone())),
            _ if self.shares(other) => Ok(Some(self.clone())),
            (Ends::Some(x), Ends::Some(y)) => {
                let set = x.set.set.intersect(&y.set.set, work)?;
                Positions::made(set, x.len, work)
            }
        }
    }

    pub fn except(&self, other: &Ends, work: &mut Work) -> Done<Option<Ends>> {
        match (self, other) {
            (_, Ends::Every) => Ok(None),
            _ if self.shares(other) => Ok(None),
            (Ends::Every, Ends::Some(y)) => {
                let set = y.set.set.complement(y.len, work)?;
                Positions::made(set, y.len, work)
            }
            (Ends::Some(x), Ends::Some(y)) => {
                let set = x.set.set.except(&y.set.set, work)?;
                Positions::made(set, x.len, work)
            }
        }
    }

    /// The positions of a list of `len`, ascending.
    pub fn each(&self, len: u32) -> Each<'_> {
        match self {
            Ends::Every => Each::Every(0..len),
            Ends::Some(positions) => Each::Some(positions.set.set.iter()),
        }
    }
}

pub enum Each<'a> {
    Every(std::ops::Range<u32>),
    Some(hybrid::Iter<'a>),
}

impl Iterator for Each<'_> {
    type Item = u32;

    fn next(&mut self) -> Option<u32> {
        match self {
            Each::Every(range) => range.next(),
            Each::Some(positions) => positions.next(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::{Ends, Positions};
    use crate::work::{Work, unmetered};

    fn listed(ends: &Option<Ends>, len: u32) -> Vec<u32> {
        ends.as_ref()
            .map_or_else(Vec::new, |ends| ends.each(len).collect())
    }

    fn of(positions: impl IntoIterator<Item = u32>, len: u32, work: &mut Work) -> Option<Ends> {
        Positions::of(positions, len, work).expect("positions")
    }

    #[test]
    fn agrees_with_sets_of_positions() {
        let work = &mut unmetered();
        let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
        let mut next = |bound: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % bound
        };
        for _ in 0..3000 {
            let len = 1 + next(200) as u32;
            let (dx, dy) = (1 + next(4), 1 + next(4));
            let x: Vec<u32> = (0..len).filter(|_| next(dx) != 0).collect();
            let y: Vec<u32> = (0..len).filter(|_| next(dy) != 0).collect();
            let as_set = |v: &[u32]| v.iter().copied().collect::<BTreeSet<u32>>();
            let (sx, sy) = (as_set(&x), as_set(&y));
            let want = |s: BTreeSet<u32>| s.into_iter().collect::<Vec<u32>>();
            let (Some(ex), Some(ey)) = (of(x.clone(), len, work), of(y, len, work)) else {
                continue;
            };
            let union = ex.union(&ey, work).expect("union");
            assert_eq!(listed(&Some(union.clone()), len), want(&sx | &sy));
            let both = ex.intersect(&ey, work).expect("intersect");
            assert_eq!(listed(&both, len), want(&sx & &sy));
            let only = ex.except(&ey, work).expect("except");
            assert_eq!(listed(&only, len), want(&sx - &sy));
            for ends in [union, ex.clone()] {
                assert_eq!(ends == Ends::Every, ends.count(len) == len);
            }
            assert!(ex.union(&ex.clone(), work).expect("union").shares(&ex));
            assert_eq!(ex.intersect(&ex.clone(), work).ok(), Some(Some(ex.clone())));
            assert_eq!(ex.except(&ex.clone(), work).ok(), Some(None));
            assert_eq!(ex.count(len) as usize, x.len());
            assert!(x.iter().all(|&at| ex.contains(at)));
        }
    }

    #[test]
    fn keeps_every_and_none_normal() {
        let work = &mut unmetered();
        assert_eq!(of([], 5, work), None);
        assert_eq!(of(0..5, 5, work), Some(Ends::Every));
        let some = of([1, 3], 5, work).expect("some");
        let rest = of([0, 2, 4], 5, work);
        assert_eq!(Ends::Every.except(&some, work).ok(), Some(rest));
        assert_eq!(some.except(&Ends::Every, work).ok(), Some(None));
        let first = of([0], 64, work).expect("first");
        let rest = of(1..64, 64, work);
        assert_eq!(Ends::Every.except(&first, work).ok(), Some(rest));
        assert_eq!(listed(&Some(Ends::Every), 3), vec![0, 1, 2]);
        assert_eq!(of([1, 7], 5, work), of([1], 5, work));
    }

    #[test]
    fn counts_the_chunks_of_ends_past_a_few() {
        let work = &mut unmetered();
        of([1, 3], 5000, work).expect("few");
        assert_eq!(work.chunks().bytes(), 0);
        let some = of((0..5000).step_by(2), 5000, work).expect("some");
        assert!(work.chunks().bytes() > 0);
        assert!(work.held() >= work.chunks().bytes() as f64);
        let held = work.held();
        let shared = some.clone();
        assert!(shared.shares(&some));
        assert_eq!(work.held(), held);
        drop((some, shared));
        work.prune_chunks();
        assert_eq!(work.chunks().bytes(), 0);
        of((0..5000).step_by(2), 5000, work).expect("again");
        assert_eq!(work.held(), held);
    }
}
