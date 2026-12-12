use foldhash::HashMap as TextMap;
use rustc_hash::FxHashMap as HashMap;
use std::sync::Arc;

use serde_json::Value;

use crate::query::ends::Ends;
use crate::query::subjects::{SetBuilder, Space, SubjectSet};
use crate::util::bytes::HeapBytes;
use crate::util::js::canonical_json;
use crate::work::{Cache, Done, Work, error};

/// One overlay's values as the host holds them: each subject path with the
/// canonical text of its value, in the host's order.
pub struct OverlayValues {
    pub starts: Vec<u32>,
    pub paths: Vec<i32>,
    pub texts: Vec<String>,
}

impl OverlayValues {
    pub fn each(&self) -> impl Iterator<Item = (&[i32], &str)> {
        self.texts
            .iter()
            .enumerate()
            .map(|(at, text)| (self.path(at), text.as_str()))
    }

    pub fn path(&self, at: usize) -> &[i32] {
        &self.paths[self.starts[at] as usize..self.starts[at + 1] as usize]
    }
}

/// The overlays the host last sent, under the revision they were read at.
#[derive(Default, Clone)]
pub struct Overlays {
    pub present: bool,
    pub revision: f64,
    pub kinds: HashMap<String, String>,
    pub values: HashMap<String, Arc<OverlayValues>>,
}

impl Overlays {
    pub fn kind_of(&self, name: &str) -> Option<&str> {
        self.kinds.get(name).map(String::as_str)
    }
}

pub enum Predicate {
    Eq(Value),
    Exists,
}

const EXISTS: &str = "\u{0}exists";

struct ValueIndex {
    revision: f64,
    kind: String,
    texts: TextMap<String, usize>,
    by_text: Vec<Vec<(i32, u32, i32)>>,
    sets: Cache<String, SubjectSet>,
}

pub fn cell_of_path(space: &Space, kind: &str, path: &[i32]) -> Done<(i32, i32, Vec<i32>)> {
    let shape = space.shape(kind)?;
    let a = path.get(shape.at).copied().unwrap_or(-1);
    let b = if shape.paired {
        path.get(shape.at + 1).copied().unwrap_or(-1)
    } else {
        -1
    };
    Ok((a, b, path[..shape.at.min(path.len())].to_vec()))
}

/// `GraphOverlayIndex`: inverted per overlay on first use, and again once the
/// overlays change.
#[derive(Default)]
pub struct OverlayIndex {
    indexes: Cache<String, ValueIndex>,
}

impl OverlayIndex {
    pub fn drop_run(&mut self, work: &Work) {
        self.indexes.drop_run_nested(work, |index| {
            index.sets.drop_run(work);
            !index.sets.is_empty()
        });
    }

    #[cfg(test)]
    pub fn indexed(&self, name: &str) -> Option<usize> {
        self.indexes
            .get(name)
            .map(|index| index.sets.keys().count())
    }

    fn index(
        &mut self,
        space: &mut Space,
        overlays: &Overlays,
        name: &str,
        work: &mut Work,
    ) -> Done<&mut ValueIndex> {
        let revision = overlays.revision;
        if self
            .indexes
            .get(name)
            .is_some_and(|known| known.revision == revision)
        {
            return Ok(self.indexes.entered(work, name)?.expect("indexed"));
        }
        self.indexes.remove(name);
        let Some(kind) = overlays.kind_of(name) else {
            return error(format!("No overlay {name} names subjects"));
        };
        let mut built = ValueIndex {
            revision,
            kind: kind.to_string(),
            texts: TextMap::default(),
            by_text: Vec::new(),
            sets: Cache::default(),
        };
        let mut record = |text: &str, subject: (i32, u32, i32)| {
            let at = match built.texts.get(text) {
                Some(&at) => at,
                None => {
                    built.texts.insert(text.to_string(), built.by_text.len());
                    built.by_text.push(Vec::new());
                    built.by_text.len() - 1
                }
            };
            built.by_text[at].push(subject);
        };
        if let Some(values) = overlays.values.get(name) {
            for (path, text) in values.each() {
                work.steps(path.len())?;
                let (a, b, prefix) = cell_of_path(space, kind, path)?;
                if let Some(p) = space.prefix_index(kind, a, &prefix, work)? {
                    record(text, (a, p, b));
                    record(EXISTS, (a, p, b));
                }
            }
        }
        let bytes = built.heap_bytes();
        self.indexes.keep(work, name.to_string(), built, bytes)?;
        Ok(self.indexes.entered(work, name)?.expect("indexed"))
    }

    /// The subjects of the overlay's own kind its predicate holds for.
    pub fn matching(
        &mut self,
        space: &mut Space,
        overlays: &Overlays,
        name: &str,
        predicate: &Predicate,
        work: &mut Work,
    ) -> Done<SubjectSet> {
        let index = self.index(space, overlays, name, work)?;
        let text = match predicate {
            Predicate::Exists => EXISTS.to_string(),
            Predicate::Eq(value) => canonical_json(value),
        };
        if let Some(known) = index.sets.get(&text) {
            return Ok(known.clone());
        }
        let mut out = SetBuilder::new(space, &index.kind, work)?;
        let paired = space.is_paired(&index.kind)?;
        if let Some(&at) = index.texts.get(&text) {
            work.steps(index.by_text[at].len())?;
            for &(a, p, b) in &index.by_text[at] {
                if paired {
                    out.end(a, p, b)?;
                } else {
                    out.row(a, p, Ends::Every)?;
                }
            }
        }
        let set = out.done(space, work)?;
        index.sets.keep(work, text, set.clone(), 0)?;
        Ok(set)
    }
}

// Sets count their own bytes, so the index counts only their slots and keys.
impl HeapBytes for ValueIndex {
    fn heap_bytes(&self) -> usize {
        self.kind.heap_bytes()
            + self.texts.heap_bytes()
            + self.by_text.heap_bytes()
            + self.sets.slot_bytes()
            + self.sets.keys().map(String::heap_bytes).sum::<usize>()
    }
}
