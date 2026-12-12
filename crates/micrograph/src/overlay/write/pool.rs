use std::fmt::Write;

use crate::overlay::chunks::{
    CHUNK_MAX, Digest32, INLINE_BYTES, cuts, hex, in_place_sized, leaf_cuts, leaf_ends, sha256,
    symbol_bytes,
};
use crate::overlay::json::{Id, Pool, json_string};
use crate::util::js::compare_code_units;
use crate::util::seeded::HashMap;

/// An element of a list as written: a value, a number such as a position or
/// an item's, or the index of a chunk root.
#[derive(Clone, Copy)]
pub enum Element {
    Value(Id),
    Number(u64),
    Root(usize),
}

/// A list or column as a record writes it: in place, or as its chunk root.
pub enum Placed<T> {
    InPlace(T),
    Root(usize),
}

enum ChunkValue {
    List(Vec<Element>),
    Symbols(String),
}

struct Chunk {
    spot: String,
    value: ChunkValue,
    level: usize,
    digest: Digest32,
}

/// A chunk written, at its index in the chunk block.
pub struct WrittenChunk {
    pub name: String,
    pub declaration: Option<usize>,
    /// Its value's canonical JSON, each root as its index.
    pub value: String,
}

// An element as its leaf's digest counts it (§8 Chunks): a root's is its digest's.
struct Measured {
    text: String,
    digest: Option<Digest32>,
}

/// The chunks a writer adds, each once (§8 Chunks).
#[derive(Default)]
pub struct ChunkPool {
    chunks: Vec<Chunk>,
    by_digest: HashMap<(String, Digest32), usize>,
    positions: Vec<usize>,
}

impl ChunkPool {
    fn add(&mut self, spot: String, value: ChunkValue, text: &str) -> usize {
        let digest = sha256(text);
        let key = (spot, digest);
        if let Some(&at) = self.by_digest.get(&key) {
            return at;
        }
        let level = match &value {
            ChunkValue::List(elements) => elements
                .iter()
                .filter_map(|element| match element {
                    Element::Root(at) => Some(self.chunks[*at].level + 1),
                    Element::Value(_) | Element::Number(_) => None,
                })
                .max()
                .unwrap_or(0),
            ChunkValue::Symbols(_) => 0,
        };
        let at = self.chunks.len();
        self.chunks.push(Chunk {
            spot: key.0.clone(),
            value,
            level,
            digest,
        });
        self.by_digest.insert(key, at);
        at
    }

    fn measured(&self, pool: &Pool, element: Element) -> Measured {
        match element {
            Element::Value(id) => Measured {
                text: pool.canonical(id),
                digest: None,
            },
            Element::Number(number) => Measured {
                text: number.to_string(),
                digest: None,
            },
            Element::Root(at) => {
                let digest = self.chunks[at].digest;
                Measured {
                    text: json_string(&hex(&digest)),
                    digest: Some(digest),
                }
            }
        }
    }

    /// `elements` in place, or in chunks named for `spot` where Chunks says.
    pub fn list(
        &mut self,
        pool: &Pool,
        spot: &str,
        elements: Vec<Element>,
    ) -> Placed<Vec<Element>> {
        let mut measured = Vec::with_capacity(elements.len());
        let in_place = in_place_sized(elements.len() as f64, || {
            let mut total = 0;
            for &element in &elements {
                let each = self.measured(pool, element);
                total += each.text.len();
                measured.push(each);
                if total > INLINE_BYTES {
                    break;
                }
            }
            total
        });
        if in_place {
            return Placed::InPlace(elements);
        }
        for &element in &elements[measured.len()..] {
            measured.push(self.measured(pool, element));
        }
        let leaf = format!("{spot}/chunk");
        let mut leaves = Vec::new();
        let (mut start, mut total) = (0, 0);
        for (at, each) in measured.iter().enumerate() {
            total += each.text.len();
            let last = at + 1 == elements.len();
            if last
                || leaf_ends(
                    leaf_cuts(each.digest.as_ref(), &each.text, each.text.len()),
                    total,
                )
            {
                let texts: Vec<&str> = measured[start..=at]
                    .iter()
                    .map(|each| each.text.as_str())
                    .collect();
                let text = format!("[{}]", texts.join(","));
                let value = ChunkValue::List(elements[start..=at].to_vec());
                leaves.push(self.add(leaf.clone(), value, &text));
                start = at + 1;
                total = 0;
            }
        }
        Placed::Root(self.index_tree(spot, leaves))
    }

    /// A column of symbols `width` wide, in place or in chunks of its symbols.
    pub fn column(&mut self, spot: &str, column: String, width: usize) -> Placed<String> {
        let count = column.len() / width;
        if in_place_sized(count as f64, || count * symbol_bytes(width)) {
            return Placed::InPlace(column);
        }
        let leaf = format!("{spot}/chunk");
        let mut leaves = Vec::new();
        let (mut start, mut total) = (0, 0);
        for at in 0..count {
            let symbol = &column[at * width..(at + 1) * width];
            let text = json_string(symbol);
            total += text.len();
            if at + 1 == count || leaf_ends(leaf_cuts(None, &text, text.len()), total) {
                let symbols = column[start * width..(at + 1) * width].to_string();
                let text = json_string(&symbols);
                leaves.push(self.add(leaf.clone(), ChunkValue::Symbols(symbols), &text));
                start = at + 1;
                total = 0;
            }
        }
        Placed::Root(self.index_tree(spot, leaves))
    }

    fn index_tree(&mut self, spot: &str, bottom: Vec<usize>) -> usize {
        let name = format!("{spot}/chunks");
        let mut level = bottom;
        while level.len() > 1 {
            let mut above = Vec::new();
            let mut chunk: Vec<usize> = Vec::new();
            for (at, &root) in level.iter().enumerate() {
                chunk.push(root);
                let digest = self.chunks[root].digest;
                if chunk.len() == CHUNK_MAX || at + 1 == level.len() || cuts(&digest) {
                    let texts: Vec<String> = chunk
                        .iter()
                        .map(|&each| json_string(&hex(&self.chunks[each].digest)))
                        .collect();
                    let text = format!("[{}]", texts.join(","));
                    let value = ChunkValue::List(chunk.drain(..).map(Element::Root).collect());
                    above.push(self.add(name.clone(), value, &text));
                }
            }
            level = above;
        }
        level[0]
    }

    pub fn position(&self, root: usize) -> usize {
        self.positions[root]
    }

    /// A list's canonical JSON as written, each root as its index.
    pub fn list_text(&self, pool: &Pool, elements: &[Element]) -> String {
        let mut out = String::from("[");
        for (at, element) in elements.iter().enumerate() {
            if at > 0 {
                out.push(',');
            }
            match element {
                Element::Value(id) => pool.write(*id, &mut out),
                Element::Number(number) => {
                    write!(out, "{number}").expect("a String takes any text");
                }
                Element::Root(root) => {
                    write!(out, "{}", self.position(*root)).expect("a String takes any text");
                }
            }
        }
        out.push(']');
        out
    }

    /// Gives each chunk its index in the chunk block: by level, then
    /// declaration, none first, then name, then canonical JSON as written (§6).
    /// `written_as` gives a chunk's name and declaration from its spot.
    pub fn place(
        &mut self,
        pool: &Pool,
        written_as: &dyn Fn(&str) -> (String, Option<usize>),
    ) -> Vec<WrittenChunk> {
        let mut by_level: Vec<Vec<usize>> = Vec::new();
        for (at, chunk) in self.chunks.iter().enumerate() {
            if by_level.len() <= chunk.level {
                by_level.resize_with(chunk.level + 1, Vec::new);
            }
            by_level[chunk.level].push(at);
        }
        self.positions = vec![usize::MAX; self.chunks.len()];
        let mut placed = Vec::with_capacity(self.chunks.len());
        for level in by_level {
            let mut written: Vec<(usize, WrittenChunk)> = level
                .into_iter()
                .map(|at| {
                    let chunk = &self.chunks[at];
                    let (name, declaration) = written_as(&chunk.spot);
                    let value = match &chunk.value {
                        ChunkValue::List(elements) => self.list_text(pool, elements),
                        ChunkValue::Symbols(symbols) => json_string(symbols),
                    };
                    (
                        at,
                        WrittenChunk {
                            name,
                            declaration,
                            value,
                        },
                    )
                })
                .collect();
            written.sort_by(|(_, x), (_, y)| {
                x.declaration
                    .cmp(&y.declaration)
                    .then_with(|| compare_code_units(&x.name, &y.name))
                    .then_with(|| compare_code_units(&x.value, &y.value))
            });
            for (at, chunk) in written {
                self.positions[at] = placed.len();
                placed.push(chunk);
            }
        }
        placed
    }
}
