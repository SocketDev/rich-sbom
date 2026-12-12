use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::graph::members::Members;
use crate::graph::unknown::{Unknown, UnknownParts};
use crate::spec::{HEADER_MEMBERS, RecordBlock, Spec};
use crate::util::i_json::{text_break, whole};
use crate::util::js::number;
use crate::work::{Done, Fail};

/// Node records are numbered across the node blocks in the spec's order, from
/// 0: a node's position is its block's start and its index in the block.
#[derive(Default)]
pub struct Layout {
    /// By kind: the position of its block's first record, and its record count.
    pub starts: Vec<usize>,
    pub counts: Vec<usize>,
    /// The blocks and members the spec does not know (E3).
    pub unknown: UnknownParts,
}

impl Layout {
    /// A node's block's record type and its index there.
    pub fn place<'s>(&self, spec: &'s Spec, position: usize) -> (&'s str, usize) {
        for &kind in &spec.blocks {
            let kind = kind as usize;
            let start = self.starts.get(kind).copied().unwrap_or(0);
            if position >= start && position < start + self.counts.get(kind).copied().unwrap_or(0) {
                return (&spec.kinds[kind].name, position - start);
            }
        }
        ("", position)
    }

    pub fn named(&self, spec: &Spec, position: usize) -> String {
        let (block, at) = self.place(spec, position);
        format!("{block} {at}")
    }
}

/// A break of the document's layout, reported alone.
pub struct LayoutBreak {
    pub rule: String,
    pub detail: String,
}

impl LayoutBreak {
    pub fn refused(self) -> Fail {
        Fail::Record {
            message: format!("{}: {}", self.rule, self.detail),
            rule: self.rule,
        }
    }
}

/// The document's text, unless I-JSON or its layout refuses it.
pub(crate) fn laid_out<'t>(spec: &Spec, json: &'t [u8]) -> Done<&'t str> {
    struct Unread;

    impl Sink for Unread {
        fn node(&mut self, _: &Spec, _: usize, _: usize, _: Option<&Members>) -> Done<()> {
            Ok(())
        }
    }

    let text = text_break(json)?;
    read_layout(spec, text, &mut Unread)?.map_err(LayoutBreak::refused)?;
    Ok(text)
}

/// What a reader does with each record the layout holds.
pub(crate) trait Sink {
    fn node(
        &mut self,
        spec: &Spec,
        kind: usize,
        index: usize,
        record: Option<&Members>,
    ) -> Done<()>;

    fn unscoped(&mut self, _block: &RecordBlock, _index: usize, _object: bool) {}
}

/// Reads a micrograph's blocks in turn, each record handed to `sink` while
/// the layout holds; a break of the header outranks one of the blocks.
pub(crate) fn read_layout<S: Sink>(
    spec: &Spec,
    text: &str,
    sink: &mut S,
) -> Done<Result<Layout, LayoutBreak>> {
    let mut reader = LayoutReader {
        spec,
        sink,
        layout: Layout {
            starts: vec![0; spec.kinds.len()],
            counts: vec![0; spec.kinds.len()],
            unknown: UnknownParts::default(),
        },
        object: false,
        name: None,
        version: None,
        order: None,
        block: None,
        next: 0,
        nodes: 0,
        failed: None,
    };
    whole(text, |deserializer| {
        deserializer.deserialize_any(&mut reader)
    })?;
    if let Some(fail) = reader.failed {
        return Err(fail);
    }
    let rules = &spec.rules;
    let broken = |rule: &str, detail: String| {
        Ok(Err(LayoutBreak {
            rule: rule.to_string(),
            detail,
        }))
    };
    if !reader.object {
        return broken(&rules.header, "the document is no JSON object".into());
    }
    if !matches!(&reader.name, Some(Header::Text(name)) if *name == spec.name) {
        return broken(
            &rules.header,
            format!("the document's spec is not {}", spec.name),
        );
    }
    match reader.version {
        None => return broken(&rules.version, "the document has no version".into()),
        Some(Header::Number(version)) if version == spec.version => {}
        Some(Header::Number(version)) => {
            return broken(
                &rules.version,
                format!("no reader for version {}", number(version)),
            );
        }
        Some(other) => {
            return broken(
                &rules.version,
                format!(
                    "the document's version is {}, not a number",
                    other.type_name()
                ),
            );
        }
    }
    if let Some(detail) = reader.order {
        return broken(&rules.blocks, detail);
    }
    if let Some((_, detail)) = reader.block {
        return broken(&rules.blocks, detail);
    }
    Ok(Ok(reader.layout))
}

enum Header {
    Text(String),
    Number(f64),
    Other(&'static str),
}

impl Header {
    fn type_name(&self) -> &'static str {
        match self {
            Header::Text(_) => "a string",
            Header::Number(_) => "a number",
            Header::Other(name) => name,
        }
    }
}

struct LayoutReader<'a, S> {
    spec: &'a Spec,
    sink: &'a mut S,
    layout: Layout,
    object: bool,
    name: Option<Header>,
    version: Option<Header>,
    order: Option<String>,
    /// The first block that is no list or is empty, by its place in the order.
    block: Option<(usize, String)>,
    next: usize,
    nodes: usize,
    failed: Option<Fail>,
}

impl<S> LayoutReader<'_, S> {
    fn holds(&self) -> bool {
        self.order.is_none() && self.block.is_none() && self.failed.is_none()
    }

    fn block_break(&mut self, place: usize, detail: String) {
        if self.block.as_ref().is_none_or(|(first, _)| place < *first) {
            self.block = Some((place, detail));
        }
    }
}

enum Block<'s> {
    Node(usize),
    Unscoped(&'s RecordBlock),
}

impl<'de, S: Sink> Visitor<'de> for &mut LayoutReader<'_, S> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        self.object = true;
        let spec = self.spec;
        let blocks = spec.blocks.len();
        while let Some(member) = map.next_key::<std::borrow::Cow<'de, str>>()? {
            let place = HEADER_MEMBERS
                .iter()
                .position(|name| *name == member)
                .or_else(|| {
                    spec.blocks
                        .iter()
                        .position(|&kind| spec.kinds[kind as usize].block_key == member)
                        .map(|at| at + 2)
                })
                .or_else(|| (spec.declarations.key == member).then_some(blocks + 2))
                .or_else(|| (spec.chunks.key == member).then_some(blocks + 3))
                .or_else(|| (spec.overlays.key == member).then_some(blocks + 4));
            let Some(place) = place else {
                map.next_value::<IgnoredAny>()?;
                self.layout.unknown.add(Unknown::Block(member.into_owned()));
                continue;
            };
            if place < self.next && self.order.is_none() {
                self.order = Some(format!("{member} is out of its place"));
            }
            self.next = place + 1;
            match place {
                0 => self.name = Some(map.next_value_seed(HeaderSeed)?),
                1 => self.version = Some(map.next_value_seed(HeaderSeed)?),
                _ if !self.holds() => {
                    map.next_value::<IgnoredAny>()?;
                }
                _ => {
                    let block = match place - 2 {
                        at if at < blocks => Block::Node(spec.blocks[at] as usize),
                        at if at == blocks => Block::Unscoped(&spec.declarations),
                        at if at == blocks + 1 => Block::Unscoped(&spec.chunks),
                        _ => Block::Unscoped(&spec.overlays),
                    };
                    let count = map.next_value_seed(BlockSeed {
                        reader: &mut *self,
                        block: &block,
                    })?;
                    match count {
                        None => {
                            self.block_break(place, format!("block {member} is no list of records"))
                        }
                        Some(0) => self.block_break(place, format!("block {member} is empty")),
                        Some(count) => {
                            if let Block::Node(kind) = block {
                                self.layout.starts[kind] = self.nodes;
                                self.layout.counts[kind] = count;
                                self.nodes += count;
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

struct HeaderSeed;

impl<'de> DeserializeSeed<'de> for HeaderSeed {
    type Value = Header;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Header, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for HeaderSeed {
    type Value = Header;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<Header, E> {
        Ok(Header::Other("a boolean"))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Header, E> {
        Ok(Header::Number(value as f64))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Header, E> {
        Ok(Header::Number(value as f64))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Header, E> {
        Ok(Header::Number(value))
    }

    fn visit_str<E>(self, value: &str) -> Result<Header, E> {
        Ok(Header::Text(value.to_string()))
    }

    fn visit_unit<E>(self) -> Result<Header, E> {
        Ok(Header::Other("null"))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Header, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Header::Other("an array"))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Header, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Header::Other("an object"))
    }
}

/// A block's records handed on in turn; its record count, or none for a block that is no list.
struct BlockSeed<'r, 'a, S> {
    reader: &'r mut LayoutReader<'a, S>,
    block: &'r Block<'a>,
}

impl<'de, S: Sink> DeserializeSeed<'de> for BlockSeed<'_, '_, S> {
    type Value = Option<usize>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de, S: Sink> Visitor<'de> for BlockSeed<'_, '_, S> {
    type Value = Option<usize>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let reader = self.reader;
        let spec = reader.spec;
        // Overlay records' members are the overlay reader's to list.
        let (name, mut members) = match *self.block {
            Block::Node(kind) => {
                let kind = &spec.kinds[kind];
                let keys = kind.keys.iter().map(|(_, key)| key.clone()).collect();
                (Some(&kind.name), Members::knowing(keys))
            }
            Block::Unscoped(_) => (None, Members::default()),
        };
        let mut count = 0;
        let mut listed = crate::util::seeded::HashSet::<String>::default();
        while let Some(record) = members.read_next(&mut seq)? {
            if let (Some(name), Some(record)) = (name, record) {
                for key in record.unknown_keys() {
                    if !listed.contains(key) {
                        listed.insert(key.to_string());
                        reader.layout.unknown.add(Unknown::Member {
                            block: name.clone(),
                            key: key.to_string(),
                        });
                    }
                }
            }
            if reader.failed.is_none() {
                let done = match *self.block {
                    Block::Node(kind) => reader.sink.node(spec, kind, count, record),
                    Block::Unscoped(block) => {
                        reader.sink.unscoped(block, count, record.is_some());
                        Ok(())
                    }
                };
                if let Err(fail) = done {
                    reader.failed = Some(fail);
                }
            }
            count += 1;
        }
        Ok(Some(count))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
}
