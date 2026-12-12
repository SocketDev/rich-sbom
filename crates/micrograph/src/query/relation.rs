mod dropped;
mod lister;

use std::sync::Arc;

pub use dropped::Dropped;

use crate::query::counts::{Count, Counts, MAX_SAFE_INTEGER, affords, sized};
use crate::query::hits::{Components, Lists};
use crate::query::members::{Entry, enter_of, entered_from};
use crate::query::model::{Model, components_of, reverse_of};
use crate::query::subjects::{charge_sort, sorted_unique};
use crate::util::bytes::{HeapBytes, grown_table, table_bytes, table_bytes_for};
use crate::util::hybrid::HybridSet;
use crate::util::interner::Symbol;
use crate::util::js::number;
use crate::work::{Counted, Done, Fail, Held, Ticket, Work, fit};
use hashbrown::HashTable;
use hashbrown::hash_table::Entry as Slot;
use lister::{Lister, Shared};
use num_bigint::BigUint;
use rustc_hash::{FxBuildHasher, FxHashMap as FxMap, FxHashSet as FxSet};
use std::hash::BuildHasher;
use std::ops::{Deref, Range};

/// §1's reading graph of a walk's sources, crossed under `entry` when it has one: every state
/// reachable from their root states.
// States are shared by sources that read alike, and a crossing edge names the source it
// enters, so each path of §1's graph is one path here.
pub struct Reading {
    nodes: Vec<i32>,
    // Per state, the source of its class when the class is one source's own, or -1.
    own: Vec<i32>,
    edges: Lists,
    // Per edge entry, the source a crossing enters, or -1.
    enters: Vec<i32>,
    // Per answer source, ascending, its distinct root states with the source each starts.
    roots: Vec<(i32, Vec<(i32, i32)>)>,
    // Each component after every component it reaches.
    components: Components,
    // Per component, the component of each edge entry leaving it.
    leaving: Lists,
    // The same, each component once, ascending.
    below: Lists,
    // Per answer source, the flagged sources it walks; per state, those its crossings enter.
    flagged: Vec<Vec<i32>>,
    entered: Lists,
}

impl HeapBytes for Reading {
    fn heap_bytes(&self) -> usize {
        let Reading {
            nodes,
            own,
            edges,
            enters,
            roots,
            components,
            leaving,
            below,
            flagged,
            entered,
        } = self;
        nodes.heap_bytes()
            + own.heap_bytes()
            + edges.heap_bytes()
            + enters.heap_bytes()
            + roots.heap_bytes()
            + components.heap_bytes()
            + leaving.heap_bytes()
            + below.heap_bytes()
            + flagged.heap_bytes()
            + entered.heap_bytes()
    }
}

/// A `paths` relation: a reading with its targets.
pub struct Relation {
    reading: Arc<Reading>,
    targets: Vec<i32>,
    hit: Vec<bool>,
    unresolved: Vec<bool>,
    held: Ticket,
}

impl Deref for Relation {
    type Target = Reading;

    fn deref(&self) -> &Reading {
        &self.reading
    }
}

impl HeapBytes for Relation {
    fn heap_bytes(&self) -> usize {
        self.targets.heap_bytes() + self.hit.heap_bytes() + self.unresolved.heap_bytes()
    }
}

/// A read's states on a path to a target, by node, the edges between them as indices, and
/// `(from, into, to)` for each edge into another read's block (§6).
pub struct GraphBlock {
    pub read: i32,
    pub nodes: Vec<i32>,
    pub edges: Vec<(u32, u32)>,
    pub crossings: Vec<(u32, i32, u32)>,
}

pub enum GraphItem {
    Block(GraphBlock),
    Source { source: i32, reads: Vec<i32> },
}

/// §6's `graph` value, built as it is written.
// A block is dropped once written; later sources read only its summary.
pub struct GraphItems {
    relation: Arc<Relation>,
    next: usize,
    summaries: Tallied<ReadSummary>,
    current: Option<Writing>,
    keeping: Ticket,
}

struct Writing {
    source: i32,
    reads: Vec<i32>,
    blocks: Tallied<BuiltBlock>,
    at: usize,
}

impl GraphItems {
    pub fn new(relation: Arc<Relation>, work: &mut Work) -> Done<GraphItems> {
        let mut items = GraphItems {
            relation,
            next: 0,
            summaries: Tallied::default(),
            current: None,
            keeping: work.ticket(),
        };
        items.skip(work)?;
        Ok(items)
    }

    pub fn done(&self) -> bool {
        self.current.is_none() && self.next == self.relation.roots.len()
    }

    pub fn next(&mut self, work: &mut Work) -> Done<Option<GraphItem>> {
        if self.done() {
            return Ok(None);
        }
        let writing = match &mut self.current {
            Some(writing) => writing,
            None => {
                let (source, listed) = &self.relation.roots[self.next];
                self.next += 1;
                let (reads, blocks) = self.relation.source_blocks(
                    listed,
                    &mut self.summaries,
                    &mut self.keeping,
                    work,
                )?;
                self.current.insert(Writing {
                    source: *source,
                    reads,
                    blocks,
                    at: 0,
                })
            }
        };
        let mut item = None;
        while let Some(&read) = writing.reads.get(writing.at) {
            writing.at += 1;
            if let Some(block) = writing.blocks.remove(&read) {
                let block = self
                    .relation
                    .listed_block(read, block, &self.summaries.map, work)?;
                item = Some(GraphItem::Block(block));
                break;
            }
        }
        let item = match item {
            Some(item) => item,
            None => {
                let Writing { source, reads, .. } = writing;
                let item = GraphItem::Source {
                    source: *source,
                    reads: std::mem::take(reads),
                };
                self.current = None;
                self.skip(work)?;
                item
            }
        };
        let writing = self.current.as_ref().map_or(0, |writing| {
            writing.reads.heap_bytes() + writing.blocks.bytes()
        });
        self.keeping
            .resize(self.summaries.bytes() + writing + item.heap_bytes())?;
        Ok(Some(item))
    }

    // Past the sources with no path, so `done` is exact.
    fn skip(&mut self, work: &mut Work) -> Done<()> {
        while let Some((_, listed)) = self.relation.roots.get(self.next) {
            work.steps(listed.len())?;
            if listed.iter().any(|&(_, root)| self.relation.on_path(root)) {
                break;
            }
            self.next += 1;
        }
        Ok(())
    }
}

// A map that tallies its entries' heap bytes as they change, so charging it walks none.
struct Tallied<V> {
    map: FxMap<i32, V>,
    held: usize,
}

impl<V> Default for Tallied<V> {
    fn default() -> Self {
        Tallied {
            map: FxMap::default(),
            held: 0,
        }
    }
}

impl<V: HeapBytes> Tallied<V> {
    fn contains_key(&self, key: &i32) -> bool {
        self.map.contains_key(key)
    }

    fn insert(&mut self, key: i32, value: V) {
        self.held += value.heap_bytes();
        if let Some(old) = self.map.insert(key, value) {
            self.held -= old.heap_bytes();
        }
    }

    fn remove(&mut self, key: &i32) -> Option<V> {
        let value = self.map.remove(key)?;
        self.held -= value.heap_bytes();
        Some(value)
    }

    fn bytes(&self) -> usize {
        table_bytes::<(i32, V)>(self.map.capacity()) + self.held
    }
}

impl Tallied<Vec<i32>> {
    fn push(&mut self, key: i32, item: i32) {
        let list = self.map.entry(key).or_default();
        self.held -= list.heap_bytes();
        list.push(item);
        self.held += list.heap_bytes();
    }
}

// What later sources need of a listed read: the reads its block crosses into, and the index of
// each of its root states.
struct ReadSummary {
    crossed: Vec<i32>,
    roots: Vec<(i32, u32)>,
}

impl HeapBytes for ReadSummary {
    fn heap_bytes(&self) -> usize {
        self.crossed.heap_bytes() + self.roots.heap_bytes()
    }
}

// A block as built, its states still relation states and its crossings' ends still states.
struct BuiltBlock {
    states: Vec<i32>,
    edges: Vec<(u32, u32)>,
    crossings: Vec<(u32, i32, i32)>,
}

impl HeapBytes for BuiltBlock {
    fn heap_bytes(&self) -> usize {
        self.states.heap_bytes() + self.edges.heap_bytes() + self.crossings.heap_bytes()
    }
}

type Tally = Vec<(i32, i32, Count, usize)>;

pub type Near = fn(&Relation, Option<f64>, &mut Work) -> Done<(Vec<i32>, Ticket)>;

type SpannedGraph = (Vec<(i32, i32)>, Vec<(usize, usize)>);

type Starts = (Vec<Step>, Vec<(u32, usize)>);

/// How a path enters a source: as a query source's root, or across a crossing node.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Route {
    Source(i32),
    Crossing(i32),
}

/// The union of a relation's source graphs to some of its targets, and each source's
/// entering routes, ascending.
pub struct Explained {
    pub states: Vec<(i32, i32)>,
    pub edges: Vec<(usize, usize)>,
    pub routes: Vec<(i32, Route)>,
}

/// `all`'s paths as places (§6), numbered across the items, each item's own places first.
pub struct Placed {
    pub places: Vec<Place>,
    pub next: Vec<u32>,
    // Per source, where its starts end; per item, its source's index, its target and where
    // its places end.
    pub sources: Vec<(i32, u32)>,
    pub items: Vec<((u32, i32), u32)>,
    pub starts: Vec<u32>,
    pub counts: Counts,
}

/// §6's place: a state, and the places a path may take after it, at `next` up to `end`.
#[derive(Clone, Copy)]
pub struct Place {
    pub read: i32,
    pub node: i32,
    pub end: u32,
}

crate::util::bytes::flat!(Place);

impl Placed {
    pub fn len(&self) -> usize {
        self.items.len()
    }

    /// Item `at`'s source and target, the ids of the places it lists first, and its starts.
    pub fn item(&self, at: usize) -> ((i32, i32), Range<usize>, &[u32]) {
        let ((of, target), places_end) = self.items[at];
        let places = at.checked_sub(1).map_or(0, |before| self.items[before].1);
        let of = of as usize;
        let (source, starts_end) = self.sources[of];
        let starts = of.checked_sub(1).map_or(0, |before| self.sources[before].1);
        (
            (source, target),
            places as usize..places_end as usize,
            &self.starts[starts as usize..starts_end as usize],
        )
    }

    pub fn next(&self, id: usize) -> &[u32] {
        next_of(&self.places, &self.next, id)
    }
}

fn next_of<'a>(places: &[Place], next: &'a [u32], id: usize) -> &'a [u32] {
    let start = id.checked_sub(1).map_or(0, |before| places[before].end);
    &next[start as usize..places[id].end as usize]
}

impl HeapBytes for Placed {
    fn heap_bytes(&self) -> usize {
        self.places.heap_bytes()
            + self.next.heap_bytes()
            + self.sources.heap_bytes()
            + self.items.heap_bytes()
            + self.starts.heap_bytes()
            + self.counts.heap_bytes()
    }
}

impl<K: HeapBytes> HeapBytes for Chained<K> {
    fn heap_bytes(&self) -> usize {
        self.chains.heap_bytes() + self.paths.heap_bytes() + self.items.heap_bytes()
    }
}

impl HeapBytes for Why {
    fn heap_bytes(&self) -> usize {
        self.chained.heap_bytes() + self.totals.heap_bytes()
    }
}

impl HeapBytes for GraphItem {
    fn heap_bytes(&self) -> usize {
        match self {
            GraphItem::Block(block) => {
                block.nodes.heap_bytes() + block.edges.heap_bytes() + block.crossings.heap_bytes()
            }
            GraphItem::Source { reads, .. } => reads.heap_bytes(),
        }
    }
}

impl HeapBytes for Reach {
    fn heap_bytes(&self) -> usize {
        self.unresolved.heap_bytes() + self.incomplete.heap_bytes()
    }
}

crate::util::bytes::flat!(Route, Class, Step, Chain);

impl HeapBytes for Explained {
    fn heap_bytes(&self) -> usize {
        let Explained {
            states,
            edges,
            routes,
        } = self;
        states.heap_bytes() + edges.heap_bytes() + routes.heap_bytes()
    }
}

impl HeapBytes for Graph {
    fn heap_bytes(&self) -> usize {
        let Graph {
            states,
            edges,
            enters,
            roots,
            classes,
            crossings,
            flagged,
            entered,
        } = self;
        states.heap_bytes()
            + edges.heap_bytes()
            + enters.heap_bytes()
            + roots.heap_bytes()
            + classes.heap_bytes()
            + crossings.heap_bytes()
            + flagged.heap_bytes()
            + entered.heap_bytes()
    }
}

/// §6's chain: a state, and the chain of the path's later states unless it is the last.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Chain {
    pub read: i32,
    pub node: i32,
    next: u32,
}

impl Chain {
    pub fn new(read: i32, node: i32, next: Option<u32>) -> Chain {
        Chain {
            read,
            node,
            next: next.unwrap_or(NONE),
        }
    }

    pub fn next(&self) -> Option<u32> {
        (self.next != NONE).then_some(self.next)
    }
}

/// Listed paths as chains; a path is its first chain's id.
pub struct Chained<K> {
    pub chains: Vec<Chain>,
    pub paths: Vec<u32>,
    // Per item, its key and where its chains and its paths end.
    pub items: Vec<(K, u32, u32)>,
}

impl<K> Chained<K> {
    /// Item `at`'s key, the chains it lists first, and its paths.
    pub fn item(&self, at: usize) -> (&K, &[Chain], &[u32]) {
        let (chains, paths) = match at.checked_sub(1) {
            Some(before) => (self.items[before].1, self.items[before].2),
            None => (0, 0),
        };
        let (of, chains_end, paths_end) = &self.items[at];
        (
            of,
            &self.chains[chains as usize..*chains_end as usize],
            &self.paths[paths as usize..*paths_end as usize],
        )
    }
}

/// `why`'s chained paths, keyed by package and source, with each item's total when asked.
pub struct Why {
    pub chained: Chained<(i32, Option<i32>)>,
    pub totals: Option<Counts>,
}

type Partition<'a> = (Option<i32>, &'a [(i32, i32)]);

struct Below {
    own: Vec<u64>,
    count: Vec<Count>,
    longest: Vec<usize>,
    held: Ticket,
    limbs: usize,
}

impl Below {
    const PER_STATE: usize = size_of::<u64>() + size_of::<Count>() + size_of::<usize>();

    fn new(size: usize, work: &mut Work) -> Done<Below> {
        let held = work.take(size * Self::PER_STATE)?;
        Ok(Below {
            own: vec![0; size],
            count: vec![Count::zero(); size],
            longest: vec![0; size],
            held,
            limbs: 0,
        })
    }
}

pub struct Reach {
    pub source: i32,
    pub reaches: bool,
    pub unresolved: Vec<i32>,
    pub incomplete: Vec<i32>,
}

// Sources with one rewrite context, and one match name when crossings match on it, read
// alike: their states have the same edges. A context's shadow is closed under predecessors,
// so below a node outside it the reading is the context-free one.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Class {
    Alike(Option<usize>, Option<Symbol>),
    Own(i32),
}

struct Graph {
    states: Vec<(usize, i32)>,
    edges: Lists,
    enters: Vec<i32>,
    roots: Vec<(i32, Vec<(i32, i32)>)>,
    // Per class, a source whose reading it shares, and its key.
    classes: Vec<(i32, Class)>,
    // Each crossing edge, as its state and its index in `edges`.
    crossings: Vec<(i32, usize)>,
    flagged: Vec<Vec<i32>>,
    entered: Vec<(i32, i32)>,
}

struct Reader<'a> {
    model: &'a Model,
    entry: Option<Entry>,
    split: &'a FxSet<Class>,
    ids: FxMap<Class, usize>,
    classes: Vec<(i32, Class)>,
    leaving: Vec<Option<Leaving>>,
    states: Vec<(usize, i32)>,
    at: FxMap<(usize, i32), i32>,
    held: Ticket,
}

// How a class's states leave their context: at a node outside its shadow, into `free`.
struct Leaving {
    context: usize,
    name: Option<Symbol>,
    shadow: Option<HybridSet>,
    free: Option<usize>,
}

impl<'a> Reader<'a> {
    fn name(&self, source: i32) -> Option<Symbol> {
        match self.entry {
            Some(Entry::Matching) => self.model.name(source),
            _ => None,
        }
    }

    fn class(&mut self, source: i32) -> Done<usize> {
        let context = self
            .model
            .context_of(source)
            .filter(|&context| !self.model.contexts[context].to_keys.is_empty());
        let alike = Class::Alike(context, self.name(source));
        let class = if self.split.contains(&alike) {
            Class::Own(source)
        } else {
            alike
        };
        self.intern(source, class)
    }

    fn intern(&mut self, source: i32, class: Class) -> Done<usize> {
        if let Some(&id) = self.ids.get(&class) {
            return Ok(id);
        }
        let id = self.classes.len();
        self.held.room(&mut self.ids, 1)?;
        self.held.room(&mut self.classes, 1)?;
        self.held.room(&mut self.leaving, 1)?;
        self.ids.insert(class, id);
        self.classes.push((source, class));
        let leaving = self.leaving_of(source, class);
        self.leaving.push(leaving);
        Ok(id)
    }

    fn leaving_of(&self, source: i32, class: Class) -> Option<Leaving> {
        let (context, name) = match class {
            Class::Alike(context, name) => (context?, name),
            Class::Own(_) => (self.model.context_of(source)?, self.name(source)),
        };
        (!self.split.contains(&Class::Alike(None, name))).then_some(Leaving {
            context,
            name,
            shadow: None,
            free: None,
        })
    }

    fn id(&mut self, class: usize, node: i32, work: &mut Work) -> Done<i32> {
        let class = if self.keeps(class, node, work)? {
            class
        } else {
            self.free(class)?
        };
        let state = (class, node);
        if let Some(&id) = self.at.get(&state) {
            return Ok(id);
        }
        self.held.room(&mut self.at, 1)?;
        self.held.room(&mut self.states, 1)?;
        let id = self.states.len() as i32;
        self.at.insert(state, id);
        self.states.push(state);
        Ok(id)
    }

    fn keeps(&mut self, class: usize, node: i32, work: &mut Work) -> Done<bool> {
        let model = self.model;
        let Some(leaving) = &mut self.leaving[class] else {
            return Ok(true);
        };
        let context = leaving.context;
        let shadow = match &mut leaving.shadow {
            Some(shadow) => shadow,
            empty => empty.insert(model.shadow(context, work)?),
        };
        Ok(u32::try_from(node).is_ok_and(|node| shadow.contains(node)))
    }

    fn free(&mut self, class: usize) -> Done<usize> {
        let source = self.classes[class].0;
        let Some(leaving) = &self.leaving[class] else {
            return Ok(class);
        };
        if let Some(free) = leaving.free {
            return Ok(free);
        }
        let free = self.intern(source, Class::Alike(None, leaving.name))?;
        if let Some(leaving) = &mut self.leaving[class] {
            leaving.free = Some(free);
        }
        Ok(free)
    }

    fn context(&self, class: usize) -> Option<usize> {
        match self.classes[class] {
            (_, Class::Alike(context, _)) => context,
            (source, Class::Own(_)) => self.model.context_of(source),
        }
    }

    fn read(mut self, from: i32, sources: &[i32], work: &mut Work) -> Done<(Graph, Ticket)> {
        let model = self.model;
        let mut roots = Vec::new();
        let mut flagged = Vec::new();
        self.held.room(&mut roots, sources.len())?;
        self.held.room(&mut flagged, sources.len())?;
        for &source in sources {
            work.one()?;
            let walked = if model.kinds[source as usize] == from {
                std::slice::from_ref(&source)
            } else {
                enter_of(model, source)
            };
            work.steps(walked.len())?;
            let unresolved = |walked: &&i32| model.unresolved[**walked as usize] != 0;
            let mut marked = Vec::new();
            self.held
                .room(&mut marked, walked.iter().filter(unresolved).count())?;
            marked.extend(walked.iter().filter(unresolved));
            flagged.push(marked);
            let mut ids = Vec::new();
            for &walked in walked {
                let class = self.class(walked)?;
                for &root in model.roots.of(walked) {
                    work.one()?;
                    let id = self.id(class, root, work)?;
                    self.held.room(&mut ids, 1)?;
                    ids.push((walked, id));
                }
            }
            charge_sort(ids.len(), work)?;
            ids.sort_unstable();
            ids.dedup();
            roots.push((source, ids));
        }
        let mut start = Vec::new();
        self.held.room(&mut start, 1)?;
        start.push(0);
        let mut targets = Vec::new();
        let mut enters = Vec::new();
        let mut crossings = Vec::new();
        let mut entered_flagged = Vec::new();
        let mut next = 0;
        while next < self.states.len() {
            let (class, node) = self.states[next];
            let source = self.classes[class].0;
            work.one()?;
            let context = self.context(class);
            for &child in model.step.of(node) {
                work.one()?;
                let child = context.map_or(child, |context| model.rewritten(context, child));
                let id = self.id(class, child, work)?;
                self.held.room(&mut targets, 1)?;
                self.held.room(&mut enters, 1)?;
                targets.push(id);
                enters.push(-1);
            }
            if let Some(entry) = self.entry
                && model.crossing[node as usize] != 0
            {
                let into = model.subject_of[node as usize];
                let entering = enter_of(model, into);
                work.steps(entering.len())?;
                let _entered = work.take(size_of_val(entering))?;
                for entered in entered_from(model, into, source, entry) {
                    if model.unresolved[entered as usize] != 0 {
                        self.held.room(&mut entered_flagged, 1)?;
                        entered_flagged.push((next as i32, entered));
                    }
                    let class = self.class(entered)?;
                    for &root in model.roots.of(entered) {
                        work.one()?;
                        let id = self.id(class, root, work)?;
                        self.held.room(&mut crossings, 1)?;
                        self.held.room(&mut targets, 1)?;
                        self.held.room(&mut enters, 1)?;
                        crossings.push((next as i32, targets.len()));
                        targets.push(id);
                        enters.push(entered);
                    }
                }
            }
            self.held.room(&mut start, 1)?;
            start.push(targets.len() as i32);
            next += 1;
        }
        let graph = Graph {
            states: self.states,
            edges: Lists { start, targets },
            enters,
            roots,
            classes: self.classes,
            crossings,
            flagged,
            entered: entered_flagged,
        };
        let mut held = self.held;
        drop((self.ids, self.at, self.leaving));
        held.shrink(graph.heap_bytes());
        Ok((graph, held))
    }
}

fn read(
    model: &Model,
    from: i32,
    sources: &[i32],
    entry: Option<Entry>,
    split: &FxSet<Class>,
    work: &mut Work,
) -> Done<(Graph, Components, Ticket)> {
    let reader = Reader {
        model,
        entry,
        split,
        ids: FxMap::default(),
        classes: Vec::new(),
        states: Vec::new(),
        at: FxMap::default(),
        leaving: Vec::new(),
        held: work.ticket(),
    };
    let (graph, mut held) = reader.read(from, sources, work)?;
    let components = components_of(graph.states.len(), &graph.edges, 2, &mut held, work)?;
    Ok((graph, components, held))
}

// Sharing on a cycle through a crossing would join states of different sources into one
// component, so such a class is split into its sources.
fn crossed_cycles(graph: &Graph, components: &Components, work: &mut Work) -> Done<FxSet<Class>> {
    charge_sort(graph.crossings.len(), work)?;
    let crossed = sorted_unique(graph.crossings.iter().filter_map(|&(state, at)| {
        let component = components.of[state as usize];
        (components.of[graph.edges.targets[at] as usize] == component).then_some(component)
    }));
    let mut found = FxSet::default();
    for component in crossed {
        let members = components.members.of(component);
        work.steps(members.len())?;
        for &member in members {
            if let (_, alike @ Class::Alike(..)) = graph.classes[graph.states[member as usize].0] {
                found.insert(alike);
            }
        }
    }
    Ok(found)
}

impl Reading {
    /// `sources` ascending; a source of the walk's `into` kind stands for every source it
    /// enters. The ticket counts the reading toward the run.
    pub fn read(
        model: &Model,
        from: i32,
        sources: &[i32],
        entry: Option<Entry>,
        work: &mut Work,
    ) -> Done<(Reading, Ticket)> {
        let mut split = FxSet::default();
        // Splitting a context-free class keeps its contexts below their shadows, which may
        // put them on a crossing cycle in turn.
        let (graph, mut components, mut reading) = loop {
            let (graph, components, reading) = read(model, from, sources, entry, &split, work)?;
            let found = crossed_cycles(&graph, &components, work)?;
            if found.is_empty() {
                break (graph, components, reading);
            }
            split.extend(found);
        };
        let Graph {
            states,
            mut edges,
            mut enters,
            roots,
            classes,
            flagged,
            entered: entering,
            ..
        } = graph;
        let int = size_of::<i32>();
        work.steps(3 * states.len() + entering.len())?;
        reading.add((states.len() + 1 + entering.len()) * int)?;
        let mut start = Vec::with_capacity(states.len() + 1);
        start.push(0);
        let mut at = 0;
        for state in 0..states.len() as i32 {
            work.tick()?;
            at += entering[at..]
                .iter()
                .take_while(|&&(from, _)| from == state)
                .count();
            start.push(at as i32);
        }
        let mut targets = Vec::with_capacity(entering.len());
        for &(_, source) in &entering {
            work.tick()?;
            targets.push(source);
        }
        let entering_bytes = entering.heap_bytes();
        drop(entering);
        reading.release(entering_bytes);
        let mut entered = Lists { start, targets };
        reading.add(2 * states.len() * int)?;
        let mut own = Vec::with_capacity(states.len());
        let mut nodes: Vec<i32> = Vec::with_capacity(states.len());
        for &(class, node) in &states {
            work.tick()?;
            own.push(match classes[class].1 {
                Class::Own(source) => source,
                Class::Alike(..) => -1,
            });
            nodes.push(node);
        }
        let dropped = states.heap_bytes() + classes.heap_bytes();
        drop((states, classes));
        reading.release(dropped);
        let count = components.members.count();
        let total = edges.targets.len();
        work.steps(count + nodes.len() + total)?;
        let mut lists = work.take(2 * (count + 1 + total) * int)?;
        let mut leaving = Lists::default();
        let mut below = Lists::default();
        leaving.start.reserve_exact(count);
        below.start.reserve_exact(count);
        leaving.targets.reserve_exact(total);
        below.targets.reserve_exact(total);
        for component in 0..count as i32 {
            work.tick()?;
            let from = leaving.targets.len();
            let out = components
                .members
                .of(component)
                .iter()
                .flat_map(|&member| edges.of(member))
                .map(|&to| components.of[to as usize])
                .filter(|&to| to != component);
            leaving.targets.extend(out);
            let out = &leaving.targets[from..];
            charge_sort(out.len(), work)?;
            let at = below.targets.len();
            below.targets.extend_from_slice(out);
            let distinct = sort_dedup(&mut below.targets[at..]);
            below.targets.truncate(at + distinct);
            leaving.start.push(leaving.targets.len() as i32);
            below.start.push(below.targets.len() as i32);
        }
        fit(&mut leaving.targets, &mut lists)?;
        fit(&mut below.targets, &mut lists)?;
        for kept in [
            &mut edges.start,
            &mut edges.targets,
            &mut enters,
            &mut components.members.start,
            &mut components.members.targets,
            &mut entered.targets,
        ] {
            fit(kept, &mut reading)?;
        }
        let reading_of = Reading {
            nodes,
            own,
            edges,
            enters,
            roots,
            components,
            leaving,
            below,
            flagged,
            entered,
        };
        let bytes = reading_of.heap_bytes();
        reading.join(lists);
        reading.shrink(bytes);
        Ok((reading_of, reading))
    }

    fn component(&self, state: i32) -> usize {
        self.components.of[state as usize] as usize
    }
}

impl Relation {
    /// `targets` ascending; `unresolved` is the walk's, ascending. A reading the engine did not
    /// keep comes with the ticket that counts it, which the relation holds.
    pub fn build(
        reading: Arc<Reading>,
        holding: Option<Ticket>,
        targets: &[i32],
        unresolved: &[i32],
        work: &mut Work,
    ) -> Done<Relation> {
        work.steps(targets.len())?;
        let mut held = holding.unwrap_or_else(|| work.ticket());
        let kept = held.bytes();
        let nodes = reading.nodes.len();
        let wanting = table_bytes_for::<i32>(targets.len());
        held.resize(kept + wanting + nodes + size_of_val(targets))?;
        let wanted: FxSet<i32> = targets.iter().copied().collect();
        let hit = reaching(
            &reading.components,
            &reading.below,
            &reading.nodes,
            |node| wanted.contains(&node),
            &mut held,
            work,
        )?;
        drop(wanted);
        work.steps(reading.nodes.len())?;
        let mut marked = Vec::with_capacity(nodes);
        for node in &reading.nodes {
            work.tick()?;
            marked.push(unresolved.binary_search(node).is_ok());
        }
        let mut relation = Relation {
            reading,
            targets: targets.to_vec(),
            hit,
            unresolved: marked,
            held,
        };
        let bytes = kept + relation.heap_bytes();
        relation.held.shrink(bytes);
        Ok(relation)
    }

    fn on_path(&self, state: i32) -> bool {
        self.hit[self.component(state)]
    }

    /// The unresolved nodes its sources reach, and the flagged sources they read (§7).
    pub fn caveat(&self) -> impl Iterator<Item = i32> + '_ {
        self.nodes
            .iter()
            .zip(&self.unresolved)
            .filter(|&(_, &marked)| marked)
            .map(|(&node, _)| node)
            .chain(self.flagged.iter().flatten().copied())
            .chain(self.entered.targets.iter().copied())
    }

    pub fn counts(&self, work: &mut Work) -> Done<Vec<(i32, i32, Count)>> {
        Ok(self
            .tally(work)?
            .0
            .into_iter()
            .map(|(source, target, count, _)| (source, target, count))
            .collect())
    }

    // Per source and target with a path, the count of its paths and the most states one has.
    fn tally(&self, work: &mut Work) -> Done<(Tally, Ticket)> {
        let mut scratch = work.ticket();
        let ending = self.ending(&mut scratch, work)?;
        let mut below = Below::new(self.leaving.count(), work)?;
        let mut found = Vec::new();
        let mut held = work.ticket();
        for target in &self.targets {
            let ending = &ending[target];
            if ending.is_empty() {
                continue;
            }
            self.below_counts(ending, &mut below, work)?;
            for (source, roots) in &self.roots {
                let (total, most) = self.paths_from(roots, &below, work)?;
                if !total.is_zero() {
                    held.room(&mut found, 1)?;
                    held.add(total.heap_bytes())?;
                    found.push((*source, *target, total, most));
                }
            }
        }
        found.sort_unstable_by_key(|&(source, target, _, _)| (source, target));
        Ok((found, held))
    }

    fn ending(&self, held: &mut Ticket, work: &mut Work) -> Done<FxMap<i32, Vec<usize>>> {
        let mut ending: FxMap<i32, Vec<usize>> = FxMap::default();
        held.room(&mut ending, self.targets.len())?;
        ending.extend(self.targets.iter().map(|&target| (target, Vec::new())));
        work.steps(self.nodes.len())?;
        for (at, node) in self.nodes.iter().enumerate() {
            if let Some(ending) = ending.get_mut(node) {
                held.room(ending, 1)?;
                ending.push(self.component(at as i32));
            }
        }
        Ok(ending)
    }

    fn below_counts(&self, ending: &[usize], below: &mut Below, work: &mut Work) -> Done<()> {
        let Below {
            own,
            count,
            longest,
            held,
            limbs,
        } = below;
        own.fill(0);
        for &component in ending {
            own[component] += 1;
        }
        for component in 0..self.leaving.count() {
            work.one()?;
            let (summed, small) = self.leaving.of(component as i32).iter().fold(
                (0, Some(own[component])),
                |(summed, small), &to| match &count[to as usize] {
                    Count::Small(value) => (
                        summed + 1,
                        small
                            .map(|small| small + value)
                            .filter(|&sum| sum <= MAX_SAFE_INTEGER),
                    ),
                    big => (summed + big.words(), None),
                },
            );
            if small.is_none() {
                // A sum has at most a word more than its addends together; two live while adding.
                held.add(2 * (summed + 2) * size_of::<u64>())?;
            }
            let mut total = Count::Small(own[component]);
            let mut below = 0;
            for &to in self.leaving.of(component as i32) {
                let to = to as usize;
                work.steps(count[to].words())?;
                total = total.add(&count[to]);
                if !count[to].is_zero() {
                    below = below.max(longest[to]);
                }
            }
            longest[component] = if total.is_zero() {
                0
            } else {
                self.components.members.of(component as i32).len() + below
            };
            *limbs = *limbs + total.heap_bytes() - count[component].heap_bytes();
            count[component] = total;
            held.shrink(count.len() * Below::PER_STATE + *limbs);
        }
        Ok(())
    }

    fn paths_from(
        &self,
        roots: &[(i32, i32)],
        below: &Below,
        work: &mut Work,
    ) -> Done<(Count, usize)> {
        let mut total = Count::zero();
        let mut most = 0;
        for &(_, root) in roots {
            let component = self.component(root);
            let count = &below.count[component];
            work.steps(count.words())?;
            total = total.add(count);
            most = most.max(below.longest[component]);
        }
        Ok((total, most))
    }

    /// Visits each walked source and node of a root state that starts a path.
    pub fn each_rooted(
        &self,
        work: &mut Work,
        mut visit: impl FnMut(i32, i32) -> Done<()>,
    ) -> Done<()> {
        for (_, roots) in &self.roots {
            work.steps(roots.len())?;
            for &(walked, root) in roots {
                if self.on_path(root) {
                    visit(walked, self.nodes[root as usize])?;
                }
            }
        }
        Ok(())
    }

    /// The nodes of states with a path of 1 to `depth` edges to a target.
    pub fn within(&self, depth: Option<f64>, work: &mut Work) -> Done<(Vec<i32>, Ticket)> {
        let (size, total) = (self.nodes.len(), self.edges.targets.len());
        work.steps(size + total)?;
        let mut leading = work.ticket();
        let reversed = reverse_of(size, &self.edges, &mut leading, work)?;
        self.near_targets(&reversed, depth, work)
    }

    /// The nodes of states with a path of 1 to `depth` edges from a target.
    pub fn onward(&self, depth: Option<f64>, work: &mut Work) -> Done<(Vec<i32>, Ticket)> {
        self.near_targets(&self.edges, depth, work)
    }

    fn near_targets(
        &self,
        edges: &Lists,
        depth: Option<f64>,
        work: &mut Work,
    ) -> Done<(Vec<i32>, Ticket)> {
        let size = self.nodes.len();
        work.steps(2 * size + edges.targets.len() + self.targets.len())?;
        let mut scratch = work.take(table_bytes_for::<i32>(self.targets.len()))?;
        let targets: FxSet<i32> = self.targets.iter().copied().collect();
        let bytes = 2 * size * size_of::<u32>() + size + table_bytes::<i32>(targets.capacity());
        scratch.resize(bytes)?;
        let mut distance = vec![NONE; size];
        let mut order: Vec<i32> = Vec::with_capacity(size);
        for (state, node) in self.nodes.iter().enumerate() {
            if targets.contains(node) {
                distance[state] = 0;
                order.push(state as i32);
            }
        }
        let mut found = vec![false; size];
        let mut head = 0;
        while let Some(&state) = order.get(head) {
            head += 1;
            let length = distance[state as usize] + 1;
            if depth.is_some_and(|depth| f64::from(length) > depth) {
                break;
            }
            let next = edges.of(state);
            work.steps(next.len() + 1)?;
            for &next in next {
                found[next as usize] = true;
                if distance[next as usize] == NONE {
                    distance[next as usize] = length;
                    order.push(next);
                }
            }
        }
        drop((targets, distance, order));
        scratch.resize(size)?;
        let count = found.iter().filter(|&&found| found).count();
        let near_held = work.take(count * size_of::<i32>())?;
        let mut near = Vec::with_capacity(count);
        near.extend(
            self.nodes
                .iter()
                .zip(&found)
                .filter(|&(_, &found)| found)
                .map(|(&node, _)| node),
        );
        charge_sort(count, work)?;
        near.sort_unstable();
        near.dedup();
        Ok((near, near_held))
    }

    pub fn sources(&self) -> Vec<i32> {
        self.roots
            .iter()
            .filter(|(_, roots)| roots.iter().any(|&(_, root)| self.on_path(root)))
            .map(|&(source, _)| source)
            .collect()
    }

    /// Each source's caveat, split into what may have more and what has more.
    pub fn reaches(
        &self,
        work: &mut Work,
        split: impl Fn(Vec<i32>) -> (Vec<i32>, Vec<i32>),
    ) -> Done<Held<Reach>> {
        let size = self.below.count();
        let mut reached: Held<Vec<i32>> = Held::with_capacity(size, work)?;
        for component in 0..size {
            let members = self.components.members.of(component as i32);
            let most = members.len()
                + members
                    .iter()
                    .map(|&member| self.entered.of(member).len())
                    .sum::<usize>()
                + self
                    .below
                    .of(component as i32)
                    .iter()
                    .map(|&to| reached[to as usize].len())
                    .sum::<usize>();
            let finding = work.take(most * size_of::<i32>())?;
            let mut found: Vec<i32> = Vec::with_capacity(most);
            found.extend(
                members
                    .iter()
                    .filter(|&&member| self.unresolved[member as usize])
                    .map(|&member| self.nodes[member as usize]),
            );
            for &member in members {
                work.steps(self.entered.of(member).len())?;
                found.extend_from_slice(self.entered.of(member));
            }
            for &to in self.below.of(component as i32) {
                let to = to as usize;
                work.steps(reached[to].len() + 1)?;
                found.extend_from_slice(&reached[to]);
            }
            work.steps(found.len() + members.len())?;
            reached.push_held(sorted_unique(found), finding)?;
        }
        let mut found = Held::with_capacity(self.roots.len(), work)?;
        for ((source, roots), flagged) in self.roots.iter().zip(&self.flagged) {
            let components =
                sorted_unique(roots.iter().map(|&(_, root)| self.component(root) as i32));
            work.steps(flagged.len())?;
            let mut nodes = flagged.clone();
            for component in components {
                work.steps(reached[component as usize].len() + 1)?;
                nodes.extend_from_slice(&reached[component as usize]);
            }
            let (unresolved, incomplete) = split(sorted_unique(nodes));
            let reach = Reach {
                source: *source,
                reaches: roots.iter().any(|&(_, root)| self.on_path(root)),
                unresolved,
                incomplete,
            };
            found.push(reach)?;
        }
        Ok(found)
    }

    fn source_blocks(
        &self,
        listed: &[(i32, i32)],
        summaries: &mut Tallied<ReadSummary>,
        keeping: &mut Ticket,
        work: &mut Work,
    ) -> Done<(Vec<i32>, Tallied<BuiltBlock>)> {
        work.steps(listed.len())?;
        let mut roots_of: Tallied<Vec<i32>> = Tallied::default();
        let mut reads = Vec::new();
        for &(read, root) in listed.iter().filter(|&&(_, root)| self.on_path(root)) {
            reads.push(read);
            match summaries.map.get(&read) {
                Some(summary) => {
                    rank_of(summary, root)?;
                }
                None => roots_of.push(read, root),
            }
        }
        charge_sort(reads.len(), work)?;
        let mut reads = sorted_unique(reads);
        let mut built: Tallied<BuiltBlock> = Tallied::default();
        let mut reached: FxSet<i32> = reads.iter().copied().collect();
        let held = |summaries: &Tallied<ReadSummary>,
                    built: &Tallied<BuiltBlock>,
                    roots_of: &Tallied<Vec<i32>>,
                    reads: &Vec<i32>,
                    reached: &FxSet<i32>| {
            summaries.bytes()
                + built.bytes()
                + roots_of.bytes()
                + reads.heap_bytes()
                + reached.heap_bytes()
        };
        keeping.resize(held(summaries, &built, &roots_of, &reads, &reached))?;
        let mut at = 0;
        while at < reads.len() {
            let read = reads[at];
            at += 1;
            if !summaries.contains_key(&read) {
                let Some(roots) = roots_of.remove(&read) else {
                    return crate::work::error("A read is reached without its roots");
                };
                charge_sort(roots.len(), work)?;
                let roots = sorted_unique(roots);
                let block = self.block(read, &roots, work)?;
                for &(_, into, to) in &block.crossings {
                    if !summaries.contains_key(&into) {
                        roots_of.push(into, to);
                    }
                }
                summaries.insert(read, self.summary(&block, &roots, work)?);
                built.insert(read, block);
            }
            let crossed = &summaries.map[&read].crossed;
            work.steps(crossed.len())?;
            for &into in crossed {
                if reached.insert(into) {
                    reads.push(into);
                }
            }
            keeping.resize(held(summaries, &built, &roots_of, &reads, &reached))?;
        }
        charge_sort(reads.len(), work)?;
        reads.sort_unstable();
        Ok((reads, built))
    }

    fn listed_block(
        &self,
        read: i32,
        block: BuiltBlock,
        summaries: &FxMap<i32, ReadSummary>,
        work: &mut Work,
    ) -> Done<GraphBlock> {
        let mut crossings = Vec::with_capacity(block.crossings.len());
        for (from, into, to) in block.crossings {
            work.one()?;
            let Some(summary) = summaries.get(&into) else {
                return crate::work::error("A block crosses into a read with no summary");
            };
            crossings.push((from, into, rank_of(summary, to)?));
        }
        charge_sort(crossings.len(), work)?;
        crossings.sort_unstable();
        let nodes = block
            .states
            .into_iter()
            .map(|state| self.nodes[state as usize])
            .collect();
        Ok(GraphBlock {
            read,
            nodes,
            edges: block.edges,
            crossings,
        })
    }

    fn summary(&self, block: &BuiltBlock, roots: &[i32], work: &mut Work) -> Done<ReadSummary> {
        work.steps(block.crossings.len() + roots.len())?;
        charge_sort(block.crossings.len(), work)?;
        let crossed = sorted_unique(block.crossings.iter().map(|&(_, into, _)| into));
        let node = |state: i32| self.nodes[state as usize];
        let mut ranked = Vec::with_capacity(roots.len());
        for &root in roots {
            let Ok(at) = block
                .states
                .binary_search_by_key(&node(root), |&state| node(state))
            else {
                return crate::work::error("A read's root is not in its block");
            };
            ranked.push((root, at as u32));
        }
        Ok(ReadSummary {
            crossed,
            roots: ranked,
        })
    }

    // `read`'s states on a path, reachable from `roots` without crossing into another read.
    fn block(&self, read: i32, roots: &[i32], work: &mut Work) -> Done<BuiltBlock> {
        let mut seen: FxSet<i32> = roots.iter().copied().collect();
        let mut walk: Vec<i32> = roots.to_vec();
        let mut spanning = work.take(seen.heap_bytes() + walk.heap_bytes())?;
        while let Some(state) = walk.pop() {
            for (_, to, across) in self.next(read, state) {
                work.one()?;
                if across == read && self.on_path(to) && seen.insert(to) {
                    walk.push(to);
                    spanning.resize(seen.heap_bytes() + walk.heap_bytes())?;
                }
            }
        }
        drop(walk);
        let node = |state: i32| self.nodes[state as usize];
        let mut states: Vec<i32> = seen.into_iter().collect();
        charge_sort(states.len(), work)?;
        states.sort_unstable_by_key(|&state| node(state));
        work.steps(states.len())?;
        if states.windows(2).any(|pair| node(pair[0]) == node(pair[1])) {
            return crate::work::error("A read's block holds a node twice");
        }
        spanning.resize(states.heap_bytes())?;
        let (mut edges, mut crossings) = (Vec::new(), Vec::new());
        for (from, &state) in states.iter().enumerate() {
            for (_, to, across) in self.next(read, state) {
                work.one()?;
                if !self.on_path(to) {
                    continue;
                }
                if across == read {
                    let Ok(to) = states.binary_search_by_key(&node(to), |&state| node(state))
                    else {
                        return crate::work::error("A block's edge leaves its block");
                    };
                    edges.push((from as u32, to as u32));
                } else {
                    crossings.push((from as u32, across, to));
                }
                spanning
                    .resize(states.heap_bytes() + edges.heap_bytes() + crossings.heap_bytes())?;
            }
        }
        charge_sort(edges.len(), work)?;
        edges.sort_unstable();
        Ok(BuiltBlock {
            states,
            edges,
            crossings,
        })
    }

    /// The states and edges of every source's graph to `targets`, a subset of the relation's,
    /// ascending, with the routes that enter each source.
    pub fn explained(&self, targets: &[i32], work: &mut Work) -> Done<(Explained, Ticket)> {
        let mut scratch = work.ticket();
        let hit = reaching(
            &self.components,
            &self.below,
            &self.nodes,
            |node| targets.binary_search(&node).is_ok(),
            &mut scratch,
            work,
        )?;
        let mut roots = Vec::new();
        let mut routes = Vec::new();
        let mut routing = work.ticket();
        for (source, listed) in &self.roots {
            work.steps(listed.len())?;
            for &(read, root) in listed {
                if hit[self.component(root)] {
                    scratch.room(&mut roots, 1)?;
                    routing.room(&mut routes, 1)?;
                    roots.push((read, root));
                    routes.push((read, Route::Source(*source)));
                }
            }
        }
        let mut held = work.ticket();
        let (states, edges) = self.spanned(
            &hit,
            roots,
            &mut scratch,
            &mut held,
            work,
            |node, entered| {
                routing.room(&mut routes, 1)?;
                routes.push((entered, Route::Crossing(node)));
                Ok(())
            },
        )?;
        held.join(routing);
        charge_sort(routes.len(), work)?;
        routes.sort_unstable();
        routes.dedup();
        Ok((
            Explained {
                states,
                edges,
                routes,
            },
            held,
        ))
    }

    // The states in components `hit` marks reachable from `roots`, in position order, and the
    // edges between them as indices, telling `crossed` each crossing's node and the source it
    // enters.
    fn spanned(
        &self,
        hit: &[bool],
        roots: Vec<(i32, i32)>,
        roots_held: &mut Ticket,
        out: &mut Ticket,
        work: &mut Work,
        mut crossed: impl FnMut(i32, i32) -> Done<()>,
    ) -> Done<SpannedGraph> {
        let mut spanning = work.ticket();
        let mut seen: FxSet<(i32, i32)> = FxSet::default();
        spanning.room(&mut seen, roots.len())?;
        seen.extend(roots.iter().copied());
        let mut walk = roots;
        walk.clear();
        walk.extend(seen.iter().copied());
        while let Some((read, state)) = walk.pop() {
            for (_, to, read) in self.next(read, state) {
                work.one()?;
                if hit[self.component(to)] && !seen.contains(&(read, to)) {
                    spanning.room(&mut seen, 1)?;
                    roots_held.room(&mut walk, 1)?;
                    seen.insert((read, to));
                    walk.push((read, to));
                }
            }
        }
        let mut ids: Vec<(i32, i32)> = Vec::new();
        spanning.room(&mut ids, seen.len())?;
        ids.extend(seen.iter().copied());
        drop(seen);
        spanning.shrink(ids.heap_bytes());
        charge_sort(ids.len(), work)?;
        ids.sort_unstable_by_key(|&(read, state)| (read, self.nodes[state as usize]));
        let mut index: FxMap<(i32, i32), usize> = FxMap::default();
        spanning.room(&mut index, ids.len())?;
        index.extend(ids.iter().enumerate().map(|(at, &id)| (id, at)));
        let mut edges = Vec::new();
        for (from, &(read, state)) in ids.iter().enumerate() {
            for (edge, to, read) in self.next(read, state) {
                work.one()?;
                if let Some(&to) = index.get(&(read, to)) {
                    out.room(&mut edges, 1)?;
                    edges.push((from, to));
                    if self.enters[edge] != -1 {
                        crossed(self.nodes[state as usize], read)?;
                    }
                }
            }
        }
        charge_sort(edges.len(), work)?;
        edges.sort_unstable();
        out.add(ids.len() * size_of::<(i32, i32)>())?;
        let states = ids
            .iter()
            .map(|&(read, state)| (read, self.nodes[state as usize]))
            .collect();
        Ok((states, edges))
    }

    fn next(&self, read: i32, state: i32) -> impl Iterator<Item = (usize, i32, i32)> + '_ {
        let from = self.edges.start[state as usize] as usize;
        self.edges
            .of(state)
            .iter()
            .enumerate()
            .map(move |(at, &to)| (from + at, to, self.read_across(from + at, read)))
    }

    // The source a state is read under across an edge entry: the one a crossing enters.
    fn read_across(&self, edge: usize, read: i32) -> i32 {
        match self.enters[edge] {
            -1 => read,
            entered => entered,
        }
    }
}

fn rank_of(summary: &ReadSummary, state: i32) -> Done<u32> {
    match summary
        .roots
        .binary_search_by_key(&state, |&(root, _)| root)
    {
        Ok(at) => Ok(summary.roots[at].1),
        Err(_) => {
            crate::work::error("A path enters a read at a state that is no root of its block")
        }
    }
}

fn sort_dedup(values: &mut [i32]) -> usize {
    values.sort_unstable();
    let mut kept = 0;
    for at in 0..values.len() {
        if kept == 0 || values[at] != values[kept - 1] {
            values[kept] = values[at];
            kept += 1;
        }
    }
    kept
}

// Per component, whether it reaches a state whose node is a target.
fn reaching(
    components: &Components,
    below: &Lists,
    nodes: &[i32],
    is_target: impl Fn(i32) -> bool,
    held: &mut Ticket,
    work: &mut Work,
) -> Done<Vec<bool>> {
    held.add(below.count())?;
    let mut hit = vec![false; below.count()];
    for component in 0..below.count() {
        let members = components.members.of(component as i32);
        let below = below.of(component as i32);
        work.steps(members.len() + below.len())?;
        hit[component] = members
            .iter()
            .any(|&member| is_target(nodes[member as usize]))
            || below.iter().any(|&to| hit[to as usize]);
    }
    Ok(hit)
}

const NONE: u32 = u32::MAX;

// §4.5's canonical routes from a state a path enters a component at: a prefix of a canonical
// route is canonical, so they form a tree, found breadth first taking each state's least next
// states first. A condensed path is a path over places of these trees.
#[derive(Default)]
struct Trees {
    // Per place, its state, the edge entry reaching it or `NONE` at a tree's root, and where
    // its children's places end.
    order: Vec<i32>,
    edge: Vec<u32>,
    kids: Vec<u32>,
}

impl Trees {
    fn size(&self) -> usize {
        self.order.len()
    }

    fn bytes(&self) -> usize {
        self.order.heap_bytes() + self.edge.heap_bytes() + self.kids.heap_bytes()
    }

    // Breadth first, a place's children follow its previous place's, and a root's follow it.
    fn kids(&self, place: usize) -> Range<u32> {
        let first = if self.edge[place] == NONE {
            place as u32 + 1
        } else {
            self.kids[place - 1]
        };
        first..self.kids[place]
    }
}

struct Routes {
    trees: Trees,
    // Per component, its trees' places, which follow one another.
    of_component: Vec<(u32, u32)>,
    // Per state, the place of the tree it is the root of, or `NONE`.
    root: Vec<u32>,
    // Per state, the edge entries leaving its component for a tree, with the tree's root.
    exits: Lists,
    exit_roots: Vec<u32>,
    held: Ticket,
}

impl Routes {
    fn counted(&mut self) -> Done<()> {
        let bytes = self.trees.bytes()
            + self.of_component.heap_bytes()
            + self.root.heap_bytes()
            + self.exits.heap_bytes()
            + self.exit_roots.heap_bytes();
        self.held.resize(bytes)
    }

    fn exits(&self, state: i32) -> impl Iterator<Item = (usize, u32)> + '_ {
        let from = self.exits.start[state as usize] as usize;
        self.exits
            .of(state)
            .iter()
            .zip(&self.exit_roots[from..])
            .map(|(&edge, &root)| (edge as usize, root))
    }
}

#[derive(Clone, Copy)]
struct Step {
    source: i32,
    node: i32,
    edge: u32,
    place: u32,
    // Parallel list entries to this state, which lead to the same place.
    count: u32,
}

// B3: the steps listing the first `cap` of each count's paths, of at most `longest` states
// each, can take.
struct Bound {
    most: BigUint,
    steps: BigUint,
}

impl Bound {
    fn new(cap: usize) -> Bound {
        Bound {
            most: BigUint::from(cap),
            steps: BigUint::ZERO,
        }
    }

    fn add(&mut self, count: &Count, longest: usize) {
        self.steps += count.big().min(self.most.clone()) * (2 * longest as u128 + 1);
    }

    fn afforded(&self, work: &Work) -> Done<()> {
        if affords(work, &self.steps) {
            Ok(())
        } else {
            Err(listing_error(&self.steps, work.left()))
        }
    }
}

fn afford<'a>(
    counts: impl Iterator<Item = (&'a Count, usize)>,
    cap: usize,
    work: &mut Work,
) -> Done<()> {
    let mut bound = Bound::new(cap);
    for (count, longest) in counts {
        bound.add(count, longest);
    }
    bound.afforded(work)
}

fn listing_error(bound: &BigUint, left: f64) -> Fail {
    Fail::Steps(format!(
        "These paths need up to {} steps; {} are left",
        sized(bound),
        number(left)
    ))
}

impl Relation {
    fn at(&self, source: i32) -> usize {
        self.roots
            .binary_search_by_key(&source, |&(source, _)| source)
            .expect("a source of the relation")
    }

    /// Per source and target with a path, its paths as places (§6) and their exact count.
    pub fn all(&self, work: &mut Work) -> Done<Placed> {
        let (tally, mut tallied) = self.tally(work)?;
        let mut items = Held::with_capacity(tally.len(), work)?;
        let mut sources = Held::new(work);
        let mut counts = Counted::new(Counts::default(), work)?;
        for (source, target, count, _) in tally {
            if sources.last().is_none_or(|&(last, _)| last != source) {
                sources.push((source, 0))?;
            }
            items.push(((sources.len() as u32 - 1, target), 0))?;
            let bytes = count.heap_bytes();
            counts.grow(work, |counts, held, _| counts.push(count, held))?;
            tallied.release(bytes);
        }
        drop(tallied);
        let routes = self.routes(work)?;
        let is_target = |node| self.targets.binary_search(&node).is_ok();
        let reached = self.reached(&routes, is_target, work)?;
        let mut placing = Placing::new(self, &routes, reached, work)?;
        let (mut items, _items) = items.into_parts();
        let (mut sources, mut held_sources) = sources.into_parts();
        let mut starts: Held<u32> = Held::new(work);
        let groups = items.chunk_by_mut(|a, b| a.0.0 == b.0.0);
        for (group, (source, starts_end)) in groups.zip(&mut sources) {
            let first = placing.starts(&self.roots[self.at(*source)].1, work)?;
            starts.extend_from_slice(&first)?;
            let Ok(end) = u32::try_from(starts.len()) else {
                return crate::work::error("More starts than an index can name");
            };
            *starts_end = end;
            for item in group {
                item.1 = placing.places.len() as u32;
            }
        }
        let (mut places, mut next, mut held) = placing.into_parts()?;
        drop(routes);
        let (mut starts, mut held_starts) = starts.into_parts();
        fit(&mut places, &mut held)?;
        fit(&mut next, &mut held)?;
        fit(&mut starts, &mut held_starts)?;
        fit(&mut sources, &mut held_sources)?;
        Ok(Placed {
            places,
            next,
            sources,
            items,
            starts,
            counts: counts.into_inner(),
        })
    }

    /// Per source and target with a path, its first `cap` paths in path order (§4.4), as
    /// chains, bounded before any is listed (B3).
    pub fn shortest(&self, cap: usize, work: &mut Work) -> Done<Chained<(i32, i32)>> {
        let (tally, tallied) = self.tally(work)?;
        afford(
            tally.iter().map(|(_, _, count, longest)| (count, *longest)),
            cap,
            work,
        )?;
        let mut shared = Shared::new(self, work)?;
        let pairs = || -> Vec<(i32, i32)> {
            tally
                .iter()
                .map(|&(source, target, _, _)| (target, source))
                .collect()
        };
        let mut pairs = Counted::build(tally.len() * size_of::<(i32, i32)>(), pairs, work)?;
        drop(tally);
        drop(tallied);
        charge_sort(pairs.len(), work)?;
        pairs.update(work, |pairs, _| {
            pairs.sort_unstable();
            Ok(())
        })?;
        let mut listing = Listing::new(pairs.len(), true, work)?;
        for group in pairs.chunk_by(|a, b| a.0 == b.0) {
            listing.chains.group();
            let target = group[0].0;
            let _lists = work.take(group.len() * size_of::<&[(i32, i32)]>())?;
            let mut lists: Vec<&[(i32, i32)]> = Vec::with_capacity(group.len());
            lists.extend(
                group
                    .iter()
                    .map(|&(_, source)| self.roots[self.at(source)].1.as_slice()),
            );
            let is_target = |node| node == target;
            let lister = Lister::new(self, &mut shared, is_target, cap, &lists, work)?;
            let mut suffixes = Suffixes::new(lister, work);
            for &(_, source) in group {
                suffixes.paths(&self.roots[self.at(source)].1, &mut listing.chains, work)?;
                listing.close((source, target))?;
            }
        }
        drop(shared);
        listing.items.sort_unstable_by_key(|&(of, _, _)| of);
        listing.chained(work)
    }

    /// Per package, and per source with `by_source`, the first `cap` paths in path order to any
    /// of its dependencies (§5), as chains, bounded before any is listed (B3). Dependencies
    /// ascending.
    pub fn why(
        &self,
        packages: &[(i32, &[i32])],
        cap: usize,
        total: bool,
        by_source: bool,
        work: &mut Work,
    ) -> Done<Why> {
        let mut scratch = work.ticket();
        let ending = self.ending(&mut scratch, work)?;
        let mut merged = Vec::new();
        let sources: Vec<Partition> = if by_source {
            scratch.add(self.roots.len() * size_of::<Partition>())?;
            self.roots
                .iter()
                .map(|(source, roots)| (Some(*source), roots.as_slice()))
                .collect()
        } else {
            let all = self.roots.iter().map(|(_, roots)| roots.len()).sum();
            scratch.room(&mut merged, all)?;
            scratch.add(size_of::<Partition>())?;
            merged.extend(
                self.roots
                    .iter()
                    .flat_map(|(_, roots)| roots.iter().copied()),
            );
            charge_sort(merged.len(), work)?;
            merged.sort_unstable();
            merged.dedup();
            vec![(None, merged.as_slice())]
        };
        let mut below = Below::new(self.leaving.count(), work)?;
        let mut ends = Vec::new();
        let mut partitions: Held<(u32, u32)> = Held::new(work);
        let mut totals = Counted::new(Counts::default(), work)?;
        let mut bound = Bound::new(cap);
        for (package, &(_, dependencies)) in packages.iter().enumerate() {
            work.steps(dependencies.len())?;
            ends.clear();
            let ending_here = dependencies
                .iter()
                .filter_map(|dependency| ending.get(dependency))
                .map(Vec::len)
                .sum();
            scratch.room(&mut ends, ending_here)?;
            ends.extend(
                dependencies
                    .iter()
                    .filter_map(|dependency| ending.get(dependency))
                    .flatten(),
            );
            if ends.is_empty() {
                continue;
            }
            self.below_counts(&ends, &mut below, work)?;
            for (source, &(_, roots)) in sources.iter().enumerate() {
                let (count, longest) = self.paths_from(roots, &below, work)?;
                if count.is_zero() {
                    continue;
                }
                bound.add(&count, longest);
                partitions.push((package as u32, source as u32))?;
                if total {
                    totals.grow(work, |totals, held, _| totals.push(count, held))?;
                }
            }
        }
        drop(below);
        bound.afforded(work)?;
        let apart = targets_disjoint(packages, &partitions, work)?;
        let mut shared = Shared::new(self, work)?;
        let mut listing = Listing::new(partitions.len(), apart, work)?;
        for group in partitions.chunk_by(|a, b| a.0 == b.0) {
            listing.chains.group();
            let dependencies = packages[group[0].0 as usize].1;
            let is_target = |node| dependencies.binary_search(&node).is_ok();
            let lists: Vec<&[(i32, i32)]> = group
                .iter()
                .map(|&(_, source)| sources[source as usize].1)
                .collect();
            let lister = Lister::new(self, &mut shared, is_target, cap, &lists, work)?;
            let mut suffixes = Suffixes::new(lister, work);
            for &(package, source) in group {
                let (source, roots) = sources[source as usize];
                suffixes.paths(roots, &mut listing.chains, work)?;
                listing.close((packages[package as usize].0, source))?;
            }
        }
        drop(shared);
        Ok(Why {
            chained: listing.chained(work)?,
            totals: total.then(|| totals.into_inner()),
        })
    }

    fn routes(&self, work: &mut Work) -> Done<Routes> {
        let count = self.below.count();
        let states = self.nodes.len();
        let _depth = work.take(states * size_of::<u32>())?;
        let mut depth = vec![NONE; states];
        work.steps(2 * (states + self.edges.targets.len()))?;
        let rooted: usize = self.roots.iter().map(|(_, roots)| roots.len()).sum();
        let _entries =
            work.take((rooted + self.edges.targets.len()) * size_of::<(usize, i32)>())?;
        let mut entries: Vec<(usize, i32)> = self
            .roots
            .iter()
            .flat_map(|(_, roots)| roots.iter().map(|&(_, root)| root))
            .chain(
                (0..states as i32)
                    .flat_map(|state| self.edges.of(state).iter().map(move |&to| (state, to)))
                    .filter(|&(state, to)| self.component(state) != self.component(to))
                    .map(|(_, to)| to),
            )
            .filter(|&state| self.on_path(state))
            .map(|state| (self.component(state), state))
            .collect();
        charge_sort(entries.len(), work)?;
        entries.sort_unstable();
        entries.dedup();
        let held = work
            .take(count * size_of::<(u32, u32)>() + states * size_of::<u32>() + size_of::<i32>())?;
        let mut routes = Routes {
            trees: Trees::default(),
            of_component: vec![(0, 0); count],
            root: vec![NONE; states],
            exits: Lists {
                start: vec![0],
                targets: Vec::new(),
            },
            exit_roots: Vec::new(),
            held,
        };
        for &(component, entry) in &entries {
            let first = routes.trees.size() as u32;
            routes.root[entry as usize] = first;
            self.tree(
                entry,
                |_, _| true,
                &mut depth,
                &mut routes.trees,
                &mut routes.held,
                work,
            )?;
            for &state in &routes.trees.order[first as usize..] {
                depth[state as usize] = NONE;
            }
            let end = routes.trees.size() as u32;
            let span = &mut routes.of_component[component];
            if span.0 == span.1 {
                span.0 = first;
            }
            span.1 = end;
        }
        routes.held.room(&mut routes.exits.start, states)?;
        for state in 0..states as i32 {
            let first = self.edges.start[state as usize] as usize;
            for (at, &to) in self.edges.of(state).iter().enumerate() {
                let root = routes.root[to as usize];
                if root != NONE && self.component(to) != self.component(state) {
                    routes.held.room(&mut routes.exits.targets, 1)?;
                    routes.held.room(&mut routes.exit_roots, 1)?;
                    routes.exits.targets.push((first + at) as i32);
                    routes.exit_roots.push(root);
                }
            }
            routes.exits.start.push(routes.exits.targets.len() as i32);
        }
        routes.counted()?;
        Ok(routes)
    }

    // Adds `entry`'s tree of the states `admits` takes at their distance from it, leaving
    // those distances in `depth`, which holds `NONE` at the rest of its component.
    fn tree(
        &self,
        entry: i32,
        admits: impl Fn(u32, i32) -> bool,
        depth: &mut [u32],
        trees: &mut Trees,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<()> {
        let component = self.component(entry);
        let mut head = trees.size();
        held.room(&mut trees.order, 1)?;
        held.room(&mut trees.edge, 1)?;
        trees.order.push(entry);
        trees.edge.push(NONE);
        depth[entry as usize] = 0;
        let mut found = Vec::new();
        let mut finding = work.ticket();
        while head < trees.size() {
            let state = trees.order[head];
            let next = depth[state as usize] + 1;
            let first = self.edges.start[state as usize] as usize;
            let out = self.edges.of(state);
            work.steps(out.len() + 1)?;
            found.clear();
            finding.room(&mut found, out.len())?;
            for (at, &to) in out.iter().enumerate() {
                if self.component(to) == component && depth[to as usize] == NONE && admits(next, to)
                {
                    found.push((
                        self.own[to as usize],
                        self.nodes[to as usize],
                        first + at,
                        to,
                    ));
                }
            }
            charge_sort(found.len(), work)?;
            found.sort_unstable();
            held.room(&mut trees.order, found.len())?;
            held.room(&mut trees.edge, found.len())?;
            for &(_, _, at, to) in &found {
                if depth[to as usize] == NONE {
                    depth[to as usize] = next;
                    trees.order.push(to);
                    trees.edge.push(at as u32);
                }
            }
            if trees.size() >= NONE as usize {
                return crate::work::error("More places than an index can name");
            }
            held.room(&mut trees.kids, 1)?;
            trees.kids.push(trees.size() as u32);
            head += 1;
        }
        Ok(())
    }

    // Per place, a bit set when it reaches a target.
    fn reached(
        &self,
        routes: &Routes,
        is_target: impl Fn(i32) -> bool,
        work: &mut Work,
    ) -> Done<Vec<u64>> {
        work.steps(routes.trees.size())?;
        let mut held = work.ticket();
        let hit = reaching(
            &self.components,
            &self.below,
            &self.nodes,
            &is_target,
            &mut held,
            work,
        )?;
        held.add(routes.trees.size().div_ceil(64) * size_of::<u64>())?;
        let mut reached = vec![0u64; routes.trees.size().div_ceil(64)];
        for (component, &(start, end)) in routes.of_component.iter().enumerate() {
            if !hit[component] {
                continue;
            }
            for place in (start as usize..end as usize).rev() {
                let state = routes.trees.order[place];
                let mut found = is_target(self.nodes[state as usize]);
                let next = routes
                    .trees
                    .kids(place)
                    .chain(routes.exits(state).map(|(_, root)| root));
                for next in next {
                    work.one()?;
                    found |= is_set(&reached, next);
                }
                if found {
                    reached[place / 64] |= 1 << (place % 64);
                }
            }
        }
        drop(held);
        Ok(reached)
    }
}

fn is_set(bits: &[u64], at: u32) -> bool {
    bits[at as usize / 64] & 1 << (at % 64) != 0
}

// The chains built so far, each once by its state and next chain, and the paths listed.
struct Chains {
    chains: Vec<Chain>,
    ids: HashTable<u32>,
    // A chain ends at its group's target, so groups that share none share no chain.
    apart: bool,
    paths: Vec<u32>,
    held: Ticket,
}

impl Chains {
    fn counted(&mut self) -> Done<()> {
        let bytes = self.chains.heap_bytes() + self.ids.allocation_size() + self.paths.heap_bytes();
        self.held.resize(bytes)
    }

    fn group(&mut self) {
        if self.apart {
            self.ids.clear();
        }
    }

    fn id(&mut self, chain: Chain, work: &mut Work) -> Done<u32> {
        work.one()?;
        let grew = table_room(&self.ids, &mut self.held)?;
        let chains = &self.chains;
        let hash = FxBuildHasher.hash_one(chain);
        let vacant = match self.ids.entry(
            hash,
            |&id| chains[id as usize] == chain,
            |&id| FxBuildHasher.hash_one(chains[id as usize]),
        ) {
            Slot::Occupied(found) => {
                let id = *found.get();
                if grew {
                    self.counted()?;
                }
                return Ok(id);
            }
            Slot::Vacant(vacant) => vacant,
        };
        let id = self.chains.len() as u32;
        if id == NONE {
            return crate::work::error("More chains than an id can name");
        }
        vacant.insert(id);
        grow(&mut self.chains, 1, &mut self.held)?;
        self.chains.push(chain);
        self.counted().map(|()| id)
    }

    fn path(&mut self, id: u32, copies: usize, work: &mut Work) -> Done<()> {
        work.steps(copies)?;
        self.held.room(&mut self.paths, copies)?;
        self.paths.extend(std::iter::repeat_n(id, copies));
        self.counted()
    }
}

// The chains and the items listing paths through them, each item's key and its paths' span.
struct Listing<K> {
    chains: Chains,
    items: Vec<(K, u32, u32)>,
    held: Ticket,
}

impl<K: HeapBytes> Listing<K> {
    fn new(items: usize, apart: bool, work: &mut Work) -> Done<Listing<K>> {
        let mut chains = Chains {
            chains: Vec::new(),
            ids: HashTable::new(),
            apart,
            paths: Vec::new(),
            held: work.ticket(),
        };
        chains.counted()?;
        let items = Vec::with_capacity(items);
        let held = work.take(items.heap_bytes())?;
        Ok(Listing {
            chains,
            items,
            held,
        })
    }

    fn close(&mut self, of: K) -> Done<()> {
        let Ok(end) = u32::try_from(self.chains.paths.len()) else {
            return crate::work::error("More paths than an index can name");
        };
        let start = self.items.last().map_or(0, |&(_, _, end)| end);
        self.held.room(&mut self.items, 1)?;
        self.items.push((of, start, end));
        self.held.resize(self.items.heap_bytes())
    }

    // §6's numbering: items in order, each path from its last state back, each chain no
    // earlier path listed takes the next id. Every chain was built for a listed path.
    fn chained(self, work: &mut Work) -> Done<Chained<K>> {
        let Listing {
            chains:
                Chains {
                    mut chains,
                    ids,
                    paths,
                    held: mut building,
                    ..
                },
            mut items,
            held: _listing,
        } = self;
        drop(ids);
        let mut renamed = vec![NONE; chains.len()];
        let mut listed = Vec::with_capacity(paths.len());
        building.resize(
            chains.heap_bytes() + renamed.heap_bytes() + paths.heap_bytes() + listed.heap_bytes(),
        )?;
        let mut next = 0u32;
        for item in &mut items {
            let (_, start, end) = *item;
            for &head in &paths[start as usize..end as usize] {
                let mut fresh = 0;
                let mut at = head;
                while at != NONE && renamed[at as usize] == NONE {
                    work.one()?;
                    fresh += 1;
                    at = chains[at as usize].next;
                }
                let mut at = head;
                for id in (next..next + fresh).rev() {
                    renamed[at as usize] = id;
                    at = chains[at as usize].next;
                }
                next += fresh;
                listed.push(renamed[head as usize]);
            }
            (item.1, item.2) = (next, listed.len() as u32);
        }
        drop(paths);
        if next as usize != chains.len() {
            return crate::work::error("A chain is built for no listed path");
        }
        work.steps(2 * chains.len())?;
        for chain in &mut chains {
            if let Some(next) = chain.next() {
                chain.next = renamed[next as usize];
            }
        }
        for at in 0..chains.len() {
            while renamed[at] as usize != at {
                let to = renamed[at] as usize;
                chains.swap(at, to);
                renamed.swap(at, to);
            }
        }
        Ok(Chained {
            chains,
            paths: listed,
            items,
        })
    }
}

// The places built so far, each once by its state and next places, and the place each route
// place under a read was built as, which has that read.
struct Placing<'a> {
    relation: &'a Relation,
    routes: &'a Routes,
    reached: Vec<u64>,
    places: Vec<Place>,
    next: Vec<u32>,
    ids: HashTable<u32>,
    built: HashTable<(u32, u32)>,
    // Depth first, the open route places, each one's next route places by state, and the
    // places built for them.
    open: Vec<Open>,
    following: Vec<(i32, i32, u32)>,
    found: Vec<u32>,
    held: Ticket,
}

struct Open {
    read: i32,
    route: u32,
    at: usize,
    end: usize,
    found: usize,
}

impl<'a> Placing<'a> {
    fn new(
        relation: &'a Relation,
        routes: &'a Routes,
        reached: Vec<u64>,
        work: &mut Work,
    ) -> Done<Placing<'a>> {
        let mut placing = Placing {
            relation,
            routes,
            reached,
            places: Vec::new(),
            next: Vec::new(),
            ids: HashTable::new(),
            built: HashTable::new(),
            open: Vec::new(),
            following: Vec::new(),
            found: Vec::new(),
            held: work.ticket(),
        };
        placing.counted()?;
        Ok(placing)
    }

    fn counted(&mut self) -> Done<()> {
        let bytes = self.reached.heap_bytes()
            + self.places.heap_bytes()
            + self.next.heap_bytes()
            + self.ids.allocation_size()
            + self.built.allocation_size()
            + self.open.capacity() * size_of::<Open>()
            + self.following.heap_bytes()
            + self.found.heap_bytes();
        self.held.resize(bytes)
    }

    // The places and their next places, still counted by the ticket.
    fn into_parts(self) -> Done<(Vec<Place>, Vec<u32>, Ticket)> {
        let Placing {
            places,
            next,
            mut held,
            ..
        } = self;
        held.resize(places.heap_bytes() + next.heap_bytes())?;
        Ok((places, next, held))
    }

    fn node(&self, route: u32) -> i32 {
        self.relation.nodes[self.routes.trees.order[route as usize] as usize]
    }

    fn reaches(&self, route: u32) -> bool {
        is_set(&self.reached, route)
    }

    fn starts(&mut self, roots: &[(i32, i32)], work: &mut Work) -> Done<Vec<u32>> {
        let mut starts = Vec::new();
        for &(read, root) in roots {
            work.one()?;
            let route = self.routes.root[root as usize];
            if route != NONE && self.reaches(route) {
                starts.push((read, self.node(route), route));
            }
        }
        charge_sort(starts.len(), work)?;
        starts.sort_unstable();
        starts
            .into_iter()
            .map(|(read, _, route)| self.place(read, route, work))
            .collect()
    }

    fn built(&self, read: i32, route: u32) -> Option<u32> {
        let places = &self.places;
        self.built
            .find(FxBuildHasher.hash_one((read, route)), |&(r, id)| {
                (places[id as usize].read, r) == (read, route)
            })
            .map(|&(_, id)| id)
    }

    // §6's numbering: depth first along each place's next places, a place takes the next id
    // after them unless an equal one has one.
    fn place(&mut self, read: i32, route: u32, work: &mut Work) -> Done<u32> {
        if let Some(id) = self.built(read, route) {
            return Ok(id);
        }
        self.open(read, route, work)?;
        loop {
            let top = self.open.last_mut().expect("an open place");
            if top.at < top.end {
                let (read, _, route) = self.following[top.at];
                top.at += 1;
                match self.built(read, route) {
                    Some(id) => {
                        self.held.room(&mut self.found, 1)?;
                        self.found.push(id);
                    }
                    None => self.open(read, route, work)?,
                }
                self.counted()?;
                continue;
            }
            let Open {
                read, route, found, ..
            } = self.open.pop().expect("an open place");
            let id = self.close(read, route, found, work)?;
            self.found.truncate(found);
            let following = self.open.last().map_or(0, |top| top.end);
            self.following.truncate(following);
            table_room(&self.built, &mut self.held)?;
            let places = &self.places;
            self.built.insert_unique(
                FxBuildHasher.hash_one((read, route)),
                (route, id),
                |&(r, id)| FxBuildHasher.hash_one((places[id as usize].read, r)),
            );
            self.counted()?;
            if self.open.is_empty() {
                return Ok(id);
            }
            self.held.room(&mut self.found, 1)?;
            self.found.push(id);
        }
    }

    fn open(&mut self, read: i32, route: u32, work: &mut Work) -> Done<()> {
        let routes = self.routes;
        let relation = self.relation;
        let start = self.following.len();
        let trees = &routes.trees;
        for kid in trees.kids(route as usize) {
            work.one()?;
            if self.reaches(kid) {
                let read = relation.read_across(trees.edge[kid as usize] as usize, read);
                self.held.room(&mut self.following, 1)?;
                self.following.push((read, self.node(kid), kid));
            }
        }
        for (at, root) in routes.exits(trees.order[route as usize]) {
            work.one()?;
            if self.reaches(root) {
                let read = relation.read_across(at, read);
                self.held.room(&mut self.following, 1)?;
                self.following.push((read, self.node(root), root));
            }
        }
        charge_sort(self.following.len() - start, work)?;
        self.following[start..].sort_unstable();
        self.held.room(&mut self.open, 1)?;
        self.open.push(Open {
            read,
            route,
            at: start,
            end: self.following.len(),
            found: self.found.len(),
        });
        Ok(())
    }

    fn close(&mut self, read: i32, route: u32, found: usize, work: &mut Work) -> Done<u32> {
        let node = self.node(route);
        work.steps(self.found.len() - found + 1)?;
        table_room(&self.ids, &mut self.held)?;
        let next = &self.found[found..];
        let (places, edges) = (&self.places, &self.next);
        let of = |id: u32| {
            let place = places[id as usize];
            (place.read, place.node, next_of(places, edges, id as usize))
        };
        let hash = FxBuildHasher.hash_one((read, node, next));
        let vacant = match self.ids.entry(
            hash,
            |&id| of(id) == (read, node, next),
            |&id| FxBuildHasher.hash_one(of(id)),
        ) {
            Slot::Occupied(found) => return Ok(*found.get()),
            Slot::Vacant(vacant) => vacant,
        };
        // Below `NONE`, so the number of places fits too.
        let id = u32::try_from(self.places.len())
            .ok()
            .filter(|&id| id != NONE);
        let end = u32::try_from(self.next.len() + next.len()).ok();
        let (Some(id), Some(end)) = (id, end) else {
            return crate::work::error("More places than an id can name");
        };
        vacant.insert(id);
        let more = next.len();
        grow(&mut self.next, more, &mut self.held)?;
        grow(&mut self.places, 1, &mut self.held)?;
        let next = &self.found[found..];
        self.next.extend_from_slice(next);
        self.places.push(Place { read, node, end });
        Ok(id)
    }
}

// A place's paths of `size` states under one read, in path order, as chains with their
// copies, at most `cap` copies in all, built only as far as asked. `steps` is `None` until
// first stepped and empty once done.
struct Suffix {
    source: i32,
    place: u32,
    size: u32,
    step: u32,
    inner: u32,
    total: u64,
    steps: Option<Vec<Step>>,
    found: Vec<(u32, u64)>,
}

impl Suffix {
    fn bytes(&self) -> usize {
        self.steps.heap_bytes() + self.found.heap_bytes()
    }

    fn done(&self) -> bool {
        self.steps.as_ref().is_some_and(Vec::is_empty)
    }

    fn finish(&mut self) {
        self.steps = Some(Vec::new());
    }
}

enum Advance {
    Moved,
    Stepped,
    Needs(usize),
}

// One target set's suffixes, shared by every path that reaches the same place with as many
// states left.
struct Suffixes<'a> {
    lister: Lister<'a>,
    at: HashTable<u32>,
    suffixes: Vec<Suffix>,
    stack: Vec<usize>,
    within: usize,
    held: Ticket,
}

impl<'a> Suffixes<'a> {
    fn new(lister: Lister<'a>, work: &Work) -> Suffixes<'a> {
        Suffixes {
            lister,
            at: HashTable::new(),
            suffixes: Vec::new(),
            stack: Vec::new(),
            within: 0,
            held: work.ticket(),
        }
    }

    // A source's first `cap` paths, a path once per copy. Lengths ascending, and each length's
    // paths depth first in least next state order, is path order.
    fn paths(&mut self, roots: &[(i32, i32)], chains: &mut Chains, work: &mut Work) -> Done<()> {
        let (starts, sizes) = self.lister.starts(roots, work)?;
        let cap = self.lister.cap;
        let mut listed = 0;
        for (size, at) in sizes {
            if listed == cap {
                break;
            }
            let suffix = self.suffix(starts[at].source, starts[at].place, size)?;
            let mut index = 0;
            while listed < cap && self.reach(suffix, index, chains, work)? {
                let (id, copies) = self.suffixes[suffix].found[index];
                let copies = (cap - listed).min(copies as usize);
                chains.path(id, copies, work)?;
                listed += copies;
                index += 1;
            }
        }
        Ok(())
    }

    fn suffix(&mut self, source: i32, place: u32, size: u32) -> Done<usize> {
        let key = |suffix: &Suffix| (suffix.source, suffix.place, suffix.size);
        let suffixes = &self.suffixes;
        let vacant = match self.at.entry(
            FxBuildHasher.hash_one((source, place, size)),
            |&at| key(&suffixes[at as usize]) == (source, place, size),
            |&at| FxBuildHasher.hash_one(key(&suffixes[at as usize])),
        ) {
            Slot::Occupied(found) => return Ok(*found.get() as usize),
            Slot::Vacant(vacant) => vacant,
        };
        let at = self.suffixes.len();
        if at >= NONE as usize {
            return crate::work::error("More suffixes than an index can name");
        }
        vacant.insert(at as u32);
        self.suffixes.push(Suffix {
            source,
            place,
            size,
            step: 0,
            inner: 0,
            total: 0,
            steps: None,
            found: Vec::new(),
        });
        self.counted()?;
        Ok(at)
    }

    fn counted(&mut self) -> Done<()> {
        let bytes = self.at.allocation_size()
            + self.suffixes.capacity() * size_of::<Suffix>()
            + self.stack.heap_bytes()
            + self.within;
        self.held.resize(bytes)
    }

    // Builds suffix `at` only as far as its `index`th chain.
    fn reach(
        &mut self,
        at: usize,
        index: usize,
        chains: &mut Chains,
        work: &mut Work,
    ) -> Done<bool> {
        self.stack.clear();
        while self.suffixes[at].found.len() <= index && !self.suffixes[at].done() {
            let top = self.stack.last().copied().unwrap_or(at);
            match self.advance(top, chains, work)? {
                Advance::Needs(next) => self.stack.push(next),
                Advance::Moved if top != at => {
                    self.stack.pop();
                }
                Advance::Moved | Advance::Stepped => {}
            }
        }
        Ok(index < self.suffixes[at].found.len())
    }

    fn advance(&mut self, at: usize, chains: &mut Chains, work: &mut Work) -> Done<Advance> {
        let before = self.suffixes[at].bytes();
        let advanced = self.advanced(at, chains, work);
        self.within = self.within - before + self.suffixes[at].bytes();
        self.counted()?;
        advanced
    }

    // Adds suffix `at`'s next chain, or ends it, unless the next state's suffix must grow
    // first.
    fn advanced(&mut self, at: usize, chains: &mut Chains, work: &mut Work) -> Done<Advance> {
        let cap = self.lister.cap as u64;
        let Suffix {
            source,
            place,
            size,
            ..
        } = self.suffixes[at];
        let node = self.lister.node(place);
        if size == 1 {
            let id = chains.id(Chain::new(source, node, None), work)?;
            let suffix = &mut self.suffixes[at];
            suffix.found = vec![(id, 1)];
            suffix.total = 1;
            suffix.finish();
            return Ok(Advance::Moved);
        }
        if self.suffixes[at].total >= cap {
            self.suffixes[at].finish();
            return Ok(Advance::Moved);
        }
        if self.suffixes[at].steps.is_none() {
            self.suffixes[at].steps = Some(self.lister.steps(source, place, size - 1, work)?);
            return Ok(Advance::Stepped);
        }
        loop {
            let suffix = &self.suffixes[at];
            let Some(&step) = suffix
                .steps
                .as_deref()
                .and_then(|steps| steps.get(suffix.step as usize))
            else {
                self.suffixes[at].finish();
                return Ok(Advance::Moved);
            };
            let inner = suffix.inner as usize;
            let next = self.suffix(step.source, step.place, size - 1)?;
            let found = &self.suffixes[next];
            if let Some(&(id, copies)) = found.found.get(inner) {
                let id = chains.id(Chain::new(source, node, Some(id)), work)?;
                let suffix = &mut self.suffixes[at];
                let copies = copies
                    .saturating_mul(u64::from(step.count))
                    .min(cap - suffix.total);
                // Grown by half, not doubled: every suffix has one, so their slack adds up.
                if suffix.found.len() == suffix.found.capacity() {
                    suffix.found.reserve_exact((suffix.found.len() / 2).max(1));
                }
                suffix.found.push((id, copies));
                suffix.total += copies;
                suffix.inner += 1;
                return Ok(Advance::Moved);
            }
            if !found.done() {
                return Ok(Advance::Needs(next));
            }
            let suffix = &mut self.suffixes[at];
            suffix.step += 1;
            suffix.inner = 0;
        }
    }
}

// By a quarter, not doubled: chains and places are most of what their answers hold.
fn grow<T>(list: &mut Vec<T>, more: usize, held: &mut Ticket) -> Done<()> {
    if list.capacity() - list.len() < more {
        let add = (list.len() / 4).max(1024).max(more);
        let had = list.capacity() * size_of::<T>();
        held.add((list.len() + add) * size_of::<T>())?;
        list.reserve_exact(add);
        held.release(had);
    }
    Ok(())
}

// A table's next block, counted before an insert or lookup grows it; the caller's count settles it after.
fn table_room<T>(table: &HashTable<T>, held: &mut Ticket) -> Done<bool> {
    match grown_table(table.len(), table.capacity(), 1) {
        Some(capacity) => held.add(table_bytes::<T>(capacity)).map(|()| true),
        None => Ok(false),
    }
}

fn targets_disjoint(
    packages: &[(i32, &[i32])],
    partitions: &[(u32, u32)],
    work: &mut Work,
) -> Done<bool> {
    let mut targets: Held<i32> = Held::new(work);
    for group in partitions.chunk_by(|a, b| a.0 == b.0) {
        targets.extend_from_slice(packages[group[0].0 as usize].1)?;
    }
    charge_sort(targets.len(), work)?;
    let (mut targets, _counting) = targets.into_parts();
    targets.sort_unstable();
    Ok(targets.windows(2).all(|pair| pair[0] != pair[1]))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use rustc_hash::FxHashSet as FxSet;

    use super::{Reading, Relation, crossed_cycles, read};
    use crate::graph::records::Records;
    use crate::query::model::Model;
    use crate::spec::Spec;
    use crate::testing::{ROUTE_DOCUMENT, ROUTES};
    use crate::work::{Done, Meter, Work, unmetered};

    fn relation(
        model: &Model,
        from: i32,
        sources: &[i32],
        targets: &[i32],
        work: &mut Work,
    ) -> Done<Relation> {
        let (reading, held) = Reading::read(model, from, sources, None, work)?;
        Relation::build(Arc::new(reading), Some(held), targets, &[], work)
    }

    #[test]
    fn charges_building_beyond_its_reading() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, ROUTE_DOCUMENT).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let sources = [6, 7];
        let mut reading = unmetered();
        let (graph, components, _scratch) = read(
            &model,
            from,
            &sources,
            None,
            &FxSet::default(),
            &mut reading,
        )
        .expect("read");
        crossed_cycles(&graph, &components, &mut reading).expect("cycles");
        model.drop_run(&reading);
        let build = |work: &mut Work| relation(&model, from, &sources, &[2], work);
        let mut free = unmetered();
        let relation = build(&mut free).expect("build");
        model.drop_run(&free);
        let searching = relation.nodes.len() + relation.below.targets.len();
        let meter = Meter {
            budget: reading.spent + searching as f64,
            time_limit_ms: f64::INFINITY,
            memory_limit: f64::INFINITY,
            asked: Instant::now(),
        };
        assert!(build(&mut Work::new("test", &meter)).is_err());
    }

    #[test]
    fn holds_the_scratch_of_finding_nearby_states() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, ROUTE_DOCUMENT).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let relation = relation(&model, from, &[6, 7], &[2], &mut unmetered()).expect("build");
        let size = relation.nodes.len();
        let scratch = 9 * size;
        let reversed = 4 * (size + 1 + relation.edges.targets.len());
        let held = |near: super::Near| {
            let mut work = unmetered();
            near(&relation, None, &mut work).expect("near");
            work.stats().held
        };
        assert!(held(Relation::onward) >= scratch as f64);
        assert!(held(Relation::within) >= (scratch + reversed) as f64);
    }

    #[test]
    fn places_each_read_s_paths_once_and_fails_past_its_budget() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, ROUTE_DOCUMENT).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let mut work = unmetered();
        let relation = relation(&model, from, &[6, 7], &[0, 1, 2, 3], &mut work).expect("build");
        let mut free = unmetered();
        let placed = relation.all(&mut free).expect("all");
        let places: Vec<_> = (0..placed.places.len())
            .map(|id| {
                let place = placed.places[id];
                (place.read, place.node, placed.next(id).to_vec())
            })
            .collect();
        assert_eq!(
            places,
            [
                (6, 2, vec![]),
                (6, 0, vec![0]),
                (7, 3, vec![]),
                (7, 0, vec![2])
            ]
        );
        let items: Vec<_> = (0..placed.len())
            .map(|at| {
                let (pair, places, starts) = placed.item(at);
                (
                    pair,
                    places,
                    starts.to_vec(),
                    placed.counts.get(at).to_string(),
                )
            })
            .collect();
        assert_eq!(
            items,
            [
                ((6, 0), 0..2, vec![1], "1".to_string()),
                ((6, 2), 2..2, vec![1], "1".to_string()),
                ((7, 0), 2..4, vec![3], "1".to_string()),
                ((7, 3), 4..4, vec![3], "1".to_string()),
            ]
        );
        let meter = |budget| Meter {
            budget,
            time_limit_ms: f64::INFINITY,
            memory_limit: f64::INFINITY,
            asked: Instant::now(),
        };
        let all = |budget| relation.all(&mut Work::new("test", &meter(budget)));
        assert!(all(free.spent).is_ok());
        assert!(all(free.spent - 1.0).is_err());
    }

    #[test]
    fn lists_longer_paths_past_a_gap_in_lengths() {
        let document = br#"{
            "spec": "routes", "version": 1,
            "s": [
                { "n": [1] }, { "n": [2] }, { "n": [3, 6] }, { "n": [4] }, { "n": [5] },
                { "n": [0, 7] }, { "n": [8] }, { "n": [8] }, {}
            ],
            "r": [{ "s": [0] }, { "s": [3] }]
        }"#;
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, document).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let mut work = unmetered();
        let relation = relation(&model, from, &[9, 10], &[8], &mut work).expect("build");
        let mut listed = |cap| {
            let chained = relation.shortest(cap, &mut work).expect("shortest");
            let states = |id: u32| {
                let mut nodes = Vec::new();
                let mut at = Some(id);
                while let Some(id) = at {
                    let chain = chained.chains[id as usize];
                    nodes.push(chain.node);
                    at = chain.next();
                }
                nodes
            };
            (0..chained.items.len())
                .map(|at| {
                    let (&pair, _, paths) = chained.item(at);
                    (pair, paths.iter().map(|&id| states(id)).collect::<Vec<_>>())
                })
                .collect::<Vec<_>>()
        };
        let all = vec![
            (
                (9, 8),
                vec![vec![0, 1, 2, 6, 8], vec![0, 1, 2, 3, 4, 5, 7, 8]],
            ),
            (
                (10, 8),
                vec![vec![3, 4, 5, 7, 8], vec![3, 4, 5, 0, 1, 2, 6, 8]],
            ),
        ];
        assert_eq!(listed(3), all);
        let first = all
            .iter()
            .map(|(pair, paths)| (*pair, paths[..1].to_vec()))
            .collect::<Vec<_>>();
        assert_eq!(listed(1), first);
        assert_eq!(listed(2), all);
    }

    #[test]
    fn why_lists_a_chain_once_across_packages_sharing_a_dependency() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, ROUTE_DOCUMENT).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let mut work = unmetered();
        let relation = relation(&model, from, &[6, 7], &[2, 3], &mut work).expect("build");
        let packages: [(i32, &[i32]); 3] = [(100, &[2, 3]), (101, &[2]), (102, &[3])];
        let seven = vec![(6, 0), (6, 2)];
        let eight = vec![(7, 0), (7, 3)];
        let expected = [
            (
                false,
                vec![
                    (100, 4, vec![seven.clone(), eight.clone()]),
                    (101, 0, vec![seven.clone()]),
                    (102, 0, vec![eight.clone()]),
                ],
            ),
            (
                true,
                vec![
                    (100, 2, vec![seven.clone()]),
                    (100, 2, vec![eight.clone()]),
                    (101, 0, vec![seven]),
                    (102, 0, vec![eight]),
                ],
            ),
        ];
        for (by_source, expected) in expected {
            let why = relation
                .why(&packages, 10, false, by_source, &mut work)
                .expect("why");
            let chained = &why.chained;
            let states = |id: u32| {
                let mut states = Vec::new();
                let mut at = Some(id);
                while let Some(id) = at {
                    let chain = chained.chains[id as usize];
                    states.push((chain.read, chain.node));
                    at = chain.next();
                }
                states
            };
            let items: Vec<_> = (0..chained.items.len())
                .map(|at| {
                    let (&(package, _), chains, paths) = chained.item(at);
                    let paths: Vec<_> = paths.iter().map(|&id| states(id)).collect();
                    (package, chains.len(), paths)
                })
                .collect();
            assert_eq!(items, expected, "by source: {by_source}");
        }
    }
}
