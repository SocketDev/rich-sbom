use std::collections::BinaryHeap;

use rustc_hash::FxHashMap as FxMap;

use super::{NONE, Relation, Starts, Step, Trees};
use crate::query::hits::Lists;
use crate::query::model::reverse_of;
use crate::query::subjects::charge_sort;
use crate::util::bytes::{HeapBytes, table_bytes};
use crate::work::{Done, Ticket, Work};

// Each lister restores `nearest` and `live` on drop, so one listing's groups reuse them.
pub(super) struct Shared {
    leading: Lists,
    // Per state, the fewest states of a path from it to a target, or `NONE`: 1 at a target.
    nearest: Vec<u32>,
    depth: Vec<u32>,
    // Per component, how many of its states have a path to a target.
    live: Vec<u32>,
    _held: Ticket,
}

impl Shared {
    pub(super) fn new(relation: &Relation, work: &mut Work) -> Done<Shared> {
        let states = relation.nodes.len();
        let count = relation.below.count();
        let edges = relation.edges.targets.len();
        work.steps(2 * (states + edges) + count)?;
        let mut held = work.take((2 * states + count) * size_of::<u32>())?;
        Ok(Shared {
            leading: reverse_of(states, &relation.edges, &mut held, work)?,
            nearest: vec![NONE; states],
            depth: vec![NONE; states],
            live: vec![0; count],
            _held: held,
        })
    }
}

// Lengths are found only up to the bound a listing can reach, and an entry's tree only once a
// listed path enters it.
pub(super) struct Lister<'a> {
    relation: &'a Relation,
    shared: &'a mut Shared,
    pub(super) cap: usize,
    reached: Vec<i32>,
    entries: FxMap<i32, Entry>,
    values: Vec<u32>,
    stale: usize,
    pending: BinaryHeap<(u32, i32)>,
    found: Vec<i32>,
    // Targets and exits reached by the entries being searched, as `TARGET` or the state entered.
    ways: Vec<(i32, u32)>,
    settling: Vec<(i32, u32, bool)>,
    roots: FxMap<i32, u32>,
    trees: Trees,
    spans: Vec<(u32, u32)>,
    lengths: Vec<u32>,
    held: Ticket,
}

// `want` is the bound asked of an entry before its lengths up to it are found.
#[derive(Clone, Copy, Default)]
struct Entry {
    bound: u32,
    want: u32,
    complete: bool,
    start: u32,
    len: u32,
}

impl Drop for Lister<'_> {
    fn drop(&mut self) {
        for &state in &self.reached {
            self.shared.nearest[state as usize] = NONE;
            self.shared.live[self.relation.component(state)] = 0;
        }
    }
}

impl<'a> Lister<'a> {
    // Only a list's first `cap` sizes are listed, so its bound grows until they are found; all
    // lists grow together so each round settles once.
    pub(super) fn new(
        relation: &'a Relation,
        shared: &'a mut Shared,
        is_target: impl Fn(i32) -> bool,
        cap: usize,
        lists: &[&[(i32, i32)]],
        work: &mut Work,
    ) -> Done<Lister<'a>> {
        let mut lister = Lister {
            relation,
            shared,
            cap,
            reached: Vec::new(),
            entries: FxMap::default(),
            values: Vec::new(),
            stale: 0,
            pending: BinaryHeap::new(),
            found: Vec::new(),
            ways: Vec::new(),
            settling: Vec::new(),
            roots: FxMap::default(),
            trees: Trees::default(),
            spans: Vec::new(),
            lengths: Vec::new(),
            held: work.ticket(),
        };
        lister.nearest(is_target, work)?;
        lister.counted()?;
        lister.reach(lists, work)?;
        lister.pending = BinaryHeap::new();
        lister.found = Vec::new();
        lister.ways = Vec::new();
        lister.settling = Vec::new();
        lister.counted()?;
        Ok(lister)
    }

    fn nearest(&mut self, is_target: impl Fn(i32) -> bool, work: &mut Work) -> Done<()> {
        let relation = self.relation;
        let shared = &mut *self.shared;
        work.steps(relation.nodes.len())?;
        for (state, &node) in relation.nodes.iter().enumerate() {
            if is_target(node) {
                shared.nearest[state] = 1;
                self.held.room(&mut self.reached, 1)?;
                self.reached.push(state as i32);
            }
        }
        let mut head = 0;
        while let Some(&state) = self.reached.get(head) {
            head += 1;
            shared.live[relation.component(state)] += 1;
            let length = shared.nearest[state as usize] + 1;
            let from = shared.leading.of(state);
            work.steps(from.len() + 1)?;
            for &from in from {
                if shared.nearest[from as usize] == NONE {
                    shared.nearest[from as usize] = length;
                    self.held.room(&mut self.reached, 1)?;
                    self.reached.push(from);
                }
            }
        }
        Ok(())
    }

    fn counted(&mut self) -> Done<()> {
        let bytes = self.reached.heap_bytes()
            + table_bytes::<(i32, Entry)>(self.entries.capacity())
            + self.values.heap_bytes()
            + self.pending.capacity() * size_of::<(u32, i32)>()
            + self.found.heap_bytes()
            + self.ways.heap_bytes()
            + self.settling.heap_bytes()
            + table_bytes::<(i32, u32)>(self.roots.capacity())
            + self.trees.bytes()
            + self.spans.heap_bytes()
            + self.lengths.heap_bytes();
        self.held.resize(bytes)
    }

    fn states(&self) -> usize {
        self.relation.nodes.len()
    }

    fn state(&self, place: u32) -> i32 {
        match (place as usize).checked_sub(self.states()) {
            Some(at) => self.trees.order[at],
            None => place as i32,
        }
    }

    pub(super) fn node(&self, place: u32) -> i32 {
        self.relation.nodes[self.state(place) as usize]
    }

    fn entry_lengths(&self, entry: i32) -> &[u32] {
        self.entries
            .get(&entry)
            .map_or(&[], |found| span(&self.values, (found.start, found.len)))
    }

    fn tree_lengths(&self, at: usize) -> &[u32] {
        span(&self.lengths, self.spans[at])
    }

    fn fits(&self, depth: u32, state: i32, bound: u32) -> bool {
        fits(&self.shared.nearest, depth, state, bound)
    }

    fn reach(&mut self, lists: &[&[(i32, i32)]], work: &mut Work) -> Done<()> {
        let longest = self.states() as u32;
        let more = u32::try_from(self.cap.saturating_sub(1)).unwrap_or(u32::MAX);
        let mut open = Vec::with_capacity(lists.len());
        for &list in lists {
            work.steps(list.len())?;
            let nearest = |&(_, root): &(i32, i32)| self.shared.nearest[root as usize];
            if let Some(least) = list
                .iter()
                .map(nearest)
                .min()
                .filter(|&least| least != NONE)
            {
                open.push((list, least, least.saturating_add(more).min(longest)));
            }
        }
        while !open.is_empty() {
            for &(list, _, bound) in &open {
                work.steps(list.len())?;
                for &(_, root) in list {
                    if self.fits(0, root, bound) {
                        self.ask(root, bound)?;
                    }
                }
            }
            self.settle(work)?;
            let mut kept = 0;
            for at in 0..open.len() {
                let (list, least, bound) = open[at];
                work.steps(list.len())?;
                let sizes: usize = list
                    .iter()
                    .map(|&(_, root)| {
                        let lengths = self.entry_lengths(root);
                        lengths.partition_point(|&length| length <= bound)
                    })
                    .sum();
                let complete = list.iter().all(|&(_, root)| {
                    self.shared.nearest[root as usize] == NONE
                        || self.entries.get(&root).is_some_and(|root| root.complete)
                });
                // No condensed path has more states than the relation.
                if sizes < self.cap && !complete && bound < longest {
                    let slack = (bound - least).saturating_mul(2).saturating_add(1);
                    open[kept] = (list, least, least.saturating_add(slack).min(longest));
                    kept += 1;
                }
            }
            open.truncate(kept);
        }
        Ok(())
    }

    fn ask(&mut self, entry: i32, bound: u32) -> Done<()> {
        if !self.entries.contains_key(&entry) {
            self.held.room(&mut self.entries, 1)?;
        }
        let asked = self.entries.entry(entry).or_default();
        if asked.complete || bound <= asked.bound || bound <= asked.want {
            return Ok(());
        }
        let fresh = asked.want <= asked.bound;
        asked.want = bound;
        if fresh {
            let component = self.relation.component(entry) as u32;
            self.held.room(&mut self.pending, 1)?;
            self.pending.push((component, entry));
        }
        Ok(())
    }

    // Components pop upstream first, so every bound asked of an entry is in before its search;
    // lengths then follow downstream first.
    fn settle(&mut self, work: &mut Work) -> Done<()> {
        self.ways.clear();
        self.settling.clear();
        while let Some((_, entry)) = self.pending.pop() {
            let complete = self.search(entry, work)?;
            let Ok(end) = u32::try_from(self.ways.len()) else {
                return crate::work::error("More ways than an index can name");
            };
            self.held.room(&mut self.settling, 1)?;
            self.settling.push((entry, end, complete));
            self.counted()?;
        }
        let mut values = Vec::new();
        let mut scratch = work.ticket();
        for at in (0..self.settling.len()).rev() {
            let (entry, end, mut complete) = self.settling[at];
            let start = at
                .checked_sub(1)
                .map_or(0, |before| self.settling[before].1);
            let bound = self.entries[&entry].want;
            values.clear();
            work.steps((end - start) as usize)?;
            for &(to, depth) in &self.ways[start as usize..end as usize] {
                if to == TARGET {
                    values.push(depth + 1);
                    continue;
                }
                let exit = &self.entries[&to];
                complete &= exit.complete;
                for &length in span(&self.values, (exit.start, exit.len)) {
                    work.one()?;
                    let length = depth + 1 + length;
                    if length > bound {
                        complete = false;
                        break;
                    }
                    values.push(length);
                }
            }
            scratch.resize(values.heap_bytes())?;
            complete |= ranked(&mut values, self.cap, work)?;
            self.held.room(&mut self.values, values.len())?;
            let start = stored(&mut self.values, &values)?;
            let found = self.entries.get_mut(&entry).expect("a settled entry");
            self.stale += found.len as usize;
            *found = Entry {
                bound,
                want: bound,
                complete,
                start,
                len: values.len() as u32,
            };
            self.counted()?;
        }
        if 2 * self.stale > self.values.len() {
            self.compact(work)?;
        }
        Ok(())
    }

    fn search(&mut self, entry: i32, work: &mut Work) -> Done<bool> {
        let relation = self.relation;
        let bound = self.entries[&entry].want;
        let component = relation.component(entry);
        let mut complete = true;
        self.found.clear();
        self.shared.depth[entry as usize] = 0;
        self.held.room(&mut self.found, 1)?;
        self.found.push(entry);
        let mut head = 0;
        while let Some(&state) = self.found.get(head) {
            head += 1;
            let depth = self.shared.depth[state as usize];
            if self.shared.nearest[state as usize] == 1 {
                self.held.room(&mut self.ways, 1)?;
                self.ways.push((TARGET, depth));
            }
            let out = relation.edges.of(state);
            work.steps(out.len() + 1)?;
            for &to in out {
                if relation.component(to) == component {
                    if self.shared.depth[to as usize] == NONE && self.fits(depth + 1, to, bound) {
                        self.shared.depth[to as usize] = depth + 1;
                        self.held.room(&mut self.found, 1)?;
                        self.found.push(to);
                    }
                } else if self.shared.nearest[to as usize] != NONE {
                    if self.fits(depth + 1, to, bound) {
                        self.ask(to, bound - depth - 1)?;
                        self.held.room(&mut self.ways, 1)?;
                        self.ways.push((to, depth));
                    } else {
                        complete = false;
                    }
                }
            }
        }
        for &state in &self.found {
            self.shared.depth[state as usize] = NONE;
        }
        Ok(complete && self.found.len() == self.shared.live[component] as usize)
    }

    fn compact(&mut self, work: &mut Work) -> Done<()> {
        work.steps(self.values.len())?;
        let live = self.values.len() - self.stale;
        let _values = work.take(live * size_of::<u32>())?;
        let mut values = Vec::with_capacity(live);
        for entry in self.entries.values_mut() {
            let (start, len) = (entry.start as usize, entry.len as usize);
            entry.start = values.len() as u32;
            values.extend_from_slice(&self.values[start..start + len]);
        }
        self.values = values;
        self.stale = 0;
        self.counted()
    }

    pub(super) fn starts(&self, roots: &[(i32, i32)], work: &mut Work) -> Done<Starts> {
        let relation = self.relation;
        let mut starts: Vec<Step> = roots
            .iter()
            .filter(|&&(_, root)| self.shared.nearest[root as usize] != NONE)
            .map(|&(walked, root)| Step {
                source: walked,
                node: relation.nodes[root as usize],
                edge: NONE,
                place: root as u32,
                count: 1,
            })
            .collect();
        charge_sort(starts.len(), work)?;
        starts.sort_unstable_by_key(|start| (start.source, start.node));
        let mut sizes: Vec<(u32, usize)> = starts
            .iter()
            .enumerate()
            .flat_map(|(at, start)| {
                self.entry_lengths(start.place as i32)
                    .iter()
                    .map(move |&size| (size, at))
            })
            .collect();
        charge_sort(sizes.len(), work)?;
        sizes.sort_unstable();
        Ok((starts, sizes))
    }

    fn tree(&mut self, entry: i32, work: &mut Work) -> Done<usize> {
        if let Some(&root) = self.roots.get(&entry) {
            return Ok(root as usize);
        }
        let relation = self.relation;
        let bound = self.entries[&entry].bound;
        let root = self.trees.size();
        let shared = &mut *self.shared;
        let nearest = &shared.nearest;
        let admits = |depth, state| fits(nearest, depth, state, bound);
        relation.tree(
            entry,
            admits,
            &mut shared.depth,
            &mut self.trees,
            &mut self.held,
            work,
        )?;
        if self.states() + self.trees.size() >= NONE as usize {
            return crate::work::error("More places than an index can name");
        }
        let more = self.trees.size() - self.spans.len();
        self.held.room(&mut self.spans, more)?;
        self.spans.resize(self.trees.size(), (0, 0));
        let mut values = Vec::new();
        let mut scratch = work.ticket();
        for at in (root..self.trees.size()).rev() {
            let state = self.trees.order[at];
            let left = bound - self.shared.depth[state as usize];
            values.clear();
            if self.shared.nearest[state as usize] == 1 {
                values.push(1);
            }
            for kid in self.trees.kids(at) {
                work.one()?;
                let lengths = self.tree_lengths(kid as usize);
                values.extend(lengths.iter().map(|&length| length + 1));
            }
            for (_, to) in exits(relation, &self.shared.nearest, state, work)? {
                for &length in self.entry_lengths(to) {
                    if length + 1 > left {
                        break;
                    }
                    values.push(length + 1);
                }
            }
            scratch.resize(values.heap_bytes())?;
            ranked(&mut values, self.cap, work)?;
            self.held.room(&mut self.lengths, values.len())?;
            let start = stored(&mut self.lengths, &values)?;
            self.spans[at] = (start, values.len() as u32);
        }
        for &state in &self.trees.order[root..] {
            self.shared.depth[state as usize] = NONE;
        }
        debug_assert_eq!(self.tree_lengths(root), self.entry_lengths(entry));
        self.held.room(&mut self.roots, 1)?;
        self.roots.insert(entry, root as u32);
        self.counted()?;
        Ok(root)
    }

    pub(super) fn steps(
        &mut self,
        source: i32,
        place: u32,
        left: u32,
        work: &mut Work,
    ) -> Done<Vec<Step>> {
        let states = self.states();
        let at = match (place as usize).checked_sub(states) {
            Some(at) => at,
            None => self.tree(place as i32, work)?,
        };
        let relation = self.relation;
        let mut found = Vec::new();
        let trees = &self.trees;
        for kid in trees.kids(at) {
            work.one()?;
            if self.tree_lengths(kid as usize).binary_search(&left).is_ok() {
                let edge = trees.edge[kid as usize];
                found.push(Step {
                    source: relation.read_across(edge as usize, source),
                    node: relation.nodes[trees.order[kid as usize] as usize],
                    edge,
                    place: (states + kid as usize) as u32,
                    count: 1,
                });
            }
        }
        for (edge, to) in exits(relation, &self.shared.nearest, trees.order[at], work)? {
            if self.entry_lengths(to).binary_search(&left).is_ok() {
                found.push(Step {
                    source: relation.read_across(edge, source),
                    node: relation.nodes[to as usize],
                    edge: edge as u32,
                    place: to as u32,
                    count: 1,
                });
            }
        }
        charge_sort(found.len(), work)?;
        found.sort_unstable_by_key(|step| (step.source, step.node, step.edge));
        found.dedup_by(|step, kept| {
            let parallel = (step.source, step.node) == (kept.source, kept.node);
            if parallel {
                kept.count = kept.count.saturating_add(step.count);
            }
            parallel
        });
        Ok(found)
    }
}

const TARGET: i32 = -1;

fn fits(nearest: &[u32], depth: u32, state: i32, bound: u32) -> bool {
    let nearest = nearest[state as usize];
    nearest != NONE && depth.saturating_add(nearest) <= bound
}

fn exits<'a>(
    relation: &'a Relation,
    nearest: &'a [u32],
    state: i32,
    work: &mut Work,
) -> Done<impl Iterator<Item = (usize, i32)> + 'a> {
    let first = relation.edges.start[state as usize] as usize;
    let component = relation.component(state);
    let out = relation.edges.of(state);
    work.steps(out.len())?;
    Ok(out
        .iter()
        .enumerate()
        .filter(move |&(_, &to)| {
            relation.component(to) != component && nearest[to as usize] != NONE
        })
        .map(move |(at, &to)| (first + at, to)))
}

fn ranked(values: &mut Vec<u32>, cap: usize, work: &mut Work) -> Done<bool> {
    charge_sort(values.len(), work)?;
    values.sort_unstable();
    values.dedup();
    let full = values.len() >= cap;
    values.truncate(cap);
    Ok(full)
}

fn stored(store: &mut Vec<u32>, values: &[u32]) -> Done<u32> {
    let start = store.len();
    if u32::try_from(start + values.len()).is_err() {
        return crate::work::error("More lengths than an index can name");
    }
    store.extend_from_slice(values);
    Ok(start as u32)
}

fn span(store: &[u32], (start, len): (u32, u32)) -> &[u32] {
    &store[start as usize..(start + len) as usize]
}
