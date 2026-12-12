use crate::query::model::{Model, NONE};
use crate::util::bytes::HeapBytes;
pub use crate::util::lists::Lists;
use crate::util::order::NodeOrder;
use crate::work::{Done, Ticket, Work};

const ABSENT: i32 = -2;
const MANY: i32 = -1;

pub struct Components {
    pub of: Vec<i32>,
    pub members: Lists,
}

impl Components {
    fn of(&self, node: i32) -> i32 {
        at(&self.of, node).unwrap_or(0)
    }
}

/// One context's rewrites, sorted by the node rewritten.
#[derive(Default)]
pub struct Replace(Vec<(i32, i32)>);

impl Replace {
    // The last pair for a node wins, as when the pairs fill a map in order.
    pub fn new(pairs: &[i32]) -> Self {
        let mut sorted: Vec<(i32, i32)> = pairs
            .as_chunks::<2>()
            .0
            .iter()
            .rev()
            .map(|&[from, to]| (from, to))
            .collect();
        sorted.sort_by_key(|&(from, _)| from);
        sorted.dedup_by_key(|&mut (from, _)| from);
        Replace(sorted)
    }

    pub fn nodes(&self) -> impl ExactSizeIterator<Item = i32> + '_ {
        self.0.iter().map(|&(from, _)| from)
    }

    pub fn get(&self, node: i32) -> i32 {
        self.0
            .binary_search_by_key(&node, |&(from, _)| from)
            .map_or(node, |at| self.0[at].1)
    }
}

fn at<T: Copy>(values: &[T], index: i32) -> Option<T> {
    usize::try_from(index)
        .ok()
        .and_then(|index| values.get(index).copied())
}

fn cut_at(cut: Option<&[u8]>, node: i32) -> bool {
    cut.is_some_and(|cut| at(cut, node).unwrap_or(0) != 0)
}

struct Marks {
    marks: Vec<u32>,
    tag: u32,
    _held: Ticket,
}

impl Marks {
    fn new(size: usize, work: &mut Work) -> Done<Self> {
        let held = work.take(size * size_of::<u32>())?;
        Ok(Marks {
            marks: vec![0; size],
            tag: 0,
            _held: held,
        })
    }

    fn next(&mut self) {
        if self.tag == u32::MAX {
            self.marks.fill(0);
            self.tag = 0;
        }
        self.tag += 1;
    }

    fn has(&self, node: i32) -> bool {
        at(&self.marks, node) == Some(self.tag)
    }

    // A node outside the graph is never marked, as a typed array drops the write.
    fn mark(&mut self, node: i32) -> bool {
        match usize::try_from(node)
            .ok()
            .and_then(|node| self.marks.get_mut(node))
        {
            Some(mark) if *mark == self.tag => false,
            Some(mark) => {
                *mark = self.tag;
                true
            }
            None => true,
        }
    }
}

/// Nodes in the order first marked.
struct Marked {
    marks: Marks,
    list: Vec<i32>,
    order: NodeOrder,
    held: Ticket,
}

impl Marked {
    fn new(size: usize, work: &mut Work) -> Done<Self> {
        Ok(Marked {
            marks: Marks::new(size, work)?,
            list: Vec::new(),
            order: NodeOrder::new(size),
            held: work.ticket(),
        })
    }

    fn begin(&mut self) {
        self.marks.next();
        self.list.clear();
    }

    fn add(&mut self, node: i32) -> Done<()> {
        if self.marks.mark(node) {
            self.held.room(&mut self.list, 1)?;
            self.list.push(node);
        }
        Ok(())
    }

    fn sort(&mut self) -> Done<()> {
        self.held.add(self.order.scratch(self.list.len()))?;
        self.order.sort(&mut self.list);
        Ok(())
    }
}

// Each component's set, stored shifted by two so a fresh table is all zeroes
// and costs nothing until a component is written.
struct Below {
    of: Vec<u32>,
    sets: Vec<Vec<i32>>,
    held: Ticket,
}

impl Below {
    fn get(&self, component: i32) -> i32 {
        at(&self.of, component).map_or(ABSENT, |stored| stored as i32 + ABSENT)
    }

    fn set(&mut self, component: i32, set: i32) {
        if let Some(slot) = usize::try_from(component)
            .ok()
            .and_then(|component| self.of.get_mut(component))
        {
            *slot = (set - ABSENT) as u32;
        }
    }

    fn add_to(&self, set: i32, found: &mut Marked) -> Done<()> {
        if let Ok(set) = usize::try_from(set) {
            for &target in &self.sets[set] {
                found.add(target)?;
            }
        }
        Ok(())
    }
}

/// The condensation a walk reads, with what reaches a target in it.
struct Side<'a> {
    components: &'a Components,
    cut: Option<&'a [u8]>,
    cone: Marked,
    below: Below,
}

struct Scratch {
    is_target: Marks,
    seen: Marks,
    found: Marked,
    stack: Vec<i32>,
    held: Ticket,
}

pub struct Hits {
    pub identities: Vec<i32>,
    pub start: Vec<i32>,
    pub targets: Vec<i32>,
}

pub type VisitHit<'a> = dyn FnMut(&mut Work, i32, &[i32]) -> Done<()> + 'a;

fn found_by(identity: i32, found: &mut Marked, work: &mut Work, visit: &mut VisitHit) -> Done<()> {
    if found.list.is_empty() {
        return Ok(());
    }
    found.sort()?;
    visit(work, identity, &found.list)
}

impl Model {
    /// The hits, and the ticket that counts them toward the run.
    pub fn hits(&self, targets: &[i32], work: &mut Work) -> Done<(Hits, Ticket)> {
        let mut hits = Hits {
            identities: Vec::new(),
            start: vec![0],
            targets: Vec::new(),
        };
        let mut held = work.take(hits.heap_bytes())?;
        self.each_hit(targets, work, &mut |_, identity, found| {
            held.room(&mut hits.identities, 1)?;
            held.room(&mut hits.targets, found.len())?;
            held.room(&mut hits.start, 1)?;
            hits.identities.push(identity);
            hits.targets.extend_from_slice(found);
            hits.start.push(hits.targets.len() as i32);
            Ok(())
        })?;
        Ok((hits, held))
    }

    /// Visits each identity that reaches a target with the targets it
    /// reaches, ascending.
    pub fn each_hit(&self, targets: &[i32], work: &mut Work, visit: &mut VisitHit) -> Done<()> {
        if targets.is_empty() {
            return Ok(());
        }
        let size = self.step.count();
        let mut scratch = Scratch {
            is_target: Marks::new(size, work)?,
            seen: Marks::new(size, work)?,
            found: Marked::new(size, work)?,
            stack: Vec::new(),
            held: work.ticket(),
        };
        scratch.is_target.next();
        for &target in targets {
            scratch.is_target.mark(target);
        }
        let full = self.side(&self.full, None, targets, &scratch.is_target, work)?;
        let (plain, rewritten, _reaching) = self.identities_reaching(&full.cone.list, work)?;
        work.steps(plain.len() + rewritten.len())?;
        for &identity in &plain {
            scratch.seen.next();
            scratch.found.begin();
            for &root in self.identity_roots.of(identity) {
                if full.cone.marks.has(root) {
                    self.collect(&full, root, &mut scratch, work)?;
                }
            }
            found_by(identity, &mut scratch.found, work, visit)?;
        }
        if rewritten.is_empty() {
            return Ok(());
        }
        let is_from = Some(self.is_from.as_slice());
        let cut = self.side(&self.cut, is_from, targets, &scratch.is_target, work)?;
        let mut visited = Marks::new(self.cut.members.start.len(), work)?;
        let mut pending = Vec::new();
        let mut pending_held = work.ticket();
        let unreplaced = Replace::default();
        for &identity in &rewritten {
            let context = at(&self.identity_context, identity).unwrap_or(0);
            let replace = usize::try_from(context)
                .ok()
                .and_then(|context| self.replace.get(context))
                .unwrap_or(&unreplaced);
            scratch.seen.next();
            scratch.found.begin();
            visited.next();
            let mut enter = |node: i32, pending: &mut Vec<i32>, work: &mut Work| {
                if visited.mark(self.cut.of(node)) {
                    pending_held.room(pending, 1)?;
                    pending.push(node);
                    return work.steps(1);
                }
                Ok(())
            };
            for &root in self.identity_roots.of(identity) {
                enter(root, &mut pending, work)?;
            }
            while let Some(node) = pending.pop() {
                if cut.cone.marks.has(node) {
                    self.collect(&cut, node, &mut scratch, work)?;
                }
                let component = self.cut.of(node);
                if at(&self.frontier_of, component) != Some(MANY) {
                    let frontier = self
                        .frontiers
                        .of(at(&self.frontier_of, component).unwrap_or(NONE));
                    work.steps(frontier.len())?;
                    for &source in frontier {
                        enter(replace.get(source), &mut pending, work)?;
                    }
                    continue;
                }
                for &member in self.cut.members.of(component) {
                    for &child in self.step.of(member) {
                        work.steps(1)?;
                        let next = if cut_at(is_from, child) {
                            replace.get(child)
                        } else {
                            child
                        };
                        enter(next, &mut pending, work)?;
                    }
                }
            }
            found_by(identity, &mut scratch.found, work, visit)?;
        }
        Ok(())
    }

    fn identities_reaching(
        &self,
        nodes: &[i32],
        work: &mut Work,
    ) -> Done<(Vec<i32>, Vec<i32>, Ticket)> {
        let mut plain = Vec::new();
        let mut rewritten = Vec::new();
        let mut held = work.ticket();
        for &node in nodes {
            work.tick()?;
            let listers = self.root_listers.of(node);
            let replacing = self.replacing_to.of(node);
            held.room(&mut plain, listers.len())?;
            held.room(&mut rewritten, listers.len() + replacing.len())?;
            for &source in listers {
                let identity = at(&self.identity_of, source).unwrap_or(-1);
                if at(&self.identity_context, identity) == Some(0) {
                    plain.push(identity);
                } else {
                    rewritten.push(identity);
                }
            }
            rewritten.extend_from_slice(replacing);
        }
        for list in [&mut plain, &mut rewritten] {
            list.sort_unstable();
            list.dedup();
        }
        Ok((plain, rewritten, held))
    }

    fn side<'a>(
        &self,
        components: &'a Components,
        cut: Option<&'a [u8]>,
        targets: &[i32],
        is_target: &Marks,
        work: &mut Work,
    ) -> Done<Side<'a>> {
        let cone = self.cone(targets, cut, work)?;
        let below = self.below_sets(components, &cone, is_target, cut, work)?;
        Ok(Side {
            components,
            cut,
            cone,
            below,
        })
    }

    fn cone(&self, targets: &[i32], cut: Option<&[u8]>, work: &mut Work) -> Done<Marked> {
        let mut cone = Marked::new(self.step.count(), work)?;
        cone.begin();
        for &target in targets {
            cone.add(target)?;
        }
        let mut next = 0;
        while let Some(&node) = cone.list.get(next) {
            next += 1;
            if cut_at(cut, node) {
                continue;
            }
            let sources = self.reverse_step.of(node);
            work.steps(sources.len() + 1)?;
            for &source in sources {
                cone.add(source)?;
            }
        }
        Ok(cone)
    }

    fn below_sets(
        &self,
        components: &Components,
        cone: &Marked,
        is_target: &Marks,
        cut: Option<&[u8]>,
        work: &mut Work,
    ) -> Done<Below> {
        let count = components.members.count();
        let mut held = work.take(cone.list.len() * size_of::<i32>())?;
        let mut order: Vec<i32> = cone.list.iter().map(|&node| components.of(node)).collect();
        order.sort_unstable();
        order.dedup();
        work.steps(order.len())?;
        let mut budget = 8 * (cone.list.len() as i64 + 1) + 64;
        let mut below = Below {
            held: work.take(count * size_of::<u32>())?,
            of: vec![0; count],
            sets: Vec::new(),
        };
        let mut own = Vec::new();
        let mut sets: Vec<i32> = Vec::new();
        for &component in &order {
            own.clear();
            sets.clear();
            for &member in components.members.of(component) {
                work.tick()?;
                if is_target.has(member) {
                    held.room(&mut own, 1)?;
                    own.push(member);
                }
                for &target in self.step.of(member) {
                    if cut_at(cut, target) || !cone.marks.has(target) {
                        continue;
                    }
                    let child = components.of(target);
                    if child != component {
                        let known = below.get(child);
                        if known != ABSENT && !sets.contains(&known) {
                            held.room(&mut sets, 1)?;
                            sets.push(known);
                        }
                    }
                }
            }
            own.sort_unstable();
            let set = if sets.contains(&MANY) {
                MANY
            } else if let [only] = sets[..]
                && own
                    .iter()
                    .all(|target| below.sets[only as usize].binary_search(target).is_ok())
            {
                only
            } else if !own.is_empty() || !sets.is_empty() {
                let cost = own.len()
                    + sets
                        .iter()
                        .map(|&set| below.sets[set as usize].len())
                        .sum::<usize>();
                work.steps(cost)?;
                if cost as i64 > budget {
                    MANY
                } else {
                    budget -= cost as i64;
                    below.held.room(&mut below.sets, 1)?;
                    below.held.add(cost * size_of::<i32>())?;
                    let mut union = Vec::with_capacity(cost);
                    union.extend_from_slice(&own);
                    for &set in &sets {
                        union.extend_from_slice(&below.sets[set as usize]);
                    }
                    union.sort_unstable();
                    union.dedup();
                    below.sets.push(union);
                    (below.sets.len() - 1) as i32
                }
            } else {
                ABSENT
            };
            below.set(component, set);
        }
        Ok(below)
    }

    fn collect(&self, side: &Side, root: i32, scratch: &mut Scratch, work: &mut Work) -> Done<()> {
        let known = side.below.get(side.components.of(root));
        if known != MANY {
            return side.below.add_to(known, &mut scratch.found);
        }
        scratch.stack.clear();
        scratch.held.room(&mut scratch.stack, 1)?;
        scratch.stack.push(root);
        while let Some(node) = scratch.stack.pop() {
            if scratch.seen.has(node) {
                continue;
            }
            scratch.seen.mark(node);
            work.steps(1)?;
            if scratch.is_target.has(node) {
                scratch.found.add(node)?;
            }
            let set = side.below.get(side.components.of(node));
            if set != MANY && node != root {
                side.below.add_to(set, &mut scratch.found)?;
                continue;
            }
            for &child in self.step.of(node) {
                if side.cone.marks.has(child)
                    && !cut_at(side.cut, child)
                    && !scratch.seen.has(child)
                {
                    scratch.held.room(&mut scratch.stack, 1)?;
                    scratch.stack.push(child);
                }
            }
        }
        Ok(())
    }
}

impl HeapBytes for Lists {
    fn heap_bytes(&self) -> usize {
        self.start.heap_bytes() + self.targets.heap_bytes()
    }
}

impl HeapBytes for Components {
    fn heap_bytes(&self) -> usize {
        self.of.heap_bytes() + self.members.heap_bytes()
    }
}

impl HeapBytes for Replace {
    fn heap_bytes(&self) -> usize {
        self.0.heap_bytes()
    }
}

impl HeapBytes for Hits {
    fn heap_bytes(&self) -> usize {
        self.identities.heap_bytes() + self.start.heap_bytes() + self.targets.heap_bytes()
    }
}
