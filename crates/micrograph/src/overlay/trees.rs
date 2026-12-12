use std::sync::Arc;

use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};

use crate::overlay::error::{Budget, Read, Refusal};
use crate::overlay::forms::last_at_most;
use crate::overlay::subject_graph::Graph;
use crate::spec::{Level, PathTrie, Spec, Subject, UnionPart, Walk};
use crate::work::{Meter, Work, error};

type List = Arc<[i32]>;

/// Counts the dependencies read to list distinct trees: each group's walk,
/// each member's dependencies in its workspace, each producer's packages.
pub struct TreeMeter {
    pub used: f64,
    pub limit: f64,
}

impl TreeMeter {
    pub fn new(limit: f64) -> TreeMeter {
        TreeMeter { used: 0.0, limit }
    }

    pub fn charge(&mut self, reads: f64) -> Read<()> {
        self.used += reads;
        if self.used > self.limit {
            return Err(Refusal::Budget {
                budget: Budget::Tree,
                limit: self.limit,
            });
        }
        Ok(())
    }
}

// Counts past this cannot be told apart, so they compare as infinite.
fn sum(x: f64, y: f64) -> f64 {
    let total = x + y;
    if total > 9_007_199_254_740_991.0 {
        f64::INFINITY
    } else {
        total
    }
}

struct Marks {
    size: usize,
    bits: Vec<u64>,
    marked: Vec<i32>,
}

impl Marks {
    fn new(size: usize) -> Marks {
        Marks {
            size,
            bits: vec![0; size.div_ceil(64)],
            marked: Vec::new(),
        }
    }

    // Out-of-range positions mark as the typed array would: never, so always new.
    fn mark(&mut self, node: i32) -> bool {
        let Some(at) = usize::try_from(node).ok().filter(|&at| at < self.size) else {
            return true;
        };
        let (word, bit) = (at / 64, 1u64 << (at % 64));
        if self.bits[word] & bit != 0 {
            return false;
        }
        self.bits[word] |= bit;
        self.marked.push(node);
        true
    }

    fn clear(&mut self) {
        for node in self.marked.drain(..) {
            let at = node as usize;
            self.bits[at / 64] &= !(1u64 << (at % 64));
        }
    }
}

/// `GraphSubjectIndex`: lists each distinct tree once and counts subjects
/// from the lists, so a group many members share is walked once whatever its
/// subjects number.
pub struct Trees {
    spec: Arc<Spec>,
    pub graph: Graph,
    pub meter: TreeMeter,
    blocks: HashMap<i32, List>,
    lists: HashMap<(Arc<str>, i32), List>,
    union_lists: HashMap<(Arc<str>, i32, i32), List>,
    walks: HashMap<(Arc<str>, i32), List>,
    unions: HashMap<String, List>,
    sums: HashMap<(Arc<str>, usize, i32), Arc<[f64]>>,
    indices: HashMap<usize, HashMap<i32, u32>>,
    marks: Marks,
    work: Work,
}

impl Trees {
    pub fn new(spec: Arc<Spec>, graph: Graph, meter: TreeMeter) -> Trees {
        let size = graph.size();
        Trees {
            spec,
            graph,
            meter,
            blocks: HashMap::default(),
            lists: HashMap::default(),
            union_lists: HashMap::default(),
            walks: HashMap::default(),
            unions: HashMap::default(),
            sums: HashMap::default(),
            indices: HashMap::default(),
            marks: Marks::new(size),
            work: Work::new(
                "overlays",
                &Meter {
                    budget: f64::INFINITY,
                    time_limit_ms: f64::INFINITY,
                    memory_limit: f64::INFINITY,
                    asked: std::time::Instant::now(),
                },
            ),
        }
    }

    fn subject(&self, kind: &str) -> Read<&Subject> {
        match self.spec.subject(kind) {
            Some(subject) => Ok(subject),
            None => Ok(error(format!("No subject kind {kind}"))?),
        }
    }

    pub fn spec(&self) -> &Arc<Spec> {
        &self.spec
    }

    pub fn depth(&self, kind: &str) -> Read<usize> {
        Ok(self.subject(kind)?.levels.len())
    }

    /// Drops the rewrites walks read, which a later walk reads again, and
    /// the room the last listing marked nodes in.
    pub fn settle(&mut self) {
        self.marks.clear();
        self.marks.marked = Vec::new();
        self.graph.forget_rewrites();
    }

    /// How many subjects `scope` covers, or none when no subject path starts with it.
    pub fn count(&mut self, kind: &str, scope: &[i32]) -> Read<Option<f64>> {
        if scope.len() > self.depth(kind)? {
            return Ok(None);
        }
        for level in 0..scope.len() {
            let list = self.list(kind, level, scope)?;
            if self.index_of(&list, scope[level]).is_none() {
                return Ok(None);
            }
        }
        Ok(Some(self.total(kind, scope.len(), scope)?))
    }

    /// Visits each subject's path in order.
    pub fn for_each(&mut self, kind: &str, visit: &mut dyn FnMut(&[i32]) -> Read<()>) -> Read<f64> {
        let depth = self.depth(kind)?;
        let mut path = Vec::with_capacity(depth);
        let mut count = 0.0;
        if depth == 0 {
            return Ok(count);
        }
        let mut stack: Vec<(List, usize)> = vec![(self.list(kind, 0, &path)?, 0)];
        while let Some((list, next)) = stack.last_mut() {
            let Some(&node) = list.get(*next) else {
                stack.pop();
                path.pop();
                continue;
            };
            *next += 1;
            let level = stack.len() - 1;
            path.truncate(level);
            path.push(node);
            if level + 1 == depth {
                count += 1.0;
                visit(&path)?;
            } else {
                let below = self.list(kind, level + 1, &path)?;
                stack.push((below, 0));
            }
        }
        Ok(count)
    }

    /// The position, among the subjects under a counted `scope`, of the first
    /// subject under `path`, which starts with `scope`; none for no subject.
    pub fn offset(&mut self, kind: &str, scope: &[i32], path: &[i32]) -> Read<Option<f64>> {
        let depth = self.depth(kind)?;
        let mut offset = 0.0;
        for level in scope.len()..path.len() {
            let list = self.listed(kind, level, path)?;
            let Some(at) = self.index_of(&list, path[level]) else {
                return Ok(None);
            };
            offset += if level + 1 == depth {
                at as f64
            } else {
                self.summed(kind, level, path)?[at]
            };
        }
        Ok(Some(offset))
    }

    /// The path of the subject at `position` under a counted `scope`.
    pub fn path_at(&mut self, kind: &str, scope: &[i32], position: f64) -> Read<Vec<i32>> {
        let depth = self.depth(kind)?;
        let mut path = scope.to_vec();
        let mut left = position;
        for level in scope.len()..depth {
            let list = self.listed(kind, level, &path)?;
            let mut at = Some(left as usize);
            if level + 1 < depth {
                let sums = self.summed(kind, level, &path)?;
                at = last_at_most(&sums, left);
                left -= at.map_or(0.0, |at| sums[at]);
            }
            let Some(&node) = at.and_then(|at| list.get(at)) else {
                let scope: Vec<String> = scope.iter().map(i32::to_string).collect();
                return Ok(error(format!(
                    "No {kind} at {position} under [{}]",
                    scope.join(",")
                ))?);
            };
            path.push(node);
        }
        Ok(path)
    }

    /// The nodes the level after a counted `prefix` lists under it.
    pub fn children(&mut self, kind: &str, prefix: &[i32]) -> Read<Arc<[i32]>> {
        self.listed(kind, prefix.len(), prefix)
    }

    /// Where each of a counted `path`'s positions falls among its siblings.
    pub fn ranks(&mut self, kind: &str, path: &[i32]) -> Read<Vec<Option<usize>>> {
        let mut ranks = Vec::with_capacity(path.len());
        for (level, node) in path.iter().enumerate() {
            let list = self.listed(kind, level, path)?;
            ranks.push(self.index_of(&list, *node));
        }
        Ok(ranks)
    }

    fn total(&mut self, kind: &str, level: usize, prefix: &[i32]) -> Read<f64> {
        let depth = self.depth(kind)?;
        if level == depth {
            return Ok(1.0);
        }
        if level + 1 == depth {
            return Ok(self.list(kind, level, prefix)?.len() as f64);
        }
        let sums = self.sums_of(kind, level, prefix)?;
        Ok(sums.last().copied().unwrap_or(0.0))
    }

    // Under a prefix, the subjects before each child; keyed by the prefix's
    // last position, which alone fixes them.
    fn sums_of(&mut self, kind: &str, level: usize, prefix: &[i32]) -> Read<Arc<[f64]>> {
        let key = (Arc::<str>::from(kind), level, Self::above(prefix, level, 1));
        if let Some(known) = self.sums.get(&key) {
            return Ok(known.clone());
        }
        let list = self.list(kind, level, prefix)?;
        let mut sums = Vec::with_capacity(list.len() + 1);
        sums.push(0.0);
        let mut below = prefix[..level].to_vec();
        below.push(0);
        for &node in list.iter() {
            below[level] = node;
            let total = self.total(kind, level + 1, &below)?;
            sums.push(sum(*sums.last().unwrap_or(&0.0), total));
        }
        let sums: Arc<[f64]> = sums.into();
        self.sums.insert(key, sums.clone());
        Ok(sums)
    }

    fn summed(&self, kind: &str, level: usize, prefix: &[i32]) -> Read<Arc<[f64]>> {
        let key = (Arc::<str>::from(kind), level, Self::above(prefix, level, 1));
        match self.sums.get(&key) {
            Some(sums) => Ok(sums.clone()),
            None => Ok(error(format!(
                "{} is not counted",
                Self::shown(prefix, level)
            ))?),
        }
    }

    fn shown(prefix: &[i32], level: usize) -> String {
        let shown: Vec<String> = prefix[..level.min(prefix.len())]
            .iter()
            .map(i32::to_string)
            .collect();
        format!("[{}]", shown.join(","))
    }

    fn above(prefix: &[i32], level: usize, by: usize) -> i32 {
        level
            .checked_sub(by)
            .and_then(|at| prefix.get(at))
            .copied()
            .unwrap_or(-1)
    }

    // A list holds each node at most once and fewer nodes than a u32 counts.
    fn index_of(&mut self, list: &List, node: i32) -> Option<usize> {
        let address = list.as_ptr() as usize;
        let index = self.indices.entry(address).or_insert_with(|| {
            let index = list.iter().zip(0u32..).map(|(&node, at)| (node, at));
            index.collect()
        });
        index.get(&node).map(|&at| at as usize)
    }

    fn block(&mut self, kind: i32) -> List {
        let graph = &self.graph;
        self.blocks
            .entry(kind)
            .or_insert_with(|| graph.block(kind).into())
            .clone()
    }

    fn level(&self, kind: &str, level: usize) -> Read<(&Level, Arc<str>)> {
        let subject = self.subject(kind)?;
        let Some(at) = subject.levels.get(level) else {
            return Ok(error(format!("{kind} has no level {level}"))?);
        };
        let key: Arc<str> = subject.keys.get(level).map_or("", String::as_str).into();
        Ok((at, key))
    }

    fn memo(&self, kind: &str, level: usize, prefix: &[i32]) -> Read<Option<List>> {
        let (at, key) = self.level(kind, level)?;
        let node = Self::above(prefix, level, 1);
        Ok(match at {
            Level::Block { .. } => None,
            Level::Walk { walk, .. } => self.walks.get(&(Arc::from(walk.as_str()), node)).cloned(),
            Level::Union { .. } => self
                .union_lists
                .get(&(key, Self::above(prefix, level, 2), node))
                .cloned(),
            _ => self.lists.get(&(key, node)).cloned(),
        })
    }

    fn list(&mut self, kind: &str, level: usize, prefix: &[i32]) -> Read<List> {
        let spec = self.spec.clone();
        let Some(subject) = spec.subject(kind) else {
            return Ok(error(format!("No subject kind {kind}"))?);
        };
        let Some(at) = subject.levels.get(level) else {
            return Ok(error(format!("{kind} has no level {level}"))?);
        };
        let node = Self::above(prefix, level, 1);
        if let Level::Block { kind } = at {
            return Ok(self.block(*kind));
        }
        if let Level::Walk { walk, .. } = at {
            return self.walk_of(node, spec.walk_named(walk)?);
        }
        if let Some(known) = self.memo(kind, level, prefix)? {
            return Ok(known);
        }
        let key: Arc<str> = subject.keys.get(level).map_or("", String::as_str).into();
        let list: List = match at {
            Level::Slot { slot, .. } => self.graph.targets(node, *slot)?.into(),
            Level::Union { parts, .. } => {
                let above = Self::above(prefix, level, 2);
                let list = self.union(&spec, parts, above, node)?;
                self.union_lists.insert((key, above, node), list.clone());
                return Ok(list);
            }
            Level::Reach {
                roots,
                step,
                collect,
                reached,
                kind,
            } => self.reach(roots, *step, collect, *reached, *kind, node)?,
            Level::Block { .. } | Level::Walk { .. } => unreachable!("listed above"),
        };
        self.lists.insert((key, node), list.clone());
        Ok(list)
    }

    fn listed(&mut self, kind: &str, level: usize, prefix: &[i32]) -> Read<List> {
        if let (Level::Block { kind }, _) = self.level(kind, level)? {
            let kind = *kind;
            return Ok(self.block(kind));
        }
        match self.memo(kind, level, prefix)? {
            Some(list) => Ok(list),
            None => Ok(error(format!(
                "{} is not counted",
                Self::shown(prefix, level)
            ))?),
        }
    }

    fn walk_of(&mut self, node: i32, walk: &Walk) -> Read<List> {
        let key = (Arc::<str>::from(walk.name.as_str()), node);
        if let Some(found) = self.walks.get(&key) {
            return Ok(found.clone());
        }
        let roots = self.graph.targets(node, walk.roots)?.to_vec();
        let replaced = match walk.rewrite {
            Some(_) => Some(self.graph.rewrites(node, walk, &mut self.work)?),
            None => None,
        };
        let found = self.walk(&roots, replaced.as_deref(), walk)?;
        self.walks.insert(key, found.clone());
        Ok(found)
    }

    // Parents that list the same nodes in every part share their union.
    fn union(&mut self, spec: &Spec, parts: &[UnionPart], above: i32, node: i32) -> Read<List> {
        let mut keys = vec![above.to_string()];
        for part in parts {
            match part {
                UnionPart::Each { each, walk } => {
                    let listed: Vec<String> = self
                        .graph
                        .targets(node, *each)?
                        .iter()
                        .map(i32::to_string)
                        .collect();
                    keys.push(format!("{walk}:{}", listed.join(",")));
                }
                UnionPart::Level { walk } => keys.push(walk.clone()),
            }
        }
        let key = keys.join("|");
        if let Some(known) = self.unions.get(&key) {
            return Ok(known.clone());
        }
        let mut lists = Vec::new();
        for part in parts {
            match part {
                UnionPart::Each { each, walk } => {
                    let walk = spec.walk_named(walk)?;
                    for each in self.graph.targets(node, *each)?.to_vec() {
                        lists.push(self.walk_of(each, walk)?);
                    }
                }
                UnionPart::Level { walk } => {
                    lists.push(self.walk_of(above, spec.walk_named(walk)?)?);
                }
            }
        }
        self.marks.clear();
        let mut union = Vec::new();
        for list in &lists {
            self.meter.charge(list.len() as f64)?;
            for &dependency in list.iter() {
                if self.marks.mark(dependency) {
                    union.push(dependency);
                }
            }
        }
        let union: List = union.into();
        self.unions.insert(key, union.clone());
        Ok(union)
    }

    // `step` is a slot of the walk's node kind, so a node of another kind has
    // no steps (QL §1).
    fn steps(&self, node: i32, walk: &Walk) -> Read<Vec<i32>> {
        match self.graph.kind_of(node) {
            kind if kind == walk.node => Ok(self.graph.targets(node, walk.step)?.to_vec()),
            kind if kind >= 0 => Ok(Vec::new()),
            _ => Ok(error(format!("The document has no node at {node}"))?),
        }
    }

    fn walk(
        &mut self,
        roots: &[i32],
        replaced: Option<&HashMap<i32, i32>>,
        walk: &Walk,
    ) -> Read<List> {
        self.marks.clear();
        let mut listed = Vec::new();
        let mut stack: Vec<(Vec<i32>, usize)> = Vec::new();
        for &root in roots {
            self.meter.charge(1.0)?;
            if self.marks.mark(root) {
                listed.push(root);
                stack.push((self.steps(root, walk)?, 0));
            }
            while let Some((children, next)) = stack.last_mut() {
                let Some(&child) = children.get(*next) else {
                    stack.pop();
                    continue;
                };
                *next += 1;
                let child = replaced
                    .and_then(|map| map.get(&child))
                    .copied()
                    .unwrap_or(child);
                self.meter.charge(1.0)?;
                if self.marks.mark(child) {
                    listed.push(child);
                    stack.push((self.steps(child, walk)?, 0));
                }
            }
        }
        Ok(listed.into())
    }

    fn each_leaf(
        &self,
        from: i32,
        tries: &[PathTrie],
        visit: &mut dyn FnMut(&[i32]) -> Read<()>,
    ) -> Read<()> {
        for PathTrie { slot, leaf, below } in tries {
            let targets = self.graph.targets(from, *slot)?;
            if *leaf {
                visit(targets)?;
            }
            if !below.is_empty() {
                for &target in targets {
                    self.each_leaf(target, below, visit)?;
                }
            }
        }
        Ok(())
    }

    fn reach(
        &mut self,
        roots: &[PathTrie],
        step: usize,
        collect: &[PathTrie],
        reached: usize,
        kind: i32,
        from: i32,
    ) -> Read<List> {
        self.marks.clear();
        let mut found: HashSet<i32> = HashSet::default();
        let mut pending = Vec::new();
        let mut reads = Vec::new();
        self.each_leaf(from, roots, &mut |nodes| {
            reads.push(nodes.to_vec());
            Ok(())
        })?;
        for nodes in reads {
            self.meter.charge(nodes.len() as f64)?;
            for node in nodes {
                if self.marks.mark(node) {
                    pending.push(node);
                }
            }
        }
        self.each_leaf(from, collect, &mut |nodes| {
            found.extend(nodes.iter().copied());
            Ok(())
        })?;
        while let Some(node) = pending.pop() {
            for &target in self.graph.targets(node, reached)? {
                if self.graph.kind_of(target) == kind {
                    found.insert(target);
                }
            }
            let next = self.graph.targets(node, step)?.to_vec();
            self.meter.charge(next.len() as f64)?;
            for node in next {
                if self.marks.mark(node) {
                    pending.push(node);
                }
            }
        }
        let mut found: Vec<i32> = found.into_iter().collect();
        found.sort_unstable();
        Ok(found.into())
    }
}
