use std::hash::BuildHasher;
use std::sync::Arc;

use foldhash::fast::RandomState;
use hashbrown::HashTable;

use crate::overlay::chunks::{MAX_VALUE_DEPTH, deeper};
use crate::overlay::declarations::{ReadDeclarations, read_declarations};
use crate::overlay::error::{Read, refused};
use crate::overlay::json::{Id, Pool};
use crate::overlay::owners::Owners;
use crate::overlay::registry::{Declaration, Registry, declaration_block};
use crate::overlay::subject_graph::Graph;
use crate::overlay::trees::{TreeMeter, Trees};
use crate::overlay::write::laid_out::{ByKind, Subjects, add_by_kind, layouts_of};
use crate::overlay::write::texts::Texts;
use crate::overlay::write::write_overlays;
use crate::store::{Numbering, Pieces, Store};
use crate::util::i_json::i_json_text;
use crate::util::seeded::HashMap;
use crate::work::{Done, Fail, error};

pub type ValueCopies = HashMap<Id, Id>;

// `text` as a value of `values`; `what` names it in a refusal.
fn parse(values: &mut Pool, what: impl Fn() -> String, text: &str) -> Read<Id> {
    if let Err(problem) = i_json_text(text.as_bytes()) {
        return Err(Fail::Text(format!("{} text: {problem}", what())).into());
    }
    Ok(values
        .parse(text)?
        .map_err(|problem| Fail::Text(format!("{} text: is no JSON: {problem}", what())))?)
}

// One overlay's subjects, numbered in the order they were first given a
// value: each one's path of nodes, its first value and, for a repeatable
// overlay, its other distinct values.
#[derive(Default)]
struct Overlay {
    width: usize,
    paths: Vec<i32>,
    first: Vec<Id>,
    more: HashMap<u32, Vec<Id>>,
    ids: HashTable<u32>,
    // Subjects by the path of their scope, built for `under` until a subject is added or dropped.
    scopes: Option<HashMap<Vec<i32>, Vec<u32>>>,
}

impl Overlay {
    fn len(&self) -> usize {
        self.first.len()
    }

    fn path(&self, id: u32) -> &[i32] {
        let start = id as usize * self.width;
        &self.paths[start..start + self.width]
    }

    fn find(&self, seed: &RandomState, path: &[i32]) -> Option<u32> {
        self.find_hashed(seed.hash_one(path), path)
    }

    fn find_hashed(&self, hash: u64, path: &[i32]) -> Option<u32> {
        let paths = &self.paths;
        let width = self.width;
        self.ids
            .find(hash, |&id| {
                &paths[id as usize * width..(id as usize + 1) * width] == path
            })
            .copied()
    }

    fn add(&mut self, seed: &RandomState, hash: u64, path: &[i32], value: Id) -> u32 {
        let id = self.first.len() as u32;
        self.paths.extend_from_slice(path);
        self.first.push(value);
        let Overlay {
            paths, ids, width, ..
        } = self;
        let width = *width;
        ids.insert_unique(hash, id, |&known| {
            seed.hash_one(&paths[known as usize * width..(known as usize + 1) * width])
        });
        id
    }

    fn values(&self, id: u32) -> impl Iterator<Item = Id> + '_ {
        std::iter::once(self.first[id as usize])
            .chain(self.more.get(&id).into_iter().flatten().copied())
    }

    fn truncate(&mut self, seed: &RandomState, len: usize) {
        for id in (len..self.len()).map(|id| id as u32) {
            let hash = seed.hash_one(self.path(id));
            if let Ok(entry) = self.ids.find_entry(hash, |&known| known == id) {
                entry.remove();
            }
            self.more.remove(&id);
        }
        if len < self.len() {
            self.scopes = None;
        }
        self.paths.truncate(len * self.width);
        self.first.truncate(len);
    }
}

// What an atomic batch found, to restore on its refusal.
struct Batch {
    lens: Vec<usize>,
    // Each value added to a subject held before the batch, by overlay and subject.
    more: Vec<(usize, u32)>,
    cuts: usize,
    named: usize,
}

/// Overlay values set on a store's subjects, each overlay by the index of
/// its owner in `owners`.
pub struct Held {
    owners: Owners,
    values: Pool,
    overlays: Vec<Overlay>,
    // The host's keys of owners not in its registry.
    aliases: HashMap<String, usize>,
    seed: RandomState,
    batch: Option<Batch>,
    // The store's roll-backs when the last value was set, and one past the
    // highest node the values name: nodes a later roll-back may not drop.
    cuts: usize,
    named: usize,
    // The last value `hold` found its overlay's type to accept, by overlay.
    accepted: Option<(usize, Id)>,
}

/// A subject's values, a repeatable overlay's in the order of their canonical JSON (§6).
pub struct HeldValues<'a> {
    pub path: &'a [i32],
    pub values: Vec<Id>,
}

// An overlay's subject values by subject, asked in walk order by their path of positions.
struct Walked<'a> {
    overlay: &'a Overlay,
    seed: &'a RandomState,
    order: &'a [i32],
    values: &'a [Id],
    nodes: Vec<i32>,
    matched: usize,
}

impl Subjects for &mut Walked<'_> {
    fn value(&mut self, path: &[i32]) -> Option<Id> {
        self.nodes.clear();
        self.nodes
            .extend(path.iter().map(|&position| self.order[position as usize]));
        let id = self.overlay.find(self.seed, &self.nodes)?;
        self.matched += 1;
        Some(self.values[id as usize])
    }
}

// A subject's values, in the order of their canonical JSON (§6).
fn sorted(pool: &Pool, held: &Overlay, id: u32, texts: &mut Texts) -> Vec<Id> {
    let mut values: Vec<Id> = held.values(id).collect();
    if values.len() > 1 {
        texts.sort(pool, &mut values);
    }
    values
}

impl Held {
    pub fn new(registry: &Registry, built_ins: impl Into<Arc<Registry>>) -> Result<Held, String> {
        Ok(Held {
            owners: Owners::of(registry, built_ins)?,
            values: Pool::default(),
            overlays: Vec::new(),
            aliases: HashMap::default(),
            seed: RandomState::default(),
            batch: None,
            cuts: 0,
            named: 0,
            accepted: None,
        })
    }

    fn intact(&self, store: &Store) -> Done<()> {
        if !store.intact(self.cuts, self.named) {
            return error("The store rolled back nodes overlay values name");
        }
        Ok(())
    }

    /// The overlay a host's key names: a registry's overlay by its name, or
    /// one `own` gave the key.
    pub fn overlay(&self, key: &str) -> Option<usize> {
        if let Some(&at) = self.aliases.get(key) {
            return Some(at);
        }
        let at = self.owners.index(key)?;
        let owner = &self.owners.all()[at];
        (owner.registered && matches!(owner.spec, Declaration::Overlay { .. })).then_some(at)
    }

    /// Gives `key`, a host's key of no registry overlay, to the overlay
    /// declared at `at` in `declarations`, a declaration block's JSON text
    /// by members' names; or, with none, to the built-in overlay `name`.
    pub fn own(
        &mut self,
        key: &str,
        name: &str,
        declarations: Option<(&str, usize)>,
        store: &Store,
    ) -> Done<usize> {
        let at = match declarations {
            Some((records, at)) => {
                let members = declaration_block(records, "declaration")
                    .map_err(|problem| Fail::Error(problem.0))?;
                let subjects: Vec<String> = store
                    .spec()
                    .subjects
                    .iter()
                    .map(|subject| subject.name.clone())
                    .collect();
                let ReadDeclarations { read, skipped } =
                    read_declarations(&members, &subjects, &self.owners.built_ins)
                        .map_err(|problem| Fail::Error(problem.message()))?;
                if skipped.iter().any(|each| each.at == at as u64) {
                    return error(format!(
                        "Declaration {at} is of a subject kind or type this writer does not know"
                    ));
                }
                let Some((_, declared, _)) = read.into_iter().find(|(index, ..)| *index == at)
                else {
                    return error(format!("The declarations have no declaration {at}"));
                };
                if declared.name != name {
                    return error(format!(
                        "Declaration {at} declares {}, not {name}",
                        declared.name
                    ));
                }
                self.owners.declared_at(&declared)
            }
            None => match self.owners.built_in_at(name) {
                Some(at) => at,
                None => return error(format!("Overlay {name} is no built-in")),
            },
        };
        if !matches!(self.owners.all()[at].spec, Declaration::Overlay { .. }) {
            return error(format!(
                "{name} is a shared type, not an overlay of subjects"
            ));
        }
        match self.aliases.get(key) {
            Some(&known) if known != at => error(format!("Key {key} names another overlay")),
            Some(_) => Ok(at),
            None if self
                .owners
                .index(key)
                .is_some_and(|known| self.owners.all()[known].registered) =>
            {
                error(format!("Key {key} names a registry's overlay"))
            }
            None => {
                self.aliases.insert(key.to_string(), at);
                Ok(at)
            }
        }
    }

    fn overlay_spec(&self, overlay: usize) -> Done<(&str, &str)> {
        match self.owners.all().get(overlay) {
            Some(owner) => match &owner.spec {
                Declaration::Overlay { subject, .. } => Ok((subject, &owner.key)),
                Declaration::Shared { .. } => {
                    error(format!("Overlay {} is a shared type", owner.name))
                }
            },
            None => error(format!("No overlay {overlay}")),
        }
    }

    /// A value of the overlay `key` for the subject `path` names.
    pub fn set(&mut self, store: &Store, key: &str, path: &[i32], value: &str) -> Read<()> {
        let Some(overlay) = self.overlay(key) else {
            return Ok(error(format!("No overlay {key}"))?);
        };
        self.set_at(store, overlay, path, value)
    }

    /// A value, as JSON text, of `overlay` for the subject `path` names.
    /// Refuses one its type refuses or nesting too deep, a second for one
    /// subject of a single-valued overlay (O3), and any once the store has
    /// rolled back nodes values name.
    pub fn set_at(&mut self, store: &Store, overlay: usize, path: &[i32], value: &str) -> Read<()> {
        self.subject_of(store, overlay, path)?;
        let Held { owners, values, .. } = self;
        let key = &owners.all()[overlay].key;
        let value = parse(
            values,
            || format!("Overlay {} value", owners.written(key)),
            value,
        )?;
        self.hold(overlay, path, value)
    }

    /// The pool's value of `text`, held for `set_value`, so a text set on
    /// many subjects is read once.
    pub fn value(&mut self, text: &str) -> Read<u32> {
        Ok(parse(&mut self.values, || "Value".into(), text)?.index() as u32)
    }

    /// Like `set_at`, for a value `value` numbered.
    pub fn set_value(
        &mut self,
        store: &Store,
        overlay: usize,
        path: &[i32],
        value: u32,
    ) -> Read<()> {
        self.subject_of(store, overlay, path)?;
        let Some(value) = self.values.id(value) else {
            return Ok(error(format!("No value {value}"))?);
        };
        self.hold(overlay, path, value)
    }

    /// Like `set_value`, for values of another pool, such as a loaded
    /// document's. `copies` maps values of `from` copied already, so it
    /// lasts one change: a write drops what it interns.
    pub fn adopt(
        &mut self,
        store: &Store,
        overlay: usize,
        path: &[i32],
        from: &Pool,
        values: &[Id],
        copies: &mut ValueCopies,
    ) -> Read<()> {
        self.subject_of(store, overlay, path)?;
        let mut copied = values
            .iter()
            .map(|&value| self.copied(from, value, copies))
            .collect::<Done<Vec<Id>>>()?;
        copied.sort_unstable();
        copied.dedup();
        self.hold_all(overlay, path, &copied)
    }

    // Large values many subjects share are copied, and so hashed, once.
    fn copied(&mut self, from: &Pool, value: Id, copies: &mut ValueCopies) -> Done<Id> {
        if let Some(&copy) = copies.get(&value) {
            return Ok(copy);
        }
        let copy = self.values.copy(from, value)?;
        copies.insert(value, copy);
        Ok(copy)
    }

    /// Runs `change` in a batch of its own, so a refusal keeps none of it; or,
    /// inside an open batch, leaves undoing it to that batch's roll-back.
    pub fn atomically(&mut self, change: impl FnOnce(&mut Held) -> Read<()>) -> Read<()> {
        if self.batch.is_some() {
            return change(self);
        }
        self.begin()?;
        match change(self) {
            Ok(()) => Ok(self.commit()?),
            Err(refusal) => {
                self.roll_back()?;
                Err(refusal)
            }
        }
    }

    // Refuses unless the store is intact and `path` names a subject of `overlay`.
    fn subject_of(&mut self, store: &Store, overlay: usize, path: &[i32]) -> Read<()> {
        self.intact(store)?;
        self.cuts = store.cuts();
        let (subject, key) = self.overlay_spec(overlay)?;
        self.subject_path(store, subject, key, path)
    }

    fn subject_path(&self, store: &Store, subject: &str, key: &str, path: &[i32]) -> Read<()> {
        let name = || self.owners.written(key);
        let spec = store.spec();
        let Some(kinds) = spec.subject(subject).map(|subject| &subject.kinds) else {
            return Ok(error(format!("No subject kind {subject}"))?);
        };
        if path.len() != kinds.len() {
            return Ok(error(format!(
                "Overlay {} names a subject by {} nodes",
                name(),
                path.len()
            ))?);
        }
        for (&node, kind) in path.iter().zip(kinds) {
            let named = usize::try_from(node).is_ok_and(|at| at < store.size())
                && spec.kinds[store.records().kind_of(node) as usize].name == *kind;
            if !named {
                return Ok(error(format!(
                    "Overlay {} names {node} as a {kind}",
                    name()
                ))?);
            }
        }
        Ok(())
    }

    fn hold(&mut self, overlay: usize, path: &[i32], value: Id) -> Read<()> {
        self.hold_all(overlay, path, &[value])
    }

    // Holds distinct values of the pool, each checked against its overlay's
    // type before any is held, so a refusal holds none.
    fn hold_all(&mut self, overlay: usize, path: &[i32], values: &[Id]) -> Read<()> {
        let owner = &self.owners.all()[overlay];
        let Declaration::Overlay {
            subject,
            repeatable,
            value: type_,
            ..
        } = &owner.spec
        else {
            unreachable!("values are held only for overlays");
        };
        let name = || self.owners.written(&owner.key);
        for &value in values {
            if self.accepted == Some((overlay, value)) {
                continue;
            }
            if self.values.depth(value) > MAX_VALUE_DEPTH as usize - usize::from(*repeatable) {
                return deeper(&name());
            }
            if !type_.accepts(&self.values, value) {
                let detail = format!("refuses the value {}", self.values.canonical(value));
                return refused("O3", name(), detail);
            }
            self.accepted = Some((overlay, value));
        }
        let Some(&first) = values.first() else {
            return Ok(());
        };
        let two = || refused("O3", name(), format!("has two values for one {subject}"));
        if !repeatable && values.len() > 1 {
            return two();
        }
        if self.overlays.len() <= overlay {
            self.overlays.resize_with(overlay + 1, Overlay::default);
        }
        let held = &mut self.overlays[overlay];
        held.width = path.len();
        let hash = self.seed.hash_one(path);
        let Some(id) = held.find_hashed(hash, path) else {
            let id = held.add(&self.seed, hash, path, first);
            if values.len() > 1 {
                held.more.insert(id, values[1..].to_vec());
            }
            held.scopes = None;
            self.name(path);
            return Ok(());
        };
        let fresh: Vec<Id> = if let [value] = values {
            let known = held.values(id).any(|known| known == *value);
            if known { Vec::new() } else { vec![*value] }
        } else {
            let mut known: Vec<Id> = held.values(id).collect();
            known.sort_unstable();
            values
                .iter()
                .filter(|value| known.binary_search(value).is_err())
                .copied()
                .collect()
        };
        if fresh.is_empty() {
            return Ok(());
        }
        if !repeatable {
            return two();
        }
        if let Some(batch) = &mut self.batch
            && (id as usize) < batch.lens.get(overlay).copied().unwrap_or(0)
        {
            batch
                .more
                .extend(std::iter::repeat_n((overlay, id), fresh.len()));
        }
        held.more.entry(id).or_default().extend(fresh);
        self.name(path);
        Ok(())
    }

    fn name(&mut self, path: &[i32]) {
        let highest = path.iter().map(|&node| node as usize + 1).max();
        self.named = self.named.max(highest.unwrap_or(0));
    }

    /// Starts an atomic batch: values set until `commit` are kept only if
    /// `roll_back` does not drop them.
    pub fn begin(&mut self) -> Done<()> {
        if self.batch.is_some() {
            return error("An atomic write takes no other");
        }
        self.batch = Some(Batch {
            lens: self.overlays.iter().map(Overlay::len).collect(),
            more: Vec::new(),
            cuts: self.cuts,
            named: self.named,
        });
        Ok(())
    }

    pub fn commit(&mut self) -> Done<()> {
        match self.batch.take() {
            Some(_) => Ok(()),
            None => error("No atomic write is open"),
        }
    }

    /// Drops every value the open batch set, leaving the values as they were.
    pub fn roll_back(&mut self) -> Done<()> {
        let Some(batch) = self.batch.take() else {
            return error("No atomic write is open");
        };
        for (overlay, held) in self.overlays.iter_mut().enumerate() {
            held.truncate(&self.seed, batch.lens.get(overlay).copied().unwrap_or(0));
        }
        for &(overlay, id) in batch.more.iter().rev() {
            let held = &mut self.overlays[overlay];
            if let Some(more) = held.more.get_mut(&id) {
                more.pop();
                if more.is_empty() {
                    held.more.remove(&id);
                }
            }
        }
        self.cuts = batch.cuts;
        self.named = batch.named;
        Ok(())
    }

    pub fn pool(&self) -> &Pool {
        &self.values
    }

    /// How many subjects hold a value of `overlay`.
    pub fn size(&self, overlay: usize) -> usize {
        self.overlays.get(overlay).map_or(0, Overlay::len)
    }

    pub fn holds(&self, overlay: usize, path: &[i32]) -> bool {
        self.overlays
            .get(overlay)
            .is_some_and(|held| held.find(&self.seed, path).is_some())
    }

    /// The values of `overlay` the subject `path` holds, if any.
    pub fn values(&self, overlay: usize, path: &[i32]) -> Option<Vec<Id>> {
        let held = self.overlays.get(overlay)?;
        let id = held.find(&self.seed, path)?;
        Some(sorted(&self.values, held, id, &mut Texts::default()))
    }

    /// Each subject of `overlay` and its values, in the order they were first set.
    pub fn subjects(&self, overlay: usize) -> impl Iterator<Item = HeldValues<'_>> + '_ {
        let held = self.overlays.get(overlay);
        let mut texts = Texts::default();
        (0..held.map_or(0, Overlay::len) as u32).filter_map(move |id| {
            let held = held?;
            Some(HeldValues {
                path: held.path(id),
                values: sorted(&self.values, held, id, &mut texts),
            })
        })
    }

    /// Each subject's path of nodes, in the order they were first set.
    pub fn paths(&self, overlay: usize) -> impl Iterator<Item = &[i32]> + '_ {
        let held = self.overlays.get(overlay);
        (0..held.map_or(0, Overlay::len) as u32).filter_map(move |id| Some(held?.path(id)))
    }

    /// The subjects of `overlay` under the scope `prefix`, by their last node.
    pub fn under(&mut self, overlay: usize, prefix: &[i32]) -> Vec<(i32, Vec<Id>)> {
        let Some(held) = self.overlays.get_mut(overlay) else {
            return Vec::new();
        };
        if held.width != prefix.len() + 1 {
            return Vec::new();
        }
        if held.scopes.is_none() {
            let mut scopes: HashMap<Vec<i32>, Vec<u32>> = HashMap::default();
            for id in 0..held.len() as u32 {
                let path = held.path(id);
                scopes
                    .entry(path[..path.len() - 1].to_vec())
                    .or_default()
                    .push(id);
            }
            held.scopes = Some(scopes);
        }
        let held = &self.overlays[overlay];
        let ids = held
            .scopes
            .as_ref()
            .and_then(|scopes| scopes.get(prefix))
            .map_or(&[][..], Vec::as_slice);
        ids.iter()
            .map(|&id| {
                (
                    held.path(id)[prefix.len()],
                    sorted(&self.values, held, id, &mut Texts::default()),
                )
            })
            .collect()
    }

    /// The values of `from`'s overlay `overlay`, set on `from_store`, held
    /// here as `into`'s, each node a value names as `nodes` maps it, checked
    /// against `into`'s type.
    pub fn copy(
        &mut self,
        store: &Store,
        from: &Held,
        from_store: &Store,
        overlay: usize,
        into: usize,
        nodes: &[i32],
    ) -> Read<()> {
        from.intact(from_store)?;
        self.overlay_spec(into)?;
        self.atomically(|this| {
            let Some(held) = from.overlays.get(overlay) else {
                return Ok(());
            };
            let mut copies = ValueCopies::default();
            let mut values = Vec::new();
            let mut path = Vec::with_capacity(held.width);
            for id in 0..held.len() as u32 {
                path.clear();
                for &node in held.path(id) {
                    match nodes.get(node as usize) {
                        Some(&mapped) if mapped >= 0 => path.push(mapped),
                        _ => return Ok(error(format!("Node {node} is not reached"))?),
                    }
                }
                this.subject_of(store, into, &path)?;
                values.clear();
                for value in held.values(id) {
                    values.push(this.copied(&from.values, value, &mut copies)?);
                }
                this.hold_all(into, &path, &values)?;
            }
            Ok(())
        })
    }

    /// The store's micrograph with the values held, in pieces (§8). Refuses
    /// values of subjects the document has no path for, while an atomic
    /// batch is open, or once the store has rolled back nodes values name.
    pub fn write(&mut self, store: &mut Store) -> Read<Pieces> {
        if self.batch.is_some() {
            return Ok(error("An atomic write is open")?);
        }
        self.intact(store)?;
        store.refuse_unknown()?;
        // What the writer interns is its own: no value held names it.
        let mark = self.values.mark();
        let pieces = self.laid_out(store);
        self.values.truncate(mark);
        pieces
    }

    fn laid_out(&mut self, store: &mut Store) -> Read<Pieces> {
        let numbering = store.numbering(store.size())?;
        let records = store.prefix(store.size())?.numbered_records(&numbering)?;
        let spec = store.shared_spec().clone();
        let order: Vec<i32> = numbering.order(&spec).collect();
        let graph = Graph::new(&spec, records);
        let mut trees = Trees::new(spec.clone(), graph, TreeMeter::new(f64::INFINITY));
        let mut written = Vec::new();
        let mut held_values = Vec::new();
        let mut texts = Texts::default();
        for (at, owner) in self.owners.all().iter().enumerate() {
            let Declaration::Overlay {
                subject,
                repeatable,
                written: true,
                ..
            } = &owner.spec
            else {
                continue;
            };
            let Some(held) = self.overlays.get(at).filter(|held| held.len() > 0) else {
                continue;
            };
            let values = (0..held.len() as u32)
                .map(|id| match held.more.get(&id) {
                    None if !repeatable => Ok(held.first[id as usize]),
                    _ => {
                        let values = sorted(&self.values, held, id, &mut texts);
                        self.values.array(&values)
                    }
                })
                .collect::<Done<Vec<Id>>>()?;
            written.push((at, subject.clone()));
            held_values.push((owner.key.clone(), values));
        }
        let owners = &self.owners;
        let (overlays, seed) = (&self.overlays, &self.seed);
        let overlays_written = write_overlays(
            &spec,
            owners,
            &mut self.values,
            &held_values,
            texts,
            |lay| {
                let mut walked: Vec<Walked> = written
                    .iter()
                    .zip(&held_values)
                    .map(|(&(at, _), (_, values))| Walked {
                        overlay: &overlays[at],
                        seed,
                        order: &order,
                        values,
                        nodes: Vec::new(),
                        matched: 0,
                    })
                    .collect();
                let mut kinds = ByKind::new();
                for (walk, ((_, subject), (key, _))) in
                    walked.iter_mut().zip(written.iter().zip(&held_values))
                {
                    add_by_kind(&mut kinds, subject, key, walk);
                }
                layouts_of(&mut trees, kinds, lay)?;
                for (walk, ((_, subject), (key, values))) in
                    walked.iter().zip(written.iter().zip(&held_values))
                {
                    if walk.matched != values.len() {
                        return Ok(error(format!(
                            "Overlay {} has {} values for subjects the document has no {subject} for",
                            owners.written(key),
                            values.len() - walk.matched,
                        ))?);
                    }
                }
                Ok(())
            },
        )?;
        drop(trees);
        Ok(Pieces::new(
            spec.clone(),
            numbering,
            overlays_written.blocks(&spec),
        ))
    }

    /// The store's micrograph text with the values held, as `write` gives it.
    pub fn document(&mut self, store: &mut Store) -> Read<String> {
        let mut pieces = self.write(store)?;
        Ok(pieces.text(store.records()))
    }

    /// The values of `overlay` with each subject's path of positions in
    /// `numbering`, those it numbers: each value's canonical JSON (§6).
    pub fn texts(&self, overlay: usize, numbering: &Numbering) -> (Vec<i32>, Vec<String>) {
        let (mut positions, mut texts) = (Vec::new(), Vec::new());
        let mut path = Vec::new();
        for subject in self.subjects(overlay) {
            path.clear();
            if subject.path.iter().any(|&node| {
                numbering
                    .position(node)
                    .map(|at| path.push(at as i32))
                    .is_none()
            }) {
                continue;
            }
            for value in subject.values {
                positions.extend_from_slice(&path);
                texts.push(self.values.canonical(value));
            }
        }
        (positions, texts)
    }
}
#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::overlay::error::Refusal;
    use crate::spec::Spec;

    const SPEC: &str = include_str!("../../../../../corpus/specs/micro-sbom.json");
    const OVERLAYS: &str = include_str!("../../../../../src/overlay/micro-sbom-overlays.json");
    const DOCUMENT: &str = concat!(
        r#"{"spec":"micro-sbom","version":1,"k":[{"i":"a@1"}],"d":[{"p":0}],"#,
        r#""g":[{"d":[0],"n":"main"}],"m":[{"d":[0],"k":"."},{"k":"b"}],"#,
        r#""w":[{"m":[0],"r":0}],"p":[{"t":"example","w":[0]}]}"#
    );

    // A store of DOCUMENT, its overlays, and its producer, workspace and members.
    fn held() -> (Store, Held, [i32; 4]) {
        let spec = Arc::new(Spec::compile(SPEC).expect("a spec"));
        let subjects: Vec<String> = spec.subjects.iter().map(|s| s.name.clone()).collect();
        let registry = || Registry::compile(&[OVERLAYS], &subjects).expect("a registry");
        let mut store = Store::new(spec.clone());
        let numbering = store.load(DOCUMENT.as_bytes()).expect("a document");
        let node =
            |kind: &str, at: usize| numbering.tables[spec.kind_named(kind).expect("a kind")][at];
        let nodes = [
            node("producer", 0),
            node("workspace", 0),
            node("member", 0),
            node("member", 1),
        ];
        let held = Held::new(&registry(), registry()).expect("overlays");
        (store, held, nodes)
    }

    fn refusal(set: Read<()>) -> String {
        match set {
            Err(Refusal::Overlay(error)) => error.message(),
            Err(Refusal::Fail(fail)) => format!("{fail:?}"),
            other => panic!("not refused: {:?}", other.is_ok()),
        }
    }

    #[test]
    fn holds_each_distinct_value_of_a_repeatable_overlay_once() {
        let (mut store, mut held, [p, w, m, _]) = held();
        for file in ["b", "a", "b"] {
            let value = format!(r#"{{"file":"{file}"}}"#);
            held.set(&store, "definedAt", &[p, w, m], &value)
                .expect("a value");
        }
        let document = held.document(&mut store).expect("a document");
        assert!(document.ends_with(
            r#""o":[{"e":[[0,1]],"n":"definedAt","s":[0,0],"u":1},{"e":["a","b"],"n":"definedAt//file","s":[],"u":2}]}"#
        ), "{document}");
    }

    #[test]
    fn refuses_a_second_value_of_a_single_valued_overlay() {
        let (store, mut held, [p, w, ..]) = held();
        held.set(&store, "environment", &[p, w], r#"{"A":"1"}"#)
            .expect("a value");
        held.set(&store, "environment", &[p, w], r#"{"A":"1"}"#)
            .expect("an equal value");
        assert_eq!(
            refusal(held.set(&store, "environment", &[p, w], r#"{"A":"2"}"#)),
            "O3: overlay environment has two values for one workspace"
        );
    }

    #[test]
    fn refuses_value_text_i_json_or_its_parser_refuses() {
        let (store, mut held, [p, w, ..]) = held();
        for text in [r#"{"A":"1","A":"2"}"#, "{\"A\":\"\u{ffff}\"}", "{", "{} x"] {
            assert!(matches!(
                held.set(&store, "environment", &[p, w], text),
                Err(Refusal::Fail(Fail::Text(message))) if message.starts_with("Overlay environment value text: ")
            ));
        }
    }

    #[test]
    fn refuses_a_value_its_type_refuses() {
        let (store, mut held, [p, w, ..]) = held();
        assert_eq!(
            refusal(held.set(&store, "environment", &[p, w], r#"{"A":1}"#)),
            r#"O3: overlay environment refuses the value {"A":1}"#
        );
    }

    #[test]
    fn refuses_once_the_store_rolls_back_nodes_a_value_names() {
        let (mut store, mut held, [p, w, ..]) = held();
        let other = DOCUMENT.replace("a@1", "c@1").replace("example", "other");
        held.set(&store, "environment", &[p, w], "{}")
            .expect("a value");
        let mark = store.mark();
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        store.roll_back(mark);
        held.document(&mut store)
            .expect("values a roll-back leaves alone");
        let before = store.size();
        let mark = store.mark();
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        let spec = store.shared_spec().clone();
        let added = |kind: &str| {
            (before..store.size())
                .map(|node| node as i32)
                .find(|&node| spec.kinds[store.records().kind_of(node) as usize].name == kind)
                .expect("an added node")
        };
        let path = [added("producer"), added("workspace")];
        held.set(&store, "environment", &path, "{}")
            .expect("a value set after a harmless roll-back");
        store.roll_back(mark);
        let rolled_back = "The store rolled back nodes overlay values name";
        assert!(refusal(held.document(&mut store).map(|_| ())).contains(rolled_back));
        store
            .add_document(other.as_bytes(), false)
            .expect("a document");
        assert!(refusal(held.set(&store, "environment", &path, "{}")).contains(rolled_back));
        assert!(refusal(held.document(&mut store).map(|_| ())).contains(rolled_back));
        let (target, mut into, _) = self::held();
        let environment = held.overlay("environment").expect("an overlay");
        let nodes: Vec<i32> = (0..store.size() as i32).collect();
        let copied = into.copy(&target, &held, &store, environment, environment, &nodes);
        assert!(refusal(copied).contains(rolled_back));
    }

    #[test]
    fn refuses_a_path_that_names_no_subject() {
        let (store, mut held, [p, w, m, _]) = held();
        assert!(refusal(held.set(&store, "environment", &[p], "{}")).contains("by 1 nodes"));
        assert!(refusal(held.set(&store, "environment", &[p, m], "{}")).contains("as a workspace"));
        assert!(refusal(held.set(&store, "environment", &[w, w], "{}")).contains("as a producer"));
    }

    #[test]
    fn refuses_a_value_of_a_subject_the_document_lacks() {
        let (mut store, mut held, [p, w, _, b]) = held();
        held.set(&store, "definedAt", &[p, w, b], r#"{"file":"x"}"#)
            .expect("a member");
        assert!(
            refusal(held.document(&mut store).map(|_| ()))
                .contains("has 1 values for subjects the document has no member for")
        );
    }

    fn texts(held: &Held, values: Option<Vec<Id>>) -> Vec<String> {
        values
            .unwrap_or_default()
            .into_iter()
            .map(|value| held.pool().canonical(value))
            .collect()
    }

    #[test]
    fn rolls_back_every_value_a_refused_batch_set() {
        let (mut store, mut held, [p, w, m, b]) = held();
        let defined = held.overlay("definedAt").expect("an overlay");
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"a"}"#)
            .expect("a value");
        let before = held.document(&mut store).expect("a document");
        held.begin().expect("a batch");
        assert!(refusal(held.begin().map_err(Into::into)).contains("takes no other"));
        assert!(refusal(held.document(&mut store).map(|_| ())).contains("An atomic write is open"));
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"b"}"#)
            .expect("a second value");
        held.set(&store, "definedAt", &[p, w, b], r#"{"file":"c"}"#)
            .expect("another subject");
        held.set(&store, "environment", &[p, w], "{}")
            .expect("another overlay");
        assert!(
            held.set(&store, "environment", &[p, w], r#"{"A":"1"}"#)
                .is_err()
        );
        held.roll_back().expect("a batch to roll back");
        assert_eq!(held.size(defined), 1);
        assert_eq!(
            texts(&held, held.values(defined, &[p, w, m])),
            [r#"{"file":"a"}"#]
        );
        assert!(held.values(defined, &[p, w, b]).is_none());
        assert_eq!(held.document(&mut store).expect("a document"), before);
        held.begin().expect("a batch");
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"b"}"#)
            .expect("a second value");
        held.commit().expect("a batch to commit");
        assert_eq!(
            texts(&held, held.values(defined, &[p, w, m])),
            [r#"{"file":"a"}"#, r#"{"file":"b"}"#]
        );
        assert!(refusal(held.roll_back().map_err(Into::into)).contains("No atomic write"));
    }

    #[test]
    fn lists_subjects_under_a_scope() {
        let (store, mut held, [p, w, m, b]) = held();
        let defined = held.overlay("definedAt").expect("an overlay");
        held.set(&store, "definedAt", &[p, w, b], r#"{"file":"b"}"#)
            .expect("a value");
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"a"}"#)
            .expect("a value");
        let under: Vec<(i32, Vec<String>)> = held
            .under(defined, &[p, w])
            .into_iter()
            .map(|(node, values)| (node, texts(&held, Some(values))))
            .collect();
        assert_eq!(
            under,
            [
                (b, vec![r#"{"file":"b"}"#.to_string()]),
                (m, vec![r#"{"file":"a"}"#.to_string()])
            ]
        );
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"c"}"#)
            .expect("a value");
        assert_eq!(held.under(defined, &[p, w])[1].1.len(), 2);
        assert!(held.under(defined, &[p]).is_empty());
    }

    #[test]
    fn copies_values_onto_mapped_nodes_under_another_key() {
        let (mut store, mut held, [p, w, m, _]) = held();
        let mut into = held_of(&store);
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"a"}"#)
            .expect("a value");
        let unknown = into.own("example.none#0", "example.none", None, &store);
        assert!(refusal(unknown.map(|_| ()).map_err(Into::into)).contains("no built-in"));
        let from = held.overlay("definedAt").expect("an overlay");
        let to = into.overlay("definedAt").expect("an overlay");
        let mut nodes = vec![-1; store.size()];
        for node in [p, w, m] {
            nodes[node as usize] = node;
        }
        into.copy(&store, &held, &store, from, to, &nodes)
            .expect("values copied");
        assert_eq!(
            into.document(&mut store).expect("a document"),
            held.document(&mut store).expect("a document")
        );
        nodes[m as usize] = -1;
        assert!(
            refusal(into.copy(&store, &held, &store, from, to, &nodes)).contains("is not reached")
        );
    }

    #[test]
    fn adopts_values_of_another_pool_as_set() {
        let (mut store, mut held, [p, w, m, _]) = held();
        let mut into = held_of(&store);
        held.set(&store, "definedAt", &[p, w, m], r#"{"file":"a"}"#)
            .expect("a value");
        let overlay = held.overlay("definedAt").expect("an overlay");
        let values = held.values(overlay, &[p, w, m]).expect("values");
        into.adopt(
            &store,
            overlay,
            &[p, w, m],
            held.pool(),
            &values,
            &mut ValueCopies::default(),
        )
        .expect("values adopted");
        assert_eq!(
            into.document(&mut store).expect("a document"),
            held.document(&mut store).expect("a document")
        );
        let producer = into.overlay("producer").expect("an overlay");
        assert!(
            refusal(into.adopt(
                &store,
                producer,
                &[p],
                held.pool(),
                &values,
                &mut ValueCopies::default()
            ))
            .contains("O3")
        );
        let [a, b] = [r#"{"file":"a"}"#, r#"{"file":"b"}"#].map(|text| {
            let index = held.value(text).expect("a value");
            held.pool().id(index).expect("an id")
        });
        into.adopt(
            &store,
            overlay,
            &[p, w, m],
            held.pool(),
            &[b, a, b],
            &mut ValueCopies::default(),
        )
        .expect("values adopted");
        assert_eq!(
            texts(&into, into.values(overlay, &[p, w, m])),
            [r#"{"file":"a"}"#, r#"{"file":"b"}"#]
        );
        let two = [r#"{"name":"a"}"#, r#"{"name":"b"}"#].map(|text| {
            let index = held.value(text).expect("a value");
            held.pool().id(index).expect("an id")
        });
        assert!(
            refusal(into.adopt(
                &store,
                producer,
                &[p],
                held.pool(),
                &two,
                &mut ValueCopies::default()
            ))
            .contains("O3")
        );
        assert_eq!(into.size(producer), 0);
    }

    #[test]
    fn owns_a_declared_overlay_by_a_hosts_key() {
        let (mut store, mut held, [p, w, ..]) = held();
        let declarations =
            r#"[{"name":"example.note","subject":"workspace","value":{"type":"string"}}]"#;
        let note = held
            .own(
                "example.note#3",
                "example.note",
                Some((declarations, 0)),
                &store,
            )
            .expect("an owner");
        assert_eq!(held.overlay("example.note#3"), Some(note));
        assert_eq!(
            held.own(
                "example.note#3",
                "example.note",
                Some((declarations, 0)),
                &store
            )
            .expect("the same owner"),
            note
        );
        assert!(
            held.own("environment", "environment", None, &store)
                .is_err()
        );
        let built_in = r#"[{"name":"environment","subject":"workspace","value":{"type":"map","values":{"type":"string"}}}]"#;
        assert!(matches!(
            held.own("environment#0", "environment", Some((built_in, 0)), &store),
            Err(Fail::Error(message)) if message.contains("is declared, though it is a built-in")
        ));
        let later =
            r#"[{"name":"example.later","subject":"later-kind","value":{"type":"string"}}]"#;
        assert!(matches!(
            held.own("example.later", "example.later", Some((later, 0)), &store),
            Err(Fail::Error(message)) if message.contains("this writer does not know")
        ));
        held.set(&store, "example.note#3", &[p, w], r#""hello""#)
            .expect("a value");
        assert_eq!(
            refusal(held.set(&store, "example.note#3", &[p, w], "1")),
            "O3: overlay example.note refuses the value 1"
        );
        let document = held.document(&mut store).expect("a document");
        assert!(document.contains(r#""n":"example.note""#), "{document}");
    }

    #[test]
    fn writes_the_document_in_pieces_of_any_size() {
        let (mut store, mut held, [p, w, m, _]) = held();
        held.set(
            &store,
            "definedAt",
            &[p, w, m],
            r#"{"file":"\u00e9\ud83d\ude00"}"#,
        )
        .expect("a value");
        let whole = held.document(&mut store).expect("a document");
        for size in [2, 3, 7, 64, 1 << 20] {
            let mut pieces = held.write(&mut store).expect("pieces");
            let mut joined = String::new();
            while let Some(piece) = pieces.next(store.records(), size) {
                let units = piece.encode_utf16().count();
                assert!(units <= size, "{units} units in a piece of {size}");
                joined.push_str(&piece);
                if joined.len() < whole.len() {
                    assert!(units + 1 >= size, "a short piece before the end");
                }
            }
            assert_eq!(joined, whole);
        }
    }

    fn subjects(store: &Store) -> Vec<String> {
        store
            .spec()
            .subjects
            .iter()
            .map(|s| s.name.clone())
            .collect()
    }

    fn held_of(store: &Store) -> Held {
        let subjects = subjects(store);
        let registry = || Registry::compile(&[OVERLAYS], &subjects).expect("a registry");
        Held::new(&registry(), registry()).expect("overlays")
    }
}
