use std::fmt;
use std::sync::Arc;

use crate::util::seeded::{HashMap, HashSet};
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::graph::unknown::{Unknown, UnknownParts};
use crate::overlay::declarations::{
    DeclarationMembers, Declared, ReadDeclarations, read_declarations,
};
use crate::overlay::error::OverlayError;
use crate::overlay::json::{Id, Pool, View};
use crate::overlay::ordered::Json;
use crate::overlay::owners::Owners;
use crate::spec::{RecordBlock, Spec};
use crate::util::i_json::whole;
use crate::work::{Done, Fail};

/// The declaration, chunk and overlay blocks of a document as written: each
/// record by its index in its block, none where it is no object.
pub struct Blocks {
    pub declarations: Vec<Option<Vec<(String, Json)>>>,
    pub chunks: Vec<Option<Id>>,
    pub overlays: Vec<Option<Id>>,
}

/// What of a chunk or overlay record is read.
#[derive(Clone, Copy, PartialEq)]
pub enum Kept {
    Whole,
    /// Its `name` and `declaration` alone.
    Names,
}

/// Reads the unscoped blocks of a document's text into `pool`.
pub fn read_written(spec: &Spec, text: &str, pool: &mut Pool, kept: Kept) -> Done<Blocks> {
    let mut written = Blocks {
        declarations: Vec::new(),
        chunks: Vec::new(),
        overlays: Vec::new(),
    };
    let mut failed = None;
    let read = whole(text, |deserializer| {
        deserializer.deserialize_any(DocumentVisitor {
            spec,
            pool,
            written: &mut written,
            failed: &mut failed,
            kept,
        })
    });
    if let Some(fail) = failed {
        return Err(fail);
    }
    read?;
    Ok(written)
}

struct DocumentVisitor<'a> {
    spec: &'a Spec,
    pool: &'a mut Pool,
    written: &'a mut Blocks,
    failed: &'a mut Option<Fail>,
    kept: Kept,
}

impl<'de> Visitor<'de> for DocumentVisitor<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a micrograph")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
            if key == self.spec.declarations.key {
                self.written.declarations = map
                    .next_value::<Vec<Json>>()?
                    .into_iter()
                    .map(|record| match record {
                        Json::Object(members) => Some(members),
                        _ => None,
                    })
                    .collect();
            } else if key == self.spec.chunks.key || key == self.spec.overlays.key {
                let (block, records) = if key == self.spec.chunks.key {
                    (&self.spec.chunks, &mut self.written.chunks)
                } else {
                    (&self.spec.overlays, &mut self.written.overlays)
                };
                let keep = (self.kept == Kept::Names).then(|| kept_keys(block));
                *records = map.next_value_seed(BlockSeed {
                    pool: self.pool,
                    failed: self.failed,
                    keep,
                })?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }
}

fn kept_keys(block: &RecordBlock) -> Vec<&str> {
    block
        .keys
        .iter()
        .filter(|(name, _)| name == "name" || name == "declaration")
        .map(|(_, key)| key.as_str())
        .collect()
}

struct BlockSeed<'a> {
    pool: &'a mut Pool,
    failed: &'a mut Option<Fail>,
    /// The keys kept of each record, none for all.
    keep: Option<Vec<&'a str>>,
}

impl<'de> DeserializeSeed<'de> for BlockSeed<'_> {
    type Value = Vec<Option<Id>>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for BlockSeed<'_> {
    type Value = Vec<Option<Id>>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a block")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut records = Vec::new();
        let keep = self.keep.as_deref();
        while let Some(record) = seq.next_element_seed(self.pool.seed(self.failed, keep))? {
            records.push(Some(record));
        }
        for record in &mut records {
            if let Some(id) = *record
                && !matches!(self.pool.view(id), View::Object(_))
            {
                *record = None;
            }
        }
        Ok(records)
    }
}

/// A record's members by name, from their keys.
pub fn named(pool: &Pool, block: &RecordBlock, record: Id) -> Vec<(String, Id)> {
    let mut found = Vec::new();
    for (name, key) in &block.keys {
        if let Some(symbol) = pool.known_symbol(key)
            && let Some(member) = pool.member(record, symbol)
        {
            found.push((name.clone(), member));
        }
    }
    found
}

pub fn member(members: &[(String, Id)], name: &str) -> Option<Id> {
    members
        .iter()
        .find(|(known, _)| known == name)
        .map(|&(_, id)| id)
}

/// A record's members by name.
pub type Members = Vec<(String, Id)>;

/// A chunk record, by its owner's key.
pub struct ChunkRecord {
    pub name: String,
    pub value: Option<Id>,
}

fn unknown_members<'k>(
    block: &RecordBlock,
    keys: impl Iterator<Item = &'k str>,
    unknown: &mut UnknownParts,
) {
    let mut listed = crate::util::seeded::HashSet::<&str>::default();
    for key in keys {
        if !block.keys.iter().any(|(_, known)| known == key) && listed.insert(key) {
            unknown.add(Unknown::Member {
                block: block.name.clone(),
                key: key.to_string(),
            });
        }
    }
}

/// Whether a record's `name` is `declared`'s, or under it (O1).
fn named_under(name: &str, declared: &str) -> bool {
    name.strip_prefix(declared)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// `graphOverlayRecords`: a document's records, each named by its owner's key.
pub struct OverlayRecords {
    pub declarations: Vec<(usize, Arc<Declared>)>,
    /// Each declaration record's members, by its index in the block.
    pub members: Vec<(usize, DeclarationMembers)>,
    /// By key, in the order their first records are; each record's members by name.
    pub scoped: Vec<(String, Vec<Members>)>,
    pub chunks: HashMap<usize, ChunkRecord>,
    /// The declarations and undeclared records it skips (E3).
    pub unknown: UnknownParts,
}

fn declaration_members(block: &RecordBlock, members: &[(String, Json)]) -> DeclarationMembers {
    let mut known = Vec::new();
    for (name, key) in &block.keys {
        if let Some((_, value)) = members.iter().find(|(member, _)| member == key) {
            known.push((name.clone(), value.clone()));
        }
    }
    let unknown = members
        .iter()
        .filter(|(member, _)| !block.keys.iter().any(|(_, key)| key == member))
        .cloned()
        .collect();
    DeclarationMembers { known, unknown }
}

/// Leaves out records of names no built-in has and no declaration declares (E3).
pub fn overlay_records(
    spec: &Spec,
    written: &Blocks,
    pool: &Pool,
    owners: &mut Owners,
) -> Result<OverlayRecords, OverlayError> {
    let subjects: Vec<String> = spec
        .subjects
        .iter()
        .map(|subject| subject.name.clone())
        .collect();
    let members: Vec<(usize, DeclarationMembers)> = written
        .declarations
        .iter()
        .enumerate()
        .filter_map(|(at, record)| {
            record
                .as_ref()
                .map(|record| (at, declaration_members(&spec.declarations, record)))
        })
        .collect();
    let ReadDeclarations { read, skipped } =
        read_declarations(&members, &subjects, &owners.built_ins)?;
    let declarations: Vec<(usize, Arc<Declared>)> = read
        .into_iter()
        .map(|(at, declared, _)| (at, declared))
        .collect();
    let mut unknown = UnknownParts::default();
    for each in &skipped {
        unknown.add(Unknown::Declaration {
            at: each.at as usize,
            name: each.name.clone(),
        });
    }
    unknown_members(
        &spec.declarations,
        members
            .iter()
            .flat_map(|(_, each)| each.unknown.iter().map(|(key, _)| key.as_str())),
        &mut unknown,
    );
    for (block, records) in [
        (&spec.chunks, &written.chunks),
        (&spec.overlays, &written.overlays),
    ] {
        let known: Vec<_> = block
            .keys
            .iter()
            .filter_map(|(_, key)| pool.known_symbol(key))
            .collect();
        let fields = records
            .iter()
            .flatten()
            .flat_map(|&id| match pool.view(id) {
                View::Object(fields) => fields,
                _ => &[],
            })
            .filter(|(symbol, _)| !known.contains(symbol));
        unknown_members(
            block,
            fields.map(|&(symbol, _)| pool.name(symbol)),
            &mut unknown,
        );
    }
    let skipped_at: HashMap<u64, usize> = skipped
        .iter()
        .enumerate()
        .map(|(found, each)| (each.at, found))
        .collect();
    let mut named_skipped: Vec<bool> = vec![false; skipped.len()];
    for (at, declared) in &declarations {
        owners.read_declaration(*at, declared);
    }
    let declared_at: HashMap<u64, usize> = declarations
        .iter()
        .enumerate()
        .map(|(found, (at, _))| (*at as u64, found))
        .collect();
    let mut named_digests: HashSet<String> = HashSet::default();
    let mut named_declarations: Vec<Arc<Declared>> = Vec::new();
    let mut keyed = |owners: &mut Owners,
                     place: &str,
                     name: &str,
                     declaration: Option<Id>|
     -> Result<Option<String>, OverlayError> {
        let Some(declaration) = declaration else {
            let owner = name.split('/').next().unwrap_or(name);
            let key = owners.built_in_of(owner).map(|owner| {
                if owner.key == owner.name {
                    name.to_string()
                } else {
                    format!("{}{}", owner.key, &name[owner.name.len()..])
                }
            });
            if key.is_none() {
                unknown.add(Unknown::Overlay(owner.to_string()));
            }
            return Ok(key);
        };
        if let Some(&found) = pool
            .as_position(declaration)
            .and_then(|position| skipped_at.get(&position))
        {
            let declared = &skipped[found].name;
            if !named_under(name, declared) {
                return Err(OverlayError::new(
                    "O1",
                    name,
                    format!("has a record, {place}, declared as {declared}"),
                ));
            }
            named_skipped[found] = true;
            return Ok(None);
        }
        let found = pool.as_position(declaration).and_then(|position| {
            let &found = declared_at.get(&position)?;
            Some((position, declarations[found].1.clone()))
        });
        let Some((position, declared)) = found else {
            return Err(OverlayError::new(
                "O1",
                name,
                format!(
                    "has a record, {place}, whose declaration {} is no declaration's index",
                    pool.canonical(declaration)
                ),
            ));
        };
        if declared.subject.is_none() && !declared.shared {
            return Err(OverlayError::new(
                "O1",
                name,
                format!("has a record, {place}, of a declared type with no records"),
            ));
        }
        if !named_under(name, &declared.name) {
            return Err(OverlayError::new(
                "O1",
                name,
                format!("has a record, {place}, declared as {}", declared.name),
            ));
        }
        if named_digests.insert(declared.digest.clone()) {
            named_declarations.push(declared.clone());
        }
        let key = owners.declared_of(&declared).key.clone();
        owners.read_at(&key, position as usize);
        Ok(Some(format!("{key}{}", &name[declared.name.len()..])))
    };
    let mut chunks = HashMap::default();
    for (at, record) in written.chunks.iter().enumerate() {
        let Some(record) = *record else { continue };
        let named = named(pool, &spec.chunks, record);
        let place = format!("{} {at}", spec.chunks.name);
        let Some(name) = member(&named, "name").and_then(|name| pool.as_text(name)) else {
            return Err(OverlayError::new("O1", "", format!("{place} has no name")));
        };
        if let Some(key) = keyed(owners, &place, name, member(&named, "declaration"))? {
            chunks.insert(
                at,
                ChunkRecord {
                    name: key,
                    value: member(&named, "value"),
                },
            );
        }
    }
    let mut scoped: Vec<(String, Vec<Members>)> = Vec::new();
    let mut scoped_at: HashMap<String, usize> = HashMap::default();
    for (at, record) in written.overlays.iter().enumerate() {
        let Some(record) = *record else { continue };
        let named = named(pool, &spec.overlays, record);
        let place = format!("{} {at}", spec.overlays.name);
        let Some(name) = member(&named, "name").and_then(|name| pool.as_text(name)) else {
            return Err(OverlayError::new("O1", "", format!("{place} has no name")));
        };
        let Some(key) = keyed(owners, &place, name, member(&named, "declaration"))? else {
            continue;
        };
        match scoped_at.get(&key) {
            Some(&found) => scoped[found].1.push(named),
            None => {
                scoped_at.insert(key.clone(), scoped.len());
                scoped.push((key, vec![named]));
            }
        }
    }
    let mut pending = named_declarations.clone();
    let mut skipped_pending: Vec<usize> = (0..skipped.len())
        .filter(|&found| named_skipped[found])
        .collect();
    while let Some(found) = skipped_pending.pop() {
        for position in &skipped[found].uses {
            if let Some(&used) = skipped_at.get(position) {
                if !named_skipped[used] {
                    named_skipped[used] = true;
                    skipped_pending.push(used);
                }
            } else if let Some(&used) = declared_at.get(position) {
                let used = &declarations[used].1;
                if named_digests.insert(used.digest.clone()) {
                    pending.push(used.clone());
                }
            }
        }
    }
    while let Some(next) = pending.pop() {
        for use_ in &next.uses {
            if named_digests.insert(use_.digest.clone()) {
                pending.push(use_.clone());
            }
        }
    }
    for (at, declared) in &declarations {
        if !named_digests.contains(&declared.digest) {
            return Err(OverlayError::new(
                "O1",
                declared.name.clone(),
                format!("has a declaration, {at}, that no record or declaration names"),
            ));
        }
    }
    for (found, each) in skipped.iter().enumerate() {
        if !named_skipped[found] {
            return Err(OverlayError::new(
                "O1",
                each.name.clone(),
                format!(
                    "has a declaration, {}, that no record or declaration names",
                    each.at
                ),
            ));
        }
    }
    Ok(OverlayRecords {
        declarations,
        members,
        scoped,
        chunks,
        unknown,
    })
}
