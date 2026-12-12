use std::sync::Arc;

use crate::build::{Builder, Mark};
use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::spec::Spec;
use crate::work::{Done, error};

mod compose;
mod number;
mod prefix;
mod read;
mod write;

pub use compose::Reached;
pub use prefix::Prefix;
pub use read::ReadDocument;
pub use write::Pieces;

/// Where each node falls in the document a store writes: its block's kind's
/// table, in order, and its position across the node blocks.
pub struct Numbering {
    pub tables: Vec<Vec<i32>>,
    positions: Vec<i32>,
    starts: Vec<usize>,
}

impl Numbering {
    fn new(spec: &Spec, tables: Vec<Vec<i32>>, size: usize) -> Done<Numbering> {
        let mut positions = vec![-1; size];
        let mut starts = vec![0; spec.kinds.len()];
        let mut start = 0;
        for &kind in &spec.blocks {
            let nodes = &tables[kind as usize];
            starts[kind as usize] = start;
            for (at, &node) in nodes.iter().enumerate() {
                if positions[node as usize] != -1 {
                    return error(format!("Node {node} has two positions"));
                }
                positions[node as usize] = (start + at) as i32;
            }
            start += nodes.len();
        }
        Ok(Numbering {
            tables,
            positions,
            starts,
        })
    }

    /// The position of the first node of `kind`'s block.
    pub fn start(&self, kind: usize) -> usize {
        self.starts[kind]
    }

    pub fn position(&self, node: i32) -> Option<usize> {
        let at = *self.positions.get(usize::try_from(node).ok()?)?;
        usize::try_from(at).ok()
    }

    pub fn node(&self, spec: &Spec, position: usize) -> Option<i32> {
        let kind = spec
            .blocks
            .iter()
            .rev()
            .find(|&&kind| self.starts[kind as usize] <= position)?;
        let table = &self.tables[*kind as usize];
        table.get(position - self.starts[*kind as usize]).copied()
    }

    /// The nodes in position order.
    pub fn order<'n>(&'n self, spec: &'n Spec) -> impl Iterator<Item = i32> + 'n {
        spec.blocks
            .iter()
            .flat_map(|&kind| self.tables[kind as usize].iter().copied())
    }
}

/// What a store held, to roll back to.
pub struct StoreMark {
    builder: Mark,
    read: Option<Arc<Numbering>>,
    unknown: UnknownParts,
}

impl StoreMark {
    pub fn size(&self) -> usize {
        self.builder.size
    }

    pub fn strings(&self) -> usize {
        self.builder.strings
    }
}

/// Nodes by identity, numbered and written as a micrograph (§3, §6).
pub struct Store {
    builder: Builder,
    numbered: Option<Arc<Numbering>>,
    // The numbering of the document loaded, until the store changes.
    read: Option<Arc<Numbering>>,
    // The size each roll-back that dropped nodes left.
    cuts: Vec<usize>,
    unknown: UnknownParts,
}

impl Store {
    pub fn new(spec: Arc<Spec>) -> Self {
        Store {
            builder: Builder::new(spec),
            numbered: None,
            read: None,
            cuts: Vec::new(),
            unknown: UnknownParts::default(),
        }
    }

    /// What of the document it loaded the spec does not know, which a rewrite would drop (E8).
    pub fn unknown(&self) -> &UnknownParts {
        &self.unknown
    }

    /// Refuses a rewrite that would drop what it holds and does not know (E8).
    pub fn refuse_unknown(&self) -> Done<()> {
        match self.unknown.refusal(&self.spec().rules.unknown) {
            Some(fail) => Err(fail),
            None => Ok(()),
        }
    }

    /// Takes what `loaded` loaded, into an empty store.
    pub fn take_loaded(&mut self, loaded: Store) -> Done<()> {
        if self.size() > 0 {
            return error("Only an empty store loads a written document");
        }
        if !Arc::ptr_eq(loaded.shared_spec(), self.shared_spec()) {
            return error("A store takes what a store of its own spec loaded");
        }
        self.builder = loaded.builder;
        self.numbered = loaded.numbered;
        self.read = loaded.read;
        self.unknown = loaded.unknown;
        Ok(())
    }

    /// Whether the first `size` nodes are as they were after `cuts` roll-backs.
    pub fn intact(&self, cuts: usize, size: usize) -> bool {
        size <= self.size()
            && self
                .cuts
                .get(cuts..)
                .is_some_and(|later| later.iter().all(|&cut| cut >= size))
    }

    pub fn spec(&self) -> &Spec {
        self.builder.spec()
    }

    /// How many roll-backs dropped nodes.
    pub fn cuts(&self) -> usize {
        self.cuts.len()
    }

    pub fn shared_spec(&self) -> &Arc<Spec> {
        self.builder.shared_spec()
    }

    pub fn size(&self) -> usize {
        self.builder.size()
    }

    /// How many strings it holds, the empty one included.
    pub fn string_count(&self) -> usize {
        self.builder.records().string_count()
    }

    pub fn records(&self) -> &Records {
        self.builder.records()
    }

    /// The texts of the string ids from `from` on; ids start at 1, the empty string's.
    pub fn texts(&self, from: usize) -> impl Iterator<Item = &str> {
        self.builder.records().texts(from)
    }

    /// An input as `Builder::commit` takes it, naming only stored nodes.
    pub fn add(&mut self, input: &[i32], text: &[u16]) -> Done<i32> {
        let size = self.size();
        let node = self.builder.add(input, text)?;
        self.changed_since(size);
        Ok(node)
    }

    /// Inputs as `Builder::commit` takes them.
    pub fn commit(&mut self, inputs: &[i32], text: &[u16]) -> Done<Vec<i32>> {
        let size = self.size();
        let nodes = self.builder.commit(inputs, text)?;
        self.changed_since(size);
        Ok(nodes)
    }

    pub(crate) fn intern(&mut self, text: &str) -> Done<crate::util::interner::Symbol> {
        self.builder.intern(text)
    }

    /// Rows as `Builder::commit_rows` takes them, their strings from
    /// `intern`; a refused batch leaves what it added for the caller to roll back.
    pub(crate) fn commit_records(&mut self, rows: &Records) -> Done<Vec<i32>> {
        let size = self.size();
        let nodes = self.builder.commit_rows(rows);
        self.changed_since(size);
        nodes
    }

    /// Every row of `from`, as a batch whose targets `to` gives.
    fn add_rows(&mut self, from: &Records, to: impl Fn(i32) -> i32) -> Done<Vec<i32>> {
        let rows: Vec<i32> = (0..from.size as i32).collect();
        let size = self.size();
        let nodes = self.atomically(|store| {
            let batch = store.builder.batch_of(from, &rows, to)?;
            store.builder.commit_rows(&batch)
        })?;
        self.changed_since(size);
        Ok(nodes)
    }

    /// Runs `write`, leaving the store as it was if it fails.
    fn atomically<T>(&mut self, write: impl FnOnce(&mut Store) -> Done<T>) -> Done<T> {
        let mark = self.mark();
        let written = write(self);
        if written.is_err() {
            // No prefix was taken within the write, so the cut drops no numbered node.
            self.restore(mark);
        }
        written
    }

    pub fn mark(&self) -> StoreMark {
        StoreMark {
            builder: self.builder.mark(),
            read: self.read.clone(),
            unknown: self.unknown.clone(),
        }
    }

    pub fn roll_back(&mut self, mark: StoreMark) {
        if mark.size() != self.size() {
            self.cuts.push(mark.size());
        }
        self.restore(mark);
    }

    fn restore(&mut self, mark: StoreMark) {
        if mark.size() != self.size() {
            self.numbered = None;
        }
        self.builder.roll_back(mark.builder);
        self.read = mark.read;
        self.unknown = mark.unknown;
    }

    pub(super) fn changed_since(&mut self, size: usize) {
        if self.size() != size {
            self.numbered = None;
            self.read = None;
        }
    }

    fn holds(&self, size: usize) -> Done<()> {
        if size > self.size() {
            return error(format!("The store holds no {size} nodes"));
        }
        Ok(())
    }

    /// The numbering of the first `size` nodes, as the store held them.
    pub fn numbering(&mut self, size: usize) -> Done<Arc<Numbering>> {
        let prefix = self.prefix(size)?;
        let numbering = prefix.numbering()?;
        self.keep_numbering(&prefix, &numbering);
        Ok(numbering)
    }
}
