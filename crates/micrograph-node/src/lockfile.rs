use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{AsyncTask, Buffer, Int32Array, Uint32Array, Utf16String};
use napi::{Env, Error, Status, Task};
use napi_derive::napi;

use micrograph::{
    Declared, Done, Encoding, Fail, FlagOrder, GroupInput, LockfileGraph, LockfileWorkspace,
    LockfileWriter, MemberInput, Roles, SingleMember, Spec, Subjects, Validation, Written,
    bind_extensions, extension_problems, i_json_string, single_member_graph,
};

use crate::overlay::NativeValidation;
use crate::store::{NativeStore, Settled, StoreTask, StoreToken};
use crate::{NativeSpec, failed, invalid, locked, panicked, refused, starts_cover, thrown};

struct State<W> {
    workspace: W,
    // A panic mid-call leaves the workspace half written.
    broken: bool,
}

impl<W> State<W> {
    fn usable(&self) -> Done<()> {
        if self.broken {
            return Err(Fail::Error(
                "The native lockfile encoder failed in an earlier call".into(),
            ));
        }
        Ok(())
    }

    fn shared(workspace: W) -> Arc<Mutex<State<W>>> {
        Arc::new(Mutex::new(State {
            workspace,
            broken: false,
        }))
    }
}

#[napi]
pub struct NativeLockfileWorkspace {
    state: Arc<Mutex<State<LockfileWorkspace>>>,
    flags: u32,
    labels: AtomicUsize,
    running: Arc<AtomicBool>,
}

// Tasks take the state in whatever order the threadpool runs them, so a
// call is refused until the one before it has settled.
struct Running(Arc<AtomicBool>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn start(running: &Arc<AtomicBool>) -> napi::Result<Running> {
    if running.swap(true, Ordering::Acquire) {
        return Err(Error::new(
            Status::GenericFailure,
            "The lockfile encoder is still running an earlier call".to_string(),
        ));
    }
    Ok(Running(running.clone()))
}

fn guarded<W, T>(
    state: &Mutex<State<W>>,
    call: impl FnOnce(&mut State<W>) -> T,
) -> napi::Result<T> {
    let mut state = locked(state);
    state.usable().map_err(thrown)?;
    match panic::catch_unwind(AssertUnwindSafe(|| call(&mut state))) {
        Ok(done) => Ok(done),
        Err(cause) => {
            state.broken = true;
            Err(failed("lockfile encoder", cause))
        }
    }
}

fn covered(starts: &[u32], values: &[u32], what: &str) -> napi::Result<()> {
    if starts_cover(starts, values.len()) {
        Ok(())
    } else {
        Err(invalid(format!(
            "The {what} starts do not cover their values"
        )))
    }
}

fn lists(starts: &[u32], values: &[u32], what: &str) -> napi::Result<Vec<Vec<u32>>> {
    covered(starts, values, what)?;
    Ok(starts
        .windows(2)
        .map(|pair| values[pair[0] as usize..pair[1] as usize].to_vec())
        .collect())
}

fn within(positions: &[u32], size: usize, what: &str) -> napi::Result<()> {
    match positions
        .iter()
        .find(|&&position| position as usize >= size)
    {
        Some(position) => Err(invalid(format!("No position {position} for {what}"))),
        None => Ok(()),
    }
}

pub struct AddMemberTask {
    state: Arc<Mutex<State<LockfileWorkspace>>>,
    _running: Running,
    graph: LockfileGraph,
    directs: Vec<Vec<u32>>,
    declarations: Vec<u32>,
    asked: Vec<u32>,
}

#[napi(object, object_from_js = false)]
pub struct NativeLockfileMember {
    pub groups: Uint32Array,
    pub declaration_starts: Uint32Array,
    pub declarations: Uint32Array,
    /// The groups' answers for the asked positions, group after group.
    pub uses: Int32Array,
}

pub struct AddedMember {
    groups: Vec<u32>,
    declaration_starts: Vec<u32>,
    declarations: Vec<u32>,
    uses: Vec<i32>,
}

impl Task for AddMemberTask {
    type Output = AddedMember;
    type JsValue = NativeLockfileMember;

    fn compute(&mut self) -> napi::Result<AddedMember> {
        let AddMemberTask {
            state,
            graph,
            directs,
            declarations,
            asked,
            ..
        } = self;
        let added = guarded(state, |state| {
            state
                .workspace
                .add_member(graph, directs, declarations, asked)
        })?;
        Ok(AddedMember::from(added))
    }

    fn resolve(&mut self, _: Env, added: AddedMember) -> napi::Result<NativeLockfileMember> {
        Ok(added.into())
    }
}

impl From<micrograph::AddedMember> for AddedMember {
    fn from(added: micrograph::AddedMember) -> Self {
        let (declaration_starts, declarations) = flat(added.declarations.into_iter());
        AddedMember {
            groups: added.groups,
            declaration_starts,
            declarations,
            uses: added.uses.concat(),
        }
    }
}

impl From<AddedMember> for NativeLockfileMember {
    fn from(added: AddedMember) -> Self {
        NativeLockfileMember {
            groups: added.groups.into(),
            declaration_starts: added.declaration_starts.into(),
            declarations: added.declarations.into(),
            uses: added.uses.into(),
        }
    }
}

pub struct FinishTask {
    state: Arc<Mutex<State<LockfileWorkspace>>>,
    _running: Running,
    rank: Vec<u32>,
}

#[napi(object, object_from_js = false)]
pub struct NativeLockfileEncoding {
    pub contents: Int32Array,
    pub depends_on_starts: Uint32Array,
    pub depends_on: Uint32Array,
    pub dependency_of: Int32Array,
    pub direct_starts: Uint32Array,
    pub direct: Uint32Array,
    pub replacement_starts: Uint32Array,
    /// Each replacement's from, then its to.
    pub replacements: Uint32Array,
    pub unreached: Uint32Array,
}

fn flat<T: Copy>(lists: impl Iterator<Item = Vec<T>>) -> (Vec<u32>, Vec<T>) {
    let mut starts = vec![0];
    let mut values = Vec::new();
    for list in lists {
        values.extend(list);
        starts.push(values.len() as u32);
    }
    (starts, values)
}

pub struct FlatEncoding {
    contents: Vec<i32>,
    depends_on_starts: Vec<u32>,
    depends_on: Vec<u32>,
    dependency_of: Vec<i32>,
    direct_starts: Vec<u32>,
    direct: Vec<u32>,
    replacement_starts: Vec<u32>,
    replacements: Vec<u32>,
    unreached: Vec<u32>,
}

impl Task for FinishTask {
    type Output = FlatEncoding;
    type JsValue = NativeLockfileEncoding;

    fn compute(&mut self) -> napi::Result<FlatEncoding> {
        let Encoding {
            contents,
            depends_on,
            dependency_of,
            groups,
            unreached,
        } = guarded(&self.state, |state| state.workspace.finish(&self.rank))?;
        let (depends_on_starts, depends_on) = flat(depends_on.into_iter());
        let (replacement_starts, replacements) = flat(groups.iter().map(|group| {
            group
                .replacements
                .iter()
                .flat_map(|&(from, to)| [from, to])
                .collect()
        }));
        let (direct_starts, direct) = flat(groups.into_iter().map(|group| group.direct));
        Ok(FlatEncoding {
            contents,
            depends_on_starts,
            depends_on,
            dependency_of,
            direct_starts,
            direct,
            replacement_starts,
            replacements,
            unreached,
        })
    }

    fn resolve(&mut self, _: Env, encoding: FlatEncoding) -> napi::Result<NativeLockfileEncoding> {
        let FlatEncoding {
            contents,
            depends_on_starts,
            depends_on,
            dependency_of,
            direct_starts,
            direct,
            replacement_starts,
            replacements,
            unreached,
        } = encoding;
        Ok(NativeLockfileEncoding {
            contents: contents.into(),
            depends_on_starts: depends_on_starts.into(),
            depends_on: depends_on.into(),
            dependency_of: dependency_of.into(),
            direct_starts: direct_starts.into(),
            direct: direct.into(),
            replacement_starts: replacement_starts.into(),
            replacements: replacements.into(),
            unreached: unreached.into(),
        })
    }
}

#[napi]
impl NativeLockfileWorkspace {
    #[napi(constructor)]
    pub fn new(flags: u32) -> napi::Result<Self> {
        if flags > 30 {
            return Err(invalid(format!(
                "A content has no room for {flags} flag bits"
            )));
        }
        Ok(NativeLockfileWorkspace {
            state: State::shared(LockfileWorkspace::new(flags)),
            flags,
            labels: AtomicUsize::new(0),
            running: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Reads the member's groups and declarations off the main thread; the
    /// arrays are copied first.
    #[napi(ts_return_type = "Promise<NativeLockfileMember>")]
    #[allow(clippy::too_many_arguments)]
    pub fn add_member(
        &self,
        contents: Int32Array,
        child_starts: Uint32Array,
        children: Uint32Array,
        direct_starts: Uint32Array,
        direct: Uint32Array,
        declarations: Uint32Array,
        asked: Uint32Array,
    ) -> napi::Result<AsyncTask<AddMemberTask>> {
        let size = contents.len();
        if let Some(content) = contents.iter().find(|&&content| content < 0) {
            return Err(invalid(format!("A content {content} is negative")));
        }
        covered(&child_starts, &children, "children")?;
        if child_starts.len() != size + 1 {
            return Err(invalid(format!(
                "{} children lists for {size} contents",
                child_starts.len().saturating_sub(1)
            )));
        }
        within(&children, size, "a child")?;
        let directs = lists(&direct_starts, &direct, "direct")?;
        within(&direct, size, "a direct dependency")?;
        within(&declarations, size, "a declaration")?;
        within(&asked, size, "an asked position")?;
        let labels = contents
            .iter()
            .map(|&content| (content >> self.flags) as usize + 1)
            .max()
            .unwrap_or(0);
        let running = start(&self.running)?;
        self.labels.fetch_max(labels, Ordering::Relaxed);
        Ok(AsyncTask::new(AddMemberTask {
            state: self.state.clone(),
            _running: running,
            graph: LockfileGraph {
                contents: contents.to_vec(),
                child_start: child_starts.to_vec(),
                children: children.to_vec(),
            },
            directs,
            declarations: declarations.to_vec(),
            asked: asked.to_vec(),
        }))
    }

    /// Encodes the workspace, labels ordered by `rank`, one per label up to
    /// the highest any content added names.
    #[napi(ts_return_type = "Promise<NativeLockfileEncoding>")]
    pub fn finish(&self, rank: Uint32Array) -> napi::Result<AsyncTask<FinishTask>> {
        let labels = self.labels.load(Ordering::Relaxed);
        if rank.len() < labels {
            return Err(invalid(format!("{} ranks for {labels} labels", rank.len())));
        }
        let running = start(&self.running)?;
        Ok(AsyncTask::new(FinishTask {
            state: self.state.clone(),
            _running: running,
            rank: rank.to_vec(),
        }))
    }
}

#[napi(object)]
pub struct NativeOverlayPaths {
    pub name: String,
    pub subject: String,
    /// Each path's node positions, a level after another.
    pub paths: Int32Array,
}

pub struct ExtensionProblemsTask {
    spec: Arc<Spec>,
    document: Buffer,
    overlays: Vec<(String, String, Int32Array)>,
}

impl Task for ExtensionProblemsTask {
    type Output = Validation;
    type JsValue = NativeValidation;

    fn compute(&mut self) -> napi::Result<Validation> {
        let ExtensionProblemsTask {
            spec,
            document,
            overlays,
        } = self;
        let declared = |name: &str| {
            let (_, subject, paths) = overlays.iter().find(|(known, ..)| known == name)?;
            Declared::of(spec, subject, paths)
        };
        match panic::catch_unwind(AssertUnwindSafe(|| {
            extension_problems(spec, document, declared)
        })) {
            Ok(done) => done.map_err(thrown),
            Err(cause) => Err(failed("validator", cause)),
        }
    }

    fn resolve(&mut self, _: Env, found: Validation) -> napi::Result<NativeValidation> {
        Ok(NativeValidation::from(found))
    }
}

/// The spec's extensions on a document's JSON text, given the paths of the
/// overlays they read, past the spec's own rules, on the threadpool.
#[napi(ts_return_type = "Promise<NativeValidation>", catch_unwind)]
pub fn extension_problems_of(
    spec: &NativeSpec,
    document: Buffer,
    overlays: Vec<NativeOverlayPaths>,
) -> napi::Result<AsyncTask<ExtensionProblemsTask>> {
    if let Some(unknown) = overlays
        .iter()
        .find(|overlay| spec.spec.subject(&overlay.subject).is_none())
    {
        return Err(invalid(format!(
            "The spec names no subject {} for {}",
            unknown.subject, unknown.name
        )));
    }
    bind_extensions(&spec.spec).map_err(unbound)?;
    Ok(AsyncTask::new(ExtensionProblemsTask {
        spec: spec.spec.clone(),
        document,
        overlays: overlays
            .into_iter()
            .map(|overlay| (overlay.name, overlay.subject, overlay.paths))
            .collect(),
    }))
}

/// A member as `NativeLockfileWriter.addMember` takes it. A subject is a
/// stored package, or `~k` for the member keyed `keys[k]`; flag bits are in
/// the writer's order of the flags.
#[napi(object, object_to_js = false)]
pub struct NativeLockfileMemberInput {
    pub key: Utf16String,
    pub package: Option<i32>,
    pub group_names: Vec<Utf16String>,
    pub group_flags: Uint32Array,
    pub direct_starts: Uint32Array,
    pub direct: Uint32Array,
    pub subjects: Int32Array,
    pub keys: Vec<Utf16String>,
    pub flags: Uint32Array,
    pub child_starts: Uint32Array,
    pub children: Uint32Array,
    pub declarations: Uint32Array,
    pub asked: Uint32Array,
}

/// A workspace's members, encoded and written to a store as one batch.
#[napi]
pub struct NativeLockfileWriter {
    state: Arc<Mutex<State<LockfileWriter>>>,
    store: StoreToken,
    running: Arc<AtomicBool>,
}

struct RawMember {
    key: Vec<u16>,
    package: Option<i32>,
    groups: Vec<(Vec<u16>, u32, Vec<u32>)>,
    subjects: Vec<i32>,
    keys: Vec<Vec<u16>>,
    flags: Vec<u32>,
    child_start: Vec<u32>,
    children: Vec<u32>,
}

impl RawMember {
    // On the threadpool, so a refused text rejects the call's promise.
    fn decoded(self) -> Done<(MemberInput, Subjects)> {
        let groups = self
            .groups
            .into_iter()
            .map(|(name, flags, direct)| {
                Ok(GroupInput {
                    name: i_json_string(&name)?,
                    flags,
                    direct,
                })
            })
            .collect::<Done<_>>()?;
        let keys = self
            .keys
            .iter()
            .map(|key| i_json_string(key))
            .collect::<Done<_>>()?;
        Ok((
            MemberInput {
                key: i_json_string(&self.key)?,
                package: self.package,
                groups,
            },
            Subjects {
                subjects: self.subjects,
                keys,
                flags: self.flags,
                child_start: self.child_start,
                children: self.children,
            },
        ))
    }
}

pub struct AddWrittenMemberTask {
    state: Arc<Mutex<State<LockfileWriter>>>,
    _running: Running,
    member: Option<RawMember>,
    declarations: Vec<u32>,
    asked: Vec<u32>,
}

impl Task for AddWrittenMemberTask {
    type Output = AddedMember;
    type JsValue = NativeLockfileMember;

    fn compute(&mut self) -> napi::Result<AddedMember> {
        let Some(member) = self.member.take() else {
            return Err(thrown(Fail::Error("The member is added already".into())));
        };
        let (member, subjects) = member.decoded().map_err(thrown)?;
        let added = guarded(&self.state, |state| {
            state
                .workspace
                .add_member(member, subjects, &self.declarations, &self.asked)
        })?;
        Ok(AddedMember::from(added.map_err(thrown)?))
    }

    fn resolve(&mut self, _: Env, added: AddedMember) -> napi::Result<NativeLockfileMember> {
        Ok(added.into())
    }
}

// A failure to bind is the spec's, as `NativeSpec` refuses one.
fn unbound(fail: Fail) -> Error {
    match fail {
        Fail::Error(message) => refused(message),
        other => thrown(other),
    }
}

/// The nodes a workspace was written as.
#[napi(object, object_from_js = false)]
pub struct NativeLockfileWritten {
    pub workspace: i32,
    pub members: Int32Array,
    pub group_starts: Uint32Array,
    pub groups: Int32Array,
    /// Per dependency id, its dependency's node, or -1.
    pub dependencies: Int32Array,
}

impl Settled for Written {
    type Js = NativeLockfileWritten;
    fn settled(self) -> NativeLockfileWritten {
        let (group_starts, groups) = flat(self.groups.into_iter());
        NativeLockfileWritten {
            workspace: self.workspace,
            members: self.members.into(),
            group_starts: group_starts.into(),
            groups: groups.into(),
            dependencies: self.dependencies.into(),
        }
    }
}

#[napi]
impl NativeLockfileWriter {
    /// Writes to `store` alone, taking flag bits in `flags`' order.
    #[napi(constructor, catch_unwind)]
    pub fn new(store: &NativeStore, flags: Vec<String>) -> napi::Result<Self> {
        let writer = LockfileWriter::new(store.spec(), &flags).map_err(unbound)?;
        Ok(NativeLockfileWriter {
            state: State::shared(writer),
            store: store.token(),
            running: Arc::new(AtomicBool::new(false)),
        })
    }

    #[napi(ts_return_type = "Promise<NativeLockfileMember>")]
    pub fn add_member(
        &self,
        member: NativeLockfileMemberInput,
    ) -> napi::Result<AsyncTask<AddWrittenMemberTask>> {
        let size = member.subjects.len();
        if member.child_starts.len() != size + 1 {
            return Err(invalid(format!(
                "{} children lists for {size} subjects",
                member.child_starts.len().saturating_sub(1)
            )));
        }
        covered(&member.child_starts, &member.children, "children")?;
        within(&member.children, size, "a child")?;
        let directs = lists(&member.direct_starts, &member.direct, "direct")?;
        within(&member.direct, size, "a direct dependency")?;
        within(&member.declarations, size, "a declaration")?;
        within(&member.asked, size, "an asked position")?;
        if member.group_names.len() != directs.len() || member.group_flags.len() != directs.len() {
            return Err(invalid(format!(
                "{} names and {} flags for {} groups",
                member.group_names.len(),
                member.group_flags.len(),
                directs.len()
            )));
        }
        if let Some(package) = member.package.filter(|&package| package < 0) {
            return Err(invalid(format!("No package {package}")));
        }
        let running = start(&self.running)?;
        let groups = member
            .group_names
            .iter()
            .zip(member.group_flags.iter())
            .zip(directs)
            .map(|((name, &flags), direct)| (name.to_vec(), flags, direct))
            .collect();
        Ok(AsyncTask::new(AddWrittenMemberTask {
            state: self.state.clone(),
            _running: running,
            member: Some(RawMember {
                key: member.key.to_vec(),
                package: member.package,
                groups,
                subjects: member.subjects.to_vec(),
                keys: member.keys.iter().map(|key| key.to_vec()).collect(),
                flags: member.flags.to_vec(),
                child_start: member.child_starts.to_vec(),
                children: member.children.to_vec(),
            }),
            declarations: member.declarations.to_vec(),
            asked: member.asked.to_vec(),
        }))
    }

    /// Writes the workspace rooted at the member keyed `root` to `store`;
    /// a refused write leaves the store as it was.
    #[napi(ts_return_type = "Promise<NativeLockfileWritten>")]
    pub fn commit(
        &self,
        store: &NativeStore,
        root: Utf16String,
    ) -> napi::Result<AsyncTask<StoreTask<Written>>> {
        if !store.is(&self.store) {
            return Err(invalid(
                "The writer writes to the store it was made for alone".into(),
            ));
        }
        let root = root.to_vec();
        let running = start(&self.running)?;
        let state = self.state.clone();
        Ok(store.write_task(move |store| {
            let _running = running;
            let root = i_json_string(&root)?;
            let mut state = locked(&state);
            state.usable()?;
            // Encoding changes no store, so a panic in it breaks the writer alone.
            let encoded =
                panic::catch_unwind(AssertUnwindSafe(|| state.workspace.encode(store, &root)));
            let encoded = match encoded {
                Ok(encoded) => encoded?,
                Err(cause) => {
                    state.broken = true;
                    return Err(panicked("lockfile encoder", cause));
                }
            };
            state.workspace.write_encoded(store, &encoded)
        }))
    }
}

/// A producer's one workspace of one member as a package graph, or why it is not one.
#[napi(object, object_from_js = false)]
pub struct NativeSingleMember {
    pub unwritable: Option<String>,
    pub packages: Int32Array,
    pub flags: Uint32Array,
    pub depends_on_starts: Uint32Array,
    pub depends_on: Int32Array,
}

pub struct SingleMemberRead(Result<SingleMember, String>, FlagOrder);

impl Settled for SingleMemberRead {
    type Js = NativeSingleMember;
    fn settled(self) -> NativeSingleMember {
        let flags = self.1;
        let (unwritable, graph) = match self.0 {
            Ok(graph) => (None, graph),
            Err(why) => (
                Some(why),
                SingleMember {
                    packages: vec![],
                    flags: vec![],
                    depends_on: vec![],
                },
            ),
        };
        let (depends_on_starts, depends_on) = flat(graph.depends_on.into_iter());
        NativeSingleMember {
            unwritable,
            packages: graph.packages.into(),
            flags: graph
                .flags
                .into_iter()
                .map(|bits| flags.from_spec(bits))
                .collect::<Vec<_>>()
                .into(),
            depends_on_starts: depends_on_starts.into(),
            depends_on: depends_on.into(),
        }
    }
}

/// Reads, on the threadpool, the producer's workspace with one group named
/// `group`, its flag bits in `flags`' order.
#[napi(ts_return_type = "Promise<NativeSingleMember>", catch_unwind)]
pub fn single_member_graph_of(
    store: &NativeStore,
    producer: i32,
    group: String,
    flags: Vec<String>,
) -> napi::Result<AsyncTask<StoreTask<SingleMemberRead>>> {
    let roles = Roles::bind(store.spec()).map_err(unbound)?;
    let flags = roles.flag_order(&flags).map_err(unbound)?;
    Ok(store.write_task(move |store| {
        // A read leaves nothing half written, so a panic must not break the store.
        panic::catch_unwind(AssertUnwindSafe(|| {
            single_member_graph(store.spec(), store.records(), &roles, producer, &group)
        }))
        .map(|read| SingleMemberRead(read, flags))
        .map_err(|cause| panicked("single-member reader", cause))
    }))
}
