use std::fmt;
use std::hash::{BuildHasher, Hash, Hasher};

use foldhash::fast::RandomState;
use hashbrown::HashTable;
use serde::de::{DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::util::bytes::{HeapBytes, exact};
use crate::util::interner::{Interner, Symbol};
use crate::util::js::{compare_code_units, number};
use crate::work::{Done, error};

/// A JSON value's id in one pool: equal ids are equal values, as their
/// canonical JSON (§6) is; a value holding an absent one, which no type
/// accepts, is apart from every JSON value.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub struct Id(u32);

crate::util::bytes::flat!(Id);

impl Id {
    pub fn index(self) -> usize {
        self.0 as usize
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Node {
    Null,
    False,
    True,
    // -0 is kept as 0, which canonical JSON writes it as.
    Number(u64),
    Text(Symbol),
    Array(u32, u32),
    Object(u32, u32),
    // A map entry's missing value (§8 Spots, Item spaces as records): no type accepts it.
    Absent,
}

crate::util::bytes::flat!(Node);

/// A value as the pool holds it; an object's members sorted by name in code-unit order.
#[derive(Clone, Copy)]
pub enum View<'a> {
    Null,
    Bool(bool),
    Number(f64),
    Text(&'a str),
    Array(&'a [Id]),
    Object(&'a [(Symbol, Id)]),
    Absent,
}

/// How much of a pool `Pool::truncate` keeps.
#[derive(Clone, Copy)]
pub struct PoolMark {
    nodes: usize,
    elements: usize,
    members: usize,
    strings: usize,
}

/// Each distinct JSON value once, its lists and objects as ids of their
/// members, so a value many subjects hold is held once.
pub struct Pool {
    nodes: Vec<Node>,
    elements: Vec<Id>,
    members: Vec<(Symbol, Id)>,
    strings: Interner,
    // A seed per pool keeps a document from choosing colliding values.
    seed: RandomState,
    table: HashTable<Id>,
    // The table holds every node, or none until the next add or find.
    indexed: bool,
    absent: Option<Id>,
}

impl Default for Pool {
    fn default() -> Self {
        Pool {
            nodes: Vec::new(),
            elements: Vec::new(),
            members: Vec::new(),
            strings: Interner::default(),
            seed: RandomState::default(),
            table: HashTable::new(),
            indexed: true,
            absent: None,
        }
    }
}

impl HeapBytes for Pool {
    fn heap_bytes(&self) -> usize {
        self.nodes.heap_bytes()
            + self.elements.heap_bytes()
            + self.members.capacity() * size_of::<(Symbol, Id)>()
            + self.strings.heap_bytes()
            + self.table.allocation_size()
    }
}

enum Candidate<'a> {
    Scalar(Node),
    Array(&'a [Id]),
    Object(&'a [(Symbol, Id)]),
}

impl Pool {
    pub fn view(&self, id: Id) -> View<'_> {
        match self.nodes[id.index()] {
            Node::Null => View::Null,
            Node::False => View::Bool(false),
            Node::True => View::Bool(true),
            Node::Number(bits) => View::Number(f64::from_bits(bits)),
            Node::Text(symbol) => View::Text(self.strings.resolve(symbol)),
            Node::Array(start, count) => {
                View::Array(&self.elements[start as usize..(start + count) as usize])
            }
            Node::Object(start, count) => {
                View::Object(&self.members[start as usize..(start + count) as usize])
            }
            Node::Absent => View::Absent,
        }
    }

    pub fn is_absent(&self, id: Id) -> bool {
        self.absent == Some(id)
    }

    fn present<'a>(&self, members: &'a [(Symbol, Id)]) -> impl Iterator<Item = &'a (Symbol, Id)> {
        let absent = self.absent;
        members
            .iter()
            .filter(move |&&(_, member)| Some(member) != absent)
    }

    pub fn absent(&mut self) -> Done<Id> {
        let absent = self.intern(Candidate::Scalar(Node::Absent))?;
        self.absent = Some(absent);
        Ok(absent)
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    /// The value numbered `index`, if the pool holds one.
    pub fn id(&self, index: u32) -> Option<Id> {
        let id = Id(index);
        (id.index() < self.nodes.len() && !self.is_absent(id)).then_some(id)
    }

    pub fn name(&self, symbol: Symbol) -> &str {
        self.strings.resolve(symbol)
    }

    pub fn symbol(&mut self, name: &str) -> Done<Symbol> {
        self.strings.intern(name)
    }

    pub fn known_symbol(&self, name: &str) -> Option<Symbol> {
        self.strings.get(name)
    }

    fn hash_of(&self, candidate: &Candidate) -> u64 {
        Pool::hash_with(&self.seed, candidate)
    }

    fn same(&self, known: Id, candidate: &Candidate) -> bool {
        match (self.nodes[known.index()], candidate) {
            (node, Candidate::Scalar(other)) => node == *other,
            (Node::Array(start, count), Candidate::Array(elements)) => {
                self.elements[start as usize..(start + count) as usize] == **elements
            }
            (Node::Object(start, count), Candidate::Object(members)) => {
                self.members[start as usize..(start + count) as usize] == **members
            }
            _ => false,
        }
    }

    /// Drops what finds a value's id, rebuilt when a value is next added or found.
    pub fn drop_index(&mut self) {
        self.table = HashTable::new();
        self.indexed = false;
    }

    fn index(&mut self) {
        if self.indexed {
            return;
        }
        let Pool {
            table,
            nodes,
            elements,
            members,
            seed,
            ..
        } = self;
        let hash =
            |&known: &Id| Pool::hash_with(seed, &Pool::shape(nodes, elements, members, known));
        table.reserve(nodes.len(), hash);
        for at in 0..nodes.len() {
            let id = Id(at as u32);
            table.insert_unique(hash(&id), id, hash);
        }
        self.indexed = true;
    }

    fn intern(&mut self, candidate: Candidate) -> Done<Id> {
        self.index();
        let hash = self.hash_of(&candidate);
        if let Some(&known) = self.table.find(hash, |&known| self.same(known, &candidate)) {
            return Ok(known);
        }
        let Ok(id) = u32::try_from(self.nodes.len()) else {
            return error("The overlays hold more distinct values than ids");
        };
        let node = match candidate {
            Candidate::Scalar(node) => node,
            Candidate::Array(elements) => {
                let start = offset(self.elements.len())?;
                self.elements.extend_from_slice(elements);
                Node::Array(start, elements.len() as u32)
            }
            Candidate::Object(members) => {
                let start = offset(self.members.len())?;
                self.members.extend_from_slice(members);
                Node::Object(start, members.len() as u32)
            }
        };
        self.nodes.push(node);
        let id = Id(id);
        let Pool {
            table,
            nodes,
            elements,
            members,
            seed,
            ..
        } = self;
        let rehash = |&known: &Id| {
            let shape = Pool::shape(nodes, elements, members, known);
            Pool::hash_with(seed, &shape)
        };
        table.insert_unique(hash, id, rehash);
        Ok(id)
    }

    fn shape<'a>(
        nodes: &[Node],
        elements: &'a [Id],
        members: &'a [(Symbol, Id)],
        known: Id,
    ) -> Candidate<'a> {
        match nodes[known.index()] {
            Node::Array(start, count) => {
                Candidate::Array(&elements[start as usize..(start + count) as usize])
            }
            Node::Object(start, count) => {
                Candidate::Object(&members[start as usize..(start + count) as usize])
            }
            node => Candidate::Scalar(node),
        }
    }

    fn hash_with(seed: &RandomState, candidate: &Candidate) -> u64 {
        let mut hasher = seed.build_hasher();
        match candidate {
            Candidate::Scalar(node) => node.hash(&mut hasher),
            Candidate::Array(elements) => {
                0xa0u8.hash(&mut hasher);
                elements.hash(&mut hasher);
            }
            Candidate::Object(members) => {
                0x0bu8.hash(&mut hasher);
                members.hash(&mut hasher);
            }
        }
        hasher.finish()
    }

    pub fn null(&mut self) -> Done<Id> {
        self.intern(Candidate::Scalar(Node::Null))
    }

    pub fn boolean(&mut self, value: bool) -> Done<Id> {
        self.intern(Candidate::Scalar(if value {
            Node::True
        } else {
            Node::False
        }))
    }

    pub fn number(&mut self, value: f64) -> Done<Id> {
        if !value.is_finite() {
            return error("A number beyond binary64's range is not I-JSON");
        }
        let value = if value == 0.0 { 0.0 } else { value };
        self.intern(Candidate::Scalar(Node::Number(value.to_bits())))
    }

    pub fn text(&mut self, value: &str) -> Done<Id> {
        let symbol = self.strings.intern(value)?;
        self.intern(Candidate::Scalar(Node::Text(symbol)))
    }

    pub fn array(&mut self, elements: &[Id]) -> Done<Id> {
        self.intern(Candidate::Array(elements))
    }

    /// Members with distinct names, in any order.
    pub fn object(&mut self, mut members: Vec<(Symbol, Id)>) -> Done<Id> {
        let strings = &self.strings;
        members
            .sort_by(|(x, _), (y, _)| compare_code_units(strings.resolve(*x), strings.resolve(*y)));
        self.intern(Candidate::Object(&members))
    }

    /// The id of a value held, without holding it.
    pub fn find(&mut self, value: &serde_json::Value) -> Option<Id> {
        self.index();
        self.found(value)
    }

    fn found(&self, value: &serde_json::Value) -> Option<Id> {
        use serde_json::Value;
        let candidate_id = |candidate: Candidate| {
            self.table
                .find(self.hash_of(&candidate), |&known| {
                    self.same(known, &candidate)
                })
                .copied()
        };
        match value {
            Value::Null => candidate_id(Candidate::Scalar(Node::Null)),
            Value::Bool(flag) => candidate_id(Candidate::Scalar(if *flag {
                Node::True
            } else {
                Node::False
            })),
            Value::Number(written) => {
                let value = written.as_f64()?;
                let value = if value == 0.0 { 0.0 } else { value };
                candidate_id(Candidate::Scalar(Node::Number(value.to_bits())))
            }
            Value::String(text) => {
                candidate_id(Candidate::Scalar(Node::Text(self.strings.get(text)?)))
            }
            Value::Array(elements) => {
                let ids = elements
                    .iter()
                    .map(|element| self.found(element))
                    .collect::<Option<Vec<_>>>()?;
                candidate_id(Candidate::Array(&ids))
            }
            Value::Object(members) => {
                let mut ids = members
                    .iter()
                    .map(|(name, member)| Some((self.strings.get(name)?, self.found(member)?)))
                    .collect::<Option<Vec<_>>>()?;
                ids.sort_by(|(x, _), (y, _)| {
                    compare_code_units(self.strings.resolve(*x), self.strings.resolve(*y))
                });
                candidate_id(Candidate::Object(&ids))
            }
        }
    }

    pub fn add(&mut self, value: &serde_json::Value) -> Done<Id> {
        use serde_json::Value;
        match value {
            Value::Null => self.null(),
            Value::Bool(flag) => self.boolean(*flag),
            Value::Number(written) => match written.as_f64() {
                Some(value) => self.number(value),
                None => error("A number beyond binary64's range is not I-JSON"),
            },
            Value::String(text) => self.text(text),
            Value::Array(elements) => {
                let ids = elements
                    .iter()
                    .map(|element| self.add(element))
                    .collect::<Done<Vec<_>>>()?;
                self.array(&ids)
            }
            Value::Object(members) => {
                let mut ids = Vec::with_capacity(members.len());
                for (name, member) in members {
                    let name = self.strings.intern(name)?;
                    ids.push((name, self.add(member)?));
                }
                self.object(ids)
            }
        }
    }

    /// A value of another pool, held here.
    pub fn copy(&mut self, from: &Pool, id: Id) -> Done<Id> {
        match from.view(id) {
            View::Null => self.null(),
            View::Absent => self.absent(),
            View::Bool(flag) => self.boolean(flag),
            View::Number(value) => self.number(value),
            View::Text(text) => self.text(text),
            View::Array(elements) => {
                let ids = elements
                    .iter()
                    .map(|&element| self.copy(from, element))
                    .collect::<Done<Vec<_>>>()?;
                self.array(&ids)
            }
            View::Object(members) => {
                let mut ids = Vec::with_capacity(members.len());
                for &(name, member) in members {
                    let name = self.strings.intern(from.name(name))?;
                    ids.push((name, self.copy(from, member)?));
                }
                self.object(ids)
            }
        }
    }

    pub fn json(&self, id: Id) -> serde_json::Value {
        use serde_json::Value;
        match self.view(id) {
            View::Null | View::Absent => Value::Null,
            View::Bool(flag) => Value::Bool(flag),
            View::Number(value) => {
                if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
                    Value::Number((value as i64).into())
                } else {
                    Value::Number(
                        serde_json::Number::from_f64(value).expect("a pool holds finite numbers"),
                    )
                }
            }
            View::Text(text) => Value::String(text.to_string()),
            View::Array(elements) => {
                Value::Array(elements.iter().map(|&element| self.json(element)).collect())
            }
            View::Object(members) => Value::Object(
                self.present(members)
                    .map(|&(name, member)| (self.name(name).to_string(), self.json(member)))
                    .collect(),
            ),
        }
    }

    /// Its canonical JSON (§6).
    pub fn canonical(&self, id: Id) -> String {
        let mut out = String::new();
        self.write(id, &mut out);
        out
    }

    pub fn write(&self, id: Id, out: &mut String) {
        match self.view(id) {
            View::Null | View::Absent => out.push_str("null"),
            View::Bool(flag) => out.push_str(if flag { "true" } else { "false" }),
            View::Number(value) => out.push_str(&number(value)),
            View::Text(text) => write_string(text, out),
            View::Array(elements) => {
                out.push('[');
                for (at, &element) in elements.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    self.write(element, out);
                }
                out.push(']');
            }
            View::Object(members) => {
                out.push('{');
                for (at, &(name, member)) in self.present(members).enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    write_string(self.name(name), out);
                    out.push(':');
                    self.write(member, out);
                }
                out.push('}');
            }
        }
    }

    /// How deep a value nests (§3's depth, a scalar at 0).
    pub fn depth(&self, id: Id) -> usize {
        match self.view(id) {
            View::Array(elements) => {
                1 + elements
                    .iter()
                    .map(|&each| self.depth(each))
                    .max()
                    .unwrap_or(0)
            }
            View::Object(members) => {
                1 + members
                    .iter()
                    .map(|&(_, each)| self.depth(each))
                    .max()
                    .unwrap_or(0)
            }
            _ => 0,
        }
    }

    /// What a value counts as read (§8 Size as read): one, plus its members'.
    pub fn counted(&self, id: Id) -> u64 {
        match self.view(id) {
            View::Array(elements) => {
                1 + elements.iter().map(|&each| self.counted(each)).sum::<u64>()
            }
            View::Object(members) => {
                1 + members
                    .iter()
                    .map(|&(_, each)| self.counted(each))
                    .sum::<u64>()
            }
            _ => 1,
        }
    }

    pub fn member(&self, id: Id, name: Symbol) -> Option<Id> {
        match self.view(id) {
            View::Object(members) => members
                .iter()
                .find(|(each, _)| *each == name)
                .map(|&(_, member)| member),
            _ => None,
        }
    }

    pub fn as_text(&self, id: Id) -> Option<&str> {
        match self.view(id) {
            View::Text(text) => Some(text),
            _ => None,
        }
    }

    pub fn as_number(&self, id: Id) -> Option<f64> {
        match self.view(id) {
            View::Number(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_array(&self, id: Id) -> Option<&[Id]> {
        match self.view(id) {
            View::Array(elements) => Some(elements),
            _ => None,
        }
    }

    pub fn as_position(&self, id: Id) -> Option<u64> {
        self.as_number(id).and_then(position)
    }

    pub fn mark(&self) -> PoolMark {
        PoolMark {
            nodes: self.nodes.len(),
            elements: self.elements.len(),
            members: self.members.len(),
            strings: self.strings.count(),
        }
    }

    /// Drops every value interned since `mark`; their ids are free again.
    pub fn truncate(&mut self, mark: PoolMark) {
        let Pool {
            table,
            nodes,
            elements,
            members,
            seed,
            indexed,
            ..
        } = self;
        if *indexed {
            for id in (mark.nodes..nodes.len()).map(|at| Id(at as u32)) {
                let hash = Pool::hash_with(seed, &Pool::shape(nodes, elements, members, id));
                if let Ok(entry) = table.find_entry(hash, |&known| known == id) {
                    entry.remove();
                }
            }
        }
        nodes.truncate(mark.nodes);
        elements.truncate(mark.elements);
        members.truncate(mark.members);
        self.strings.truncate(mark.strings);
        if self
            .absent
            .is_some_and(|absent| absent.index() >= mark.nodes)
        {
            self.absent = None;
        }
    }

    pub fn shrink_to_fit(&mut self) {
        exact(&mut self.nodes);
        exact(&mut self.elements);
        exact(&mut self.members);
        self.strings.shrink_to_fit();
        let Pool {
            table,
            nodes,
            elements,
            members,
            seed,
            ..
        } = self;
        table.shrink_to_fit(|&known| {
            Pool::hash_with(seed, &Pool::shape(nodes, elements, members, known))
        });
    }

    /// The value `text` holds, or why it is no JSON.
    pub fn parse(&mut self, text: &str) -> Done<Result<Id, String>> {
        let mut deserializer = serde_json::Deserializer::from_str(text);
        let mut failed = None;
        let read = ValueSeed {
            pool: self,
            failed: &mut failed,
            keep: None,
        }
        .deserialize(&mut deserializer)
        .and_then(|id| deserializer.end().map(|()| id));
        if let Some(fail) = failed {
            return Err(fail);
        }
        Ok(read.map_err(|problem| problem.to_string()))
    }

    /// With `keep`, an object holds those of its own members alone.
    pub(crate) fn seed<'p>(
        &'p mut self,
        failed: &'p mut Option<crate::work::Fail>,
        keep: Option<&'p [&'p str]>,
    ) -> ValueSeed<'p> {
        ValueSeed {
            pool: self,
            failed,
            keep,
        }
    }
}

fn offset(len: usize) -> Done<u32> {
    u32::try_from(len).or_else(|_| error("The overlays hold more values than offsets reach"))
}

/// A non-negative integer of any size, one past `u64::MAX` as `u64::MAX`,
/// which no record has.
pub fn position(value: f64) -> Option<u64> {
    (value >= 0.0 && value.is_finite() && value.fract() == 0.0).then_some(value as u64)
}

/// A string as `JSON.stringify` writes it.
pub fn write_string(text: &str, out: &mut String) {
    out.push('"');
    let mut clean = 0;
    for (at, byte) in text.bytes().enumerate() {
        let escaped = match byte {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0c => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0..0x20 => "",
            _ => continue,
        };
        out.push_str(&text[clean..at]);
        clean = at + 1;
        if escaped.is_empty() {
            out.push_str(&format!("\\u{byte:04x}"));
        } else {
            out.push_str(escaped);
        }
    }
    out.push_str(&text[clean..]);
    out.push('"');
}

/// Whether canonical texts come in strictly ascending code-unit order, as
/// sorted values without repeats do.
#[derive(Default)]
pub struct Ascending(Option<String>);

impl Ascending {
    pub fn next(&mut self, pool: &Pool, value: Id) -> bool {
        let text = pool.canonical(value);
        let ascends = self
            .0
            .as_deref()
            .is_none_or(|last| compare_code_units(last, &text).is_lt());
        self.0 = Some(text);
        ascends
    }
}

pub fn json_string(text: &str) -> String {
    let mut out = String::new();
    write_string(text, &mut out);
    out
}

/// Reads one JSON value into a pool; a pool refusal is kept in `failed`.
pub(crate) struct ValueSeed<'p> {
    pool: &'p mut Pool,
    failed: &'p mut Option<crate::work::Fail>,
    keep: Option<&'p [&'p str]>,
}

impl ValueSeed<'_> {
    fn kept<E: serde::de::Error>(&mut self, done: Done<Id>) -> Result<Id, E> {
        done.map_err(|fail| {
            *self.failed = Some(fail);
            E::custom("the pool refused a value")
        })
    }
}

impl<'de> DeserializeSeed<'de> for ValueSeed<'_> {
    type Value = Id;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Id, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ValueSeed<'_> {
    type Value = Id;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E: serde::de::Error>(mut self, value: bool) -> Result<Id, E> {
        let done = self.pool.boolean(value);
        self.kept(done)
    }

    fn visit_i64<E: serde::de::Error>(mut self, value: i64) -> Result<Id, E> {
        let done = self.pool.number(value as f64);
        self.kept(done)
    }

    fn visit_u64<E: serde::de::Error>(mut self, value: u64) -> Result<Id, E> {
        let done = self.pool.number(value as f64);
        self.kept(done)
    }

    fn visit_f64<E: serde::de::Error>(mut self, value: f64) -> Result<Id, E> {
        let done = self.pool.number(value);
        self.kept(done)
    }

    fn visit_str<E: serde::de::Error>(mut self, value: &str) -> Result<Id, E> {
        let done = self.pool.text(value);
        self.kept(done)
    }

    fn visit_unit<E: serde::de::Error>(mut self) -> Result<Id, E> {
        let done = self.pool.null();
        self.kept(done)
    }

    fn visit_seq<A: SeqAccess<'de>>(mut self, mut seq: A) -> Result<Id, A::Error> {
        let mut elements = Vec::new();
        while let Some(element) = seq.next_element_seed(ValueSeed {
            pool: self.pool,
            failed: self.failed,
            keep: None,
        })? {
            elements.push(element);
        }
        let done = self.pool.array(&elements);
        self.kept(done)
    }

    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<Id, A::Error> {
        let mut members = Vec::new();
        while let Some(name) = map.next_key::<std::borrow::Cow<'de, str>>()? {
            if self.keep.is_some_and(|keep| !keep.contains(&name.as_ref())) {
                map.next_value::<serde::de::IgnoredAny>()?;
                continue;
            }
            let done = self.pool.symbol(&name);
            let name = done.map_err(|fail| {
                *self.failed = Some(fail);
                serde::de::Error::custom("the pool refused a name")
            })?;
            let member = map.next_value_seed(ValueSeed {
                pool: self.pool,
                failed: self.failed,
                keep: None,
            })?;
            members.push((name, member));
        }
        let done = self.pool.object(members);
        self.kept(done)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_what_it_interned_since_a_mark() {
        let mut pool = Pool::default();
        let parse = |pool: &mut Pool, text: &str| pool.parse(text).expect("held").expect("JSON");
        let kept = parse(&mut pool, r#"{"a":[1,"x"]}"#);
        let mark = pool.mark();
        let dropped = parse(&mut pool, r#"{"b":["y",[2]]}"#);
        pool.absent().expect("an absent value");
        pool.truncate(mark);
        let value = |text: &str| serde_json::from_str(text).expect("JSON");
        assert_eq!(pool.find(&value(r#"{"a":[1,"x"]}"#)), Some(kept));
        assert_eq!(pool.find(&value(r#"{"b":["y",[2]]}"#)), None);
        assert_eq!(pool.find(&value(r#""y""#)), None);
        assert!(!pool.is_absent(dropped));
        assert_eq!(parse(&mut pool, r#"{"b":["y",[2]]}"#), dropped);
        assert_eq!(parse(&mut pool, r#"{"a":[1,"x"]}"#), kept);
    }

    #[test]
    fn finds_and_holds_values_once_after_dropping_its_index() {
        let mut pool = Pool::default();
        let parse = |pool: &mut Pool, text: &str| pool.parse(text).expect("held").expect("JSON");
        let kept = parse(&mut pool, r#"{"a":[1,"x"]}"#);
        pool.drop_index();
        assert_eq!(pool.find(&serde_json::json!({"a":[1,"x"]})), Some(kept));
        pool.drop_index();
        let mark = pool.mark();
        let dropped = parse(&mut pool, r#"["y"]"#);
        pool.drop_index();
        pool.truncate(mark);
        assert_eq!(pool.find(&serde_json::json!(["y"])), None);
        assert_eq!(parse(&mut pool, r#"{"a":[1,"x"]}"#), kept);
        assert_eq!(parse(&mut pool, r#"["y"]"#), dropped);
    }

    #[test]
    fn holds_equal_values_once_whatever_their_member_order() {
        let mut pool = Pool::default();
        let a = pool
            .parse(r#"{"b":[1,-0,"x"],"a":{"c":null}}"#)
            .expect("held")
            .expect("JSON");
        let b = pool
            .parse(r#"{"a":{"c":null},"b":[1,0,"x"]}"#)
            .expect("held")
            .expect("JSON");
        assert_eq!(a, b);
        assert_eq!(pool.canonical(a), r#"{"a":{"c":null},"b":[1,0,"x"]}"#);
        let other = pool
            .parse(r#"{"a":{"c":null},"b":[1,0,"y"]}"#)
            .expect("held")
            .expect("JSON");
        assert_ne!(a, other);
        assert_eq!(
            pool.find(&serde_json::json!({"b":[1,0,"x"],"a":{"c":null}})),
            Some(a)
        );
        assert_eq!(pool.find(&serde_json::json!({"b":[1,0,"z"]})), None);
    }

    #[test]
    fn escapes_as_json_stringify_does() {
        let mut pool = Pool::default();
        let escaped = pool.text("a\u{1}\"").expect("text");
        assert_eq!(pool.canonical(escaped), r#""a\u0001\"""#);
    }
}
