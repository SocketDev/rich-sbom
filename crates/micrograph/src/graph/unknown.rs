use std::hash::BuildHasher;

use hashbrown::HashTable;

/// A part of a document its reader's spec does not know (E3), which a
/// rewrite of the document would drop (E8).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Unknown {
    /// A block, by its key.
    Block(String),
    /// A member of a block's records, by the block's name and the member's key.
    Member { block: String, key: String },
    /// Records of no declaration whose name no built-in has, by that name up to its first `/`.
    Overlay(String),
    /// A declaration of a subject kind or type the reader does not know, or
    /// using such a declaration, with every record it names.
    Declaration { at: usize, name: String },
}

/// The parts a reader skipped, each once, in the order it met them.
#[derive(Clone, Debug, Default)]
pub struct UnknownParts {
    parts: Vec<Unknown>,
    seen: HashTable<usize>,
    hasher: foldhash::fast::RandomState,
}

impl UnknownParts {
    pub fn add(&mut self, part: Unknown) {
        let hash = self.hasher.hash_one(&part);
        let parts = &self.parts;
        if let hashbrown::hash_table::Entry::Vacant(entry) = self.seen.entry(
            hash,
            |&at| parts[at] == part,
            |&at| self.hasher.hash_one(&parts[at]),
        ) {
            entry.insert(parts.len());
            self.parts.push(part);
        }
    }

    pub fn extend(&mut self, other: &UnknownParts) {
        for part in &other.parts {
            self.add(part.clone());
        }
    }

    pub fn is_empty(&self) -> bool {
        self.parts.is_empty()
    }

    pub fn parts(&self) -> &[Unknown] {
        &self.parts
    }

    /// The refusal of a rewrite that would drop them (E8), naming the first.
    pub fn refusal(&self, rule: &str) -> Option<crate::work::Fail> {
        let first = self.parts.first()?;
        let named = match first {
            Unknown::Block(key) => format!("block {key}"),
            Unknown::Member { block, key } => format!("member {key} of the {block} block"),
            Unknown::Overlay(name) => format!("overlay {name}"),
            Unknown::Declaration { at, name } => format!("declaration {at}, of {name}"),
        };
        let more = match self.parts.len() {
            1 => String::new(),
            count => format!(" and {} more", count - 1),
        };
        Some(crate::work::Fail::Record {
            rule: rule.to_string(),
            message: format!(
                "{rule}: the document holds {named}{more}, which this reader does not know and a rewrite would drop"
            ),
        })
    }
}

/// Each node that is, or reaches through edges its reader knows, a record
/// with members its reader does not know; none where no record has any.
pub fn reaching_unknown(
    spec: &crate::spec::Spec,
    records: &crate::graph::records::Records,
) -> Option<Vec<bool>> {
    let size = records.size;
    let labeled = |at: i32| {
        records.strings_of(at).len() > spec.kinds[records.kind_of(at) as usize].strings.len()
    };
    let mut reaching = vec![false; size];
    let mut pending: Vec<i32> = (0..size as i32).filter(|&at| labeled(at)).collect();
    if pending.is_empty() {
        return None;
    }
    let mut start = vec![0u32; size + 1];
    for at in 0..size as i32 {
        for slot in 0..crate::graph::nodes::slots_of(spec, records, at).len() {
            for &to in records.list(at, slot) {
                if let Ok(to) = usize::try_from(to) {
                    start[to + 1] += 1;
                }
            }
        }
    }
    for at in 0..size {
        start[at + 1] += start[at];
    }
    let mut fill = start.clone();
    let mut from = vec![0i32; start[size] as usize];
    for at in 0..size as i32 {
        for slot in 0..crate::graph::nodes::slots_of(spec, records, at).len() {
            for &to in records.list(at, slot) {
                if let Ok(to) = usize::try_from(to) {
                    from[fill[to] as usize] = at;
                    fill[to] += 1;
                }
            }
        }
    }
    for &at in &pending {
        reaching[at as usize] = true;
    }
    while let Some(at) = pending.pop() {
        let at = at as usize;
        for &by in &from[start[at] as usize..start[at + 1] as usize] {
            if !reaching[by as usize] {
                reaching[by as usize] = true;
                pending.push(by);
            }
        }
    }
    Some(reaching)
}
