use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{AsyncTask, Buffer, Int32Array};
use napi::{Env, Task};
use napi_derive::napi;

use micrograph::{
    Fail, LoadOptions, Loaded, Numbering, OverlayValues, Refusal, Registry, Spec, ValueId,
    held_values, load_overlays,
};

use crate::overlay::{NativeRegistry, registries};
use crate::store::{NativeNumbering, NativeStore, Settled, Shared, StoreTask, prefix, unbroken};
use crate::{failed, locked, overlay_refused, thrown};

type Read<T> = Result<T, Refusal>;

pub struct Bound {
    loaded: Loaded,
    // The numbering the document was read in, and its nodes by position.
    numbering: Arc<Numbering>,
    nodes: Vec<i32>,
    // A panic mid-read may leave the trees' caches half built.
    broken: bool,
}

impl Bound {
    fn positions(&self, path: &[i32]) -> Option<Vec<i32>> {
        path.iter()
            .map(|&node| self.numbering.position(node).map(|at| at as i32))
            .collect()
    }

    fn node(&self, position: i32) -> i32 {
        self.nodes[position as usize]
    }

    fn json(&self, values: &[ValueId]) -> Vec<serde_json::Value> {
        values
            .iter()
            .map(|&value| self.loaded.values.json(value))
            .collect()
    }
}

/// A document's overlays as read for the nodes a store loaded from it.
#[napi]
#[derive(Clone)]
pub struct NativeLoaded {
    store: Shared,
    bound: Arc<Mutex<Bound>>,
    // The nodes read for, and the store's roll-backs when they were.
    size: usize,
    cuts: usize,
}

#[napi(object, object_from_js = false)]
pub struct NativeLoadedOverlay {
    pub key: String,
    pub name: String,
    pub subject: String,
    pub repeatable: bool,
    pub registered: bool,
    /// The index in the declaration block of its declaration; none for a built-in.
    pub declaration: Option<u32>,
}

/// A declaration record's members as JSON objects: those of the block's
/// keys by name, the others by key.
#[napi(object, object_from_js = false)]
pub struct NativeDeclarationMembers {
    pub at: u32,
    pub known: String,
    pub unknown: String,
}

/// Subjects of an overlay under a scope: each one's last node, and its values.
#[napi(object, object_from_js = false)]
pub struct NativeLoadedUnder {
    pub nodes: Int32Array,
    pub values: Vec<Vec<serde_json::Value>>,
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
    if bound.broken {
        return Err(thrown(Fail::Error(
            "The overlays failed in an earlier read".into(),
        )));
    }
    let read = match panic::catch_unwind(AssertUnwindSafe(|| read(&mut bound))) {
        Ok(read) => read.map_err(overlay_refused)?,
        Err(cause) => {
            bound.broken = true;
            return Err(failed("overlay reader", cause));
        }
    };
    drop(bound);
    // A roll-back may land while a walk runs on the threadpool.
    intact(loaded, numbered)?;
    Ok(read)
}

fn intact(loaded: &NativeLoaded, numbered: Option<(usize, usize)>) -> napi::Result<()> {
    let store = locked(&loaded.store);
    unbroken(&store)?;
    if !store.store.intact(loaded.cuts, loaded.size) {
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

fn caught<T>(read: impl FnOnce() -> napi::Result<T>) -> napi::Result<T> {
    panic::catch_unwind(AssertUnwindSafe(read))
        .unwrap_or_else(|cause| Err(failed("overlay reader", cause)))
}

#[napi]
impl NativeLoaded {
    /// The overlays read, in the order `overlay` numbers them.
    #[napi(catch_unwind)]
    pub fn overlays(&self) -> napi::Result<Vec<NativeLoadedOverlay>> {
        reading(self, None, |bound| {
            let owners = &bound.loaded.owners;
            Ok(bound
                .loaded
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
                        declaration: owner
                            .and_then(|owner| owner.declared.as_ref())
                            .and_then(|declared| owners.declaration_index(declared))
                            .map(|at| at as u32),
                    }
                })
                .collect())
        })
    }

    /// Each record of the document's declaration block.
    #[napi(catch_unwind)]
    pub fn declarations(&self) -> napi::Result<Vec<NativeDeclarationMembers>> {
        reading(self, None, |bound| {
            Ok(bound
                .loaded
                .declarations
                .iter()
                .map(|(at, members)| {
                    let (known, unknown) = members.texts();
                    NativeDeclarationMembers {
                        at: *at as u32,
                        known,
                        unknown,
                    }
                })
                .collect())
        })
    }

    /// How many subjects hold a value of `overlay`.
    #[napi(catch_unwind)]
    pub fn size(&self, overlay: u32) -> napi::Result<u32> {
        reading(self, None, |bound| {
            Ok(bound.loaded.overlay_at(overlay as usize)?.valued as u32)
        })
    }

    /// The values of `overlay` the subject `path` holds, a repeatable
    /// overlay's in the order of their canonical JSON; none for no value.
    #[napi(catch_unwind, ts_return_type = "unknown[] | null")]
    pub fn values(
        &self,
        overlay: u32,
        path: Int32Array,
    ) -> napi::Result<Option<Vec<serde_json::Value>>> {
        reading(self, None, |bound| {
            let Some(positions) = bound.positions(&path) else {
                return Ok(None);
            };
            let values = bound.loaded.values(overlay as usize, &positions)?;
            Ok(values.map(|values| bound.json(&values)))
        })
    }

    /// The subjects of `overlay` under the scope `prefix`, one node short of
    /// their paths, in walk order.
    #[napi(catch_unwind)]
    pub fn under(&self, overlay: u32, prefix: Int32Array) -> napi::Result<NativeLoadedUnder> {
        reading(self, None, |bound| {
            let found = match bound.positions(&prefix) {
                Some(positions) => bound.loaded.under(overlay as usize, &positions)?,
                None => Vec::new(),
            };
            let mut nodes = Vec::with_capacity(found.len());
            let mut values = Vec::with_capacity(found.len());
            for (position, held) in found {
                nodes.push(bound.node(position));
                values.push(bound.json(&held));
            }
            Ok(NativeLoadedUnder {
                nodes: Int32Array::new(nodes),
                values,
            })
        })
    }

    /// Each subject's path of nodes with a value of `overlay`, in walk order,
    /// one after another.
    #[napi(ts_return_type = "Promise<Int32Array>")]
    pub fn paths(&self, overlay: u32) -> AsyncTask<StoreTask<Vec<i32>>> {
        self.task(None, move |bound| {
            let mut paths = Vec::new();
            let Bound { loaded, nodes, .. } = bound;
            loaded.each_at(overlay as usize, &mut |_, path, _| {
                paths.extend(path.iter().map(|&position| nodes[position as usize]));
                Ok(())
            })?;
            Ok(paths)
        })
    }

    /// The values of `overlay` as the engine takes them: each subject's
    /// positions in `numbering`, a numbering of the store's that covers the
    /// nodes read, with the canonical text of each of its values.
    #[napi(ts_return_type = "Promise<NativeOverlayValues>")]
    pub fn overlay_values(
        &self,
        overlay: u32,
        numbering: &NativeNumbering,
    ) -> napi::Result<AsyncTask<StoreTask<NativeOverlayValues>>> {
        let extent = numbering.extent();
        let numbering = numbering.of_store(&self.store)?.clone();
        Ok(self.task(Some(extent), move |bound| {
            let to = (!Arc::ptr_eq(&numbering, &bound.numbering)).then_some(&numbering);
            let mut values = OverlayValues {
                starts: vec![0],
                paths: Vec::new(),
                texts: Vec::new(),
            };
            let Bound { loaded, nodes, .. } = bound;
            let repeatable = loaded.overlay_at(overlay as usize)?.repeatable;
            let mut subject = Vec::new();
            loaded.each_at(overlay as usize, &mut |pool, path, value| {
                subject.clear();
                for &position in path {
                    match to {
                        None => subject.push(position),
                        Some(to) => {
                            subject.push(to.position(nodes[position as usize]).ok_or_else(|| {
                                Fail::Error(
                                    "The numbering misses nodes the overlays were read for".into(),
                                )
                            })? as i32)
                        }
                    }
                }
                for &value in held_values(repeatable, pool, &value) {
                    values.paths.extend_from_slice(&subject);
                    values.starts.push(values.paths.len() as u32);
                    values.texts.push(pool.canonical(value));
                }
                Ok(())
            })?;
            Ok(NativeOverlayValues {
                values: Arc::new(values),
            })
        }))
    }
}

impl NativeLoaded {
    fn task<T: Settled>(
        &self,
        numbered: Option<(usize, usize)>,
        work: impl FnOnce(&mut Bound) -> Read<T> + Send + 'static,
    ) -> AsyncTask<StoreTask<T>> {
        let loaded = self.clone();
        StoreTask::of(self.store.clone(), move |_| {
            reading(&loaded, numbered, work)
        })
    }
}

/// An overlay's values, read once, for the engine to take.
#[napi]
pub struct NativeOverlayValues {
    pub(crate) values: Arc<OverlayValues>,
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

impl Task for LoadTask {
    type Output = (Bound, usize, usize);
    type JsValue = NativeLoaded;

    fn compute(&mut self) -> napi::Result<(Bound, usize, usize)> {
        let prefix = prefix(&self.store, self.size)?;
        let numbering = prefix.read().cloned().ok_or_else(|| {
            thrown(Fail::Error(
                "The store changed since it loaded the document, so its positions are unknown"
                    .into(),
            ))
        })?;
        let records = caught(|| prefix.numbered_records(&numbering).map_err(thrown))?;
        let (size, cuts) = (prefix.size(), prefix.cuts());
        let nodes = numbering.order(prefix.spec()).collect();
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
        let bound = Bound {
            loaded,
            numbering,
            nodes,
            broken: false,
        };
        Ok((bound, size, cuts))
    }

    fn resolve(
        &mut self,
        _: Env,
        (bound, size, cuts): (Bound, usize, usize),
    ) -> napi::Result<NativeLoaded> {
        Ok(NativeLoaded {
            store: self.store.clone(),
            bound: Arc::new(Mutex::new(bound)),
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
