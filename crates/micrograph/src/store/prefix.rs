use std::sync::Arc;

use super::{Numbering, Store};
use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::spec::{Arity, ParseStep, Spec};
use crate::util::interner::Symbol;
use crate::work::{Done, error};

/// The first `size` nodes a store held, read while the store goes on writing.
#[derive(Clone)]
pub struct Prefix {
    pub(super) spec: Arc<Spec>,
    pub(super) rows: Arc<Records>,
    pub(super) size: usize,
    pub(super) numbered: Option<Arc<Numbering>>,
    pub(super) read: Option<Arc<Numbering>>,
    pub(super) cuts: usize,
    // Whether its records are just those of the document the store loaded.
    pub(super) as_read: bool,
    pub(super) unknown: UnknownParts,
}

impl Prefix {
    pub fn size(&self) -> usize {
        self.size
    }

    pub fn spec(&self) -> &Spec {
        &self.spec
    }

    /// How many roll-backs had dropped nodes when it was taken.
    pub fn cuts(&self) -> usize {
        self.cuts
    }

    /// The numbering of the document the store loaded, if it is unchanged since.
    pub fn read(&self) -> Option<&Arc<Numbering>> {
        self.read.as_ref()
    }

    pub fn shared_spec(&self) -> &Arc<Spec> {
        &self.spec
    }

    /// Rows past `size` may follow.
    pub fn records(&self) -> &Records {
        &self.rows
    }

    /// Whether it carries the store's own numbering.
    pub fn is_numbered(&self) -> bool {
        self.numbered.is_some()
    }

    pub fn numbering(&self) -> Done<Arc<Numbering>> {
        match &self.numbered {
            Some(numbered) => Ok(numbered.clone()),
            None => Ok(Arc::new(self.number()?)),
        }
    }

    /// Its nodes as `Records::parse` reads the document they write at
    /// `numbering`: the store's own rows where it holds just that document.
    pub fn numbered_records(&self, numbering: &Arc<Numbering>) -> Done<Arc<Records>> {
        let as_read = self.as_read
            && self
                .read
                .as_ref()
                .is_some_and(|read| Arc::ptr_eq(read, numbering));
        if as_read {
            return Ok(self.rows.clone());
        }
        let spec = &self.spec;
        let rows = &self.rows;
        let mut copied = Records::reserved_like(rows, self.size);
        let mut interned: Vec<Option<Symbol>> = vec![None; rows.string_count() + 1];
        let mut strings = Vec::new();
        let mut lists: Vec<Vec<i32>> = Vec::new();
        for node in numbering.order(spec) {
            let Some(form_at) = rows.form_of(node) else {
                return error(format!("Node {node} has no form"));
            };
            let kind = &spec.kinds[rows.kind_of(node) as usize];
            let form = &kind.forms[form_at];
            strings.clear();
            strings.resize(kind.strings.len(), None);
            lists.resize_with(form.slots.len(), Vec::new);
            lists.iter_mut().for_each(Vec::clear);
            // In the order a reader interns them, so string ids match too.
            for step in &form.parse {
                match *step {
                    ParseStep::String { string } => {
                        if let Some(symbol) = rows.symbol(node, string) {
                            strings[string] =
                                Some(copy_symbol(&mut copied, &mut interned, rows, symbol)?);
                        }
                    }
                    ParseStep::Slot { slot } => {
                        let list = &mut lists[slot];
                        for &target in rows.list(node, slot) {
                            let Some(at) = numbering.position(target) else {
                                return error(format!("Node {target} is not numbered"));
                            };
                            list.push(at as i32);
                        }
                        if form.slots[slot].arity == Arity::Set {
                            list.sort_unstable();
                        }
                    }
                }
            }
            if let Some(label) = rows.symbol(node, kind.strings.len()) {
                strings.push(Some(copy_symbol(&mut copied, &mut interned, rows, label)?));
            }
            copied.push_row(
                kind.index,
                form_at,
                &strings,
                lists[..form.slots.len()].iter().map(Vec::as_slice),
            );
        }
        copied.shrink_to_fit();
        Ok(Arc::new(copied))
    }
}

fn copy_symbol(
    copied: &mut Records,
    interned: &mut [Option<Symbol>],
    rows: &Records,
    symbol: Symbol,
) -> Done<Symbol> {
    let at = symbol.first_seen() as usize;
    if let Some(copy) = interned[at] {
        return Ok(copy);
    }
    let copy = copied.intern(rows.resolve(symbol))?;
    interned[at] = Some(copy);
    Ok(copy)
}

impl Store {
    /// What the first `size` nodes are, apart from later writes.
    pub fn prefix(&self, size: usize) -> Done<Prefix> {
        self.holds(size)?;
        let current = size == self.size();
        Ok(Prefix {
            spec: self.shared_spec().clone(),
            rows: self.builder.shared_records().clone(),
            size,
            numbered: self.numbered.clone().filter(|_| current),
            read: self.read.clone().filter(|_| current),
            cuts: self.cuts.len(),
            as_read: current && self.read.is_some() && !self.builder.touched,
            unknown: self.unknown.clone(),
        })
    }

    /// Keeps a prefix's numbering, unless the store changed since.
    pub fn keep_numbering(&mut self, prefix: &Prefix, numbering: &Arc<Numbering>) {
        let unchanged =
            prefix.size == self.size() && Arc::ptr_eq(&prefix.rows, self.builder.shared_records());
        if unchanged && self.numbered.is_none() {
            self.numbered = Some(numbering.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::Store;
    use crate::spec::Spec;

    #[test]
    fn numbering_gives_each_position_s_node() {
        let corpus = concat!(env!("CARGO_MANIFEST_DIR"), "/../../corpus/");
        let read = |path: &str| std::fs::read_to_string(format!("{corpus}{path}")).expect(path);
        let spec = Arc::new(Spec::compile(&read("specs/micro-sbom.json")).expect("a spec"));
        let mut store = Store::new(spec.clone());
        let numbering = store
            .load(read("documents/spec-example.json").as_bytes())
            .expect("loads");
        let order: Vec<i32> = numbering.order(&spec).collect();
        for (position, &node) in order.iter().enumerate() {
            assert_eq!(numbering.node(&spec, position), Some(node));
            assert_eq!(numbering.position(node), Some(position));
        }
        assert_eq!(numbering.node(&spec, order.len()), None);
    }

    #[test]
    fn numbered_records_keep_labels_however_numbered() {
        let corpus = concat!(env!("CARGO_MANIFEST_DIR"), "/../../corpus/");
        let read = |path: &str| std::fs::read_to_string(format!("{corpus}{path}")).expect(path);
        let spec = Spec::compile(&read("specs/micro-sbom.json")).expect("a spec");
        #[derive(serde::Deserialize)]
        struct Case<'a> {
            name: String,
            #[serde(borrow)]
            document: &'a serde_json::value::RawValue,
        }
        let lines = read("format/extension.jsonl");
        let case = lines
            .lines()
            .map(|line| serde_json::from_str::<Case>(line).expect("a case"))
            .find(|case| case.name == "W8/new-member-tells-apart")
            .expect("the case");
        let mut store = Store::new(Arc::new(spec));
        let numbering = store.load(case.document.get().as_bytes()).expect("loads");
        let prefix = store.prefix(store.size()).expect("a prefix");
        let texts = |records: &crate::graph::records::Records| -> Vec<Vec<Option<String>>> {
            (0..records.size as i32)
                .map(|node| {
                    records
                        .strings_of(node)
                        .iter()
                        .map(|symbol| symbol.map(|symbol| records.resolve(symbol).to_string()))
                        .collect()
                })
                .collect()
        };
        let as_read = prefix.numbered_records(&numbering).expect("numbered");
        let renumbered = Arc::new(prefix.number().expect("numbered"));
        let rebuilt = prefix.numbered_records(&renumbered).expect("numbered");
        assert!(!Arc::ptr_eq(&as_read, &rebuilt));
        assert_eq!(texts(&as_read), texts(&rebuilt));
    }
}
