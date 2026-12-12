use std::fmt;
use std::hash::BuildHasher;
use std::sync::Arc;

use foldhash::fast::RandomState;
use hashbrown::HashTable;

use crate::util::seeded::{HashMap, HashSet};
use serde::de::{Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::overlay::chunks::{BEFORE_ALL, ITEM_FLOOR, ITEMS_PER_VALUE, RecordReader, chunk_spot};
use crate::overlay::declarations::DeclarationMembers;
use crate::overlay::error::{OverlayError, Read, Refusal, refused};
use crate::overlay::forms::{
    Column, FormRecord, Member, Reading, column_width, is_position, read_form,
};
use crate::overlay::items::{
    ItemReader, ItemSpot, SpaceRecord, item_spot, written_apart, written_type,
};
use crate::overlay::json::{Ascending, Id, Pool};
use crate::overlay::owners::Owners;
use crate::overlay::records::{Kept, OverlayRecords, member, overlay_records, read_written};
use crate::overlay::registry::{Declaration, Registry};
use crate::overlay::subject_graph::Graph;
use crate::overlay::trees::{TreeMeter, Trees};
use crate::overlay::types::{Type, ValueType};
use crate::spec::Spec;
use crate::util::bytes::HeapBytes;
use crate::util::i_json::{text_break, whole};
use crate::util::js::number;
use crate::work::{Done, Fail};

pub use crate::overlay::records::Members;

/// The JSON values a document's text holds, each array and object one.
pub fn json_values(text: &str) -> Done<f64> {
    struct Count<'a>(&'a mut f64);

    impl<'de> serde::de::DeserializeSeed<'de> for Count<'_> {
        type Value = ();

        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_any(self)
        }
    }

    impl<'de> Visitor<'de> for Count<'_> {
        type Value = ();

        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("JSON")
        }

        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_unit<E>(self) -> Result<(), E> {
            *self.0 += 1.0;
            Ok(())
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            *self.0 += 1.0;
            while seq.next_element_seed(Count(self.0))?.is_some() {}
            Ok(())
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            *self.0 += 1.0;
            while map.next_key::<IgnoredAny>()?.is_some() {
                map.next_value_seed(Count(self.0))?;
            }
            Ok(())
        }
    }

    let mut count = 0.0;
    whole(text, |deserializer| {
        serde::de::DeserializeSeed::deserialize(Count(&mut count), deserializer)
    })?;
    Ok(count)
}

/// `graphItemBudget`: the items a document's values as read may hold by default (§8).
pub fn item_budget(text: &str) -> Done<f64> {
    Ok(ITEM_FLOOR.max(ITEMS_PER_VALUE * json_values(text)?))
}

/// A record with its lists out of their chunks, its values as written, each of `type_`.
pub fn read_members(
    reader: &mut RecordReader<'_>,
    name: &str,
    type_: &Type,
    record: &[(String, Id)],
) -> Read<FormRecord> {
    let read = |reader: &mut RecordReader<'_>, of: &str| -> Read<Member> {
        let Some(written) = member(record, of) else {
            return Ok(Member::Absent);
        };
        let pool = reader.pool_ref();
        let listed =
            pool.as_array(written).is_some() || pool.as_number(written).is_some_and(is_position);
        if !listed {
            return Ok(Member::Other);
        }
        let spot = chunk_spot(name, of);
        Ok(Member::List(if of == "values" || of == "entries" {
            reader.values(&spot, written, BEFORE_ALL, name, type_)?
        } else {
            reader.list(&spot, written, BEFORE_ALL)?
        }))
    };
    let at = read(reader, "at")?;
    let lengths = read(reader, "lengths")?;
    let values = read(reader, "values")?;
    let entries = read(reader, "entries")?;
    let column = match member(record, "column") {
        None => Column::Absent,
        Some(written) => {
            let pool = reader.pool_ref();
            let text = pool.as_text(written).map(str::to_string);
            let rooted = pool.as_number(written).is_some_and(is_position);
            match &values {
                Member::List(listed) if text.is_some() || rooted => Column::Text(reader.column(
                    &chunk_spot(name, "column"),
                    written,
                    BEFORE_ALL,
                    column_width(listed.len(), member(record, "at").is_some()),
                )?),
                _ => text.map_or(Column::Other, Column::Text),
            }
        }
    };
    Ok(FormRecord {
        at,
        lengths,
        values,
        entries,
        column,
    })
}

/// A scoped record as read: its lists out of their chunks, its values as read.
pub fn read_record(
    reader: &mut RecordReader<'_>,
    items: &mut ItemReader,
    name: &str,
    type_: &Type,
    record: &[(String, Id)],
) -> Read<FormRecord> {
    let mut read = read_members(reader, name, &written_type(type_), record)?;
    if !written_apart(type_) {
        return Ok(read);
    }
    for listed in [&mut read.values, &mut read.entries] {
        if let Member::List(values) = listed {
            for value in values.iter_mut() {
                let each = items.read(reader, name, type_, *value)?;
                reader.charge_items(name, each.counted)?;
                *value = each.value;
            }
        }
    }
    Ok(read)
}

/// The item spot a scoped record names, refused where its owner has no such
/// spot (O1); none for an overlay's own records and an unknown owner's.
pub fn space_spot(owners: &Owners, spot: &str) -> Read<Option<ItemSpot>> {
    let owner = spot.split('/').next().unwrap_or(spot);
    let Some(spec) = owners.spec(owner) else {
        return Ok(None);
    };
    if matches!(owners.spec(spot), Some(Declaration::Overlay { .. })) {
        return Ok(None);
    }
    match item_spot(owner, spec, spot) {
        Some(known) => Ok(Some(known)),
        None => refused("O1", spot, format!("names no spot of {owner}")),
    }
}

/// Reads the records of a document's item spaces in their forms (§8 Items).
pub fn prepare_items(
    owners: &Owners,
    scoped: &[(String, Vec<Members>)],
    reader: &mut RecordReader<'_>,
    items: &mut ItemReader,
) -> Read<()> {
    for (spot, records) in scoped {
        let Some(known) = space_spot(owners, spot)? else {
            continue;
        };
        let first = records.first();
        let record = SpaceRecord {
            spot,
            records: records.len(),
            scope: first.and_then(|first| member(first, "scope")),
            subjects: first.and_then(|first| member(first, "subjects")),
            has_values: first.is_some_and(|first| member(first, "values").is_some()),
        };
        items.prepare(reader, record, known, |reader, type_| {
            read_members(reader, spot, type_, first.map_or(&[], Vec::as_slice))
        })?;
    }
    Ok(())
}

/// The registry's overlays among a document's records, and every other it declares or builds in.
pub fn registered<'a>(
    owners: &Owners,
    scoped: &'a [(String, Vec<Members>)],
) -> Vec<Registered<'a>> {
    scoped
        .iter()
        .filter_map(|(name, records)| match owners.spec(name) {
            Some(Declaration::Overlay {
                subject,
                repeatable,
                value,
                ..
            }) => Some(Registered {
                name,
                subject: subject.clone(),
                repeatable: *repeatable,
                value: value.clone(),
                records,
            }),
            _ => None,
        })
        .collect()
}

/// An overlay among a document's records, as its owner declares it.
pub struct Registered<'a> {
    pub name: &'a str,
    pub subject: String,
    pub repeatable: bool,
    pub value: Type,
    pub records: &'a [Members],
}

impl Registered<'_> {
    /// A subject's value: a repeatable overlay's is the list of its values.
    pub fn subject_type(&self) -> Type {
        match self.repeatable {
            true => Arc::new(ValueType::List(self.value.clone())),
            false => self.value.clone(),
        }
    }
}

/// A record's scope, by positions and as written, over `subjects` subjects in its form.
pub struct ReadScope {
    pub scope: Vec<i32>,
    pub written: String,
    pub subjects: f64,
    pub reading: Reading,
}

/// `graphScopePositions`: each step an index in the block of its level's
/// kind (§8), none where a step is past its block.
pub fn scope_positions(
    spec: &Spec,
    graph: &Graph,
    subject: &str,
    scope: &[f64],
) -> Option<Vec<i32>> {
    let levels = &spec.subject(subject)?.levels;
    scope
        .iter()
        .enumerate()
        .map(|(depth, &index)| {
            let level = levels.get(depth)?;
            graph.block(level.kind()).get(index as usize).copied()
        })
        .collect()
}

fn joined(scope: &[f64]) -> String {
    scope
        .iter()
        .map(|&at| number(at))
        .collect::<Vec<_>>()
        .join(",")
}

/// Each record's scope and form; an overlay error where the records break O1 or O2.
pub fn scopes_of(
    name: &str,
    depth: usize,
    records: &[Members],
    reader: &mut RecordReader<'_>,
    read: &mut dyn FnMut(&mut RecordReader<'_>, &Members) -> Read<FormRecord>,
    positions_of: &dyn Fn(&[f64]) -> Option<Vec<i32>>,
) -> Read<Vec<ReadScope>> {
    let refused =
        |rule, detail: String| Err(Refusal::Overlay(OverlayError::new(rule, name, detail)));
    let mut scopes: Vec<ReadScope> = Vec::new();
    let mut by_positions: HashMap<Vec<i32>, usize> = HashMap::default();
    let mut written_keys: HashSet<String> = HashSet::default();
    for record in records {
        let pool = reader.pool_ref();
        let scope: Option<Vec<f64>> = member(record, "scope")
            .and_then(|scope| pool.as_array(scope))
            .filter(|scope| scope.len() <= depth)
            .and_then(|scope| {
                scope
                    .iter()
                    .map(|&step| pool.as_number(step).filter(|&step| is_position(step)))
                    .collect()
            });
        let Some(indices) = scope else {
            return refused("O1", "has no scope".into());
        };
        let written = joined(&indices);
        if !written_keys.insert(written.clone()) {
            return refused("O1", format!("has two records of scope [{written}]"));
        }
        let Some(positions) = positions_of(&indices) else {
            return refused(
                "O1",
                format!("has scope [{written}], over no subject of its kind"),
            );
        };
        let Some(subjects) = member(record, "subjects")
            .and_then(|subjects| pool.as_number(subjects))
            .filter(|&subjects| is_position(subjects))
        else {
            return refused("O2", "has no subject count".into());
        };
        let form = read(reader, record)?;
        let reading = read_form(name, reader.pool_ref(), &form, subjects, true)?;
        by_positions.insert(positions.clone(), scopes.len());
        scopes.push(ReadScope {
            scope: positions,
            written,
            subjects,
            reading,
        });
    }
    for ReadScope { scope, written, .. } in &scopes {
        if (0..scope.len()).any(|length| by_positions.contains_key(&scope[..length])) {
            return refused(
                "O1",
                format!("has records of scope [{written}] and of a scope over it"),
            );
        }
    }
    Ok(scopes)
}

pub fn scope_count_error(
    name: &str,
    key: &str,
    count: Option<f64>,
    subjects: f64,
) -> Option<OverlayError> {
    match count {
        None | Some(0.0) => Some(OverlayError::new(
            "O1",
            name,
            format!("has scope [{key}], over no subject of its kind"),
        )),
        Some(count) if count != subjects => Some(OverlayError::new(
            "O2",
            name,
            format!(
                "has {} subjects where scope [{key}] has {}",
                number(subjects),
                number(count)
            ),
        )),
        Some(_) => None,
    }
}

/// `graphOverlayValueCheck`: a subject's value as read, each of its values one its spec accepts (O3).
pub struct ValueCheck<'a> {
    name: &'a str,
    repeatable: bool,
    value: &'a Type,
    checked: HashMap<Id, Result<(), Refused>>,
}

#[derive(Clone, Copy)]
enum Refused {
    NoList,
    Value,
    Order,
}

impl Refused {
    fn detail(self) -> &'static str {
        match self {
            Refused::NoList => "holds no list of values",
            Refused::Value => "holds a value its spec refuses",
            Refused::Order => "holds values out of order or repeated",
        }
    }
}

impl<'a> ValueCheck<'a> {
    pub fn new(overlay: &'a Registered<'a>) -> ValueCheck<'a> {
        ValueCheck {
            name: overlay.name,
            repeatable: overlay.repeatable,
            value: &overlay.value,
            checked: HashMap::default(),
        }
    }

    pub fn check(&mut self, pool: &Pool, raw: Id) -> Result<(), OverlayError> {
        let found = match self.checked.get(&raw) {
            Some(&known) => known,
            None => {
                let found = self.checked_now(pool, raw);
                self.checked.insert(raw, found);
                found
            }
        };
        found.map_err(|refused| OverlayError::new("O3", self.name, refused.detail()))
    }

    fn checked_now(&self, pool: &Pool, raw: Id) -> Result<(), Refused> {
        let one = [raw];
        let elements: &[Id] = if self.repeatable {
            match pool.as_array(raw) {
                Some(listed) if !listed.is_empty() => listed,
                _ => return Err(Refused::NoList),
            }
        } else {
            &one
        };
        if !elements
            .iter()
            .all(|&element| self.value.accepts(pool, element))
        {
            return Err(Refused::Value);
        }
        if self.repeatable {
            let mut ascending = Ascending::default();
            if !elements
                .iter()
                .all(|&element| ascending.next(pool, element))
            {
                return Err(Refused::Order);
            }
        }
        Ok(())
    }
}

/// A document's overlay records as read, before any value is read.
pub struct Document {
    pub owners: Owners,
    pub pool: Pool,
    pub records: OverlayRecords,
}

/// Reads the declaration, chunk and overlay blocks of a document's text.
pub fn read_document(
    spec: &Spec,
    text: &str,
    registry: &Registry,
    built_ins: impl Into<Arc<Registry>>,
    kept: Kept,
) -> Read<Result<Document, OverlayError>> {
    let mut owners = match Owners::of(registry, built_ins) {
        Ok(owners) => owners,
        Err(problem) => return Err(Refusal::Fail(crate::work::Fail::Error(problem))),
    };
    let mut pool = Pool::default();
    let written = read_written(spec, text, &mut pool, kept)?;
    Ok(
        overlay_records(spec, &written, &pool, &mut owners).map(|records| Document {
            owners,
            pool,
            records,
        }),
    )
}

/// The host's limits on loading, as `GraphOverlayLoadOptions` gives them.
#[derive(Clone, Copy, Debug)]
pub struct LoadOptions {
    pub item_budget: Option<f64>,
    pub tree_budget: f64,
}

impl Default for LoadOptions {
    fn default() -> Self {
        LoadOptions {
            item_budget: None,
            tree_budget: f64::INFINITY,
        }
    }
}

/// One overlay's records as loaded: each in its form, by the rank of its scope.
pub struct LoadedRecord {
    pub scope: Vec<i32>,
    pub reading: Reading,
}

pub struct LoadedOverlay {
    pub key: String,
    pub kind: String,
    pub repeatable: bool,
    pub records: Vec<LoadedRecord>,
    pub valued: usize,
    depth: usize,
    // Each record's index by its scope, and the lengths scopes have, shortest first.
    scopes: HashTable<usize>,
    lengths: Vec<usize>,
    // Of the records whose scope is one subject's path, the first by the
    // path's scope; walk order puts the others with that scope after it.
    singles: HashTable<usize>,
    seed: RandomState,
}

impl LoadedOverlay {
    fn new(
        (key, kind, repeatable, records): ReadOverlay,
        depth: usize,
        valued: usize,
    ) -> Read<LoadedOverlay> {
        let seed = RandomState::default();
        let mut scopes = HashTable::new();
        let mut lengths = Vec::new();
        let mut singles = HashTable::new();
        let scope_of = |&at: &usize| seed.hash_one(records[at].scope.as_slice());
        let above_of = |&at: &usize| seed.hash_one(&records[at].scope[..depth - 1]);
        for (at, LoadedRecord { scope, .. }) in records.iter().enumerate() {
            scopes.insert_unique(scope_of(&at), at, scope_of);
            if !lengths.contains(&scope.len()) {
                lengths.push(scope.len());
            }
            let Some((_, above)) = scope.split_last().filter(|_| scope.len() == depth) else {
                continue;
            };
            let same = |&first: &usize| {
                let scope = &records[first].scope;
                scope.len() == depth && &scope[..depth - 1] == above
            };
            let hash = above_of(&at);
            if singles.find(hash, same).is_none() {
                singles.insert_unique(hash, at, above_of);
            } else if !at.checked_sub(1).is_some_and(|before| same(&before)) {
                return Err(Fail::Error(format!("{key}'s records of one scope are apart")).into());
            }
        }
        lengths.sort_unstable();
        Ok(LoadedOverlay {
            key,
            kind,
            repeatable,
            records,
            valued,
            depth,
            scopes,
            lengths,
            singles,
            seed,
        })
    }

    fn at_scope(&self, scope: &[i32]) -> Option<usize> {
        let same = |&at: &usize| self.records[at].scope == scope;
        self.scopes.find(self.seed.hash_one(scope), same).copied()
    }

    // The record whose scope `path` starts with.
    fn covering(&self, path: &[i32]) -> Option<&LoadedRecord> {
        self.lengths
            .iter()
            .take_while(|&&length| length <= path.len())
            .find_map(|&length| self.at_scope(&path[..length]))
            .map(|at| &self.records[at])
    }

    // The records whose scope is one subject's path under `prefix`, in walk order.
    fn singles_under<'a>(&'a self, prefix: &'a [i32]) -> impl Iterator<Item = &'a LoadedRecord> {
        let under = |record: &&LoadedRecord| {
            record.scope.len() == self.depth && record.scope[..self.depth - 1] == *prefix
        };
        let same = |&at: &usize| under(&&self.records[at]);
        let first = match prefix.len() + 1 == self.depth {
            true => self.singles.find(self.seed.hash_one(prefix), same),
            false => None,
        };
        first
            .map_or(&[][..], |&first| &self.records[first..])
            .iter()
            .take_while(under)
    }

    fn values_of(&self, pool: &Pool, reading: &Reading, k: usize) -> Vec<Id> {
        held(self.repeatable, pool, &reading.listed[k]).to_vec()
    }
}

fn overlay_at(overlays: &[LoadedOverlay], at: usize) -> Read<&LoadedOverlay> {
    overlays
        .get(at)
        .ok_or_else(|| Fail::Error(format!("No overlay at {at}")).into())
}

/// The values a subject's `value` holds: a repeatable overlay's each, in
/// canonical order.
pub fn held<'a>(repeatable: bool, pool: &'a Pool, value: &'a Id) -> &'a [Id] {
    match repeatable {
        true => pool.as_array(*value).unwrap_or(&[]),
        false => std::slice::from_ref(value),
    }
}

/// A document's overlays as read: each record in its form over the values
/// its subjects use, each distinct value held once.
pub struct Loaded {
    pub owners: Owners,
    pub values: Pool,
    pub overlays: Vec<LoadedOverlay>,
    pub trees: Trees,
    /// Each declaration record's members, by its index in the block.
    pub declarations: Vec<(usize, DeclarationMembers)>,
    /// The declarations and undeclared records it skipped (E3).
    pub unknown: UnknownParts,
}

/// A document's overlays over the nodes `records` numbers as the document
/// does: the registry's by their names, every other declared or built-in one
/// by its key; refuses text I-JSON refuses and the first record the overlay
/// checks refuse.
pub fn load(
    spec: Arc<Spec>,
    json: &[u8],
    records: Arc<Records>,
    registry: &Registry,
    built_ins: impl Into<Arc<Registry>>,
    options: LoadOptions,
) -> Read<Loaded> {
    let text = text_break(json)?;
    let Document {
        owners,
        mut pool,
        records: mut overlay,
    } = read_document(&spec, text, registry, built_ins, Kept::Whole)?.map_err(Refusal::Overlay)?;
    let budget = match options.item_budget {
        Some(budget) => budget,
        None => item_budget(text)?,
    };
    let graph = Graph::new(&spec, records);
    let mut trees = Trees::new(spec.clone(), graph, TreeMeter::new(options.tree_budget));
    let read = read_overlays(&spec, &owners, &overlay, &mut pool, &mut trees, budget);
    let read = read.map_err(|refusal| match refusal {
        Refusal::Overlay(error) => Refusal::Overlay(owners.written_error(&error)),
        other => other,
    })?;
    let mut values = Pool::default();
    let mut copied: HashMap<Id, Id> = HashMap::default();
    let placeholder = values.null()?;
    let mut overlays = Vec::with_capacity(read.len());
    for (key, kind, repeatable, mut loaded) in read {
        let mut valued = 0;
        let depth = trees.depth(&kind)?;
        for LoadedRecord { reading, .. } in &mut loaded {
            let mut used = vec![false; reading.listed.len()];
            for k in reading.used() {
                used[k] = true;
            }
            for (k, value) in reading.listed.iter_mut().enumerate() {
                *value = if used[k] {
                    match copied.get(value) {
                        Some(&known) => known,
                        None => {
                            let into = values.copy(&pool, *value)?;
                            copied.insert(*value, into);
                            into
                        }
                    }
                } else {
                    placeholder
                };
            }
            reading.shrink_to_fit();
            valued += reading.valued;
        }
        overlays.push(LoadedOverlay::new(
            (key, kind, repeatable, loaded),
            depth,
            valued,
        )?);
    }
    drop(pool);
    values.drop_index();
    values.shrink_to_fit();
    trees.settle();
    Ok(Loaded {
        owners,
        values,
        overlays,
        trees,
        declarations: std::mem::take(&mut overlay.members),
        unknown: overlay.unknown,
    })
}

type ReadOverlay = (String, String, bool, Vec<LoadedRecord>);

fn read_overlays(
    spec: &Spec,
    owners: &Owners,
    overlay: &OverlayRecords,
    pool: &mut Pool,
    trees: &mut Trees,
    budget: f64,
) -> Read<Vec<ReadOverlay>> {
    let mut reader = RecordReader::new(pool, &overlay.chunks, budget);
    let mut items = ItemReader::default();
    prepare_items(owners, &overlay.scoped, &mut reader, &mut items)?;
    let mut loaded = Vec::new();
    for overlay in registered(owners, &overlay.scoped) {
        let (name, subject) = (overlay.name, &overlay.subject);
        let type_ = overlay.subject_type();
        let depth = trees.depth(subject)?;
        let scopes = scopes_of(
            name,
            depth,
            overlay.records,
            &mut reader,
            &mut |reader, record| read_record(reader, &mut items, name, &type_, record),
            &|scope| scope_positions(spec, &trees.graph, subject, scope),
        )?;
        for ReadScope {
            scope,
            written,
            subjects,
            ..
        } in &scopes
        {
            let count = trees.count(subject, scope)?;
            if let Some(error) = scope_count_error(name, written, count, *subjects) {
                return Err(Refusal::Overlay(error));
            }
        }
        let mut ranked = Vec::with_capacity(scopes.len());
        for read in scopes {
            let ranks = trees.ranks(subject, &read.scope)?;
            ranked.push((ranks, read));
        }
        ranked.sort_by(|(x, _), (y, _)| x.cmp(y));
        let mut check = ValueCheck::new(&overlay);
        let mut records = Vec::with_capacity(ranked.len());
        for (_, ReadScope { scope, reading, .. }) in ranked {
            for k in reading.used() {
                check
                    .check(reader.pool_ref(), reading.listed[k])
                    .map_err(Refusal::Overlay)?;
            }
            records.push(LoadedRecord { scope, reading });
        }
        loaded.push((
            name.to_string(),
            subject.clone(),
            overlay.repeatable,
            records,
        ));
    }
    items.finish(&mut reader, true)?;
    Ok(loaded)
}

/// Visits a subject's path and value, given the pool the value is in.
pub type Visit<'a> = dyn FnMut(&Pool, &[i32], Id) -> Read<()> + 'a;

impl Loaded {
    pub fn overlay(&self, key: &str) -> Option<&LoadedOverlay> {
        self.overlays.iter().find(|overlay| overlay.key == key)
    }

    /// The dependencies loading and lookups since have read (`TreeMeter`).
    pub fn tree_reads(&self) -> f64 {
        self.trees.meter.used
    }

    /// The index in `overlays` of the overlay `key` names.
    pub fn index(&self, key: &str) -> Option<usize> {
        self.overlays.iter().position(|overlay| overlay.key == key)
    }

    /// The overlay at `at`, refused where there is none.
    pub fn overlay_at(&self, at: usize) -> Read<&LoadedOverlay> {
        overlay_at(&self.overlays, at)
    }

    /// Each subject's path and value as read, in walk order.
    pub fn each(&mut self, key: &str, visit: &mut dyn FnMut(&[i32], Id) -> Read<()>) -> Read<()> {
        match self.index(key) {
            Some(at) => self.each_at(at, &mut |_, path, value| visit(path, value)),
            None => Ok(()),
        }
    }

    /// Like `each`, for the overlay at `at`, with the pool its values are in.
    pub fn each_at(&mut self, at: usize, visit: &mut Visit<'_>) -> Read<()> {
        let overlay = overlay_at(&self.overlays, at)?;
        for LoadedRecord { scope, reading } in &overlay.records {
            for position in reading.positions() {
                let Some(k) = reading.index_at(position) else {
                    continue;
                };
                let path = self.trees.path_at(&overlay.kind, scope, position)?;
                visit(&self.values, &path, reading.listed[k])?;
            }
        }
        Ok(())
    }

    /// The values of the subject `path` names, by positions, of the overlay
    /// at `at`: a repeatable overlay's each, in canonical order; none for no value.
    pub fn values(&mut self, at: usize, path: &[i32]) -> Read<Option<Vec<Id>>> {
        let overlay = overlay_at(&self.overlays, at)?;
        if path.len() != overlay.depth {
            return Ok(None);
        }
        let Some(LoadedRecord { scope, reading }) = overlay.covering(path) else {
            return Ok(None);
        };
        let Some(position) = self.trees.offset(&overlay.kind, scope, path)? else {
            return Ok(None);
        };
        Ok(reading
            .index_at(position)
            .map(|k| overlay.values_of(&self.values, reading, k)))
    }

    /// The subjects under the scope `prefix`, one level short of a path, of
    /// the overlay at `at`: each one's last position and its values, in walk order.
    pub fn under(&mut self, at: usize, prefix: &[i32]) -> Read<Vec<(i32, Vec<Id>)>> {
        let mut found = Vec::new();
        let overlay = overlay_at(&self.overlays, at)?;
        if prefix.len() + 1 != overlay.depth {
            return Ok(found);
        }
        let Some(LoadedRecord { scope, reading }) = overlay.covering(prefix) else {
            for LoadedRecord { scope, reading } in overlay.singles_under(prefix) {
                if let (Some(&last), Some(k)) = (scope.last(), reading.index_at(0.0)) {
                    found.push((last, overlay.values_of(&self.values, reading, k)));
                }
            }
            return Ok(found);
        };
        let Some(base) = self.trees.offset(&overlay.kind, scope, prefix)? else {
            return Ok(found);
        };
        let children = self.trees.children(&overlay.kind, prefix)?;
        for (offset, &child) in children.iter().enumerate() {
            if let Some(k) = reading.index_at(base + offset as f64) {
                found.push((child, overlay.values_of(&self.values, reading, k)));
            }
        }
        Ok(found)
    }
}

// Leaves out `trees`, whose caches grow as values are looked up.
impl HeapBytes for Loaded {
    fn heap_bytes(&self) -> usize {
        self.values.heap_bytes()
            + self.declarations.heap_bytes()
            + self.overlays.capacity() * size_of::<LoadedOverlay>()
            + self
                .overlays
                .iter()
                .map(|overlay| {
                    overlay.key.heap_bytes()
                        + overlay.kind.heap_bytes()
                        + overlay.scopes.allocation_size()
                        + overlay.lengths.heap_bytes()
                        + overlay.singles.allocation_size()
                        + overlay.records.capacity() * size_of::<LoadedRecord>()
                        + overlay
                            .records
                            .iter()
                            .map(|record| record.scope.heap_bytes() + record.reading.heap_bytes())
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
}

// A host loads off its main thread and hands the result back.
const _: fn() = || {
    fn sent<T: Send>() {}
    sent::<Loaded>();
};
