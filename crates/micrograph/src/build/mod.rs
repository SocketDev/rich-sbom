use std::hash::{BuildHasher, Hasher};
use std::sync::Arc;

use foldhash::fast::RandomState;
use hashbrown::HashTable;
use hashbrown::hash_table::Entry;
use rustc_hash::FxHashSet;

use crate::graph::layout::Layout;
use crate::graph::nodes::{Alike, copy_rows, list_break, node_breaks, same_rows, slots_of};
use crate::graph::records::{Records, read_records};
use crate::spec::{Arity, Slot, Spec};
use crate::util::interner::Symbol;
use crate::work::{Done, Fail, error};

mod batch;
pub(crate) use batch::list_refusal;
mod cycle;

/// A node as its kind and form give it, before the store numbers it. A
/// negative target `!at` names a node of the same batch or cycle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Row {
    pub kind: usize,
    pub form: usize,
    pub strings: Vec<Option<Symbol>>,
    pub lists: Vec<Vec<i32>>,
}

/// Nodes by identity: adding a node alike to a stored one gives the stored one.
pub struct Builder {
    spec: Arc<Spec>,
    // Shared with what reads a prefix of it; a write copies it only while one does.
    rows: Arc<Records>,
    // Only finds alike rows, so no output depends on it; a seed per store keeps
    // a document from choosing its rows' slots.
    seed: RandomState,
    index: HashTable<i32>,
    cycles: cycle::Cycles,
    targets: Vec<i32>,
    ends: Vec<usize>,
    /// A store that loaded a document takes no cycles: it holds no record of the ones it read.
    pub(crate) loaded: bool,
    /// Whether any write reached its rows since it was last cleared.
    pub(crate) touched: bool,
}

/// What a builder held, to roll back to.
#[derive(Clone, Copy)]
pub(crate) struct Mark {
    pub size: usize,
    pub strings: usize,
    cycles: cycle::CyclesMark,
}

impl Builder {
    /// The codes of an input's members that are no string or list.
    pub const ABSENT: i32 = -1;
    pub const TRUE: i32 = -2;
    pub const OTHER: i32 = -3;

    pub fn new(spec: Arc<Spec>) -> Self {
        Builder {
            spec,
            rows: Arc::default(),
            seed: RandomState::default(),
            index: HashTable::new(),
            cycles: cycle::Cycles::default(),
            targets: Vec::new(),
            ends: Vec::new(),
            loaded: false,
            touched: false,
        }
    }

    pub fn spec(&self) -> &Spec {
        &self.spec
    }

    pub fn shared_spec(&self) -> &Arc<Spec> {
        &self.spec
    }

    pub fn size(&self) -> usize {
        self.rows.size
    }

    pub fn records(&self) -> &Records {
        &self.rows
    }

    pub(crate) fn rows_mut(&mut self) -> &mut Records {
        self.touched = true;
        Arc::make_mut(&mut self.rows)
    }

    pub(crate) fn shrink_to_fit(&mut self) {
        Arc::make_mut(&mut self.rows).shrink_to_fit();
    }

    pub(crate) fn shared_records(&self) -> &Arc<Records> {
        &self.rows
    }

    pub(crate) fn intern(&mut self, text: &str) -> Done<Symbol> {
        self.rows_mut().intern(text)
    }

    #[cfg(test)]
    fn resolve(&self, symbol: Symbol) -> &str {
        self.rows.resolve(symbol)
    }

    pub(crate) fn intern_from(
        &mut self,
        rows: &Records,
        row: i32,
        to: impl Fn(i32) -> Done<i32>,
    ) -> Done<i32> {
        let mut targets = std::mem::take(&mut self.targets);
        let mut ends = std::mem::take(&mut self.ends);
        targets.clear();
        ends.clear();
        for slot in 0..slots_of(&self.spec, rows, row).len() {
            for &target in rows.list(row, slot) {
                targets.push(to(target)?);
            }
            ends.push(targets.len());
        }
        let node = self.size() as i32;
        let starts = std::iter::once(0).chain(ends.iter().copied());
        let lists = starts.zip(&ends).map(|(start, &end)| &targets[start..end]);
        let (kind, form) = (rows.kind_of(row) as usize, rows.form_of(row).unwrap_or(0));
        self.rows_mut()
            .push_row(kind, form, rows.strings_of(row), lists);
        (self.targets, self.ends) = (targets, ends);
        self.intern_last(node)
    }

    /// Rows of `nodes` of `from`, as a batch: their strings interned here,
    /// their targets as `to` gives them.
    pub(crate) fn batch_of(
        &mut self,
        from: &Records,
        nodes: &[i32],
        to: impl Fn(i32) -> i32,
    ) -> Done<Records> {
        let spec = self.spec.clone();
        copy_rows(&spec, from, nodes, |_, text| self.intern(text), to)
    }

    /// Reads a document's records into an empty builder, each its node,
    /// refusing a record alike to an earlier one.
    pub(crate) fn read_document(&mut self, json: &[u8]) -> Done<Layout> {
        let Builder {
            spec,
            rows,
            seed,
            index,
            ..
        } = self;
        read_records(spec, json, Arc::make_mut(rows), true, |rows, node| {
            let hash = row_hash(seed, spec, rows, node);
            match index.entry(
                hash,
                |&found| same_rows(spec, rows, found, node),
                |&found| row_hash(seed, spec, rows, found),
            ) {
                Entry::Occupied(found) => Some(*found.get()),
                Entry::Vacant(vacant) => {
                    vacant.insert(node);
                    None
                }
            }
        })
    }

    fn check_target(&self, from: &str, slot: &Slot, target: i32, size: i32) -> Done<()> {
        if target < 0 || target >= size {
            return error(format!("{from} {} names no node {target}", slot.name));
        }
        self.check_kind(from, slot, self.rows.kind_of(target))
    }

    fn check_kind(&self, from: &str, slot: &Slot, found: i32) -> Done<()> {
        if found == slot.target_kind {
            return Ok(());
        }
        let named = self.spec.kind(found).map_or("", |kind| kind.name.as_str());
        error(format!("{from} {} names a {named}", slot.name))
    }

    fn push(&mut self, row: &Row) {
        let lists = row.lists.iter().map(Vec::as_slice);
        self.rows_mut()
            .push_row(row.kind, row.form, &row.strings, lists);
    }

    fn intern_last(&mut self, node: i32) -> Done<i32> {
        self.canonicalize(node);
        if let Some(fail) = self.builder_break(node) {
            self.rows_mut().truncate(node as usize);
            return Err(fail);
        }
        let Builder {
            spec,
            rows,
            seed,
            index,
            ..
        } = self;
        let hash = row_hash(seed, spec, rows, node);
        let entry = index.entry(
            hash,
            |&found| same_rows(spec, rows, found, node),
            |&found| row_hash(seed, spec, rows, found),
        );
        match entry {
            Entry::Occupied(found) => {
                let found = *found.get();
                Arc::make_mut(rows).truncate(node as usize);
                Ok(found)
            }
            Entry::Vacant(vacant) => {
                vacant.insert(node);
                Ok(node)
            }
        }
    }

    // For a node known to be new.
    fn index_add(&mut self, node: i32) {
        let Builder {
            spec,
            rows,
            seed,
            index,
            ..
        } = self;
        let hash = row_hash(seed, spec, rows, node);
        index.insert_unique(hash, node, |&found| row_hash(seed, spec, rows, found));
    }

    fn builder_break(&self, node: i32) -> Option<Fail> {
        node_breaks(&self.spec, &self.rows, node, Alike::Merge)
            .find(|rule| rule.builder)
            .map(|rule| Fail::Record {
                rule: rule.rule.clone(),
                message: format!("{}: {}", rule.rule, rule.detail),
            })
    }

    fn canonicalize(&mut self, node: i32) {
        if list_break(&self.spec, &self.rows, node).is_none() {
            return;
        }
        let mut row = self.row_at(node);
        canonicalize_row(&self.spec, &mut row);
        self.rows_mut().truncate(node as usize);
        self.push(&row);
    }

    pub(crate) fn row_at(&self, node: i32) -> Row {
        row_of(&self.spec, &self.rows, node)
    }
}

pub(super) fn string_id(string: Option<Symbol>) -> u32 {
    string.map_or(0, Symbol::first_seen)
}

fn row_hash(seed: &RandomState, spec: &Spec, rows: &Records, node: i32) -> u64 {
    let mut hasher = seed.build_hasher();
    hasher.write_i32(rows.kind_of(node));
    hasher.write_usize(rows.form_of(node).unwrap_or(0));
    for &string in rows.strings_of(node) {
        hasher.write_u32(string_id(string));
    }
    for slot in 0..slots_of(spec, rows, node).len() {
        let targets = rows.list(node, slot);
        hasher.write_usize(targets.len());
        for &target in targets {
            hasher.write_i32(target);
        }
    }
    hasher.finish()
}

pub(crate) fn row_of(spec: &Spec, rows: &Records, node: i32) -> Row {
    Row {
        kind: rows.kind_of(node) as usize,
        form: rows.form_of(node).unwrap_or(0),
        strings: rows.strings_of(node).to_vec(),
        lists: (0..slots_of(spec, rows, node).len())
            .map(|slot| rows.list(node, slot).to_vec())
            .collect(),
    }
}

pub(super) fn canonicalize_row(spec: &Spec, row: &mut Row) {
    for (slot, targets) in spec.slots(row.kind, row.form).iter().zip(&mut row.lists) {
        if slot.arity == Arity::Set {
            targets.sort_unstable();
            targets.dedup();
        } else if targets.len() > 1 {
            let mut seen = FxHashSet::default();
            targets.retain(|&target| seen.insert(target));
        }
    }
}

#[cfg(test)]
mod tests;
