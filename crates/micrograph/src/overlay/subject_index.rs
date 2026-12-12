use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};

use std::sync::Arc;

use crate::cache::{Cache, Lookup, Shared};
use crate::overlay::subject_graph::Graph;
use crate::spec::{Level, PathTrie, Spec, UnionPart, Walk};
use crate::util::bytes::arc_slice_bytes;
use crate::util::order::sort_cost;
use crate::util::packed::Packed;
use crate::work::{Counted, Done, Work, error};

pub type List = Packed;

/// Where a walk first lists each of its roots, by root.
pub type RootsAt = Arc<[(i32, u32)]>;

#[derive(Clone)]
struct Walked {
    list: List,
    roots: RootsAt,
}

impl Shared for Walked {
    fn shared(&self) -> bool {
        self.list.shared() || self.roots.shared()
    }
}

/// The lists of `GraphSubjectIndex` the engine reads: each distinct tree
/// listed once.
pub struct SubjectIndex {
    // A list below the top is kept by the prefix's last position, which alone
    // fixes it; a union by what it joins.
    lists: Cache<String, Cache<i32, List>>,
    walks: Cache<String, Cache<i32, Walked>>,
    unions: Cache<String, List>,
    marks: Vec<u32>,
    turn: u32,
}

impl SubjectIndex {
    pub fn new(size: usize) -> SubjectIndex {
        SubjectIndex {
            lists: Cache::default(),
            walks: Cache::default(),
            unions: Cache::default(),
            marks: vec![0; size],
            turn: 0,
        }
    }

    pub fn evict(&mut self, victims: &HashSet<u64>) {
        self.lists.evict_nested(victims, |memo| memo.evict(victims));
        self.walks.evict_nested(victims, |memo| memo.evict(victims));
        self.unions.evict(victims);
    }

    /// The positions one level below `prefix`, listed and charged on first use.
    pub fn list_below(
        &mut self,
        spec: &Spec,
        graph: &mut Graph,
        kind: &str,
        prefix: &[i32],
        work: &mut Work,
    ) -> Done<List> {
        Ok(self
            .list_and_roots_below(spec, graph, kind, prefix, work)?
            .0)
    }

    /// The list below `prefix`, and when a walk lists it, where it lists its
    /// roots.
    pub fn list_and_roots_below(
        &mut self,
        spec: &Spec,
        graph: &mut Graph,
        kind: &str,
        prefix: &[i32],
        work: &mut Work,
    ) -> Done<(List, Option<RootsAt>)> {
        let level = prefix.len();
        let Some(subject) = spec.subject(kind) else {
            return error(format!("No subject kind {kind}"));
        };
        let Some(at) = subject.levels.get(level) else {
            return error(format!("{kind} has no level {level}"));
        };
        if let Level::Block { kind } = at {
            work.steps(graph.block(*kind).len())?;
            // Copied on every read, so not worth packing.
            return Ok((List::plain(graph.block(*kind)), None));
        }
        let key = level
            .checked_sub(1)
            .and_then(|above| prefix.get(above))
            .copied()
            .unwrap_or(-1);
        if let Level::Walk { walk, .. } = at {
            let walk = spec.walk_named(walk)?;
            let walked = self.walk_of(graph, key, walk, work)?;
            return Ok((walked.list, Some(walked.roots)));
        }
        let memo_key = subject.keys.get(level).map_or("", String::as_str);
        let above = level
            .checked_sub(2)
            .and_then(|at| prefix.get(at))
            .copied()
            .unwrap_or(-1);
        if let Level::Union { parts, .. } = at {
            let list = self.union(spec, graph, parts, above, key, work)?;
            return Ok((list, None));
        }
        let frame = match self.lists.within(work, memo_key)?.find(work, &key)? {
            Lookup::Hit(found) => return Ok((found.clone(), None)),
            Lookup::Build(frame) => frame,
        };
        let list: List = match at {
            Level::Slot { slot, .. } => {
                let targets = graph.targets(key, *slot)?;
                work.steps(targets.len())?;
                targets.into()
            }
            Level::Reach {
                roots,
                step,
                collect,
                reached,
                kind,
            } => self.reach(graph, roots, *step, collect, *reached, *kind, key, work)?,
            Level::Block { .. } | Level::Walk { .. } | Level::Union { .. } => unreachable!(),
        };
        let bytes = list.bytes();
        self.lists
            .within(work, memo_key)?
            .keep(work, frame, key, list.clone(), bytes)?;
        Ok((list, None))
    }

    fn walk_of(
        &mut self,
        graph: &mut Graph,
        node: i32,
        walk: &Walk,
        work: &mut Work,
    ) -> Done<Walked> {
        let memo = self.walks.within(work, walk.name.as_str())?;
        let frame = match memo.find(work, &node)? {
            Lookup::Hit(found) => return Ok(found.clone()),
            Lookup::Build(frame) => frame,
        };
        let replaced = match walk.rewrite {
            Some(_) => Some(graph.rewrites(node, walk, work)?),
            None => None,
        };
        let roots = graph.targets(node, walk.roots)?.to_vec();
        let found = self.walk(graph, &roots, replaced.as_deref(), walk, work)?;
        let bytes = found.list.bytes() + arc_slice_bytes(&found.roots);
        self.walks.within(work, walk.name.as_str())?.keep(
            work,
            frame,
            node,
            found.clone(),
            bytes,
        )?;
        Ok(found)
    }

    // Parents that list the same nodes in every part share their union.
    fn union(
        &mut self,
        spec: &Spec,
        graph: &mut Graph,
        parts: &[UnionPart],
        above: i32,
        node: i32,
        work: &mut Work,
    ) -> Done<List> {
        let mut keys = vec![above.to_string()];
        for part in parts {
            match part {
                UnionPart::Each { each, walk } => {
                    let listed: Vec<String> = graph
                        .targets(node, *each)?
                        .iter()
                        .map(i32::to_string)
                        .collect();
                    keys.push(format!("{walk}:{}", listed.join(",")));
                }
                UnionPart::Level { walk, .. } => keys.push(walk.clone()),
            }
        }
        let key = keys.join("|");
        let frame = match self.unions.find(work, &key)? {
            Lookup::Hit(known) => return Ok(known.clone()),
            Lookup::Build(frame) => frame,
        };
        let mut lists = Vec::new();
        for part in parts {
            match part {
                UnionPart::Each { each, walk } => {
                    let walk = spec.walk_named(walk)?;
                    for each in graph.targets(node, *each)?.to_vec() {
                        lists.push(self.walk_of(graph, each, walk, work)?.list);
                    }
                }
                UnionPart::Level { walk, .. } => {
                    let walk = spec.walk_named(walk)?;
                    lists.push(self.walk_of(graph, above, walk, work)?.list);
                }
            }
        }
        let turn = self.next_turn();
        let mut union = Vec::new();
        for list in &lists {
            work.steps(list.len())?;
            for dependency in list.iter() {
                if self.mark(dependency, turn) {
                    union.push(dependency);
                }
            }
        }
        let union = List::from(union);
        let bytes = union.bytes();
        self.unions.keep(work, frame, key, union.clone(), bytes)?;
        Ok(union)
    }

    fn next_turn(&mut self) -> u32 {
        if self.turn == u32::MAX {
            self.marks.fill(0);
            self.turn = 0;
        }
        self.turn += 1;
        self.turn
    }

    // Out-of-range positions mark as the typed array would: never, so always new.
    fn mark(&mut self, node: i32, turn: u32) -> bool {
        match usize::try_from(node)
            .ok()
            .and_then(|at| self.marks.get_mut(at))
        {
            Some(mark) if *mark == turn => false,
            Some(mark) => {
                *mark = turn;
                true
            }
            None => true,
        }
    }

    fn walk(
        &mut self,
        graph: &Graph,
        roots: &[i32],
        replaced: Option<&HashMap<i32, i32>>,
        walk: &Walk,
        work: &mut Work,
    ) -> Done<Walked> {
        // `step` is a slot of the walk's node kind, so a node of another kind
        // has no steps; a position the document lacks is no node (QL §1).
        let steps = |node: i32| -> Done<&[i32]> {
            match graph.kind_of(node) {
                kind if kind == walk.node => graph.targets(node, walk.step),
                kind if kind >= 0 => Ok(&[]),
                _ => error(format!("The document has no node at {node}")),
            }
        };
        let replaced = replaced.filter(|map| !map.is_empty());
        let turn = self.next_turn();
        work.steps(roots.len())?;
        let mut held = work.ticket();
        let mut listed = Vec::new();
        let mut first_at = Vec::new();
        let mut seen_roots = Vec::new();
        let mut stack: Vec<std::slice::Iter<i32>> = Vec::new();
        for &root in roots {
            if self.mark(root, turn) {
                held.room(&mut first_at, 1)?;
                first_at.push((root, listed.len() as u32));
                held.room(&mut listed, 1)?;
                listed.push(root);
                let next = steps(root)?;
                work.steps(next.len())?;
                held.room(&mut stack, 1)?;
                stack.push(next.iter());
            } else {
                held.room(&mut seen_roots, 1)?;
                seen_roots.push(root);
            }
            while let Some(top) = stack.last_mut() {
                let Some(&child) = top.next() else {
                    stack.pop();
                    continue;
                };
                let child = replaced
                    .and_then(|map| map.get(&child))
                    .copied()
                    .unwrap_or(child);
                if self.mark(child, turn) {
                    held.room(&mut listed, 1)?;
                    listed.push(child);
                    let next = steps(child)?;
                    work.steps(next.len())?;
                    held.room(&mut stack, 1)?;
                    stack.push(next.iter());
                }
            }
        }
        held.room(&mut first_at, seen_roots.len())?;
        held.add(size_of_val(first_at.as_slice()) + size_of_val(listed.as_slice()))?;
        let roots = roots_at(&listed, first_at, seen_roots, work)?;
        Ok(Walked {
            list: listed.into(),
            roots,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn reach(
        &mut self,
        graph: &Graph,
        roots: &[PathTrie],
        step: usize,
        collect: &[PathTrie],
        reached: usize,
        kind: i32,
        from: i32,
        work: &mut Work,
    ) -> Done<List> {
        let turn = self.next_turn();
        let mut held = work.ticket();
        let mut found = HashSet::default();
        let mut pending = Vec::new();
        each_leaf(graph, from, roots, work, &mut |targets| {
            held.room(&mut pending, targets.len())?;
            for &node in targets {
                if self.mark(node, turn) {
                    pending.push(node);
                }
            }
            Ok(())
        })?;
        each_leaf(graph, from, collect, work, &mut |targets| {
            held.room(&mut found, targets.len())?;
            found.extend(targets.iter().copied());
            Ok(())
        })?;
        while let Some(node) = pending.pop() {
            let collected = graph.targets(node, reached)?;
            let next = graph.targets(node, step)?;
            work.steps(1 + collected.len() + next.len())?;
            held.room(&mut found, collected.len())?;
            for &target in collected {
                if graph.kind_of(target) == kind {
                    found.insert(target);
                }
            }
            held.room(&mut pending, next.len())?;
            for &next in next {
                if self.mark(next, turn) {
                    pending.push(next);
                }
            }
        }
        held.add(2 * found.len() * size_of::<i32>())?;
        let mut found: Vec<i32> = found.into_iter().collect();
        found.sort_unstable();
        Ok(found.into())
    }
}

impl SubjectIndex {
    #[allow(clippy::too_many_arguments)]
    pub fn reach_reads(
        &mut self,
        graph: &Graph,
        roots: &[PathTrie],
        step: usize,
        collect: &[PathTrie],
        reached: usize,
        from: &[i32],
        work: &mut Work,
        read: &mut dyn FnMut(i32, usize) -> Done<()>,
    ) -> Done<()> {
        let turn = self.next_turn();
        let mut pending = Counted::new(Vec::new(), work)?;
        for &from in from {
            pending.grow(work, |pending, held, work| {
                each_leaf_reading(graph, from, roots, work, read, &mut |targets| {
                    held.room(pending, targets.len())?;
                    pending.extend(
                        targets
                            .iter()
                            .copied()
                            .filter(|&node| self.mark(node, turn)),
                    );
                    Ok(())
                })
            })?;
            each_leaf_reading(graph, from, collect, work, read, &mut |_| Ok(()))?;
        }
        while let Some(node) = pending.update(work, |pending, _| Ok(pending.pop()))? {
            read(node, reached)?;
            read(node, step)?;
            let next = graph.targets(node, step)?;
            work.steps(1 + next.len())?;
            for &next in next {
                if self.mark(next, turn) {
                    pending.push(next)?;
                }
            }
        }
        Ok(())
    }
}

struct Frame<'a> {
    from: i32,
    tries: std::slice::Iter<'a, PathTrie>,
    targets: std::slice::Iter<'a, i32>,
    below: &'a [PathTrie],
}

impl<'a> Frame<'a> {
    fn at(from: i32, tries: &'a [PathTrie]) -> Frame<'a> {
        Frame {
            from,
            tries: tries.iter(),
            targets: [].iter(),
            below: &[],
        }
    }
}

fn each_leaf(
    graph: &Graph,
    from: i32,
    tries: &[PathTrie],
    work: &mut Work,
    visit: &mut dyn FnMut(&[i32]) -> Done<()>,
) -> Done<()> {
    each_leaf_reading(graph, from, tries, work, &mut |_, _| Ok(()), visit)
}

fn each_leaf_reading(
    graph: &Graph,
    from: i32,
    tries: &[PathTrie],
    work: &mut Work,
    read: &mut dyn FnMut(i32, usize) -> Done<()>,
    visit: &mut dyn FnMut(&[i32]) -> Done<()>,
) -> Done<()> {
    let mut path = vec![Frame::at(from, tries)];
    while let Some(at) = path.last_mut() {
        if let Some(&target) = at.targets.next() {
            let below = at.below;
            path.push(Frame::at(target, below));
            continue;
        }
        let Some(trie) = at.tries.next() else {
            path.pop();
            continue;
        };
        read(at.from, trie.slot)?;
        let targets = graph.targets(at.from, trie.slot)?;
        work.steps(1 + targets.len())?;
        if trie.leaf {
            visit(targets)?;
        }
        if !trie.below.is_empty() {
            at.targets = targets.iter();
            at.below = &trie.below;
        }
    }
    Ok(())
}

fn roots_at(
    listed: &[i32],
    mut first_at: Vec<(i32, u32)>,
    mut seen_roots: Vec<i32>,
    work: &mut Work,
) -> Done<RootsAt> {
    work.step(sort_cost(first_at.len()))?;
    first_at.sort_unstable();
    if !seen_roots.is_empty() {
        work.step(sort_cost(seen_roots.len()))?;
        seen_roots.sort_unstable();
        seen_roots.dedup();
        seen_roots.retain(|root| {
            first_at
                .binary_search_by_key(root, |&(listed, _)| listed)
                .is_err()
        });
        let (mut left, mut read) = (seen_roots.len(), 0);
        for (at, &node) in listed.iter().enumerate() {
            if left == 0 {
                break;
            }
            read += 1;
            if seen_roots.binary_search(&node).is_ok() {
                first_at.push((node, at as u32));
                left -= 1;
            }
        }
        work.steps(read)?;
        work.step(sort_cost(first_at.len()))?;
        first_at.sort_unstable();
    }
    Ok(first_at.into())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::graph::records::Records;
    use crate::testing::{ROUTES, Random};
    use crate::work::{Budget, Fail, Meter, unmetered as work};

    fn recursively(graph: &Graph, from: i32, tries: &[PathTrie], visited: &mut Vec<Vec<i32>>) {
        for trie in tries {
            let targets = graph.targets(from, trie.slot).expect("targets");
            if trie.leaf {
                visited.push(targets.to_vec());
            }
            for &target in targets {
                recursively(graph, target, &trie.below, visited);
            }
        }
    }

    const SLOTS: [(&str, &[(&str, &str)]); 3] = [
        ("stop", &[("next", "stop")]),
        ("detour", &[("skip", "stop"), ("take", "stop")]),
        ("route", &[("starts", "stop"), ("detours", "detour")]),
    ];

    fn random_tries(spec: &Spec, random: &mut Random, kind: &str, depth: u64) -> Vec<PathTrie> {
        let (_, slots) = SLOTS.iter().find(|(name, _)| *name == kind).expect("kind");
        let of = spec
            .kind(spec.kind_named(kind).expect("kind") as i32)
            .expect("kind");
        (0..random.below(3))
            .map(|_| {
                let (role, target) = slots[random.below(slots.len() as u64) as usize];
                PathTrie {
                    slot: of.role(role).expect("role"),
                    leaf: random.below(2) == 0,
                    below: if depth == 0 {
                        Vec::new()
                    } else {
                        random_tries(spec, random, target, depth - 1)
                    },
                }
            })
            .collect()
    }

    fn pick(random: &mut Random, first: u64, count: u64, most: u64) -> String {
        (0..random.below(most + 1))
            .map(|_| (first + random.below(count)).to_string())
            .collect::<Vec<_>>()
            .join(",")
    }

    #[test]
    fn visits_leaves_in_path_order() {
        let mut random = Random(0x5eed_f1ea_7c0d_e123);
        let spec = Spec::compile(ROUTES).expect("spec");
        for _ in 0..60 {
            let (stops, detours) = (1 + random.below(5), 1 + random.below(3));
            let stop_records: Vec<String> = (0..stops)
                .map(|_| format!(r#"{{ "n": [{}] }}"#, pick(&mut random, 0, stops, 3)))
                .collect();
            let detour_records: Vec<String> = (0..detours)
                .map(|_| {
                    let (skip, take) = (random.below(stops), random.below(stops));
                    format!(r#"{{ "s": {skip}, "t": {take} }}"#)
                })
                .collect();
            let starts = pick(&mut random, 0, stops, 3);
            let detoured = pick(&mut random, 0, detours, 2);
            let document = format!(
                r#"{{ "spec": "routes", "version": 1, "s": [{}], "d": [{}], "r": [{{ "s": [{starts}], "d": [{detoured}] }}] }}"#,
                stop_records.join(","),
                detour_records.join(",")
            );
            let records = Arc::new(Records::parse(&spec, document.as_bytes()).expect("records"));
            let graph = Graph::new(&spec, records);
            let route = (stops + detours) as i32;
            let tries = random_tries(&spec, &mut random, "route", 4);
            let mut expected = Vec::new();
            recursively(&graph, route, &tries, &mut expected);
            let mut visited = Vec::new();
            each_leaf(&graph, route, &tries, &mut work(), &mut |targets| {
                visited.push(targets.to_vec());
                Ok(())
            })
            .expect("leaves");
            assert_eq!(visited, expected);
        }
    }

    #[test]
    fn reads_a_path_of_any_depth() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let document =
            br#"{ "spec": "routes", "version": 1, "s": [{ "n": [0] }], "r": [{ "s": [0] }] }"#;
        let records = Arc::new(Records::parse(&spec, document).expect("records"));
        let graph = Graph::new(&spec, records);
        let mut trie = PathTrie {
            slot: 0,
            leaf: true,
            below: Vec::new(),
        };
        for _ in 0..100_000 {
            trie = PathTrie {
                slot: 0,
                leaf: false,
                below: vec![trie],
            };
        }
        let mut visited = Vec::new();
        each_leaf(&graph, 0, &[trie], &mut work(), &mut |targets| {
            visited.push(targets.to_vec());
            Ok(())
        })
        .expect("leaves");
        assert_eq!(visited, [[0]]);
    }

    #[test]
    fn stops_a_branching_path_at_its_budget() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let document = br#"{ "spec": "routes", "version": 1, "s": [{ "n": [0, 1] }, { "n": [0, 1] }], "r": [{ "s": [0] }] }"#;
        let records = Arc::new(Records::parse(&spec, document).expect("records"));
        let graph = Graph::new(&spec, records);
        let mut trie = PathTrie {
            slot: 0,
            leaf: true,
            below: Vec::new(),
        };
        for _ in 0..20 {
            trie = PathTrie {
                slot: 0,
                leaf: false,
                below: vec![trie],
            };
        }
        let meter = Meter {
            budget: 1e6,
            time_limit_ms: f64::INFINITY,
            memory_limit: f64::INFINITY,
            asked: std::time::Instant::now(),
        };
        let mut work = Work::new("test", &meter);
        let read = each_leaf(&graph, 0, &[trie], &mut work, &mut |_| Ok(()));
        assert!(matches!(
            read,
            Err(Fail::Budget {
                budget: Budget::Steps,
                ..
            })
        ));
    }
}
