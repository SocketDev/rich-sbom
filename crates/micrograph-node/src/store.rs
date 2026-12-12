use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Mutex, Weak};

use napi::bindgen_prelude::{
    AsyncTask, Buffer, Int32Array, ToNapiValue, TypeName, Uint32Array, Utf16String,
};
use napi::{Env, Task};
use napi_derive::napi;

use micrograph::{
    Done, Fail, Numbering, Prefix, Reached, RecordWriter, Records, Spec, Store, StoreMark,
    UnknownParts,
};

use crate::{
    NativeEngine, NativeSpec, NativeUnknown, failed, invalid, locked, native_unknown, thrown,
};

pub(crate) struct Held {
    pub(crate) store: Store,
    // A panic mid-write leaves the store neither as it was nor written.
    pub(crate) broken: bool,
}

pub(crate) type Shared = Arc<Mutex<Held>>;

pub(crate) fn unbroken(held: &Held) -> napi::Result<()> {
    if held.broken {
        return Err(thrown(Fail::Error(
            "The store failed in an earlier write".into(),
        )));
    }
    Ok(())
}

fn writing<T>(held: &Mutex<Held>, write: impl FnOnce(&mut Store) -> Done<T>) -> napi::Result<T> {
    let mut held = locked(held);
    unbroken(&held)?;
    match panic::catch_unwind(AssertUnwindSafe(|| write(&mut held.store))) {
        Ok(done) => done.map_err(thrown),
        Err(cause) => {
            held.broken = true;
            Err(failed("store", cause))
        }
    }
}

// The lock is held only to take the prefix; reading it waits for no write.
pub(crate) fn prefix(held: &Mutex<Held>, size: u32) -> napi::Result<Prefix> {
    let held = locked(held);
    unbroken(&held)?;
    held.store.prefix(size as usize).map_err(thrown)
}

// A read's panic is its own: the store it read is as it was.
fn unwinding<T>(read: impl FnOnce() -> Done<T>) -> napi::Result<T> {
    match panic::catch_unwind(AssertUnwindSafe(read)) {
        Ok(done) => done.map_err(thrown),
        Err(cause) => Err(failed("store", cause)),
    }
}

fn numbered(held: &Mutex<Held>, prefix: &Prefix) -> napi::Result<Arc<Numbering>> {
    let numbering = unwinding(|| prefix.numbering())?;
    if !prefix.is_numbered() {
        locked(held).store.keep_numbering(prefix, &numbering);
    }
    Ok(numbering)
}

/// A store's nodes, as `Store` holds them, behind a lock the threadpool shares.
#[napi]
pub struct NativeStore {
    held: Shared,
    // Kept apart from the lock, which a task on the threadpool may hold.
    spec: Arc<Spec>,
}

/// A numbering: the nodes in position order, and each kind's block's count.
#[napi]
pub struct NativeNumbering {
    store: StoreToken,
    numbering: Arc<Numbering>,
    size: usize,
    // The store's roll-backs when it was numbered.
    cuts: usize,
    // Built on the threadpool, not by the getter on the JS thread.
    order: Vec<i32>,
}

impl NativeNumbering {
    /// The numbering, refused unless it numbers `store`'s nodes.
    pub(crate) fn of_store(&self, store: &Shared) -> napi::Result<&Arc<Numbering>> {
        if !Weak::ptr_eq(&self.store.0, &Arc::downgrade(store)) {
            return Err(invalid(
                "The numbering numbers another store's nodes".into(),
            ));
        }
        Ok(&self.numbering)
    }

    /// How many nodes it numbers, and the store's roll-backs when it did.
    pub(crate) fn extent(&self) -> (usize, usize) {
        (self.size, self.cuts)
    }

    fn of(store: StoreToken, prefix: &Prefix, numbering: Arc<Numbering>) -> Self {
        let order = numbering.order(prefix.spec()).collect();
        NativeNumbering::ordered(store, prefix, numbering, order)
    }

    fn ordered(
        store: StoreToken,
        prefix: &Prefix,
        numbering: Arc<Numbering>,
        order: Vec<i32>,
    ) -> Self {
        NativeNumbering {
            store,
            numbering,
            size: prefix.size(),
            cuts: prefix.cuts(),
            order,
        }
    }
}

#[napi]
impl NativeNumbering {
    #[napi(getter)]
    pub fn order(&self) -> Int32Array {
        Int32Array::new(self.order.clone())
    }

    /// By kind index.
    #[napi(getter)]
    pub fn counts(&self) -> Uint32Array {
        Uint32Array::new(
            self.numbering
                .tables
                .iter()
                .map(|table| table.len() as u32)
                .collect(),
        )
    }
}

/// What a store held, to roll back to once.
#[napi]
pub struct NativeMark {
    mark: Mutex<Option<StoreMark>>,
    size: u32,
    strings: u32,
}

#[napi]
impl NativeMark {
    #[napi(getter)]
    pub fn size(&self) -> u32 {
        self.size
    }

    /// How many strings the store held, the empty one included.
    #[napi(getter)]
    pub fn strings(&self) -> u32 {
        self.strings
    }
}

/// Rows added since a size: kinds, forms, each row's kind's string columns as
/// string ids (0 for none), and each of its form's lists by length and targets.
#[napi(object, object_from_js = false)]
pub struct NativeRows {
    pub kinds: Int32Array,
    pub forms: Int32Array,
    pub strings: Int32Array,
    pub lists: Int32Array,
}

/// The records from `from` on as `NativeRows` gives them.
pub(crate) fn rows_of(spec: &Spec, records: &Records, from: i32) -> napi::Result<Rows> {
    let (mut kinds, mut forms, mut strings, mut lists) = (vec![], vec![], vec![], vec![]);
    for node in from..records.size as i32 {
        let kind = records.kind_of(node);
        let form = records
            .form_of(node)
            .ok_or_else(|| thrown(Fail::Error(format!("No node {node}"))))?;
        kinds.push(kind);
        forms.push(form as i32);
        let declared = spec.kinds[kind as usize].strings.len();
        strings.extend(
            records.strings_of(node)[..declared]
                .iter()
                .map(|string| string.map_or(0, |symbol| symbol.first_seen() as i32)),
        );
        for slot in 0..spec.slots(kind as usize, form).len() {
            let targets = records.list(node, slot);
            lists.push(targets.len() as i32);
            lists.extend_from_slice(targets);
        }
    }
    Ok(Rows {
        kinds,
        forms,
        strings,
        lists,
    })
}

pub struct Rows {
    kinds: Vec<i32>,
    forms: Vec<i32>,
    strings: Vec<i32>,
    lists: Vec<i32>,
}

impl From<Rows> for NativeRows {
    fn from(rows: Rows) -> Self {
        NativeRows {
            kinds: Int32Array::new(rows.kinds),
            forms: Int32Array::new(rows.forms),
            strings: Int32Array::new(rows.strings),
            lists: Int32Array::new(rows.lists),
        }
    }
}

/// What a store's roots reach, to add to another store of its spec.
#[napi]
pub struct NativeReached {
    reached: Arc<Reached>,
}

#[napi]
impl NativeReached {
    /// Each row's node in the store it was read from.
    #[napi(getter)]
    pub fn nodes(&self) -> Int32Array {
        Int32Array::new(self.reached.nodes.clone())
    }

    /// What of the document its store loaded it leaves out.
    #[napi(getter)]
    pub fn dropped(&self) -> Vec<NativeUnknown> {
        native_unknown(&self.reached.dropped)
    }
}

impl NativeStore {
    pub(crate) fn spec(&self) -> &Arc<Spec> {
        &self.spec
    }

    pub(crate) fn shared(&self) -> Shared {
        self.held.clone()
    }

    pub(crate) fn token(&self) -> StoreToken {
        StoreToken(Arc::downgrade(&self.held))
    }

    pub(crate) fn is(&self, token: &StoreToken) -> bool {
        Weak::ptr_eq(&token.0, &Arc::downgrade(&self.held))
    }
}

/// Which store a value belongs to, without keeping the store alive.
pub(crate) struct StoreToken(Weak<Mutex<Held>>);

#[napi]
impl NativeStore {
    #[napi(constructor)]
    pub fn new(spec: &NativeSpec) -> Self {
        NativeStore {
            held: Arc::new(Mutex::new(Held {
                store: Store::new(spec.spec.clone()),
                broken: false,
            })),
            spec: spec.spec.clone(),
        }
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        locked(&self.held).store.size() as u32
    }

    /// One input as `commit` takes it, naming only stored nodes.
    #[napi(catch_unwind)]
    pub fn add(&self, input: Int32Array, text: Utf16String) -> napi::Result<i32> {
        writing(&self.held, |store| store.add(&input, &text))
    }

    /// Inputs as `Builder::commit` takes them, `~at` for input `at`. Gives each
    /// input's node; a refused batch leaves the store as it was.
    #[napi(ts_return_type = "Promise<Int32Array>")]
    pub fn commit(&self, inputs: Int32Array, text: Utf16String) -> AsyncTask<StoreTask<Vec<i32>>> {
        let inputs = inputs.to_vec();
        self.write_task(move |store| store.commit(&inputs, &text))
    }

    /// A task on the threadpool under the store's lock; a panic in it breaks the store.
    pub(crate) fn write_task<T: Settled>(
        &self,
        write: impl FnOnce(&mut Store) -> Done<T> + Send + 'static,
    ) -> AsyncTask<StoreTask<T>> {
        StoreTask::new(self, move |held| writing(held, write))
    }

    #[napi]
    pub fn mark(&self) -> NativeMark {
        let mark = locked(&self.held).store.mark();
        NativeMark {
            size: mark.size() as u32,
            strings: mark.strings() as u32,
            mark: Mutex::new(Some(mark)),
        }
    }

    #[napi(catch_unwind)]
    pub fn roll_back(&self, mark: &NativeMark) -> napi::Result<()> {
        let Some(mark) = locked(&mark.mark).take() else {
            return Err(thrown(Fail::Error("The mark is rolled back to".into())));
        };
        writing(&self.held, |store| {
            if mark.size() > store.size() || mark.strings() > store.string_count() {
                return Err(Fail::Error("The mark is past what the store holds".into()));
            }
            store.roll_back(mark);
            Ok(())
        })
    }

    /// Into an empty store, a document's JSON text, numbered as it is.
    #[napi(ts_return_type = "Promise<NativeNumbering>")]
    pub fn load(&self, document: Buffer) -> AsyncTask<StoreTask<NativeNumbering>> {
        // The host may change its buffer while the task reads it.
        let document = document.to_vec();
        let spec = self.spec.clone();
        let token = self.token();
        StoreTask::new(self, move |held| {
            let mut loaded = Store::new(spec.clone());
            let numbering = unwinding(|| loaded.load(&document))?;
            let order = numbering.order(&spec).collect();
            writing(held, |store| {
                store.take_loaded(loaded)?;
                let prefix = store.prefix(store.size())?;
                Ok(NativeNumbering::ordered(token, &prefix, numbering, order))
            })
        })
    }

    /// A document's JSON text, merged with what the store holds; refused
    /// where it holds node blocks or members the spec does not know, unless
    /// `drop_unknown`, which gives what it dropped.
    #[napi(ts_return_type = "Promise<NativeUnknown[]>")]
    pub fn add_document(
        &self,
        document: Buffer,
        drop_unknown: bool,
    ) -> AsyncTask<StoreTask<UnknownParts>> {
        let document = document.to_vec();
        let spec = self.spec.clone();
        StoreTask::new(self, move |held| {
            let (records, dropped) =
                unwinding(|| Store::read_document(&spec, &document, drop_unknown))?;
            match writing(held, |store| Ok(store.add_read(records).err()))? {
                Some(fail) => Err(thrown(Store::named(&spec, &document, fail))),
                None => Ok(dropped),
            }
        })
    }

    /// What the roots among the first `size` nodes reach; refused where the
    /// store holds what its spec does not know, unless `drop_unknown`.
    #[napi(ts_return_type = "Promise<NativeReached>")]
    pub fn reached(&self, size: u32, drop_unknown: bool) -> AsyncTask<StoreTask<Arc<Reached>>> {
        StoreTask::new(self, move |held| {
            let prefix = prefix(held, size)?;
            unwinding(|| prefix.reached(drop_unknown)).map(Arc::new)
        })
    }

    /// What of the document it loaded the spec does not know.
    #[napi(getter)]
    pub fn unknown(&self) -> napi::Result<Vec<NativeUnknown>> {
        let held = locked(&self.held);
        unbroken(&held)?;
        Ok(native_unknown(held.store.unknown()))
    }

    /// Gives each reached row's node here.
    #[napi(ts_return_type = "Promise<Int32Array>")]
    pub fn add_store(&self, reached: &NativeReached) -> AsyncTask<StoreTask<Vec<i32>>> {
        let reached = reached.reached.clone();
        self.write_task(move |store| store.add_store(&reached))
    }

    /// The numbering of the first `size` nodes, which no later node changes.
    #[napi(ts_return_type = "Promise<NativeNumbering>")]
    pub fn numbering(&self, size: u32) -> AsyncTask<StoreTask<NativeNumbering>> {
        let token = self.token();
        StoreTask::new(self, move |held| {
            let prefix = prefix(held, size)?;
            let numbering = numbered(held, &prefix)?;
            Ok(NativeNumbering::of(token, &prefix, numbering))
        })
    }

    /// The numbering of the document loaded, until the store changes; else its own.
    #[napi(ts_return_type = "Promise<NativeNumbering>")]
    pub fn document_numbering(&self, size: u32) -> AsyncTask<StoreTask<NativeNumbering>> {
        let token = self.token();
        StoreTask::new(self, move |held| {
            let prefix = prefix(held, size)?;
            let numbering = match prefix.read() {
                Some(read) => read.clone(),
                None => numbered(held, &prefix)?,
            };
            Ok(NativeNumbering::of(token, &prefix, numbering))
        })
    }

    /// A query engine over the first `size` nodes, as over the document they
    /// write: its records shared with the store where they are its own.
    #[napi(ts_return_type = "Promise<NativeEngine>")]
    pub fn engine(
        &self,
        size: u32,
        has_overlays: bool,
        unresolved_overlays: Vec<String>,
        unresolved_kinds: HashMap<String, String>,
    ) -> AsyncTask<StoreTask<NativeEngine>> {
        StoreTask::new(self, move |held| {
            let prefix = prefix(held, size)?;
            let numbering = numbered(held, &prefix)?;
            let records = unwinding(|| prefix.numbered_records(&numbering))?;
            let spec = prefix.shared_spec().clone();
            drop(prefix);
            panic::catch_unwind(AssertUnwindSafe(|| {
                NativeEngine::of(
                    spec,
                    records,
                    has_overlays,
                    unresolved_overlays,
                    unresolved_kinds,
                )
            }))
            .unwrap_or_else(|cause| Err(failed("engine", cause)))
        })
    }

    /// The node records a numbering of this store writes, block by block.
    #[napi]
    pub fn records(&self, numbering: &NativeNumbering) -> napi::Result<NativeRecords> {
        locked(&self.held).store.refuse_unknown().map_err(thrown)?;
        Ok(NativeRecords {
            held: self.held.clone(),
            numbering: numbering.of_store(&self.held)?.clone(),
            size: numbering.size,
            cuts: numbering.cuts,
            writer: Arc::new(RecordWriter::new(&self.spec)),
            next: Arc::new(Mutex::new((0, 0))),
        })
    }

    #[napi(catch_unwind)]
    pub fn rows(&self, from: u32) -> napi::Result<NativeRows> {
        let held = locked(&self.held);
        unbroken(&held)?;
        rows_of(held.store.spec(), held.store.records(), from as i32).map(NativeRows::from)
    }

    /// The texts of the string ids from `from` on; ids start at 1, the empty string's.
    #[napi(catch_unwind)]
    pub fn texts(&self, from: u32) -> napi::Result<Vec<String>> {
        let held = locked(&self.held);
        unbroken(&held)?;
        Ok(held
            .store
            .texts(from as usize)
            .map(str::to_string)
            .collect())
    }
}

/// A numbering's node records, written a batch at a time.
#[napi]
pub struct NativeRecords {
    held: Shared,
    numbering: Arc<Numbering>,
    size: usize,
    cuts: usize,
    writer: Arc<RecordWriter>,
    // The block, by its place in the spec's order, and the record in it.
    next: Arc<Mutex<(usize, usize)>>,
}

/// Records of one block, each on its own line; none past the last block.
#[napi(object, object_from_js = false)]
pub struct NativeRecordBatch {
    pub block: Option<String>,
    pub text: String,
}

#[napi]
impl NativeRecords {
    /// The next records of one block, about `max_bytes` of them, at least one.
    #[napi(ts_return_type = "Promise<NativeRecordBatch>")]
    pub fn next(&self, max_bytes: u32) -> AsyncTask<RecordsTask> {
        AsyncTask::new(RecordsTask {
            held: self.held.clone(),
            numbering: self.numbering.clone(),
            size: self.size,
            cuts: self.cuts,
            writer: self.writer.clone(),
            next: self.next.clone(),
            max_bytes: max_bytes as usize,
        })
    }
}

pub struct RecordsTask {
    held: Shared,
    numbering: Arc<Numbering>,
    size: usize,
    cuts: usize,
    writer: Arc<RecordWriter>,
    next: Arc<Mutex<(usize, usize)>>,
    max_bytes: usize,
}

impl Task for RecordsTask {
    type Output = NativeRecordBatch;
    type JsValue = NativeRecordBatch;

    fn compute(&mut self) -> napi::Result<NativeRecordBatch> {
        let held = locked(&self.held);
        unbroken(&held)?;
        if !held.store.intact(self.cuts, self.size) {
            return Err(thrown(Fail::Error(
                "The store dropped nodes since it was numbered".into(),
            )));
        }
        let mut next = locked(&self.next);
        let store = &held.store;
        let spec = store.spec();
        let written = panic::catch_unwind(AssertUnwindSafe(|| {
            let (mut block, mut at) = *next;
            while block < spec.blocks.len()
                && at >= self.numbering.tables[spec.blocks[block] as usize].len()
            {
                block += 1;
                at = 0;
            }
            let Some(&kind) = spec.blocks.get(block) else {
                *next = (block, at);
                return NativeRecordBatch {
                    block: None,
                    text: String::new(),
                };
            };
            let table = &self.numbering.tables[kind as usize];
            let mut text = String::new();
            while at < table.len() && (text.is_empty() || text.len() < self.max_bytes) {
                if !text.is_empty() {
                    text.push('\n');
                }
                self.writer
                    .write(store.records(), &self.numbering, table[at], &mut text);
                at += 1;
            }
            *next = (block, at);
            NativeRecordBatch {
                block: Some(spec.kinds[kind as usize].block_key.clone()),
                text,
            }
        }));
        written.map_err(|cause| failed("writer", cause))
    }

    fn resolve(&mut self, _: Env, batch: NativeRecordBatch) -> napi::Result<NativeRecordBatch> {
        Ok(batch)
    }
}

/// What a store's task gives, as the wrapper takes it.
pub trait Settled: Send + Sized + 'static {
    type Js: ToNapiValue + TypeName;
    fn settled(self) -> Self::Js;
}

impl Settled for () {
    type Js = ();
    fn settled(self) {}
}

impl Settled for Vec<i32> {
    type Js = Int32Array;
    fn settled(self) -> Int32Array {
        Int32Array::new(self)
    }
}

impl Settled for NativeNumbering {
    type Js = NativeNumbering;
    fn settled(self) -> NativeNumbering {
        self
    }
}

impl Settled for NativeEngine {
    type Js = NativeEngine;
    fn settled(self) -> NativeEngine {
        self
    }
}

impl Settled for UnknownParts {
    type Js = Vec<NativeUnknown>;
    fn settled(self) -> Vec<NativeUnknown> {
        native_unknown(&self)
    }
}

impl Settled for Arc<Reached> {
    type Js = NativeReached;
    fn settled(self) -> NativeReached {
        NativeReached { reached: self }
    }
}

type Work<T> = Box<dyn FnOnce(&Mutex<Held>) -> napi::Result<T> + Send>;

/// A store's write or read, on the threadpool.
pub struct StoreTask<T: Settled> {
    held: Shared,
    work: Option<Work<T>>,
}

impl<T: Settled> StoreTask<T> {
    fn new(
        store: &NativeStore,
        work: impl FnOnce(&Mutex<Held>) -> napi::Result<T> + Send + 'static,
    ) -> AsyncTask<StoreTask<T>> {
        StoreTask::of(store.held.clone(), work)
    }

    pub(crate) fn of(
        held: Shared,
        work: impl FnOnce(&Mutex<Held>) -> napi::Result<T> + Send + 'static,
    ) -> AsyncTask<StoreTask<T>> {
        AsyncTask::new(StoreTask {
            held,
            work: Some(Box::new(work)),
        })
    }
}

impl<T: Settled> Task for StoreTask<T> {
    type Output = T;
    type JsValue = T::Js;

    fn compute(&mut self) -> napi::Result<T> {
        let work = self
            .work
            .take()
            .ok_or_else(|| thrown(Fail::Error("The store's task ran twice".into())))?;
        work(&self.held)
    }

    fn resolve(&mut self, _: Env, output: T) -> napi::Result<T::Js> {
        Ok(output.settled())
    }
}
