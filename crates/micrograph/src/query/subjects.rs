use rustc_hash::FxHashMap as HashMap;
use std::cmp::Ordering;
use std::sync::Arc;

use crate::cache::{Cache, Lookup};
use crate::overlay::subject_graph::Graph;
use crate::overlay::subject_index::SubjectIndex;
use crate::query::ends::{Ends, Positions, words_for};
use crate::spec::{Level, LiftForm, Spec, SpecLift, Subject, UnionPart};
use crate::util::bytes::{HeapBytes, arc_bytes, table_bytes, table_bytes_for};
use crate::util::order::sort_cost;
use crate::work::{Counted, Done, Fail, Held, Ticket, Work, error};
use rustc_hash::{FxHashMap as FxMap, FxHashSet};

pub use crate::overlay::subject_index::List;
use crate::overlay::subject_index::RootsAt;

fn unanswerable<T>(message: impl Into<String>) -> Done<T> {
    Err(Fail::Unanswerable(message.into()))
}

pub struct Shape {
    pub kind: String,
    pub subject: usize,
    pub paired: bool,
    pub at: usize,
    anchor: usize,
    pub fixed_ends: bool,
}

pub struct Prefixes {
    pub flat: Vec<i32>,
    pub width: usize,
    pub count: usize,
}

impl HeapBytes for Prefixes {
    fn heap_bytes(&self) -> usize {
        self.flat.heap_bytes()
    }
}

impl Prefixes {
    fn at(&self, p: u32) -> &[i32] {
        let start = (p as usize * self.width).min(self.flat.len());
        let end = ((p as usize + 1) * self.width).min(self.flat.len());
        &self.flat[start..end]
    }
}

#[derive(Clone, Debug)]
pub enum LiftType {
    End,
    Level,
    Reach { slot: usize, kind: i32 },
    Name { slot: usize, kind: i32 },
}

#[derive(Clone, Debug)]
pub struct Lift {
    pub lift: LiftType,
    pub from: String,
    pub to: String,
}

pub fn sorted_unique(values: impl IntoIterator<Item = i32>) -> Vec<i32> {
    let mut sorted: Vec<i32> = values.into_iter().collect();
    sorted.sort_unstable();
    sorted.dedup();
    sorted
}

fn level_key(level: Option<&Level>) -> Option<String> {
    match level? {
        Level::Block { kind } => Some(format!("block:{kind}")),
        Level::Slot { slot, kind } => Some(format!("slot:{slot}:{kind}")),
        Level::Walk { walk, .. } => Some(format!("walk:{walk}")),
        _ => None,
    }
}

#[cfg_attr(feature = "measure", track_caller)]
pub fn charge_sort(len: usize, work: &mut Work) -> Done<()> {
    work.step(sort_cost(len))
}

type Ranks = FxMap<i32, i32>;
type VisitPath<'a> = dyn FnMut(&mut Space, &mut Work, &[i32]) -> Done<()> + 'a;
pub type Listers = FxMap<i32, Vec<i32>>;
type ByLast = FxMap<i32, Vec<usize>>;
type RowLists = FxMap<(i32, u32), usize>;
type ListMaps = FxMap<usize, PositionMap>;

/// The subjects at anchor `a` under its `p`th prefix: the one there, or for a
/// paired kind those ending at `ends`' positions in the end list there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub a: i32,
    pub p: u32,
    pub ends: Ends,
}

impl Row {
    fn key(&self) -> (i32, u32) {
        (self.a, self.p)
    }
}

/// Subjects of one kind as rows ascending by anchor and prefix, none empty;
/// `complemented`, every subject of the kind but those.
#[derive(Clone)]
pub struct SubjectSet {
    pub kind: String,
    pub rows: Arc<Rows>,
    pub complemented: bool,
}

impl crate::cache::Shared for SubjectSet {
    fn shared(&self) -> bool {
        crate::cache::Shared::shared(&self.rows)
    }
}

/// A set's rows, counted toward the run that made them while alive.
pub struct Rows {
    rows: Box<[Row]>,
    _ticket: Ticket,
}

impl std::ops::Deref for Rows {
    type Target = [Row];

    fn deref(&self) -> &[Row] {
        &self.rows
    }
}

impl Rows {
    fn of(rows: Counted<Vec<Row>>, work: &mut Work) -> Done<Arc<Rows>> {
        let boxed = size_of::<Row>() * rows.len();
        let copies = rows.len() < rows.capacity();
        let mut ticket = work.take(arc_bytes::<Rows>() + if copies { boxed } else { 0 })?;
        let rows = rows.into_inner().into_boxed_slice();
        ticket.resize(arc_bytes::<Rows>() + boxed)?;
        Ok(Arc::new(Rows {
            rows,
            _ticket: ticket,
        }))
    }
}

// A row's ends count themselves.
impl HeapBytes for Row {
    const FLAT: bool = true;

    fn heap_bytes(&self) -> usize {
        0
    }
}

impl SubjectSet {
    pub fn empty(space: &Space, kind: &str, work: &mut Work) -> Done<SubjectSet> {
        space.shape_at(kind)?;
        Ok(SubjectSet {
            kind: kind.to_string(),
            rows: Rows::of(Counted::new(Vec::new(), work)?, work)?,
            complemented: false,
        })
    }

    pub fn universe(space: &Space, kind: &str, work: &mut Work) -> Done<SubjectSet> {
        Ok(SubjectSet {
            complemented: true,
            ..SubjectSet::empty(space, kind, work)?
        })
    }

    pub fn plain(&self) -> SubjectSet {
        SubjectSet {
            complemented: false,
            ..self.clone()
        }
    }

    fn flipped(self) -> SubjectSet {
        SubjectSet {
            complemented: !self.complemented,
            ..self
        }
    }

    pub fn holds_at(&self, space: &mut Space, a: i32, work: &mut Work) -> Done<bool> {
        work.one()?;
        if !self.complemented {
            let at = self.rows.partition_point(|row| row.a < a);
            return Ok(self.rows.get(at).is_some_and(|row| row.a == a));
        }
        let shape = space.shape_at(&self.kind)?;
        let paired = space.shape_by(shape).paired;
        let total = space.total_by(shape, a, work)?;
        for p in 0..total as u32 {
            work.one()?;
            let len = if paired {
                space.end_list(shape, a, p, work)?.len() as u32
            } else {
                1
            };
            if self.row(a, p).map_or(0, |row| row.ends.count(len)) < len {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn row(&self, a: i32, p: u32) -> Option<&Row> {
        self.rows
            .binary_search_by(|row| row.key().cmp(&(a, p)))
            .ok()
            .map(|at| &self.rows[at])
    }

    pub fn each_path(
        &self,
        space: &mut Space,
        work: &mut Work,
        visit: &mut dyn FnMut(&mut Work, &[i32]) -> Done<()>,
    ) -> Done<()> {
        let shape = space.shape_at(&self.kind)?;
        self.each_row(space, work, &mut |space, work, row| {
            space.each_row_path(shape, row, work, &mut |_, work, path| visit(work, path))
        })
    }

    pub fn each_row(
        &self,
        space: &mut Space,
        work: &mut Work,
        visit: &mut dyn FnMut(&mut Space, &mut Work, &Row) -> Done<()>,
    ) -> Done<()> {
        if self.complemented {
            return space.all_but(self, work, &mut |space, work, row| visit(space, work, &row));
        }
        for row in self.rows.iter() {
            work.one()?;
            visit(space, work, row)?;
        }
        Ok(())
    }
}

/// Collects rows and subjects in any order; `done` sorts and merges them.
pub struct SetBuilder {
    pub kind: String,
    pub shape: usize,
    rows: Counted<Vec<Row>>,
    ends: Counted<Vec<(i32, u32, i32)>>,
    every_prefix: Counted<Vec<(i32, i32)>>,
}

impl SetBuilder {
    pub fn new(space: &Space, kind: &str, work: &mut Work) -> Done<SetBuilder> {
        Ok(SetBuilder {
            kind: kind.to_string(),
            shape: space.shape_at(kind)?,
            rows: Counted::new(Vec::new(), work)?,
            ends: Counted::new(Vec::new(), work)?,
            every_prefix: Counted::new(Vec::new(), work)?,
        })
    }

    /// A row the caller knows holds subjects.
    pub fn row(&mut self, a: i32, p: u32, ends: Ends) -> Done<()> {
        self.rows.push(Row { a, p, ends })
    }

    /// The subject at `a` under its `p`th prefix ending at `b`, if `b` is in
    /// the end list there.
    pub fn end(&mut self, a: i32, p: u32, b: i32) -> Done<()> {
        self.ends.push((a, p, b))
    }

    /// The subject at `a` under each of its prefixes ending at `b`, where `b`
    /// is in the end list there.
    pub fn end_at_every(&mut self, a: i32, b: i32) -> Done<()> {
        self.every_prefix.push((a, b))
    }

    /// A row for each prefix of `a` that holds subjects.
    pub fn every_at(&mut self, space: &mut Space, a: i32, work: &mut Work) -> Done<()> {
        let paired = space.shapes[self.shape].paired;
        for p in 0..space.total_by(self.shape, a, work)? as u32 {
            work.one()?;
            if !paired || !space.end_list(self.shape, a, p, work)?.is_empty() {
                self.row(a, p, Ends::Every)?;
            }
        }
        Ok(())
    }

    /// The subject `path` names, if it is one.
    pub fn path(&mut self, space: &mut Space, path: &[i32], work: &mut Work) -> Done<()> {
        match space.subject_at(self.shape, path, work)? {
            Some((a, p, Some(b))) => self.end(a, p, b),
            Some((a, p, None)) => self.row(a, p, Ends::Every),
            None => Ok(()),
        }
    }

    pub fn done(self, space: &mut Space, work: &mut Work) -> Done<SubjectSet> {
        let SetBuilder {
            kind,
            shape,
            mut rows,
            mut ends,
            mut every_prefix,
        } = self;
        let mut positions = EndPositions::last_only(work)?;
        charge_sort(every_prefix.len(), work)?;
        every_prefix.update(work, |every_prefix, _| {
            every_prefix.sort_unstable();
            every_prefix.dedup();
            Ok(())
        })?;
        for group in every_prefix.chunk_by(|x, y| x.0 == y.0) {
            let a = group[0].0;
            let mut made: Option<(List, Option<Ends>)> = None;
            for p in 0..space.total_by(shape, a, work)? as u32 {
                work.one()?;
                let (list, roots) = space.end_list_and_roots(shape, a, p, work)?;
                let ends = match made {
                    Some((known, ends)) if known.same(&list) => ends,
                    _ => {
                        work.steps(group.len())?;
                        match roots.and_then(|roots| at_roots(&roots, group)) {
                            Some(at) => {
                                work.steps(words_for(list.len()))?;
                                Positions::of(at, list.len() as u32, work)?
                            }
                            None => positions.of(&list, group.iter().map(|&(_, b)| b), work)?,
                        }
                    }
                };
                if let Some(ends) = &ends {
                    let ends = ends.clone();
                    rows.push(Row { a, p, ends })?;
                }
                made = Some((list, ends));
            }
        }
        drop(every_prefix);
        charge_sort(ends.len(), work)?;
        ends.update(work, |ends, _| {
            ends.sort_unstable();
            ends.dedup();
            Ok(())
        })?;
        for group in ends.chunk_by(|x, y| (x.0, x.1) == (y.0, y.1)) {
            let (a, p, _) = group[0];
            let list = space.end_list(shape, a, p, work)?;
            if let Some(ends) = positions.of(&list, group.iter().map(|&(_, _, b)| b), work)? {
                rows.push(Row { a, p, ends })?;
            }
        }
        drop((ends, positions));
        rows.update(work, merge)?;
        Ok(SubjectSet {
            kind,
            rows: Rows::of(rows, work)?,
            complemented: false,
        })
    }
}

// Spares reading the end list when every node is a root its walk placed.
fn at_roots(roots: &[(i32, u32)], group: &[(i32, i32)]) -> Option<Vec<u32>> {
    group
        .iter()
        .map(|&(_, b)| {
            let found = roots.binary_search_by_key(&b, |&(root, _)| root).ok()?;
            Some(roots[found].1)
        })
        .collect()
}

/// Where nodes fall in the end lists asked about.
pub struct EndPositions {
    tables: Counted<(RowLists, ListMaps)>,
    last_only: bool,
}

struct PositionMap {
    // Held so no other list takes the address that keys this one.
    _list: List,
    at: Counted<FxMap<i32, u32>>,
}

// The list is shared and the map counts itself.
impl HeapBytes for PositionMap {
    const FLAT: bool = true;

    fn heap_bytes(&self) -> usize {
        0
    }
}

impl EndPositions {
    pub fn new(work: &mut Work) -> Done<EndPositions> {
        Ok(EndPositions {
            tables: Counted::new(Default::default(), work)?,
            last_only: false,
        })
    }

    // A builder reads lists in row order; keeping one map bounds its memory.
    fn last_only(work: &mut Work) -> Done<EndPositions> {
        Ok(EndPositions {
            last_only: true,
            ..EndPositions::new(work)?
        })
    }

    fn map(&mut self, list: &List, work: &mut Work) -> Done<usize> {
        let key = list.address();
        if !self.tables.1.contains_key(&key) {
            work.steps(list.len())?;
            if self.last_only {
                self.tables.update(work, |(_, maps), _| {
                    maps.clear();
                    Ok(())
                })?;
            }
            let mut at = Counted::new(FxMap::default(), work)?;
            at.room(list.len())?;
            at.update(work, |at, _| {
                for (position, node) in list.iter().enumerate() {
                    at.entry(node).or_insert(position as u32);
                }
                Ok(())
            })?;
            let list = list.clone();
            self.tables.grow(work, |(_, maps), held, _| {
                held.room(maps, 1)?;
                maps.insert(key, PositionMap { _list: list, at });
                Ok(())
            })?;
        }
        Ok(key)
    }

    fn at(&self, key: usize, node: i32) -> Option<u32> {
        self.tables.1[&key].at.get(&node).copied()
    }

    /// The ends among `nodes` in the list.
    fn of(
        &mut self,
        list: &List,
        nodes: impl Iterator<Item = i32>,
        work: &mut Work,
    ) -> Done<Option<Ends>> {
        let key = self.map(list, work)?;
        work.steps(words_for(list.len()))?;
        Positions::of(
            nodes.filter_map(|node| self.at(key, node)),
            list.len() as u32,
            work,
        )
    }

    /// Where `node` is in the end list of a paired kind's row.
    pub fn in_row(
        &mut self,
        space: &mut Space,
        shape: usize,
        (a, p): (i32, u32),
        node: i32,
        work: &mut Work,
    ) -> Done<Option<u32>> {
        let key = match self.tables.0.get(&(a, p)) {
            Some(&key) => key,
            None => {
                let list = space.end_list(shape, a, p, work)?;
                let key = self.map(&list, work)?;
                self.tables.grow(work, |(rows, _), held, _| {
                    held.room(rows, 1)?;
                    rows.insert((a, p), key);
                    Ok(())
                })?;
                key
            }
        };
        Ok(self.at(key, node))
    }
}

fn merge(rows: &mut Vec<Row>, work: &mut Work) -> Done<()> {
    work.steps(rows.len())?;
    if rows.is_sorted_by(|x, y| x.key() < y.key()) {
        return Ok(());
    }
    charge_sort(rows.len(), work)?;
    // Stable: the order equal keys merge in decides the steps they charge.
    let _sorting = work.take(rows.len() * size_of::<Row>())?;
    rows.sort_by_key(Row::key);
    let mut kept: usize = 0;
    for at in 0..rows.len() {
        if kept > 0 && rows[kept - 1].key() == rows[at].key() {
            let last = kept - 1;
            work.steps(rows[last].ends.words() + rows[at].ends.words())?;
            rows[last].ends = rows[last].ends.union(&rows[at].ends, work)?;
        } else {
            rows.swap(kept, at);
            kept += 1;
        }
    }
    rows.truncate(kept);
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Operation {
    Union,
    Intersect,
    Except,
}

pub struct Space {
    pub spec: Arc<Spec>,
    pub graph: Graph,
    pub index: SubjectIndex,
    shapes: Vec<Shape>,
    shape_index: HashMap<String, usize>,
    // Kinds sharing an anchor share its prefixes.
    prefixes: Cache<(usize, i32), Arc<Prefixes>>,
    by_last: Cache<(usize, i32), Arc<ByLast>>,
    listers: Cache<(i32, usize), Arc<Listers>>,
    ranks: Cache<(i32, usize, i32), Ranks>,
    pub lifts: Vec<Lift>,
}

impl Space {
    #[cfg(feature = "measure")]
    pub fn parts(self) -> Vec<(&'static str, Box<dyn std::any::Any>)> {
        let Space {
            spec: _,
            graph,
            index,
            shapes,
            shape_index,
            prefixes,
            by_last,
            listers,
            ranks,
            lifts,
        } = self;
        vec![
            ("subject index", Box::new(index)),
            ("subject graph", Box::new(graph)),
            ("space.prefixes", Box::new(prefixes)),
            ("space.by_last", Box::new(by_last)),
            ("space.listers", Box::new(listers)),
            ("space.ranks", Box::new(ranks)),
            ("space.shapes", Box::new((shapes, shape_index, lifts))),
        ]
    }

    pub fn evict(&mut self, victims: &FxHashSet<u64>) {
        self.prefixes.evict(victims);
        self.by_last.evict(victims);
        self.listers.evict(victims);
        self.ranks.evict(victims);
        self.index.evict(victims);
        self.graph.evict(victims);
    }

    pub fn new(spec: Arc<Spec>, graph: Graph) -> Done<Space> {
        let mut shapes = Vec::new();
        let mut anchors = Vec::new();
        for (at, subject) in spec.subjects.iter().enumerate() {
            shapes.push(shape_of(at, subject, &mut anchors)?);
        }
        let shape_index = shapes
            .iter()
            .enumerate()
            .map(|(at, shape)| (shape.kind.clone(), at))
            .collect();
        let lifts = spec
            .lifts
            .iter()
            .map(|lift| declared_lift(&spec, lift))
            .collect::<Done<Vec<Lift>>>()?;
        let size = graph.size();
        Ok(Space {
            spec,
            graph,
            index: SubjectIndex::new(size),
            shapes,
            shape_index,
            prefixes: Cache::default(),
            by_last: Cache::default(),
            listers: Cache::default(),
            ranks: Cache::default(),
            lifts,
        })
    }

    pub fn shape(&self, kind: &str) -> Done<&Shape> {
        Ok(&self.shapes[self.shape_at(kind)?])
    }

    pub fn shape_by(&self, at: usize) -> &Shape {
        &self.shapes[at]
    }

    pub fn shape_at(&self, kind: &str) -> Done<usize> {
        match self.shape_index.get(kind) {
            Some(&at) => Ok(at),
            None => unanswerable(format!("The spec has no subject kind {kind}")),
        }
    }

    fn levels(&self, kind: &str) -> Done<&[Level]> {
        let subject = self.shape(kind)?.subject;
        Ok(&self.spec.subjects[subject].levels)
    }

    pub fn is_paired(&self, kind: &str) -> Done<bool> {
        Ok(self.shape(kind)?.paired)
    }

    /// The kind of node a subject kind's rows name as `a`, and as its ends.
    pub fn cell_kinds(&self, kind: &str) -> Done<(i32, i32)> {
        let shape = self.shape(kind)?;
        let levels = self.levels(kind)?;
        let a = levels.get(shape.at).map_or(-1, Level::kind);
        let b = if shape.paired {
            levels.get(shape.at + 1).map_or(-1, Level::kind)
        } else {
            -1
        };
        Ok((a, b))
    }

    pub fn total_by(&mut self, shape: usize, a: i32, work: &mut Work) -> Done<usize> {
        Ok(self.prefixes_by(shape, a, work)?.count)
    }

    /// How many subjects a row holds.
    pub fn count_by(&mut self, shape: usize, row: &Row, work: &mut Work) -> Done<usize> {
        if !self.shapes[shape].paired {
            return Ok(1);
        }
        let len = match row.ends {
            Ends::Every => self.end_list(shape, row.a, row.p, work)?.len(),
            Ends::Some(_) => 0,
        };
        Ok(row.ends.count(len as u32) as usize)
    }

    pub fn listers_of(
        &mut self,
        level: &Level,
        above: &Level,
        work: &mut Work,
    ) -> Done<Arc<Listers>> {
        let Level::Slot { slot, .. } = *level else {
            return unanswerable("Only slots list a cell anchor");
        };
        let key = (above.kind(), slot);
        let frame = match self.listers.find(work, &key)? {
            Lookup::Hit(found) => return Ok(found.clone()),
            Lookup::Build(frame) => frame,
        };
        let mut building = work.ticket();
        let mut found: FxMap<i32, Vec<i32>> = FxMap::default();
        for &parent in self.graph.block(above.kind()) {
            let targets = self.graph.targets(parent, slot)?;
            work.steps(1 + targets.len())?;
            for &child in targets {
                if !found.contains_key(&child) {
                    building.room(&mut found, 1)?;
                }
                let parents = found.entry(child).or_default();
                if parents.last() != Some(&parent) {
                    building.room(parents, 1)?;
                    parents.push(parent);
                }
            }
        }
        let found = Arc::new(found);
        drop(building);
        self.listers.keep_arc(work, frame, key, found.clone())?;
        Ok(found)
    }

    /// Where `child` falls in what `parent` lists in the slot.
    fn rank_in(
        &mut self,
        parent_kind: i32,
        slot: usize,
        parent: i32,
        child: i32,
        work: &mut Work,
    ) -> Done<i32> {
        let key = (parent_kind, slot, parent);
        let frame = match self.ranks.find(work, &key)? {
            Lookup::Hit(ranks) => return Ok(ranks.get(&child).copied().unwrap_or(-1)),
            Lookup::Build(frame) => frame,
        };
        let targets = self.graph.targets(parent, slot)?;
        work.steps(targets.len())?;
        let building = work.take(table_bytes_for::<(i32, i32)>(targets.len()))?;
        let mut ranks = FxMap::with_capacity_and_hasher(targets.len(), Default::default());
        for (at, &target) in targets.iter().enumerate().rev() {
            ranks.insert(target, at as i32);
        }
        let rank = ranks.get(&child).copied().unwrap_or(-1);
        let bytes = ranks.heap_bytes();
        drop(building);
        self.ranks.keep(work, frame, key, ranks, bytes)?;
        Ok(rank)
    }

    // Subject order: the first block's nodes, then each one's lists in order.
    fn prefixes_by(&mut self, shape: usize, a: i32, work: &mut Work) -> Done<Arc<Prefixes>> {
        let Shape {
            anchor,
            at,
            subject,
            ..
        } = self.shapes[shape];
        let frame = match self.prefixes.find(work, &(anchor, a))? {
            Lookup::Hit(known) => return Ok(known.clone()),
            Lookup::Build(frame) => frame,
        };
        let spec = self.spec.clone();
        let levels = &spec.subjects[subject].levels;
        let mut building = work.ticket();
        let mut rows = self.rows_above(levels, at, a, work, &mut building)?;
        work.steps((rows.len() + 1) * (at + 1))?;
        rows.sort_unstable_by(|x, y| x.1.cmp(&y.1));
        building.add(rows.len() * at * size_of::<i32>())?;
        let mut flat = Vec::with_capacity(rows.len() * at);
        for (nodes, _) in &rows {
            flat.extend_from_slice(nodes);
        }
        let found = Arc::new(Prefixes {
            flat,
            width: at,
            count: rows.len(),
        });
        drop(rows);
        drop(building);
        self.prefixes
            .keep_arc(work, frame, (anchor, a), found.clone())?;
        Ok(found)
    }

    fn rows_above(
        &mut self,
        levels: &[Level],
        level: usize,
        node: i32,
        work: &mut Work,
        held: &mut Ticket,
    ) -> Done<Vec<(Vec<i32>, Vec<i32>)>> {
        let first = levels.first().map(Level::kind);
        let (Some(here), Some(above)) = (
            levels.get(level),
            level.checked_sub(1).and_then(|at| levels.get(at)),
        ) else {
            if Some(self.graph.kind_of(node)) != first {
                return Ok(Vec::new());
            }
            let mut rows = Vec::new();
            held.room(&mut rows, 1)?;
            rows.push((Vec::new(), Vec::new()));
            return Ok(rows);
        };
        let before = level.checked_sub(2).and_then(|at| levels.get(at));
        let mut rows = Vec::new();
        let listers = self.listers_of(here, above, work)?;
        for &parent in listers.get(&node).map_or(&[][..], Vec::as_slice) {
            for (mut nodes, mut ranks) in self.rows_above(levels, level - 1, parent, work, held)? {
                let grand = nodes.last().copied().unwrap_or(-1);
                let rank = match (above, before) {
                    (Level::Slot { slot, .. }, Some(before)) => {
                        self.rank_in(before.kind(), *slot, grand, parent, work)?
                    }
                    _ => parent,
                };
                held.room(&mut nodes, 1)?;
                nodes.push(parent);
                held.room(&mut ranks, 1)?;
                ranks.push(rank);
                held.room(&mut rows, 1)?;
                rows.push((nodes, ranks));
            }
        }
        Ok(rows)
    }

    pub fn has_path(&mut self, kind: &str, level: usize, node: i32, work: &mut Work) -> Done<bool> {
        let spec = self.spec.clone();
        let levels = &spec.subjects[self.shape(kind)?.subject].levels;
        if levels.get(level).map(Level::kind) != Some(self.graph.kind_of(node)) {
            return Ok(false);
        }
        self.listed_from_top(levels, level, node, work)
    }

    fn listed_from_top(
        &mut self,
        levels: &[Level],
        level: usize,
        node: i32,
        work: &mut Work,
    ) -> Done<bool> {
        let (Some(here), Some(above)) = (
            levels.get(level),
            level.checked_sub(1).and_then(|at| levels.get(at)),
        ) else {
            return Ok(true);
        };
        let listers = self.listers_of(here, above, work)?;
        for &parent in listers.get(&node).map_or(&[][..], Vec::as_slice) {
            work.one()?;
            if self.listed_from_top(levels, level - 1, parent, work)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn prefix(&mut self, kind: &str, a: i32, p: u32, work: &mut Work) -> Done<Vec<i32>> {
        self.prefix_by(self.shape_at(kind)?, a, p, work)
    }

    fn prefix_by(&mut self, shape: usize, a: i32, p: u32, work: &mut Work) -> Done<Vec<i32>> {
        Ok(self.prefixes_by(shape, a, work)?.at(p).to_vec())
    }

    /// `a` after its `p`th prefix, with room for an end.
    pub(crate) fn anchor_path(
        &mut self,
        shape: usize,
        a: i32,
        p: u32,
        work: &mut Work,
    ) -> Done<Vec<i32>> {
        let prefixes = self.prefixes_by(shape, a, work)?;
        let mut path = Vec::with_capacity(prefixes.width + 2);
        path.extend_from_slice(prefixes.at(p));
        path.push(a);
        Ok(path)
    }

    pub fn list_below(&mut self, kind: &str, prefix: &[i32], work: &mut Work) -> Done<List> {
        let Space {
            spec, graph, index, ..
        } = self;
        index.list_below(spec, graph, kind, prefix, work)
    }

    fn list_by(&mut self, shape: usize, prefix: &[i32], work: &mut Work) -> Done<List> {
        let Space {
            spec,
            graph,
            index,
            shapes,
            ..
        } = self;
        index.list_below(spec, graph, &shapes[shape].kind, prefix, work)
    }

    /// The nodes a paired kind's subjects at `a` under its `p`th prefix end in.
    pub fn end_list(&mut self, shape: usize, a: i32, p: u32, work: &mut Work) -> Done<List> {
        Ok(self.end_list_and_roots(shape, a, p, work)?.0)
    }

    fn end_list_and_roots(
        &mut self,
        shape: usize,
        a: i32,
        p: u32,
        work: &mut Work,
    ) -> Done<(List, Option<RootsAt>)> {
        let path = self.anchor_path(shape, a, p, work)?;
        let Space {
            spec,
            graph,
            index,
            shapes,
            ..
        } = self;
        index.list_and_roots_below(spec, graph, &shapes[shape].kind, &path, work)
    }

    /// A row's path to its anchor, and for a paired kind the end list there.
    pub fn row_path(
        &mut self,
        shape: usize,
        row: &Row,
        work: &mut Work,
    ) -> Done<(Vec<i32>, Option<List>)> {
        let path = self.anchor_path(shape, row.a, row.p, work)?;
        if !self.shapes[shape].paired {
            return Ok((path, None));
        }
        let list = self.list_by(shape, &path, work)?;
        Ok((path, Some(list)))
    }

    pub fn each_row_path(
        &mut self,
        shape: usize,
        row: &Row,
        work: &mut Work,
        visit: &mut VisitPath,
    ) -> Done<()> {
        let (mut path, list) = self.row_path(shape, row, work)?;
        let Some(list) = list else {
            work.steps(path.len())?;
            return visit(self, work, &path);
        };
        path.push(0);
        let last = path.len() - 1;
        for (_, node) in list.at_each(row.ends.each(list.len() as u32)) {
            path[last] = node;
            work.steps(path.len())?;
            visit(self, work, &path)?;
        }
        Ok(())
    }

    /// Subjects ranked at each level by where the level above lists them.
    pub fn in_subject_order(
        &mut self,
        kind: &str,
        paths: Held<Vec<i32>>,
        work: &mut Work,
    ) -> Done<Held<Vec<i32>>> {
        let (paths, mut ordering) = paths.into_parts();
        let sliced = paths.len() * size_of::<&[i32]>();
        ordering.add(sliced)?;
        let slices: Vec<&[i32]> = paths.iter().map(Vec::as_slice).collect();
        let ordered = self.subject_order(kind, &slices, work)?;
        drop(slices);
        let wrapped = paths.len() * size_of::<Option<Vec<i32>>>();
        ordering.add(wrapped.saturating_sub(sliced))?;
        let mut paths: Vec<Option<Vec<i32>>> = paths.into_iter().map(Some).collect();
        ordering.release(wrapped.max(sliced));
        let mut ranked = Held::with_capacity(ordered.len(), work)?;
        for &at in ordered.iter() {
            if let Some(path) = paths[at as usize].take() {
                ordering.release(path.heap_bytes());
                ranked.push(path)?;
            }
        }
        if let Some(path) = paths.into_iter().flatten().next() {
            return error(format!("{kind} lists no subject {path:?}"));
        }
        Ok(ranked)
    }

    /// The indices of the paths that are subjects of `kind`, in subject order,
    /// equal paths by index; a path of fewer or more levels than the kind's is
    /// none.
    pub fn subject_order(
        &mut self,
        kind: &str,
        paths: &[&[i32]],
        work: &mut Work,
    ) -> Done<Held<u32>> {
        let Ok(count) = u32::try_from(paths.len()) else {
            return error(format!("Too many {kind} paths to order"));
        };
        let depth = self.levels(kind)?.len();
        work.steps(paths.len())?;
        let _sorting = work.take(paths.len() * size_of::<u32>())?;
        let mut order = Vec::with_capacity(paths.len());
        order.extend((0..count).filter(|&at| paths[at as usize].len() == depth));
        charge_sort(order.len(), work)?;
        order.sort_unstable_by_key(|&at| (paths[at as usize], at));
        let mut ordered = Held::with_capacity(order.len(), work)?;
        self.order_below(kind, paths, &order, 0, &mut ordered, work)?;
        Ok(ordered)
    }

    // `group` holds full paths sorted by path, sharing their first `level`
    // positions.
    fn order_below(
        &mut self,
        kind: &str,
        paths: &[&[i32]],
        group: &[u32],
        level: usize,
        ordered: &mut Held<u32>,
        work: &mut Work,
    ) -> Done<()> {
        let path = |at: u32| paths[at as usize];
        let Some(&first) = group.first() else {
            return Ok(());
        };
        if path(first).len() == level {
            return ordered.extend_from_slice(group);
        }
        let rest = group;
        work.steps(rest.len())?;
        let listed = self.list_below(kind, &path(first)[..level], work)?;
        let split = || rest.chunk_by(|&x, &y| path(x)[level] == path(y)[level]);
        let count = split().count();
        let mut runs: FxMap<i32, &[u32]> =
            FxMap::with_capacity_and_hasher(count, Default::default());
        let slots = table_bytes::<(i32, &[u32])>(runs.capacity());
        let _splitting = work.take(slots + count * size_of::<&[u32]>())?;
        runs.extend(split().map(|run| (path(run[0])[level], run)));
        let mut placed = Vec::with_capacity(count);
        let mut read = 0;
        for node in listed.iter() {
            if runs.is_empty() {
                break;
            }
            read += 1;
            placed.extend(runs.remove(&node));
        }
        work.steps(read)?;
        for run in placed {
            self.order_below(kind, paths, run, level + 1, ordered, work)?;
        }
        Ok(())
    }

    /// The anchor, prefix and end of the subject `path` names, if it is one.
    pub fn subject_at(
        &mut self,
        shape: usize,
        path: &[i32],
        work: &mut Work,
    ) -> Done<Option<(i32, u32, Option<i32>)>> {
        let Shape { at, paired, .. } = self.shapes[shape];
        if path.len() != at + 1 + usize::from(paired) {
            return Ok(None);
        }
        let a = path[at];
        let p = self.prefix_index_by(shape, a, &path[..at], work)?;
        Ok(p.map(|p| (a, p, paired.then(|| path[at + 1]))))
    }

    pub fn prefix_index(
        &mut self,
        kind: &str,
        a: i32,
        prefix: &[i32],
        work: &mut Work,
    ) -> Done<Option<u32>> {
        self.prefix_index_by(self.shape_at(kind)?, a, prefix, work)
    }

    fn by_last_of(
        &mut self,
        anchor: usize,
        a: i32,
        prefixes: &Prefixes,
        work: &mut Work,
    ) -> Done<Arc<ByLast>> {
        let frame = match self.by_last.find(work, &(anchor, a))? {
            Lookup::Hit(known) => return Ok(known.clone()),
            Lookup::Build(frame) => frame,
        };
        let Prefixes { flat, width, count } = prefixes;
        work.steps(*count)?;
        let mut building = work.ticket();
        let mut by_last: ByLast = FxMap::default();
        for index in 0..*count {
            let last = flat[index * width + width - 1];
            if !by_last.contains_key(&last) {
                building.room(&mut by_last, 1)?;
            }
            let listed = by_last.entry(last).or_default();
            building.room(listed, 1)?;
            listed.push(index);
        }
        let by_last = Arc::new(by_last);
        drop(building);
        self.by_last
            .keep_arc(work, frame, (anchor, a), by_last.clone())?;
        Ok(by_last)
    }

    /// Which of `a`'s prefixes `prefix` is, if any.
    fn prefix_index_by(
        &mut self,
        shape: usize,
        a: i32,
        prefix: &[i32],
        work: &mut Work,
    ) -> Done<Option<u32>> {
        let prefixes = self.prefixes_by(shape, a, work)?;
        let Prefixes {
            flat, width, count, ..
        } = &*prefixes;
        let (width, count) = (*width, *count);
        if width == 0 {
            return Ok((count > 0 && prefix.is_empty()).then_some(0));
        }
        if prefix.len() != width {
            return Ok(None);
        }
        let by_last = self.by_last_of(self.shapes[shape].anchor, a, &prefixes, work)?;
        let candidates = by_last
            .get(&prefix[width - 1])
            .map_or(&[][..], Vec::as_slice);
        work.steps(candidates.len())?;
        for &index in candidates {
            if flat[index * width..(index + 1) * width] == *prefix {
                return Ok(Some(index as u32));
            }
        }
        Ok(None)
    }

    /// Visits every row of the set's kind but the set's own, ascending.
    pub fn all_but(
        &mut self,
        set: &SubjectSet,
        work: &mut Work,
        visit: &mut dyn FnMut(&mut Space, &mut Work, Row) -> Done<()>,
    ) -> Done<()> {
        let shape = self.shape_at(&set.kind)?;
        let paired = self.shapes[shape].paired;
        let (anchor, _) = self.cell_kinds(&set.kind)?;
        let rows = set.rows.clone();
        let mut own = rows.iter().peekable();
        for a in self.graph.block(anchor).to_vec() {
            work.one()?;
            for p in 0..self.total_by(shape, a, work)? as u32 {
                work.one()?;
                while own.next_if(|row| row.key() < (a, p)).is_some() {}
                let ends = match own.next_if(|row| row.key() == (a, p)) {
                    Some(row) => {
                        work.steps(row.ends.words())?;
                        Ends::Every.except(&row.ends, work)?
                    }
                    None if paired && self.end_list(shape, a, p, work)?.is_empty() => None,
                    None => Some(Ends::Every),
                };
                if let Some(ends) = ends {
                    visit(self, work, Row { a, p, ends })?;
                }
            }
        }
        Ok(())
    }

    /// The set with its subjects written out.
    pub fn explicit(&mut self, set: &SubjectSet, work: &mut Work) -> Done<SubjectSet> {
        if !set.complemented {
            return Ok(set.clone());
        }
        let mut rows = Counted::new(Vec::new(), work)?;
        self.all_but(set, work, &mut |_, _, row| rows.push(row))?;
        Ok(SubjectSet {
            kind: set.kind.clone(),
            rows: Rows::of(rows, work)?,
            complemented: false,
        })
    }

    /// The row a row's subjects lift to by dropping their last level, if any.
    fn row_above(
        &mut self,
        from: usize,
        to: usize,
        row: &Row,
        work: &mut Work,
    ) -> Done<Option<(i32, u32)>> {
        if self.shapes[from].paired {
            debug_assert_eq!(self.shapes[from].anchor, self.shapes[to].anchor);
            return Ok(Some(row.key()));
        }
        let path = self.prefix_by(from, row.a, row.p, work)?;
        let at = self.shapes[to].at;
        let Some(&a) = path.get(at) else {
            return Ok(None);
        };
        Ok(self
            .prefix_index_by(to, a, &path[..at], work)?
            .map(|p| (a, p)))
    }

    /// How many `from` subjects lift to the `to` subject at `a` under prefix `p`.
    fn count_below(
        &mut self,
        from: usize,
        to: usize,
        a: i32,
        p: u32,
        work: &mut Work,
    ) -> Done<usize> {
        let path = self.anchor_path(to, a, p, work)?;
        let below = self.list_by(from, &path, work)?;
        work.steps(below.len())?;
        Ok(sorted_unique(below.iter()).len())
    }

    /// The lifts that take `from` subjects to `to` subjects, shortest first.
    pub fn lift_path(&self, from: &str, to: &str) -> Option<Vec<Lift>> {
        let chain = self.spec.lift_chain(from, to)?;
        Some(chain.into_iter().map(|at| self.lifts[at].clone()).collect())
    }

    /// The subject paths one lift makes of a subject path.
    pub fn lifted_paths(&self, lift: &Lift, path: &[i32]) -> Done<Vec<Vec<i32>>> {
        let end = path.last().copied().unwrap_or(-1);
        Ok(match lift.lift {
            LiftType::End => vec![path[..path.len().saturating_sub(1)].to_vec()],
            LiftType::Level => {
                let mut lifted = path[..path.len().saturating_sub(2)].to_vec();
                lifted.push(end);
                vec![lifted]
            }
            LiftType::Reach { slot, kind } => self
                .graph
                .targets(end, slot)?
                .iter()
                .filter(|&&node| self.graph.kind_of(node) == kind)
                .map(|&node| vec![path.first().copied().unwrap_or(-1), node])
                .collect(),
            LiftType::Name { slot, kind } => self
                .graph
                .targets(end, slot)?
                .iter()
                .filter(|&&node| self.graph.kind_of(node) == kind)
                .map(|&node| vec![node])
                .collect(),
        })
    }
}

fn shape_of(at: usize, subject: &Subject, anchors: &mut Vec<String>) -> Done<Shape> {
    let kind = &subject.name;
    let levels = &subject.levels;
    let last = levels.last();
    let paired = subject.paired();
    let Some(anchor) = subject.anchor() else {
        return unanswerable(format!("Subject kind {kind} names no anchor"));
    };
    for (depth, level) in levels[..=anchor].iter().enumerate() {
        let fits = if depth == 0 {
            matches!(level, Level::Block { .. })
        } else {
            matches!(level, Level::Slot { .. })
        };
        if !fits {
            return unanswerable(format!(
                "Subject kind {kind} reaches a level above its anchor by no slot"
            ));
        }
    }
    let fixed_ends = !paired
        || matches!(last, Some(Level::Walk { .. }))
        || matches!(last, Some(Level::Union { parts, .. }) if parts.iter().all(|part| matches!(part, UnionPart::Each { .. })))
        || (matches!(last, Some(Level::Reach { .. })) && anchor == 0);
    let keys: Vec<String> = levels[..=anchor]
        .iter()
        .map(|level| level_key(Some(level)).unwrap_or_default())
        .collect();
    let key = keys.join("/");
    let anchor_id = anchors
        .iter()
        .position(|known| *known == key)
        .unwrap_or_else(|| {
            anchors.push(key);
            anchors.len() - 1
        });
    Ok(Shape {
        kind: kind.clone(),
        subject: at,
        paired,
        at: anchor,
        anchor: anchor_id,
        fixed_ends,
    })
}

fn declared_lift(spec: &Spec, lift: &SpecLift) -> Done<Lift> {
    let to = spec
        .subject(&lift.to)
        .map(|subject| subject.levels.as_slice());
    let lift_type = match (lift.form, to) {
        (LiftForm::End, _) => LiftType::End,
        (LiftForm::Level, _) => LiftType::Level,
        (LiftForm::Reach, Some([.., Level::Reach { reached, kind, .. }])) => LiftType::Reach {
            slot: *reached,
            kind: *kind,
        },
        (LiftForm::Name { slot }, Some([Level::Block { kind }])) => {
            LiftType::Name { slot, kind: *kind }
        }
        _ => {
            return error(format!(
                "The spec's lift from {} to {} does not fit {}",
                lift.from, lift.to, lift.to
            ));
        }
    };
    Ok(Lift {
        lift: lift_type,
        from: lift.from.clone(),
        to: lift.to.clone(),
    })
}

pub fn combine_sets(
    space: &mut Space,
    x: &SubjectSet,
    y: &SubjectSet,
    operation: Operation,
    work: &mut Work,
) -> Done<SubjectSet> {
    if x.kind != y.kind {
        return unanswerable(format!(
            "Cannot combine {} subjects with {} subjects",
            x.kind, y.kind
        ));
    }
    space.shape_at(&x.kind)?;
    if !x.complemented && !y.complemented {
        return combine_rows(x, y, operation, work);
    }
    let (a, b) = (x.plain(), y.plain());
    let both = x.complemented && y.complemented;
    use Operation::*;
    Ok(match operation {
        Union => if both {
            combine_rows(&a, &b, Intersect, work)?
        } else if x.complemented {
            combine_rows(&a, &b, Except, work)?
        } else {
            combine_rows(&b, &a, Except, work)?
        }
        .flipped(),
        Intersect => {
            if both {
                combine_rows(&a, &b, Union, work)?.flipped()
            } else if x.complemented {
                combine_rows(&b, &a, Except, work)?
            } else {
                combine_rows(&a, &b, Except, work)?
            }
        }
        Except => {
            if both {
                combine_rows(&b, &a, Except, work)?
            } else if x.complemented {
                combine_rows(&a, &b, Union, work)?.flipped()
            } else {
                combine_rows(&a, &b, Intersect, work)?
            }
        }
    })
}

fn combine_rows(
    x: &SubjectSet,
    y: &SubjectSet,
    operation: Operation,
    work: &mut Work,
) -> Done<SubjectSet> {
    let (mut xs, mut ys) = (x.rows.iter().peekable(), y.rows.iter().peekable());
    let mut out = Counted::new(Vec::new(), work)?;
    loop {
        let order = match (xs.peek(), ys.peek()) {
            (None, None) => break,
            (None, Some(_)) if operation != Operation::Union => break,
            (Some(_), None) if operation == Operation::Intersect => break,
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (Some(x), Some(y)) => x.key().cmp(&y.key()),
        };
        work.one()?;
        match order {
            Ordering::Less => {
                let row = xs.next().expect("peeked");
                if operation != Operation::Intersect {
                    out.push(row.clone())?;
                }
            }
            Ordering::Greater => {
                let row = ys.next().expect("peeked");
                if operation == Operation::Union {
                    out.push(row.clone())?;
                }
            }
            Ordering::Equal => {
                let (x, y) = (xs.next().expect("peeked"), ys.next().expect("peeked"));
                work.steps(x.ends.words() + y.ends.words())?;
                let ends = match operation {
                    Operation::Union => Some(x.ends.union(&y.ends, work)?),
                    Operation::Intersect => x.ends.intersect(&y.ends, work)?,
                    Operation::Except => x.ends.except(&y.ends, work)?,
                };
                if let Some(ends) = ends {
                    out.push(Row { ends, ..*x })?;
                }
            }
        }
    }
    Ok(SubjectSet {
        kind: x.kind.clone(),
        rows: Rows::of(out, work)?,
        complemented: false,
    })
}

fn lift_end(space: &mut Space, set: &SubjectSet, lift: &Lift, work: &mut Work) -> Done<SubjectSet> {
    let from = space.shape_at(&set.kind)?;
    let mut out = SetBuilder::new(space, &lift.to, work)?;
    for row in set.rows.iter() {
        work.one()?;
        if let Some((a, p)) = space.row_above(from, out.shape, row, work)? {
            out.row(a, p, Ends::Every)?;
        }
    }
    out.done(space, work)
}

fn lift_by_paths(
    space: &mut Space,
    set: &SubjectSet,
    lift: &Lift,
    work: &mut Work,
) -> Done<SubjectSet> {
    let from = space.shape_at(&set.kind)?;
    let mut out = SetBuilder::new(space, &lift.to, work)?;
    for row in set.rows.iter() {
        work.one()?;
        space.each_row_path(from, row, work, &mut |space, work, path| {
            for lifted in space.lifted_paths(lift, path)? {
                work.steps(lifted.len())?;
                out.path(space, &lifted, work)?;
            }
            Ok(())
        })?;
    }
    out.done(space, work)
}

// A target is in the lift of all but A unless every subject under it is in
// A, or none is under it; counting A under each target finds which.
fn lift_complement(
    space: &mut Space,
    set: &SubjectSet,
    lift: &Lift,
    work: &mut Work,
) -> Done<SubjectSet> {
    let from = space.shape_at(&set.kind)?;
    let to = space.shape_at(&lift.to)?;
    let mut tallies: FxMap<(i32, u32), usize> = FxMap::default();
    for row in set.rows.iter() {
        work.one()?;
        if let Some(target) = space.row_above(from, to, row, work)? {
            *tallies.entry(target).or_default() += space.count_by(from, row, work)?;
        }
    }
    let mut covered = SetBuilder::new(space, &lift.to, work)?;
    let (anchor, _) = space.cell_kinds(&lift.to)?;
    for a in space.graph.block(anchor).to_vec() {
        work.one()?;
        for p in 0..space.total_by(to, a, work)? as u32 {
            work.one()?;
            let have = tallies.get(&(a, p)).copied().unwrap_or(0);
            if have >= space.count_below(from, to, a, p, work)? {
                covered.row(a, p, Ends::Every)?;
            }
        }
    }
    Ok(covered.done(space, work)?.flipped())
}

pub fn lift(space: &mut Space, set: &SubjectSet, step: &Lift, work: &mut Work) -> Done<SubjectSet> {
    let end = matches!(step.lift, LiftType::End);
    if set.complemented {
        if end {
            return lift_complement(space, set, step, work);
        }
        let explicit = space.explicit(set, work)?;
        return lift_by_paths(space, &explicit, step, work);
    }
    if end {
        lift_end(space, set, step, work)
    } else {
        lift_by_paths(space, set, step, work)
    }
}

pub fn lift_to(space: &mut Space, set: &SubjectSet, to: &str, work: &mut Work) -> Done<SubjectSet> {
    let Some(path) = space.lift_path(&set.kind, to) else {
        return unanswerable(format!("No lift takes {} subjects to {to}", set.kind));
    };
    let mut lifted = set.clone();
    for step in &path {
        lifted = lift(space, &lifted, step, work)?;
    }
    Ok(lifted)
}

/// The subject kinds one level below `kind`, by the lift that undoes them.
pub fn lowerings(space: &Space, kind: &str) -> Vec<String> {
    space
        .lifts
        .iter()
        .filter(|lift| matches!(lift.lift, LiftType::End) && lift.to == kind)
        .map(|lift| lift.from.clone())
        .collect()
}

/// The subjects one level below a set's: each row's list in the next slot,
/// or what the last level reaches from it; `passed` hears each anchor and
/// prefix whose ends were read.
pub fn lower_one(
    space: &mut Space,
    set: &SubjectSet,
    to: &str,
    work: &mut Work,
    passed: &mut dyn FnMut(&mut Work, i32, u32) -> Done<()>,
) -> Done<SubjectSet> {
    if !lowerings(space, &set.kind).iter().any(|kind| kind == to) {
        return unanswerable(format!("{to} is no level below {}", set.kind));
    }
    if set.complemented {
        let explicit = space.explicit(set, work)?;
        return lower_one(space, &explicit, to, work, passed);
    }
    let from = space.shape_at(&set.kind)?;
    let mut out = SetBuilder::new(space, to, work)?;
    let below = out.shape;
    if space.shapes[below].paired {
        // A paired kind anchors where the kind above it does, on the same rows.
        debug_assert_eq!(space.shapes[from].anchor, space.shapes[below].anchor);
        for row in set.rows.iter() {
            work.one()?;
            passed(work, row.a, row.p)?;
            if !space.end_list(below, row.a, row.p, work)?.is_empty() {
                out.row(row.a, row.p, Ends::Every)?;
            }
        }
        return out.done(space, work);
    }
    for row in set.rows.iter() {
        work.one()?;
        let path = space.anchor_path(from, row.a, row.p, work)?;
        let children = space.list_by(below, &path, work)?;
        work.steps(children.len())?;
        for child in children.iter() {
            if let Some(p) = space.prefix_index_by(below, child, &path, work)? {
                out.row(child, p, Ends::Every)?;
            }
        }
    }
    out.done(space, work)
}

pub fn lower_to(
    space: &mut Space,
    set: &SubjectSet,
    to: &str,
    work: &mut Work,
    passed: &mut dyn FnMut(&mut Work, i32, u32) -> Done<()>,
) -> Done<SubjectSet> {
    let path = space.lift_path(to, &set.kind);
    let Some(path) = path.filter(|path| path.iter().all(|step| matches!(step.lift, LiftType::End)))
    else {
        return unanswerable(format!("{to} subjects are not below {}", set.kind));
    };
    let mut lowered = set.clone();
    for step in path.iter().rev() {
        lowered = lower_one(space, &lowered, &step.from, work, passed)?;
    }
    Ok(lowered)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::Arc;

    use super::{
        Operation, Row, Rows, SetBuilder, Space, SubjectSet, combine_sets, lift_to, lower_to,
    };
    use crate::graph::records::Records;
    use crate::overlay::subject_graph::Graph;
    use crate::query::ends::Ends;
    use crate::spec::Spec;
    use crate::testing::Random;
    use crate::util::bytes::arc_bytes;
    use crate::work::{Counted, Held, unmetered as work};

    const SPEC: &str = r#"{
        "name": "items", "version": 1,
        "inputTypeMember": "kind",
        "rules": {
            "header": "R0", "version": "R0", "record": "R1", "form": "R2", "member": "R3", "target": "R4",
            "emptyList": "R5", "lists": "R5", "blocks": "R6", "shared": "R7", "reachable": "R8", "unknown": "R9"
        },
        "blocks": [{ "kind": "item", "key": "i" }],
        "declarations": {
            "name": "declaration", "key": "e",
            "keys": { "name": "n", "subject": "s", "repeatable": "r", "shared": "h", "value": "v", "uses": "u" }
        },
        "chunks": { "name": "chunk", "key": "c", "keys": { "name": "n", "declaration": "d", "value": "v" } },
        "overlays": {
            "name": "overlay", "key": "o",
            "keys": {
                "name": "n", "declaration": "d", "scope": "s", "subjects": "u", "values": "v",
                "column": "c", "lengths": "l", "at": "a", "entries": "e"
            }
        },
        "kinds": [{
            "name": "item", "keys": { "next": "n" }, "identity": [],
            "slots": [{ "role": "next", "arity": "set", "target": "item" }]
        }],
        "roots": "item",
        "nodeRules": [],
        "cycles": { "rule": "R9", "through": [] },
        "references": { "rule": "R9", "forward": [] },
        "walks": { "onward": { "from": "item", "roots": "next", "step": "next" } },
        "subjects": {
            "item": [{ "block": "item" }],
            "reached": [{ "block": "item" }, { "walk": "onward" }],
            "child": [{ "block": "item" }, { "slot": "next" }],
            "onward": [{ "block": "item" }, { "slot": "next" }, { "walk": "onward" }]
        },
        "lifts": [
            { "from": "reached", "to": "item", "form": "end" },
            { "from": "child", "to": "item", "form": "end" },
            { "from": "onward", "to": "child", "form": "end" }
        ],
        "extensions": []
    }"#;

    const KINDS: [&str; 4] = ["item", "reached", "child", "onward"];

    type Paths = BTreeSet<Vec<i32>>;

    fn space(random: &mut Random) -> Space {
        space_of(random, 9)
    }

    fn space_of(random: &mut Random, items: usize) -> Space {
        let spec = Arc::new(Spec::compile(SPEC).expect("spec"));
        let mut records = Vec::new();
        for _ in 0..items {
            let next: Vec<String> = (0..items)
                .filter(|_| random.below(4) == 0)
                .map(|at| at.to_string())
                .collect();
            records.push(format!(r#"{{ "n": [{}] }}"#, next.join(",")));
        }
        let document = format!(
            r#"{{ "spec": "items", "version": 1, "i": [{}] }}"#,
            records.join(",")
        );
        let records = Arc::new(Records::parse(&spec, document.as_bytes()).expect("records"));
        Space::new(spec.clone(), Graph::new(&spec, records)).expect("space")
    }

    fn paths(space: &mut Space, set: &SubjectSet) -> Paths {
        let mut found = Paths::new();
        set.each_path(space, &mut work(), &mut |_, path| {
            assert!(found.insert(path.to_vec()), "a subject listed twice");
            Ok(())
        })
        .expect("paths");
        found
    }

    fn set_of(space: &mut Space, kind: &str, paths: &Paths, complemented: bool) -> SubjectSet {
        let mut work = work();
        let mut builder = SetBuilder::new(space, kind, &mut work).expect("builder");
        for path in paths.iter().rev() {
            builder.path(space, path, &mut work).expect("path");
            builder.path(space, path, &mut work).expect("path");
        }
        let set = builder.done(space, &mut work).expect("done");
        SubjectSet {
            complemented,
            ..set
        }
    }

    fn subset(random: &mut Random, paths: &Paths) -> Paths {
        let keep = 1 + random.below(4);
        paths
            .iter()
            .filter(|_| random.below(keep) != 0)
            .cloned()
            .collect()
    }

    fn lifted(path: &[i32], to: &str) -> Vec<i32> {
        match to {
            "item" => path[..1].to_vec(),
            _ => path[..path.len() - 1].to_vec(),
        }
    }

    #[test]
    fn agrees_with_sets_of_paths() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for _ in 0..40 {
            let mut space = space(&mut random);
            for kind in KINDS {
                let universe = SubjectSet::universe(&space, kind, &mut work()).expect("universe");
                let all = paths(&mut space, &universe);
                for _ in 0..6 {
                    let (xs, ys) = (subset(&mut random, &all), subset(&mut random, &all));
                    let (cx, cy) = (random.below(2) == 0, random.below(2) == 0);
                    let x = set_of(&mut space, kind, &xs, cx);
                    let y = set_of(&mut space, kind, &ys, cy);
                    let resolved = |paths: &Paths, complemented: bool| -> Paths {
                        if complemented {
                            &all - paths
                        } else {
                            paths.clone()
                        }
                    };
                    let (rx, ry) = (resolved(&xs, cx), resolved(&ys, cy));
                    assert_eq!(paths(&mut space, &x), rx);
                    let explicit = space.explicit(&x, &mut work()).expect("explicit");
                    assert!(!explicit.complemented);
                    assert_eq!(paths(&mut space, &explicit), rx);
                    for (operation, expected) in [
                        (Operation::Union, &rx | &ry),
                        (Operation::Intersect, &rx & &ry),
                        (Operation::Except, &rx - &ry),
                    ] {
                        let made = combine_sets(&mut space, &x, &y, operation, &mut work())
                            .expect("combine");
                        assert_eq!(paths(&mut space, &made), expected, "{kind} {operation:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn counts_rows_boxed_in_place_once() {
        let work = &mut work();
        let mut rows = Counted::new(Vec::with_capacity(4), work).expect("rows");
        for a in 0..4 {
            let row = Row {
                a,
                p: 0,
                ends: Ends::Every,
            };
            rows.push(row).expect("row");
        }
        let rows = Rows::of(rows, work).expect("rows");
        assert_eq!(
            work.held(),
            (arc_bytes::<Rows>() + size_of_val(&**rows)) as f64
        );
    }

    #[test]
    fn charges_a_later_run_what_an_earlier_one_built() {
        let mut space = space(&mut Random(0x9e37_79b9_7f4a_7c15));
        let mut held = || {
            let work = &mut work();
            for kind in KINDS {
                let universe = SubjectSet::universe(&space, kind, work).expect("universe");
                universe
                    .each_path(&mut space, work, &mut |_, _| Ok(()))
                    .expect("paths");
            }
            (work.held(), work.spent, work.built)
        };
        let (first, again) = (held(), held());
        assert_eq!((first.0, first.1), (again.0, again.1));
        assert!(first.2 > 0.0);
        assert_eq!(again.2, 0.0);
    }

    #[test]
    fn counts_what_a_builder_reads_while_it_builds() {
        let mut space = space_of(&mut Random(0x9e37_79b9_7f4a_7c15), 200);
        let work = &mut work();
        let universe = SubjectSet::universe(&space, "reached", work).expect("universe");
        let all = paths(&mut space, &universe);
        let mut builder = SetBuilder::new(&space, "reached", work).expect("builder");
        for path in &all {
            builder.path(&mut space, path, work).expect("path");
        }
        let buffered = work.holding();
        let set = builder.done(&mut space, work).expect("done");
        assert!(work.held() >= buffered + size_of_val(&**set.rows) as f64);
        assert_eq!(paths(&mut space, &set), all);
    }

    #[test]
    fn lifts_and_lowers_as_paths_do() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        let pairs = [("reached", "item"), ("child", "item"), ("onward", "child")];
        for _ in 0..40 {
            let mut space = space(&mut random);
            for (from, to) in pairs {
                let universe = SubjectSet::universe(&space, from, &mut work()).expect("universe");
                let all_from = paths(&mut space, &universe);
                let universe = SubjectSet::universe(&space, to, &mut work()).expect("universe");
                let all_to = paths(&mut space, &universe);
                for complemented in [false, true] {
                    let chosen = subset(&mut random, &all_from);
                    let set = set_of(&mut space, from, &chosen, complemented);
                    let resolved = if complemented {
                        &all_from - &chosen
                    } else {
                        chosen
                    };
                    let up = lift_to(&mut space, &set, to, &mut work()).expect("lift");
                    let expected: Paths = resolved.iter().map(|path| lifted(path, to)).collect();
                    assert_eq!(paths(&mut space, &up), expected, "{from} to {to}");
                    let chosen = subset(&mut random, &all_to);
                    let set = set_of(&mut space, to, &chosen, complemented);
                    let resolved = if complemented {
                        &all_to - &chosen
                    } else {
                        chosen
                    };
                    let down = lower_to(&mut space, &set, from, &mut work(), &mut |_, _, _| Ok(()))
                        .expect("lower");
                    let expected: Paths = all_from
                        .iter()
                        .filter(|path| resolved.contains(&lifted(path, to)))
                        .cloned()
                        .collect();
                    assert_eq!(paths(&mut space, &down), expected, "{to} down to {from}");
                }
            }
        }
    }

    fn brute_order(space: &mut Space, kind: &str, paths: &[Vec<i32>]) -> Vec<u32> {
        let depth = space.levels(kind).expect("levels").len();
        let mut keyed = Vec::new();
        for (at, path) in paths
            .iter()
            .enumerate()
            .filter(|(_, path)| path.len() == depth)
        {
            let mut key = Vec::new();
            for level in 0..path.len() {
                let listed = space
                    .list_below(kind, &path[..level], &mut work())
                    .expect("list");
                match listed.iter().position(|node| node == path[level]) {
                    Some(rank) => key.push(rank),
                    None => break,
                }
            }
            if key.len() == path.len() {
                keyed.push((key, at as u32));
            }
        }
        keyed.sort();
        keyed.into_iter().map(|(_, at)| at).collect()
    }

    #[test]
    fn orders_subjects_as_ranks_at_each_level_do() {
        let mut random = Random(0x5851_f42d_4c95_7f2d);
        let repeated = br#"{ "spec": "items", "version": 1, "i": [{ "n": [2, 1, 2] }, { "n": [0] }, { "n": [1, 1] }] }"#;
        for round in 0..40 {
            let mut space = if round == 0 {
                let spec = Arc::new(Spec::compile(SPEC).expect("spec"));
                let records = Arc::new(Records::parse(&spec, repeated).expect("records"));
                Space::new(spec.clone(), Graph::new(&spec, records)).expect("space")
            } else {
                space(&mut random)
            };
            for kind in KINDS {
                let universe = SubjectSet::universe(&space, kind, &mut work()).expect("universe");
                let mut asked: Vec<Vec<i32>> = paths(&mut space, &universe).into_iter().collect();
                for at in 0..asked.len() {
                    let mut path = asked[at].clone();
                    match random.index(5) {
                        0 => asked.push(path),
                        1 => {
                            let level = random.index(path.len());
                            path[level] = random.below(12) as i32;
                            asked.push(path);
                        }
                        2 => {
                            path.truncate(random.index(path.len()));
                            asked.push(path);
                        }
                        3 => {
                            path.push(random.below(12) as i32);
                            asked.push(path);
                        }
                        _ => {}
                    }
                }
                for at in (1..asked.len()).rev() {
                    asked.swap(at, random.index(at + 1));
                }
                let slices: Vec<&[i32]> = asked.iter().map(Vec::as_slice).collect();
                let ordered = space
                    .subject_order(kind, &slices, &mut work())
                    .expect("order");
                assert_eq!(*ordered, brute_order(&mut space, kind, &asked), "{kind}");
                let depth = space.levels(kind).expect("levels").len();
                if let Some(path) = asked.iter().find(|path| path.len() == depth && depth > 1) {
                    let mut work = work();
                    let mut prefix = Held::new(&work);
                    prefix.push(path[..path.len() - 1].to_vec()).expect("push");
                    assert!(space.in_subject_order(kind, prefix, &mut work).is_err());
                }
            }
        }
    }

    #[test]
    fn ends_at_roots_where_their_walks_list_them() {
        let mut random = Random(0x0bad_5eed_1234_5678);
        let repeated = br#"{ "spec": "items", "version": 1, "i": [{ "n": [2, 1, 2] }, { "n": [0] }, { "n": [1, 1] }] }"#;
        for round in 0..60 {
            let mut space = if round == 0 {
                let spec = Arc::new(Spec::compile(SPEC).expect("spec"));
                let records = Arc::new(Records::parse(&spec, repeated).expect("records"));
                Space::new(spec.clone(), Graph::new(&spec, records)).expect("space")
            } else {
                space(&mut random)
            };
            for kind in ["reached", "onward"] {
                let work = &mut work();
                let mut builder = SetBuilder::new(&space, kind, work).expect("builder");
                let shape = builder.shape;
                let mut expected = Paths::new();
                for a in space.graph.block(0).to_vec() {
                    let total = space.total_by(shape, a, work).expect("total") as u32;
                    let mut asked = Vec::new();
                    for p in 0..total {
                        let (list, roots) =
                            space.end_list_and_roots(shape, a, p, work).expect("list");
                        let listed: Vec<i32> = list.iter().collect();
                        let roots_listed = space.graph.targets(a, 0).expect("roots").to_vec();
                        let mut placed: Vec<(i32, u32)> = roots_listed
                            .iter()
                            .filter_map(|&root| {
                                Some((root, listed.iter().position(|&node| node == root)? as u32))
                            })
                            .collect();
                        placed.sort_unstable();
                        placed.dedup();
                        assert_eq!(roots.as_deref(), Some(placed.as_slice()));
                        asked = roots_listed;
                    }
                    if random.below(3) == 0 {
                        asked.push(random.below(12) as i32);
                    }
                    for b in asked {
                        if random.below(4) == 0 {
                            continue;
                        }
                        builder.end_at_every(a, b).expect("end");
                        for p in 0..total {
                            let list = space.end_list(shape, a, p, work).expect("list");
                            if list.iter().any(|node| node == b) {
                                let mut path = space.prefix(kind, a, p, work).expect("prefix");
                                path.extend([a, b]);
                                expected.insert(path);
                            }
                        }
                    }
                }
                let set = builder.done(&mut space, work).expect("done");
                assert_eq!(paths(&mut space, &set), expected, "{kind}");
            }
        }
    }

    #[test]
    fn lifts_a_complement_over_a_repeated_child() {
        let spec = Arc::new(Spec::compile(SPEC).expect("spec"));
        let document = br#"{ "spec": "items", "version": 1, "i": [{ "n": [2, 2] }, {}, {}] }"#;
        let records = Arc::new(Records::parse(&spec, document).expect("records"));
        let mut space = Space::new(spec.clone(), Graph::new(&spec, records)).expect("space");
        let only = set_of(&mut space, "child", &Paths::from([vec![0, 2]]), true);
        let lifted = lift_to(&mut space, &only, "item", &mut work()).expect("lift");
        assert!(paths(&mut space, &lifted).is_empty());
    }
}
