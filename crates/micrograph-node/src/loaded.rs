use std::collections::HashSet;
use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{AsyncTask, Buffer, Int32Array, Int32ArraySlice};
use napi::{Env, Task};
use napi_derive::napi;

use micrograph::{
    Fail, LoadOptions, Loaded, Numbering, OverlayValues, Refusal, Registry, Spec, Unknown,
    UnknownParts, ValueId, ValuePool, held_values, load_overlays,
};

use crate::held::{NativeHeld, NativeHeldTexts};
use crate::overlay::{NativeRegistry, registries};
use crate::store::{
    self, NativeNumbering, NativeStore, Settled, Shared, StoreTask, prefix, unbroken,
};
use crate::{NativeUnknown, failed, locked, native_unknown, overlay_refused, thrown};

type Read<T> = Result<T, Refusal>;

pub struct Bound {
    pub(crate) loaded: Loaded,
    // The numbering the document was read in.
    pub(crate) numbering: Arc<Numbering>,
    pub(crate) spec: Arc<Spec>,
    // A panic mid-read may leave the trees' caches half built.
    pub(crate) broken: bool,
}

impl Bound {
    pub(crate) fn positions(&self, path: &[i32]) -> Option<Vec<i32>> {
        path.iter()
            .map(|&node| self.numbering.position(node).map(|at| at as i32))
            .collect()
    }
}

/// `values` as a JSON array of their canonical texts.
pub(crate) fn listed(pool: &ValuePool, values: &[ValueId], into: &mut String) {
    into.push('[');
    for (at, &value) in values.iter().enumerate() {
        if at > 0 {
            into.push(',');
        }
        pool.write(value, into);
    }
    into.push(']');
}

/// Each of `lists` as `listed` writes it, in one JSON array.
pub(crate) fn listed_all<'a>(
    pool: &ValuePool,
    lists: impl IntoIterator<Item = &'a [ValueId]>,
) -> String {
    let mut into = String::from("[");
    for (at, values) in lists.into_iter().enumerate() {
        if at > 0 {
            into.push(',');
        }
        listed(pool, values, &mut into);
    }
    into.push(']');
    into
}

/// The node at each of `path`'s positions in `numbering`.
pub(crate) fn nodes_at(
    numbering: &Numbering,
    spec: &Spec,
    path: &[i32],
    nodes: &mut Vec<i32>,
) -> Read<()> {
    nodes.clear();
    for &position in path {
        let node = usize::try_from(position)
            .ok()
            .and_then(|at| numbering.node(spec, at));
        match node {
            Some(node) => nodes.push(node),
            None => return Err(Fail::Error(format!("No node at position {position}")).into()),
        }
    }
    Ok(())
}

// What a load read that no lookup changes, kept apart from the lock a walk holds.
pub struct Facts {
    overlays: Vec<NativeLoadedOverlay>,
    owners: Vec<NativeLoadedOwner>,
    declarations: Vec<NativeDeclarationMembers>,
    unknown: UnknownParts,
    rule: String,
}

/// A document's overlays as read for the nodes a store loaded from it.
#[napi]
#[derive(Clone)]
pub struct NativeLoaded {
    pub(crate) store: Shared,
    pub(crate) bound: Arc<Mutex<Bound>>,
    facts: Arc<Facts>,
    // The nodes read for, and the store's roll-backs when they were.
    size: usize,
    cuts: usize,
}

#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct NativeLoadedOverlay {
    pub key: String,
    pub name: String,
    pub subject: String,
    pub repeatable: bool,
    pub registered: bool,
    /// The index in the declaration block of its declaration; none for a built-in.
    pub declaration: Option<u32>,
    /// How many subjects hold a value of it.
    pub valued: u32,
}

/// An overlay or shared type the read gave a key, in the order it did.
#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct NativeLoadedOwner {
    pub key: String,
    pub name: String,
    pub registered: bool,
    /// The first index in the declaration block of a declaration equal to its own; none for a built-in.
    pub declaration: Option<u32>,
    /// The declaration index the first record naming it gave.
    pub read: Option<u32>,
}

/// A declaration record's members as JSON objects: those of the block's
/// keys by name, the others by key.
#[napi(object, object_from_js = false)]
#[derive(Clone)]
pub struct NativeDeclarationMembers {
    pub at: u32,
    pub known: String,
    pub unknown: String,
}

/// Subjects of an overlay under a scope: each one's last node, and its
/// values, a JSON array of each one's list of values.
#[napi(object, object_from_js = false)]
pub struct NativeUnder {
    pub nodes: Int32Array,
    pub values: String,
}

#[napi(object, object_to_js = false)]
pub struct NativeLoadOptions {
    pub tree_budget: Option<f64>,
    pub item_budget: Option<f64>,
}

// A read of the values, refused once the store dropped nodes they name, or
// that `numbered`, a numbering's extent, numbers.
fn reading<T>(
    loaded: &NativeLoaded,
    numbered: Option<(usize, usize)>,
    read: impl FnOnce(&mut Bound) -> Read<T>,
) -> napi::Result<T> {
    intact(loaded, numbered)?;
    let mut bound = locked(&loaded.bound);
    let read = loaded.read_bound(&mut bound, read)?;
    drop(bound);
    // A roll-back may land while a walk runs on the threadpool.
    intact(loaded, numbered)?;
    Ok(read)
}

fn intact(loaded: &NativeLoaded, numbered: Option<(usize, usize)>) -> napi::Result<()> {
    loaded.intact_in(&locked(&loaded.store), numbered)
}

fn caught<T>(read: impl FnOnce() -> napi::Result<T>) -> napi::Result<T> {
    panic::catch_unwind(AssertUnwindSafe(read))
        .unwrap_or_else(|cause| Err(failed("overlay reader", cause)))
}

#[napi]
impl NativeLoaded {
    /// The overlays read, in the order `overlay` numbers them.
    #[napi]
    pub fn overlays(&self) -> Vec<NativeLoadedOverlay> {
        self.facts.overlays.clone()
    }

    /// Every overlay and shared type the read holds, in the order it gave them keys.
    #[napi]
    pub fn owners(&self) -> Vec<NativeLoadedOwner> {
        self.facts.owners.clone()
    }

    /// Each record of the document's declaration block it did not read around (E3).
    #[napi]
    pub fn declarations(&self) -> Vec<NativeDeclarationMembers> {
        self.facts.declarations.clone()
    }

    /// The declarations, members and overlay names it read around (E3), in
    /// the order it met them.
    #[napi]
    pub fn unknown(&self) -> Vec<NativeUnknown> {
        native_unknown(&self.facts.unknown)
    }

    /// Refuses a rewrite that would drop what it read around (E8).
    #[napi]
    pub fn refuse_unknown(&self) -> napi::Result<()> {
        match self.facts.unknown.refusal(&self.facts.rule) {
            Some(fail) => Err(thrown(fail)),
            None => Ok(()),
        }
    }

    /// The dependencies loading and lookups since have read.
    #[napi(catch_unwind)]
    pub fn tree_reads(&self) -> napi::Result<f64> {
        reading(self, None, |bound| Ok(bound.loaded.tree_reads()))
    }

    /// How many subjects hold a value of `overlay`.
    #[napi(catch_unwind)]
    pub fn size(&self, overlay: u32) -> napi::Result<u32> {
        reading(self, None, |bound| {
            Ok(bound.loaded.overlay_at(overlay as usize)?.valued as u32)
        })
    }

    /// Whether the subject `path` holds a value of `overlay`.
    #[napi(catch_unwind)]
    pub fn holds(&self, overlay: u32, path: Int32ArraySlice<'_>) -> napi::Result<bool> {
        reading(self, None, |bound| {
            let Some(positions) = bound.positions(&path) else {
                return Ok(false);
            };
            Ok(bound.loaded.values(overlay as usize, &positions)?.is_some())
        })
    }

    /// The values of `overlay` the subject `path` holds as a JSON array, a
    /// repeatable overlay's in the order of their canonical JSON; none for
    /// no value.
    #[napi(catch_unwind)]
    pub fn values(&self, overlay: u32, path: Int32ArraySlice<'_>) -> napi::Result<Option<String>> {
        reading(self, None, |bound| {
            let Some(positions) = bound.positions(&path) else {
                return Ok(None);
            };
            let values = bound.loaded.values(overlay as usize, &positions)?;
            Ok(values.map(|values| {
                let mut text = String::new();
                listed(&bound.loaded.values, &values, &mut text);
                text
            }))
        })
    }

    /// The subjects of `overlay` under the scope `prefix`, one node short of
    /// their paths, in walk order.
    #[napi(catch_unwind)]
    pub fn under(&self, overlay: u32, prefix: Int32ArraySlice<'_>) -> napi::Result<NativeUnder> {
        reading(self, None, |bound| {
            let found = match bound.positions(&prefix) {
                Some(positions) => bound.loaded.under(overlay as usize, &positions)?,
                None => Vec::new(),
            };
            let nodes = found
                .iter()
                .map(|&(position, _)| {
                    usize::try_from(position)
                        .ok()
                        .and_then(|at| bound.numbering.node(&bound.spec, at))
                        .ok_or_else(|| Fail::Error(format!("No node at position {position}")))
                })
                .collect::<Result<Vec<i32>, Fail>>()?;
            let values = listed_all(
                &bound.loaded.values,
                found.iter().map(|(_, held)| held.as_slice()),
            );
            Ok(NativeUnder {
                nodes: Int32Array::new(nodes),
                values,
            })
        })
    }

    /// Each subject's path of nodes with a value of `overlay`, in walk order,
    /// one after another.
    #[napi(ts_return_type = "Promise<Int32Array>")]
    pub fn paths(&self, overlay: u32) -> AsyncTask<StoreTask<Vec<i32>>> {
        self.task(move |bound| {
            let mut paths = Vec::new();
            let mut nodes = Vec::new();
            let Bound {
                loaded,
                numbering,
                spec,
                ..
            } = bound;
            loaded.each_at(overlay as usize, &mut |_, path, _| {
                nodes_at(numbering, spec, path, &mut nodes)?;
                paths.extend_from_slice(&nodes);
                Ok(())
            })?;
            Ok(paths)
        })
    }

    /// The values of `overlay` as the engine takes them: each subject's
    /// positions in `numbering`, a numbering of the store's that covers the
    /// nodes read, with the canonical text of each of its values. Those of
    /// subjects `held` holds in `held_overlay` give way to its own, which follow.
    #[napi(ts_return_type = "Promise<NativeOverlayValues>")]
    pub fn overlay_values(
        &self,
        overlay: u32,
        numbering: &NativeNumbering,
        held: &NativeHeld,
        held_overlay: Option<u32>,
    ) -> napi::Result<AsyncTask<StoreTask<NativeOverlayValues>>> {
        let extent = numbering.extent();
        let numbering = numbering.of_store(&self.store)?.clone();
        let held = held.values_of(&self.store)?;
        let key = self
            .facts
            .overlays
            .get(overlay as usize)
            .map(|overlay| overlay.key.clone())
            .ok_or_else(|| thrown(Fail::Error(format!("No overlay at {overlay}"))))?;
        let loaded = self.clone();
        Ok(StoreTask::of(self.store.clone(), move |_| {
            // A copy, so the walk leaves the held values free to change.
            let (held_positions, held_texts) = match held_overlay {
                None => (Vec::new(), Vec::new()),
                Some(at) => held.reading(|held| held.texts(at as usize, &numbering))?,
            };
            let values = reading(&loaded, Some(extent), |bound| {
                let mut values = OverlayValues {
                    starts: vec![0],
                    paths: Vec::new(),
                    texts: Vec::new(),
                };
                let to = (!Arc::ptr_eq(&numbering, &bound.numbering)).then_some(&numbering);
                let Bound {
                    loaded,
                    numbering: read,
                    spec,
                    ..
                } = bound;
                let (repeatable, kind) = {
                    let overlay = loaded.overlay_at(overlay as usize)?;
                    (overlay.repeatable, overlay.kind.clone())
                };
                let width = spec
                    .subject(&kind)
                    .ok_or_else(|| Fail::Error(format!("The spec has no subject kind {kind}")))?
                    .kinds
                    .len();
                let shadowed: HashSet<&[i32]> = held_positions.chunks(width).collect();
                let (mut nodes, mut subject) = (Vec::new(), Vec::new());
                loaded.each_at(overlay as usize, &mut |pool, path, value| {
                    subject.clear();
                    match to {
                        None => subject.extend_from_slice(path),
                        Some(to) => {
                            nodes_at(read, spec, path, &mut nodes)?;
                            for &node in &nodes {
                                subject.push(to.position(node).ok_or_else(|| {
                                    Fail::Error(
                                        "The numbering misses nodes the overlays were read for"
                                            .into(),
                                    )
                                })? as i32);
                            }
                        }
                    }
                    if shadowed.contains(subject.as_slice()) {
                        return Ok(());
                    }
                    for &value in held_values(repeatable, pool, &value) {
                        values.paths.extend_from_slice(&subject);
                        values.starts.push(values.paths.len() as u32);
                        values.texts.push(pool.canonical(value));
                    }
                    Ok(())
                })?;
                for (text, path) in held_texts.into_iter().zip(held_positions.chunks(width)) {
                    values.paths.extend_from_slice(path);
                    values.starts.push(values.paths.len() as u32);
                    values.texts.push(text);
                }
                Ok(values)
            })?;
            Ok(NativeOverlayValues {
                values: Arc::new(values),
                numbering,
                key,
            })
        }))
    }
}

impl NativeLoaded {
    fn task<T: Settled>(
        &self,
        work: impl FnOnce(&mut Bound) -> Read<T> + Send + 'static,
    ) -> AsyncTask<StoreTask<T>> {
        let loaded = self.clone();
        StoreTask::of(self.store.clone(), move |_| reading(&loaded, None, work))
    }

    /// Refuses once the store, already locked, dropped nodes the values or
    /// `numbered`, a numbering's extent, name.
    pub(crate) fn intact_in(
        &self,
        store: &store::Held,
        numbered: Option<(usize, usize)>,
    ) -> napi::Result<()> {
        unbroken(store)?;
        if !store.store.intact(self.cuts, self.size) {
            return Err(thrown(Fail::Error(
                "The store dropped nodes the overlays were read for".into(),
            )));
        }
        if numbered.is_some_and(|(size, cuts)| !store.store.intact(cuts, size)) {
            return Err(thrown(Fail::Error(
                "The store dropped nodes the numbering numbers".into(),
            )));
        }
        Ok(())
    }

    /// `read` on the bound values, already locked; a panic in it breaks them.
    pub(crate) fn read_bound<T>(
        &self,
        bound: &mut Bound,
        read: impl FnOnce(&mut Bound) -> Read<T>,
    ) -> napi::Result<T> {
        if bound.broken {
            return Err(thrown(Fail::Error(
                "The overlays failed in an earlier read".into(),
            )));
        }
        match panic::catch_unwind(AssertUnwindSafe(|| read(bound))) {
            Ok(read) => read.map_err(overlay_refused),
            Err(cause) => {
                bound.broken = true;
                Err(failed("overlay reader", cause))
            }
        }
    }
}

/// An overlay's values, read once, for the engine to take: the overlay's
/// key, and the numbering its subjects' positions are in.
#[napi]
pub struct NativeOverlayValues {
    pub(crate) values: Arc<OverlayValues>,
    pub(crate) numbering: Arc<Numbering>,
    pub(crate) key: String,
}

#[napi]
impl NativeOverlayValues {
    /// Each value's canonical JSON, with its subject's positions, one after another.
    #[napi]
    pub fn texts(&self) -> NativeHeldTexts {
        NativeHeldTexts {
            positions: Int32Array::new(self.values.paths.clone()),
            texts: self.values.texts.clone(),
        }
    }
}

impl Settled for NativeOverlayValues {
    type Js = NativeOverlayValues;
    fn settled(self) -> NativeOverlayValues {
        self
    }
}

pub struct LoadTask {
    store: Shared,
    spec: Arc<Spec>,
    size: u32,
    document: Buffer,
    registry: Arc<Registry>,
    built_ins: Arc<Registry>,
    options: LoadOptions,
}

type LoadedParts = (Bound, Facts, usize, usize);

fn facts_of(loaded: &Loaded, spec: &Spec) -> Facts {
    let owners = &loaded.owners;
    let declaration = |owner: &micrograph::Owner| {
        owner
            .declared
            .as_ref()
            .and_then(|declared| owners.declaration_index(declared))
            .map(|at| at as u32)
    };
    Facts {
        overlays: loaded
            .overlays
            .iter()
            .map(|overlay| {
                let owner = owners.owner(&overlay.key);
                NativeLoadedOverlay {
                    key: overlay.key.clone(),
                    name: owner.map_or_else(|| overlay.key.clone(), |owner| owner.name.clone()),
                    subject: overlay.kind.clone(),
                    repeatable: overlay.repeatable,
                    registered: owner.is_some_and(|owner| owner.registered),
                    declaration: owner.and_then(declaration),
                    valued: overlay.valued as u32,
                }
            })
            .collect(),
        owners: owners
            .all()
            .iter()
            .map(|owner| NativeLoadedOwner {
                key: owner.key.clone(),
                name: owner.name.clone(),
                registered: owner.registered,
                declaration: declaration(owner),
                read: owners.position(&owner.key).map(|at| at as u32),
            })
            .collect(),
        declarations: loaded
            .declarations
            .iter()
            .filter(|(at, _)| {
                !loaded.unknown.parts().iter().any(
                    |part| matches!(part, Unknown::Declaration { at: skipped, .. } if skipped == at),
                )
            })
            .map(|(at, members)| {
                let (known, unknown) = members.texts();
                NativeDeclarationMembers {
                    at: *at as u32,
                    known,
                    unknown,
                }
            })
            .collect(),
        unknown: loaded.unknown.clone(),
        rule: spec.rules.unknown.clone(),
    }
}

impl Task for LoadTask {
    type Output = LoadedParts;
    type JsValue = NativeLoaded;

    fn compute(&mut self) -> napi::Result<LoadedParts> {
        let prefix = prefix(&self.store, self.size)?;
        let numbering = prefix.read().cloned().ok_or_else(|| {
            thrown(Fail::Error(
                "The store changed since it loaded the document, so its positions are unknown"
                    .into(),
            ))
        })?;
        let records = caught(|| prefix.numbered_records(&numbering).map_err(thrown))?;
        let (size, cuts) = (prefix.size(), prefix.cuts());
        drop(prefix);
        let loaded = caught(|| {
            load_overlays(
                self.spec.clone(),
                &self.document,
                records,
                &self.registry,
                self.built_ins.clone(),
                self.options,
            )
            .map_err(overlay_refused)
        })?;
        let facts = facts_of(&loaded, &self.spec);
        let bound = Bound {
            loaded,
            numbering,
            spec: self.spec.clone(),
            broken: false,
        };
        Ok((bound, facts, size, cuts))
    }

    fn resolve(
        &mut self,
        _: Env,
        (bound, facts, size, cuts): LoadedParts,
    ) -> napi::Result<NativeLoaded> {
        Ok(NativeLoaded {
            store: self.store.clone(),
            bound: Arc::new(Mutex::new(bound)),
            facts: Arc::new(facts),
            size,
            cuts,
        })
    }
}

/// The overlays of a document's JSON text for the first `size` nodes of
/// `store`, which loaded them from it and has not changed since. The bytes
/// must not change until it settles.
#[napi(ts_return_type = "Promise<NativeLoaded>")]
pub fn load_overlays_of(
    store: &NativeStore,
    size: u32,
    document: Buffer,
    registry: &NativeRegistry,
    built_ins: &NativeRegistry,
    options: NativeLoadOptions,
) -> napi::Result<AsyncTask<LoadTask>> {
    let (registry, built_ins) = registries(store.spec(), registry, built_ins)?;
    let defaults = LoadOptions::default();
    Ok(AsyncTask::new(LoadTask {
        store: store.shared(),
        spec: store.spec().clone(),
        size,
        document,
        registry,
        built_ins,
        options: LoadOptions {
            tree_budget: options.tree_budget.unwrap_or(defaults.tree_budget),
            item_budget: options.item_budget,
        },
    }))
}
