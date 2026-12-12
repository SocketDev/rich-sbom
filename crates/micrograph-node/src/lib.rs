// The system allocator may keep a run's freed buffers instead of reusing them.
#[global_allocator]
static ALLOCATOR: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

mod held;
pub mod loaded;
pub mod lockfile;
pub mod overlay;

use std::any::Any;
use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::{AsyncTask, Buffer, Int32Array, Uint32Array};
use napi::{Env, Error, Status, Task};
use napi_derive::napi;
use serde::Deserialize;

mod store;

use micrograph::{
    Chunk, Cursor, Done, Engine, Fail, HostMarks, LIMITS, Ledger, Limits, Meter, Node, Numbering,
    OverlayValues, Overlays, ParamValue, Plan, Problem, RUN_CHUNK_BYTES, Records, Refusal, Rule,
    RunOptions, Spec, SubjectSet, Universe, Unknown, UnknownParts, compile, core_problems,
    js_number, read_optional_number,
};

// V8's String::kMaxLength on 64-bit hosts, in UTF-16 code units; a string has
// no more of those than UTF-8 bytes.
const LARGEST_STRING: usize = (1 << 29) - 24;

fn bytes(count: f64) -> napi::Result<usize> {
    if count.is_nan() || count < 0.0 {
        return Err(invalid(format!("A chunk cannot hold {count} bytes")));
    }
    Ok(count as usize)
}

#[napi]
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[napi]
pub fn query_rules() -> Vec<&'static str> {
    Rule::ALL.iter().map(|rule| rule.name()).collect()
}

// The wrapper reads only Status::GenericFailure errors, by the kind on their first
// line: `query:<rule>`, `record:<rule>`, `overlay:<rule>`, `budget:<budget>`, `spec:`,
// `text:` or `error:`.
pub(crate) fn thrown(fail: Fail) -> Error {
    match fail {
        Fail::Query { rule, message } => Error::new(
            Status::GenericFailure,
            format!("query:{}\n{message}", rule.name()),
        ),
        Fail::Record { rule, message } => {
            Error::new(Status::GenericFailure, format!("record:{rule}\n{message}"))
        }
        Fail::Text(message) => Error::new(Status::GenericFailure, format!("text:\n{message}")),
        Fail::Type(message) => Error::new(Status::GenericFailure, format!("type:\n{message}")),
        Fail::Budget { message, .. }
        | Fail::Steps(message)
        | Fail::Unanswerable(message)
        | Fail::Error(message) => Error::new(Status::GenericFailure, format!("error:\n{message}")),
    }
}

pub(crate) fn invalid(message: String) -> Error {
    Error::new(Status::InvalidArg, message)
}

pub(crate) fn refused(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, format!("spec:\n{error}"))
}

// The overlay's name and the detail follow as a JSON pair: a name may hold a newline.
pub(crate) fn overlay_refused(refusal: Refusal) -> Error {
    match refusal {
        Refusal::Overlay(error) => Error::new(
            Status::GenericFailure,
            format!(
                "overlay:{}\n{}",
                error.rule,
                serde_json::json!([error.overlay, error.detail])
            ),
        ),
        Refusal::Budget { budget, limit } => Error::new(
            Status::GenericFailure,
            format!("budget:{}\n{}", budget.name(), js_number(limit)),
        ),
        Refusal::Fail(fail) => thrown(fail),
    }
}

#[napi]
pub struct NativeSpec {
    pub(crate) spec: Arc<Spec>,
}

#[napi]
impl NativeSpec {
    #[napi(constructor, catch_unwind)]
    pub fn new(json: String) -> napi::Result<Self> {
        Ok(NativeSpec {
            spec: Arc::new(Spec::compile(&json).map_err(refused)?),
        })
    }

    #[napi]
    pub fn compiled(&self) -> String {
        self.spec.describe()
    }
}

/// A part of a document its reader does not know: `part` is `block` (by
/// `key`), `member` (by `block` and `key`), `overlay` (by `name`) or
/// `declaration` (by `at` and `name`).
#[napi(object, object_from_js = false)]
pub struct NativeUnknown {
    pub part: String,
    pub block: Option<String>,
    pub key: Option<String>,
    pub name: Option<String>,
    pub at: Option<f64>,
}

impl From<&Unknown> for NativeUnknown {
    fn from(part: &Unknown) -> Self {
        let mut native = NativeUnknown {
            part: String::new(),
            block: None,
            key: None,
            name: None,
            at: None,
        };
        match part {
            Unknown::Block(key) => {
                native.part = "block".into();
                native.key = Some(key.clone());
            }
            Unknown::Member { block, key } => {
                native.part = "member".into();
                native.block = Some(block.clone());
                native.key = Some(key.clone());
            }
            Unknown::Overlay(name) => {
                native.part = "overlay".into();
                native.name = Some(name.clone());
            }
            Unknown::Declaration { at, name } => {
                native.part = "declaration".into();
                native.at = Some(*at as f64);
                native.name = Some(name.clone());
            }
        }
        native
    }
}

pub(crate) fn native_unknown(parts: &UnknownParts) -> Vec<NativeUnknown> {
    parts.parts().iter().map(NativeUnknown::from).collect()
}

#[napi(object, object_from_js = false)]
pub struct NativeProblem {
    pub rule: String,
    pub block: Option<String>,
    pub at: Option<f64>,
    pub detail: String,
}

impl From<Problem> for NativeProblem {
    fn from(
        Problem {
            rule,
            block,
            at,
            detail,
        }: Problem,
    ) -> Self {
        NativeProblem {
            rule,
            block,
            at: at.map(|at| at as f64),
            detail,
        }
    }
}

pub struct CoreProblemsTask {
    spec: Arc<Spec>,
    document: Buffer,
}

impl Task for CoreProblemsTask {
    type Output = Vec<Problem>;
    type JsValue = Vec<NativeProblem>;

    fn compute(&mut self) -> napi::Result<Vec<Problem>> {
        match panic::catch_unwind(AssertUnwindSafe(|| {
            core_problems(&self.spec, &self.document)
        })) {
            Ok(done) => done.map_err(thrown),
            Err(cause) => Err(failed("validator", cause)),
        }
    }

    fn resolve(&mut self, _: Env, problems: Vec<Problem>) -> napi::Result<Vec<NativeProblem>> {
        Ok(problems.into_iter().map(NativeProblem::from).collect())
    }
}

/// The spec's own rules on a document's JSON text, on the threadpool.
#[napi(ts_return_type = "Promise<NativeProblem[]>")]
pub fn core_problems_of(spec: &NativeSpec, document: Buffer) -> AsyncTask<CoreProblemsTask> {
    AsyncTask::new(CoreProblemsTask {
        spec: spec.spec.clone(),
        document,
    })
}

/// A document's node records as read, each target its position, and the
/// texts of their string ids.
#[napi(object, object_from_js = false)]
pub struct NativeDocumentRecords {
    pub rows: store::NativeRows,
    pub texts: Vec<String>,
}

pub struct DocumentRecordsTask {
    spec: Arc<Spec>,
    document: Buffer,
}

impl Task for DocumentRecordsTask {
    type Output = (store::Rows, Vec<String>);
    type JsValue = NativeDocumentRecords;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let records = match panic::catch_unwind(AssertUnwindSafe(|| {
            Records::parse(&self.spec, &self.document)
        })) {
            Ok(done) => done.map_err(thrown)?,
            Err(cause) => return Err(failed("reader", cause)),
        };
        let rows = store::rows_of(&self.spec, &records, 0)?;
        Ok((rows, records.texts(1).map(str::to_string).collect()))
    }

    fn resolve(
        &mut self,
        _: Env,
        (rows, texts): Self::Output,
    ) -> napi::Result<NativeDocumentRecords> {
        Ok(NativeDocumentRecords {
            rows: rows.into(),
            texts,
        })
    }
}

/// A document's node records, read on the threadpool; refuses the first
/// record a reader refuses.
#[napi(ts_return_type = "Promise<NativeDocumentRecords>")]
pub fn records_of(spec: &NativeSpec, document: Buffer) -> AsyncTask<DocumentRecordsTask> {
    AsyncTask::new(DocumentRecordsTask {
        spec: spec.spec.clone(),
        document,
    })
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Param {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    #[serde(default)]
    params: HashMap<String, Param>,
    #[serde(default, deserialize_with = "read_optional_number")]
    budget: Option<f64>,
    #[serde(default, deserialize_with = "read_optional_number")]
    time_limit_ms: Option<f64>,
    #[serde(default, deserialize_with = "read_optional_number")]
    memory_limit: Option<f64>,
    limits: Option<Limits>,
    #[serde(default, deserialize_with = "read_optional_number")]
    waited_ms: Option<f64>,
}

#[napi(object)]
pub struct NativeCompiled {
    pub sort: String,
    pub params: Vec<String>,
}

// Compiling and sending overlays take their own lock, so the main thread
// never waits on a run.
#[napi]
pub struct NativeEngine {
    spec: Arc<Spec>,
    positions: Positions,
    overlays: Mutex<Overlays>,
    default_memory_limit: f64,
    default_cache_limit: f64,
    ledger: Arc<Ledger>,
    engine: Arc<Mutex<Engine>>,
}

// What a position names: the node a store's numbering puts there, or the
// record of a document's text, whose blocks have these counts by kind.
enum Positions {
    Numbered(Arc<Numbering>),
    Read(Vec<usize>),
}

fn starts_cover(starts: &[u32], values: usize) -> bool {
    starts.first() == Some(&0)
        && starts.windows(2).all(|pair| pair[0] <= pair[1])
        && starts.last().copied() == u32::try_from(values).ok()
}

pub(crate) fn locked<T>(value: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[napi]
impl NativeEngine {
    /// A document's engine: its spec, the document's JSON text, and the
    /// subject kinds of the host's marks that its registry names.
    #[napi(constructor, catch_unwind)]
    pub fn new(
        spec: &NativeSpec,
        document: Buffer,
        has_overlays: bool,
        unresolved_overlays: Vec<String>,
        unresolved_kinds: HashMap<String, String>,
    ) -> napi::Result<Self> {
        let spec = spec.spec.clone();
        let records = Arc::new(Records::parse(&spec, &document).map_err(thrown)?);
        let mut counts = vec![0; spec.kinds.len()];
        for at in 0..records.size as i32 {
            counts[records.kind_of(at) as usize] += 1;
        }
        NativeEngine::of(
            spec,
            records,
            Positions::Read(counts),
            has_overlays,
            unresolved_overlays,
            unresolved_kinds,
        )
    }

    pub(crate) fn numbered(
        spec: Arc<Spec>,
        records: Arc<Records>,
        numbering: Arc<Numbering>,
        has_overlays: bool,
        unresolved_overlays: Vec<String>,
        unresolved_kinds: HashMap<String, String>,
    ) -> napi::Result<Self> {
        NativeEngine::of(
            spec,
            records,
            Positions::Numbered(numbering),
            has_overlays,
            unresolved_overlays,
            unresolved_kinds,
        )
    }

    fn of(
        spec: Arc<Spec>,
        records: Arc<Records>,
        positions: Positions,
        has_overlays: bool,
        unresolved_overlays: Vec<String>,
        unresolved_kinds: HashMap<String, String>,
    ) -> napi::Result<Self> {
        let registered = |name: &str| unresolved_kinds.contains_key(name);
        let registry: Option<&dyn Fn(&str) -> bool> = has_overlays.then_some(&registered);
        let marks = HostMarks::new(unresolved_overlays, registry).map_err(thrown)?;
        let engine = Engine::new(spec.clone(), records, marks).map_err(thrown)?;
        let mut overlays = Overlays {
            present: has_overlays,
            ..Overlays::default()
        };
        overlays.kinds.extend(unresolved_kinds);
        Ok(NativeEngine {
            spec,
            positions,
            overlays: Mutex::new(overlays),
            default_memory_limit: engine.default_memory_limit(),
            default_cache_limit: engine.ledger().limit(),
            ledger: engine.ledger().clone(),
            engine: Arc::new(Mutex::new(engine)),
        })
    }

    #[napi]
    pub fn default_memory_limit(&self) -> f64 {
        self.default_memory_limit
    }

    #[napi]
    pub fn default_cache_limit(&self) -> f64 {
        self.default_cache_limit
    }

    /// The bytes the engine keeps cached between runs, which takes effect as
    /// a run starts or ends.
    #[napi]
    pub fn set_cache_limit(&self, bytes: f64) -> napi::Result<()> {
        if bytes.is_nan() || bytes < 0.0 {
            return Err(thrown(Fail::Type(format!(
                "A cache limit is a number of bytes, not {bytes}"
            ))));
        }
        self.ledger.set_limit(bytes);
        Ok(())
    }

    /// The subject kinds of overlays a query names, as the host gives them.
    #[napi]
    pub fn overlay_kinds(&self, kinds: HashMap<String, String>) {
        locked(&self.overlays).kinds.extend(kinds);
    }

    #[napi]
    pub fn overlay_revision(&self, revision: f64) {
        locked(&self.overlays).revision = revision;
    }

    /// One overlay's values as read from a document; refuses those of
    /// another overlay, or numbered apart from its own positions: another
    /// numbering than its store's, or for an engine of a document's text,
    /// one whose blocks' counts differ, the only check its records allow.
    #[napi]
    pub fn overlay_values_of(
        &self,
        name: String,
        values: &loaded::NativeOverlayValues,
    ) -> napi::Result<()> {
        if values.key != name {
            return Err(invalid(format!(
                "The values are of {}, not {name}",
                values.key
            )));
        }
        let numbered = &values.numbering;
        let same = match &self.positions {
            Positions::Numbered(numbering) => Arc::ptr_eq(numbering, numbered),
            Positions::Read(counts) => counts
                .iter()
                .enumerate()
                .all(|(kind, &count)| numbered.tables.get(kind).map(Vec::len) == Some(count)),
        };
        if !same {
            return Err(invalid(format!(
                "The values of {name} are numbered apart from the engine's positions"
            )));
        }
        locked(&self.overlays)
            .values
            .insert(name, values.values.clone());
        Ok(())
    }

    /// One overlay's subject paths and canonical value texts, in the host's order.
    #[napi]
    pub fn overlay_values(
        &self,
        name: String,
        starts: Uint32Array,
        paths: Int32Array,
        texts: Vec<String>,
    ) -> napi::Result<()> {
        let starts = starts.to_vec();
        let ordered = starts.len() == texts.len() + 1 && starts_cover(&starts, paths.len());
        if !ordered {
            return Err(invalid(format!(
                "The values of {name} do not start where their paths do"
            )));
        }
        let values = OverlayValues {
            starts,
            paths: paths.to_vec(),
            texts,
        };
        locked(&self.overlays).values.insert(name, Arc::new(values));
        Ok(())
    }

    #[napi(catch_unwind)]
    pub fn overlays_in(&self, node: String) -> napi::Result<Vec<String>> {
        Ok(Node::parse(&node).map_err(thrown)?.overlays())
    }

    #[napi(catch_unwind)]
    pub fn compile(&self, node: String, limits: Option<String>) -> napi::Result<NativeCompiled> {
        let node = Node::parse(&node).map_err(thrown)?;
        let limits = match limits {
            Some(limits) => {
                serde_json::from_str(&limits).map_err(|problem| invalid(problem.to_string()))?
            }
            None => LIMITS,
        };
        let overlays = locked(&self.overlays);
        let kind_of = |name: &str| overlays.kind_of(name).map(str::to_string);
        let plan = compile(&self.spec, &node, &kind_of, limits).map_err(thrown)?;
        Ok(NativeCompiled {
            sort: plan.sort,
            params: plan.params,
        })
    }

    /// Runs on the threadpool over the overlays as sent so far; the wrapper
    /// asks for one call at a time.
    #[napi(ts_return_type = "Promise<QueryCursor>")]
    pub fn start(
        &self,
        node: String,
        params: Vec<String>,
        options: String,
    ) -> AsyncTask<StartTask> {
        AsyncTask::new(StartTask {
            engine: self.engine.clone(),
            overlays: locked(&self.overlays).clone(),
            node,
            params,
            options,
            asked: Instant::now(),
        })
    }
}

/// A started run's answer, written a chunk at a time.
#[napi]
pub struct QueryCursor {
    engine: Arc<Mutex<Engine>>,
    cursor: Arc<Mutex<Option<Cursor>>>,
}

#[napi]
impl QueryCursor {
    /// The next chunk of at most `max_bytes` of items, or one item, as JSON
    /// naming its sets and universes by their index in `sets` and `universes`.
    /// A chunk longer than `largest_bytes`, or than a JS string can be, fails
    /// the run `memory`, and throws if that failure cannot fit either. A throw
    /// closes the cursor.
    #[napi(ts_return_type = "Promise<NativeChunk>")]
    pub fn next(
        &self,
        max_bytes: Option<f64>,
        largest_bytes: Option<f64>,
    ) -> napi::Result<AsyncTask<NextTask>> {
        Ok(AsyncTask::new(NextTask {
            engine: self.engine.clone(),
            cursor: self.cursor.clone(),
            max_bytes: max_bytes.map_or(Ok(RUN_CHUNK_BYTES), bytes)?,
            largest: largest_bytes
                .map_or(Ok(LARGEST_STRING), bytes)?
                .min(LARGEST_STRING),
        }))
    }

    /// Releases the answer; the cursor refuses any later chunk.
    #[napi]
    pub fn close(&self) {
        locked(&self.cursor).take();
    }
}

#[napi(object, object_from_js = false)]
pub struct NativeChunk {
    pub json: String,
    pub sets: Vec<NativeSubjects>,
    pub universes: Vec<NativeUniverse>,
}

/// A run's subject set, listed by the engine that found it.
#[napi]
pub struct NativeSubjects {
    engine: Arc<Mutex<Engine>>,
    set: SubjectSet,
}

#[napi]
impl NativeSubjects {
    /// Every subject's path, in order, as JSON.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn paths(&self, options: NativeListOptions) -> AsyncTask<ListTask> {
        ListTask::new(&self.engine, Listed::Paths(self.set.clone()), options)
    }
}

/// A run's universe, listed by the engine that found it.
#[napi]
pub struct NativeUniverse {
    engine: Arc<Mutex<Engine>>,
    universe: Arc<Universe>,
}

#[napi]
impl NativeUniverse {
    /// Every node of the universe, as JSON.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn nodes(&self, options: NativeListOptions) -> AsyncTask<ListTask> {
        ListTask::new(&self.engine, Listed::Nodes(self.universe.clone()), options)
    }
}

#[napi(object)]
pub struct NativeListOptions {
    pub budget: f64,
    pub time_limit_ms: Option<f64>,
    pub memory_limit: Option<f64>,
    pub waited_ms: f64,
}

// Timed from when the wrapper was asked, not from when the engine was free.
fn asked_before(now: Instant, waited_ms: f64) -> Instant {
    Some(waited_ms)
        .filter(|waited| waited.is_finite() && *waited > 0.0)
        .and_then(|waited| now.checked_sub(Duration::from_secs_f64(waited / 1000.0)))
        .unwrap_or(now)
}

pub(crate) fn panicked(what: &str, cause: Box<dyn Any + Send>) -> Fail {
    let cause = cause
        .downcast_ref::<&str>()
        .map(|cause| cause.to_string())
        .or_else(|| cause.downcast_ref::<String>().cloned())
        .unwrap_or_default();
    Fail::Error(format!("The native {what} failed: {cause}"))
}

pub(crate) fn failed(what: &str, cause: Box<dyn Any + Send>) -> Error {
    thrown(panicked(what, cause))
}

// Caches a panic left half built must not answer a later call.
fn guarded<T>(
    engine: &Mutex<Engine>,
    call: impl FnOnce(&mut Engine) -> Done<T>,
) -> napi::Result<T> {
    let mut engine = locked(engine);
    match panic::catch_unwind(AssertUnwindSafe(|| call(&mut engine))) {
        Ok(done) => done.map_err(thrown),
        Err(cause) => {
            if let Ok(fresh) = engine.renewed() {
                *engine = fresh;
            }
            Err(failed("engine", cause))
        }
    }
}

pub struct StartTask {
    engine: Arc<Mutex<Engine>>,
    overlays: Overlays,
    node: String,
    params: Vec<String>,
    options: String,
    asked: Instant,
}

impl Task for StartTask {
    type Output = Cursor;
    type JsValue = QueryCursor;

    fn compute(&mut self) -> napi::Result<Cursor> {
        let node = Node::parse(&self.node).map_err(thrown)?;
        let options: Options =
            serde_json::from_str(&self.options).map_err(|problem| invalid(problem.to_string()))?;
        let params = options
            .params
            .into_iter()
            .map(|(name, value)| {
                let value = match value {
                    Param::One(value) => ParamValue::One(value),
                    Param::Many(values) => ParamValue::Many(values),
                };
                (name, value)
            })
            .collect();
        let asked = asked_before(self.asked, options.waited_ms.unwrap_or(0.0));
        let plan = Plan {
            sort: String::new(),
            params: std::mem::take(&mut self.params),
        };
        let overlays = std::mem::take(&mut self.overlays);
        guarded(&self.engine, |engine| {
            let run = RunOptions {
                params,
                limits: options.limits.unwrap_or(LIMITS),
                meter: Meter {
                    budget: options.budget.unwrap_or(f64::INFINITY),
                    time_limit_ms: options.time_limit_ms.unwrap_or(f64::INFINITY),
                    memory_limit: options
                        .memory_limit
                        .unwrap_or(engine.default_memory_limit()),
                    asked,
                },
            };
            engine.start(&node, &plan, &run, overlays)
        })
    }

    fn resolve(&mut self, _: Env, cursor: Cursor) -> napi::Result<QueryCursor> {
        Ok(QueryCursor {
            engine: self.engine.clone(),
            cursor: Arc::new(Mutex::new(Some(cursor))),
        })
    }
}

pub struct NextTask {
    engine: Arc<Mutex<Engine>>,
    cursor: Arc<Mutex<Option<Cursor>>>,
    max_bytes: usize,
    largest: usize,
}

impl Task for NextTask {
    type Output = Chunk;
    type JsValue = NativeChunk;

    fn compute(&mut self) -> napi::Result<Chunk> {
        let mut slot = locked(&self.cursor);
        let Some(cursor) = slot.as_mut() else {
            return Err(thrown(Fail::Error("The query's stream is closed".into())));
        };
        let chunk = guarded(&self.engine, |engine| {
            cursor.next(engine, self.max_bytes, self.largest)
        });
        // A throw, or a panic mid-chunk, leaves no answer to go on with.
        if chunk.is_err() {
            *slot = None;
        }
        chunk
    }

    fn resolve(&mut self, _: Env, chunk: Chunk) -> napi::Result<NativeChunk> {
        let engine = &self.engine;
        Ok(NativeChunk {
            json: chunk.json,
            sets: chunk
                .handles
                .sets
                .into_iter()
                .map(|set| NativeSubjects {
                    engine: engine.clone(),
                    set,
                })
                .collect(),
            universes: chunk
                .handles
                .universes
                .into_iter()
                .map(|universe| NativeUniverse {
                    engine: engine.clone(),
                    universe,
                })
                .collect(),
        })
    }
}

enum Listed {
    Paths(SubjectSet),
    Nodes(Arc<Universe>),
}

pub struct ListTask {
    engine: Arc<Mutex<Engine>>,
    listed: Listed,
    options: NativeListOptions,
    asked: Instant,
}

impl ListTask {
    fn new(
        engine: &Arc<Mutex<Engine>>,
        listed: Listed,
        options: NativeListOptions,
    ) -> AsyncTask<ListTask> {
        let asked = asked_before(Instant::now(), options.waited_ms);
        AsyncTask::new(ListTask {
            engine: engine.clone(),
            listed,
            options,
            asked,
        })
    }
}

impl Task for ListTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        guarded(&self.engine, |engine| {
            let meter = Meter {
                budget: self.options.budget,
                time_limit_ms: self.options.time_limit_ms.unwrap_or(f64::INFINITY),
                memory_limit: self
                    .options
                    .memory_limit
                    .unwrap_or(engine.default_memory_limit()),
                asked: self.asked,
            };
            match &self.listed {
                Listed::Paths(set) => engine.subject_paths(set, &meter, LARGEST_STRING),
                Listed::Nodes(universe) => {
                    engine.universe_listing(universe, &meter, LARGEST_STRING)
                }
            }
        })
    }

    fn resolve(&mut self, _: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}
