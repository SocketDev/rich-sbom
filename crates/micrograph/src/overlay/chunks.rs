use std::rc::Rc;

use crate::util::seeded::HashMap;
use sha2::{Digest, Sha256};

use crate::overlay::error::{Budget, Read, Refusal, refused};
use crate::overlay::forms::is_position;
use crate::overlay::json::{Id, Pool, View, json_string};
use crate::overlay::records::ChunkRecord;
use crate::overlay::types::{Type, ValueType};
use crate::util::js::number;
use crate::util::xxh32::xxh32;
use crate::work::Fail;

// §8 Chunks.
pub const CHUNK_INLINE: usize = 8;
pub const CHUNK_MAX: usize = 64;
const CHUNK_AVERAGE: u64 = 4;
pub const BOUNDARY: u64 = (1 << 32) * CHUNK_AVERAGE / CHUNK_MAX as u64;
pub const INLINE_BYTES: usize = 1024;
pub const LEAF_BYTES: usize = 16384;

pub const ITEM_FLOOR: f64 = 10_000_000.0;
/// Past the floor, a document resolving more items per JSON value it holds
/// than this is refused, as a chunk tree's exponential reach is.
pub const ITEMS_PER_VALUE: f64 = 256.0;
/// The deepest an overlay value nests as read (§8 O3).
pub const MAX_VALUE_DEPTH: u32 = 48;

pub fn symbol_bytes(width: usize) -> usize {
    width + 2
}

pub fn in_place_sized(count: f64, bytes: impl FnOnce() -> usize) -> bool {
    count <= CHUNK_INLINE as f64 || bytes() <= INLINE_BYTES
}

pub type Digest32 = [u8; 32];

pub fn sha256(text: &str) -> Digest32 {
    Sha256::digest(text.as_bytes()).into()
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 15)]));
    }
    out
}

fn first_bits(digest: &Digest32) -> u64 {
    u64::from(u32::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3],
    ]))
}

pub fn cuts(digest: &Digest32) -> bool {
    first_bits(digest) < BOUNDARY
}

/// An element of `size` bytes ends a leaf with odds size / 4096.
pub fn leaf_cuts(digest: Option<&Digest32>, text: &str, size: usize) -> bool {
    let cut = match digest {
        Some(digest) => first_bits(digest),
        None => u64::from(xxh32(text.as_bytes())),
    };
    cut < (size as u64) << 20
}

pub fn leaf_ends(cuts: bool, total: usize) -> bool {
    cuts || total >= LEAF_BYTES
}

/// A chunk record's digest (§8 Digest).
pub struct ChunkRef {
    pub digest: Digest32,
}

/// An element as written: a chunk where it is a chunk's root, and a list
/// holding one where its elements are.
#[derive(Clone)]
pub enum Written {
    Plain(Id),
    Ref(Rc<ChunkRef>),
    List(Vec<Written>),
}

/// A value as read and as written.
#[derive(Clone)]
pub struct Decoded {
    pub plain: Id,
    pub written: Written,
}

impl Decoded {
    fn plain(value: Id) -> Decoded {
        Decoded {
            plain: value,
            written: Written::Plain(value),
        }
    }
}

/// Items as read (§8), and how deep they nest.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Counted {
    pub items: u64,
    pub depth: u32,
}

pub const NOTHING: Counted = Counted { items: 0, depth: 0 };
pub const SCALAR: Counted = Counted { items: 1, depth: 0 };

pub fn beside(one: Counted, other: Counted) -> Counted {
    Counted {
        items: one.items.saturating_add(other.items),
        depth: one.depth.max(other.depth),
    }
}

pub fn holding(counted: Counted) -> Counted {
    Counted {
        items: counted.items.saturating_add(1),
        depth: counted.depth + 1,
    }
}

pub fn json_counted(pool: &Pool, value: Id) -> Counted {
    Counted {
        items: pool.counted(value),
        depth: pool.depth(value) as u32,
    }
}

/// How a leaf's elements count as read.
#[derive(Clone)]
enum Leaf {
    Scalar,
    Values { owner: Rc<str>, type_: Type },
    Symbols { width: usize },
}

// A leaf gives its items up to the tree read and decodes them again for a
// later one, so read trees do not stay decoded.
enum Items {
    Leaf(Option<Vec<Decoded>>),
    Index(Vec<usize>),
}

struct Chunk {
    reference: Rc<ChunkRef>,
    items: Items,
    count: usize,
    bytes: usize,
    height: usize,
    full: bool,
    right: bool,
}

#[derive(Default)]
struct ChunkCache {
    chunks: HashMap<usize, Chunk>,
    counted: HashMap<usize, Counted>,
}

struct Uncounted {
    position: usize,
    spot: Rc<str>,
    leaf: Leaf,
}

#[derive(Clone, Copy, PartialEq)]
enum CacheOf {
    Lists,
    Column(usize),
}

pub fn chunk_spot(owner: &str, member: &str) -> String {
    format!("{owner}/{}", pointer_token(member))
}

/// A member name escaped as in JSON Pointer (RFC 6901, section 3).
pub fn pointer_token(name: &str) -> String {
    name.replace('~', "~0").replace('/', "~1")
}

/// Reads the lists of scoped records out of their chunks, checking each
/// reference (O4) and that each list is chunked as §8 says; counts items as
/// read before building them, past `item_budget` refusing.
pub struct RecordReader<'a> {
    pool: &'a mut Pool,
    records: &'a HashMap<usize, ChunkRecord>,
    item_budget: f64,
    used: f64,
    lists: ChunkCache,
    columns: HashMap<usize, ChunkCache>,
    // Records next to each other often share a tree.
    last: Option<(CacheOf, usize, Rc<Vec<Decoded>>)>,
}

// Decodes a leaf chunk's elements, given its value and its position.
type Leaves<'f, 'a> =
    dyn FnMut(&mut RecordReader<'a>, Option<Id>, usize) -> Read<Vec<Decoded>> + 'f;

/// Before every chunk: a scoped record, as chunks precede it (W11).
pub const BEFORE_ALL: u64 = u64::MAX;

impl<'a> RecordReader<'a> {
    pub fn new(
        pool: &'a mut Pool,
        records: &'a HashMap<usize, ChunkRecord>,
        item_budget: f64,
    ) -> Self {
        RecordReader {
            pool,
            records,
            item_budget,
            used: 0.0,
            lists: ChunkCache::default(),
            columns: HashMap::default(),
            last: None,
        }
    }

    pub fn pool(&mut self) -> &mut Pool {
        self.pool
    }

    pub fn pool_ref(&self) -> &Pool {
        self.pool
    }

    fn cache(&mut self, of: CacheOf) -> &mut ChunkCache {
        match of {
            CacheOf::Lists => &mut self.lists,
            CacheOf::Column(width) => self.columns.entry(width).or_default(),
        }
    }

    fn name_at(&self, position: u64) -> Option<&str> {
        usize::try_from(position)
            .ok()
            .and_then(|at| self.records.get(&at))
            .map(|record| record.name.as_str())
    }

    fn value_at(&self, position: usize) -> Option<Id> {
        self.records.get(&position).and_then(|record| record.value)
    }

    fn text_of(&self, written: &Written) -> String {
        match written {
            Written::Plain(id) => self.pool.canonical(*id),
            Written::Ref(reference) => json_string(&hex(&reference.digest)),
            Written::List(elements) => {
                let texts: Vec<String> = elements.iter().map(|each| self.text_of(each)).collect();
                format!("[{}]", texts.join(","))
            }
        }
    }

    /// A record member's list of numbers, as written.
    pub fn list(&mut self, spot: &str, written: Id, before: u64) -> Read<Vec<Id>> {
        let spot: Rc<str> = spot.into();
        self.charge(&spot, |reader, uncounted| {
            reader.list_items(&spot, written, before, uncounted, &Leaf::Scalar)
        })?;
        Ok(self
            .listed(&spot, written, before, &mut |_, element, _| {
                Ok(Decoded::plain(element))
            })?
            .0
            .iter()
            .map(|each| each.plain)
            .collect())
    }

    /// A record member's list of `owner`'s values as written, each of `type_` (§8 Items).
    pub fn values(
        &mut self,
        spot: &str,
        written: Id,
        before: u64,
        owner: &str,
        type_: &Type,
    ) -> Read<Vec<Id>> {
        let spot: Rc<str> = spot.into();
        let owner: Rc<str> = owner.into();
        let leaf = Leaf::Values {
            owner: owner.clone(),
            type_: type_.clone(),
        };
        self.charge(&owner, |reader, uncounted| {
            reader.list_items(&spot, written, before, uncounted, &leaf)
        })?;
        Ok(self
            .listed(&spot, written, before, &mut |reader, element, from| {
                reader.decode(&owner, element, type_, from)
            })?
            .0
            .iter()
            .map(|each| each.plain)
            .collect())
    }

    /// Charges what values read from item spaces hold beyond their item numbers.
    pub fn charge_items(&mut self, owner: &str, counted: Counted) -> Read<()> {
        if counted.depth > MAX_VALUE_DEPTH {
            return deeper(owner);
        }
        self.used += counted.items as f64;
        if self.used > self.item_budget {
            return Err(Refusal::Budget {
                budget: Budget::Item,
                limit: self.item_budget,
            });
        }
        Ok(())
    }

    fn charge(
        &mut self,
        owner: &str,
        mut count: impl FnMut(&mut Self, &mut Vec<Uncounted>) -> Counted,
    ) -> Read<()> {
        loop {
            let mut uncounted = Vec::new();
            let counted = count(self, &mut uncounted);
            if uncounted.is_empty() {
                return self.charge_items(owner, counted);
            }
            self.count_all(uncounted);
        }
    }

    // Each record names only earlier ones, so this ends, however deep the trees.
    fn count_all(&mut self, mut pending: Vec<Uncounted>) {
        while let Some(next) = pending.last() {
            let of = self.cache_of(&next.leaf);
            if self.cache(of).counted.contains_key(&next.position) {
                pending.pop();
                continue;
            }
            let (position, spot, leaf) = (next.position, next.spot.clone(), next.leaf.clone());
            let mut uncounted = Vec::new();
            let value = self.value_at(position);
            let items = self.chunk_items(&spot, value, position, &leaf, &mut uncounted);
            if uncounted.is_empty() {
                self.cache(of).counted.insert(position, items);
                pending.pop();
            } else {
                pending.extend(uncounted);
            }
        }
    }

    fn cache_of(&self, leaf: &Leaf) -> CacheOf {
        match leaf {
            Leaf::Symbols { width } => CacheOf::Column(*width),
            _ => CacheOf::Lists,
        }
    }

    fn leaf_items(
        &mut self,
        leaf: &Leaf,
        value: Option<Id>,
        position: u64,
        uncounted: &mut Vec<Uncounted>,
    ) -> Counted {
        let Some(value) = value else {
            return NOTHING;
        };
        match leaf {
            Leaf::Symbols { width } => Counted {
                items: self
                    .pool
                    .as_text(value)
                    .map_or(0, |text| (text.encode_utf16().count() / width) as u64),
                depth: 0,
            },
            Leaf::Scalar | Leaf::Values { .. } => {
                let Some(elements) = self.pool.as_array(value).map(<[Id]>::to_vec) else {
                    return NOTHING;
                };
                let mut count = NOTHING;
                for element in elements {
                    let each = match leaf {
                        Leaf::Values { owner, type_ } => beside(
                            SCALAR,
                            self.items(owner, element, type_, position, uncounted),
                        ),
                        _ => SCALAR,
                    };
                    count = beside(count, each);
                }
                count
            }
        }
    }

    // Items of a value as written: a list of item numbers, or a scalar.
    fn items(
        &mut self,
        owner: &str,
        written: Id,
        type_: &Type,
        before: u64,
        uncounted: &mut Vec<Uncounted>,
    ) -> Counted {
        match &**type_.resolved() {
            ValueType::List(_) => holding(self.list_items(
                &chunk_spot(owner, "value"),
                written,
                before,
                uncounted,
                &Leaf::Scalar,
            )),
            ValueType::Json => json_counted(self.pool, written),
            _ => SCALAR,
        }
    }

    fn list_items(
        &mut self,
        spot: &str,
        written: Id,
        before: u64,
        uncounted: &mut Vec<Uncounted>,
        leaf: &Leaf,
    ) -> Counted {
        match self.pool.as_position(written) {
            Some(position) => self.root_items(spot, position, before, leaf, uncounted),
            None => self.leaf_items(leaf, Some(written), before, uncounted),
        }
    }

    fn root_items(
        &mut self,
        spot: &str,
        position: u64,
        before: u64,
        leaf: &Leaf,
        uncounted: &mut Vec<Uncounted>,
    ) -> Counted {
        let name = if position < before {
            self.name_at(position)
        } else {
            None
        };
        if !is_chunk_of(spot, name) {
            return NOTHING;
        }
        let at = position as usize;
        let of = self.cache_of(leaf);
        match self.cache(of).counted.get(&at) {
            Some(&count) => count,
            None => {
                uncounted.push(Uncounted {
                    position: at,
                    spot: spot.into(),
                    leaf: leaf.clone(),
                });
                NOTHING
            }
        }
    }

    fn chunk_items(
        &mut self,
        spot: &str,
        value: Option<Id>,
        position: usize,
        leaf: &Leaf,
        uncounted: &mut Vec<Uncounted>,
    ) -> Counted {
        if self.name_at(position as u64) == Some(&format!("{spot}/chunk")) {
            return self.leaf_items(leaf, value, position as u64, uncounted);
        }
        let Some(children) = value.and_then(|value| self.pool.as_array(value).map(<[Id]>::to_vec))
        else {
            return NOTHING;
        };
        let mut count = NOTHING;
        for child in children {
            if let Some(child) = self.pool.as_position(child) {
                count = beside(
                    count,
                    self.root_items(spot, child, position as u64, leaf, uncounted),
                );
            }
        }
        count
    }

    // A list's items, and the list as written: in place, or its root.
    fn listed(
        &mut self,
        spot: &str,
        written: Id,
        before: u64,
        item: &mut dyn FnMut(&mut Self, Id, u64) -> Read<Decoded>,
    ) -> Read<(Rc<Vec<Decoded>>, Written)> {
        if let Some(elements) = self.pool.as_array(written).map(<[Id]>::to_vec) {
            // Each element's text has a byte at least.
            if elements.len() > INLINE_BYTES {
                return refused(
                    "O4",
                    spot,
                    format!("has {} elements in place", elements.len()),
                );
            }
            let mut items = Vec::with_capacity(elements.len());
            for &element in &elements {
                items.push(item(self, element, before)?);
            }
            let mut sized: Option<usize> = None;
            let mut bytes = || {
                *sized.get_or_insert_with(|| {
                    items
                        .iter()
                        .map(|each| self.text_of(&each.written).len())
                        .sum()
                })
            };
            if !in_place_sized(elements.len() as f64, &mut bytes) {
                let bytes = bytes();
                return refused(
                    "O4",
                    spot,
                    format!("has {} elements of {bytes} bytes in place", elements.len()),
                );
            }
            let kept = items.iter().zip(&elements).all(
                |(each, &element)| matches!(each.written, Written::Plain(id) if id == element),
            );
            let written = if kept {
                Written::Plain(written)
            } else {
                Written::List(items.iter().map(|each| each.written.clone()).collect())
            };
            return Ok((Rc::new(items), written));
        }
        let mut leaf =
            |reader: &mut Self, value: Option<Id>, position: usize| -> Read<Vec<Decoded>> {
                let Some(elements) =
                    value.and_then(|value| reader.pool.as_array(value).map(<[Id]>::to_vec))
                else {
                    return refused(
                        "O4",
                        spot,
                        format!("has a chunk at {position} that holds no list"),
                    );
                };
                elements
                    .into_iter()
                    .map(|element| item(reader, element, position as u64))
                    .collect()
            };
        let (items, reference) = self.chunked(spot, written, before, &mut leaf, CacheOf::Lists)?;
        Ok((items, Written::Ref(reference)))
    }

    /// A column member, its symbols of `width` UTF-16 code units.
    pub fn column(&mut self, spot: &str, written: Id, before: u64, width: usize) -> Read<String> {
        let leaf = Leaf::Symbols { width };
        self.charge(spot, |reader, uncounted| {
            reader.list_items(spot, written, before, uncounted, &leaf)
        })?;
        if let Some(text) = self.pool.as_text(written) {
            let count = text.encode_utf16().count() as f64 / width as f64;
            if !in_place_sized(count, || (count * symbol_bytes(width) as f64) as usize) {
                return refused(
                    "O4",
                    spot,
                    format!("has {} symbols in place", crate::util::js::number(count)),
                );
            }
            return Ok(text.to_string());
        }
        let mut leaf = |reader: &mut Self,
                        value: Option<Id>,
                        position: usize|
         -> Read<Vec<Decoded>> {
            let text = value
                .and_then(|value| reader.pool.as_text(value))
                .map(str::to_string);
            match text {
                Some(text) if text.encode_utf16().count() % width == 0 => symbols_of(&text, width)
                    .into_iter()
                    .map(|symbol| Ok(Decoded::plain(reader.pool.text(&symbol)?)))
                    .collect(),
                _ => refused(
                    "O4",
                    spot,
                    format!("has a chunk at {position} that holds no symbols"),
                ),
            }
        };
        let (items, _) = self.chunked(spot, written, before, &mut leaf, CacheOf::Column(width))?;
        let mut joined = String::new();
        for each in items.iter() {
            joined.push_str(self.pool.as_text(each.plain).unwrap_or(""));
        }
        Ok(joined)
    }

    // The items of a chunk tree, which must be the one §8 gives them.
    fn chunked(
        &mut self,
        spot: &str,
        root: Id,
        before: u64,
        leaf: &mut Leaves<'_, 'a>,
        of: CacheOf,
    ) -> Read<(Rc<Vec<Decoded>>, Rc<ChunkRef>)> {
        let at = self.chunk(spot, root, before, leaf, of)?;
        let chunk = &self.cache(of).chunks[&at];
        let (reference, count, bytes, height, right) = (
            chunk.reference.clone(),
            chunk.count,
            chunk.bytes,
            chunk.height,
            chunk.right,
        );
        let children = self
            .value_at(at)
            .and_then(|value| self.pool.as_array(value))
            .map_or(0, <[Id]>::len);
        if !right || in_place_sized(count as f64, || bytes) || (height > 0 && children < 2) {
            return refused("O4", spot, "is not chunked as §8 says");
        }
        if let Some((last_of, last_at, items)) = &self.last
            && *last_of == of
            && *last_at == at
        {
            return Ok((items.clone(), reference));
        }
        let items = self.tree_items(at, leaf, of)?;
        self.last = Some((of, at, items.clone()));
        Ok((items, reference))
    }

    fn tree_items(
        &mut self,
        at: usize,
        leaf: &mut Leaves<'_, 'a>,
        of: CacheOf,
    ) -> Read<Rc<Vec<Decoded>>> {
        let mut found = Vec::new();
        let mut pending = vec![at];
        while let Some(at) = pending.pop() {
            let held = match &mut self
                .cache(of)
                .chunks
                .get_mut(&at)
                .map(|chunk| &mut chunk.items)
            {
                Some(Items::Index(children)) => {
                    pending.extend(children.iter().rev());
                    continue;
                }
                Some(Items::Leaf(items)) => items.take(),
                None => return Err(Fail::Error(format!("No chunk read at {at}")).into()),
            };
            let items = match held {
                Some(items) => items,
                None => leaf(self, self.value_at(at), at)?,
            };
            if found.is_empty() {
                found = items;
            } else {
                found.extend(items);
            }
        }
        Ok(Rc::new(found))
    }

    fn known(&mut self, spot: &str, position: Id, of: CacheOf) -> Option<usize> {
        let at = self.pool.as_position(position)?;
        if !is_chunk_of(spot, self.name_at(at)) {
            return None;
        }
        let at = at as usize;
        self.cache(of).chunks.contains_key(&at).then_some(at)
    }

    // Children first, without recursion: a tree's depth is the document's to
    // choose until its root is checked.
    fn chunk(
        &mut self,
        spot: &str,
        root: Id,
        before: u64,
        leaf: &mut Leaves<'_, 'a>,
        of: CacheOf,
    ) -> Read<usize> {
        let symbols = matches!(of, CacheOf::Column(_));
        let leaf_name = format!("{spot}/chunk");
        let index_name = format!("{spot}/chunks");
        let mut pending = vec![(root, before)];
        while let Some(&(position_id, next_before)) = pending.last() {
            let position = self.pool.as_position(position_id);
            let record = position.filter(|&at| at < next_before).and_then(|at| {
                self.records
                    .get(&(at as usize))
                    .map(|record| (at as usize, record))
            });
            let Some((at, record)) = record else {
                return refused(
                    "O4",
                    spot,
                    format!("names {}, no earlier chunk", shown(self.pool, position_id)),
                );
            };
            if self.known(spot, position_id, of).is_some() {
                pending.pop();
                continue;
            }
            let (name, value) = (record.name.clone(), record.value);
            if name == leaf_name {
                let items = leaf(self, value, at)?;
                let mut texts = Vec::with_capacity(items.len());
                let mut bytes = 0;
                let mut inner = !items.is_empty();
                let mut ends = false;
                let last = items.len().saturating_sub(1);
                for (index, each) in items.iter().enumerate() {
                    let text = self.text_of(&each.written);
                    let size = text.len();
                    bytes += size;
                    let digest = match &each.written {
                        Written::Ref(reference) => Some(reference.digest),
                        _ => None,
                    };
                    ends = leaf_ends(leaf_cuts(digest.as_ref(), &text, size), bytes);
                    inner &= !ends || index == last;
                    texts.push(text);
                }
                let text = if symbols {
                    let mut joined = String::new();
                    for each in &items {
                        joined.push_str(self.pool.as_text(each.plain).unwrap_or(""));
                    }
                    json_string(&joined)
                } else {
                    format!("[{}]", texts.join(","))
                };
                let reference = Rc::new(ChunkRef {
                    digest: sha256(&text),
                });
                self.cache(of).chunks.insert(
                    at,
                    Chunk {
                        reference,
                        count: items.len(),
                        items: Items::Leaf(Some(items)),
                        bytes,
                        height: 0,
                        full: inner && ends,
                        right: inner,
                    },
                );
                pending.pop();
                continue;
            }
            let below = match value.map(|value| self.pool.view(value)) {
                Some(View::Array(below)) if name == index_name => below.to_vec(),
                _ => return refused("O4", spot, format!("names {at}, no chunk of its own")),
            };
            let mut children = Vec::with_capacity(below.len());
            let mut complete = true;
            for &child in &below {
                let known = self
                    .pool
                    .as_position(child)
                    .filter(|&child| child < at as u64)
                    .and_then(|_| self.known(spot, child, of));
                match known {
                    Some(child) => children.push(child),
                    None => {
                        complete = false;
                        pending.push((child, at as u64));
                    }
                }
            }
            if !complete {
                continue;
            }
            let cache = self.cache(of);
            let chunks: Vec<&Chunk> = children.iter().map(|child| &cache.chunks[child]).collect();
            let height = chunks.first().map_or(0, |first| first.height) + 1;
            let digests: Vec<Digest32> =
                chunks.iter().map(|chunk| chunk.reference.digest).collect();
            let last = digests.last();
            let inner = last.is_some()
                && digests.len() <= CHUNK_MAX
                && digests[..digests.len() - 1]
                    .iter()
                    .all(|digest| !cuts(digest));
            let ends = digests.len() == CHUNK_MAX || last.is_some_and(cuts);
            let level = inner && chunks.iter().all(|chunk| chunk.height == height - 1);
            let left_full = chunks[..chunks.len().saturating_sub(1)]
                .iter()
                .all(|chunk| chunk.full);
            let last_chunk = chunks.last();
            let right = level && left_full && last_chunk.is_some_and(|chunk| chunk.right);
            let full = right && ends && last_chunk.is_some_and(|chunk| chunk.full);
            let text = format!(
                "[{}]",
                digests
                    .iter()
                    .map(|digest| json_string(&hex(digest)))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let bytes = chunks.iter().map(|chunk| chunk.bytes).sum();
            let count = chunks.iter().map(|chunk| chunk.count).sum();
            cache.chunks.insert(
                at,
                Chunk {
                    reference: Rc::new(ChunkRef {
                        digest: sha256(&text),
                    }),
                    items: Items::Index(children),
                    count,
                    bytes,
                    height,
                    full,
                    right,
                },
            );
            pending.pop();
        }
        match self.known(spot, root, of) {
            Some(at) => Ok(at),
            None => refused(
                "O4",
                spot,
                format!("names {}, no earlier chunk", shown(self.pool, root)),
            ),
        }
    }

    fn decode(&mut self, owner: &str, written: Id, type_: &Type, before: u64) -> Read<Decoded> {
        let plain = Decoded::plain(written);
        if !matches!(&**type_.resolved(), ValueType::List(_)) {
            return Ok(plain);
        }
        let array = self.pool.as_array(written).map(<[Id]>::to_vec);
        if array.is_none() && self.pool.as_position(written).is_none() {
            return refused("O3", owner, "holds no list where its type has one");
        }
        let spot = chunk_spot(owner, "value");
        if let Some(elements) = &array
            && elements.len() <= INLINE_BYTES
        {
            // Elements hold no position: their texts are the list's, less brackets and commas.
            let bytes =
                || (self.pool.canonical(written).len() + 1).saturating_sub(elements.len() + 2);
            if !in_place_sized(elements.len() as f64, bytes) {
                return refused(
                    "O4",
                    &spot,
                    format!(
                        "has {} elements of {} bytes in place",
                        elements.len(),
                        bytes()
                    ),
                );
            }
            return Ok(plain);
        }
        let (items, list) = self.listed(&spot, written, before, &mut |_, element, _| {
            Ok(Decoded::plain(element))
        })?;
        if matches!(list, Written::Plain(id) if id == written) {
            return Ok(plain);
        }
        let plains: Vec<Id> = items.iter().map(|each| each.plain).collect();
        Ok(Decoded {
            plain: self.pool.array(&plains)?,
            written: list,
        })
    }
}

pub fn deeper<T>(owner: &str) -> Read<T> {
    refused(
        "O3",
        owner,
        format!("has a value nesting deeper than {MAX_VALUE_DEPTH}"),
    )
}

fn shown(pool: &Pool, value: Id) -> String {
    match pool.as_number(value) {
        Some(position) if is_position(position) => number(position),
        _ => "no position".to_string(),
    }
}

fn is_chunk_of(spot: &str, name: Option<&str>) -> bool {
    name.is_some_and(|name| {
        name.strip_prefix(spot)
            .is_some_and(|rest| rest == "/chunk" || rest == "/chunks")
    })
}

// A column's symbols, each `width` UTF-16 code units of it.
pub fn symbols_of(column: &str, width: usize) -> Vec<String> {
    if column.is_ascii() {
        return column
            .as_bytes()
            .chunks(width)
            .filter(|chunk| chunk.len() == width)
            .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
            .collect();
    }
    let units: Vec<u16> = column.encode_utf16().collect();
    units
        .chunks(width)
        .filter(|chunk| chunk.len() == width)
        .map(String::from_utf16_lossy)
        .collect()
}
