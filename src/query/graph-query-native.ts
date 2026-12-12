import type { GraphOccurrences, GraphQueryEnd, GraphQuerySort, GraphQueryValue } from './graph-query.js'

export const GRAPH_QUERY_NATIVE_VERSION = '0.0.1'

export type NativeListOptions = {
  readonly budget: number
  readonly timeLimitMs?: number
  readonly memoryLimit?: number
  readonly waitedMs: number
}

export type NativeSubjects = { paths(options: NativeListOptions): Promise<string> }

export type NativeUniverse = { nodes(options: NativeListOptions): Promise<string> }

/** A chunk's JSON, naming its own sets and universes by their index here. */
export type NativeChunk = {
  readonly json: string
  readonly sets: readonly NativeSubjects[]
  readonly universes: readonly NativeUniverse[]
}

export type NativeCursor = { next(maxBytes?: number, largestBytes?: number): Promise<NativeChunk>; close(): void }

export type NativeEngine = {
  overlayKinds(kinds: Record<string, string>): void
  overlayRevision(revision: number): void
  overlayValues(name: string, starts: Uint32Array, paths: Int32Array, texts: string[]): void
  // Refuses with InvalidArg values of another overlay, or numbered apart from its positions.
  overlayValuesOf(name: string, values: NativeOverlayValues): void
  overlaysIn(node: string): string[]
  compile(node: string, limits: string | null): { readonly sort: GraphQuerySort; readonly params: string[] }
  start(node: string, params: string[], options: string): Promise<NativeCursor>
  defaultMemoryLimit(): number
  defaultCacheLimit(): number
  setCacheLimit(bytes: number): void
}

export type NativeSpec = { compiled(): string }

// Where each node falls in the document a store writes: the nodes in position order, and each
// kind's block's count by kind index.
export type NativeNumbering = { readonly order: Int32Array; readonly counts: Uint32Array }

export type NativeMark = { readonly size: number; readonly strings: number }

export type NativeDocumentRecords = { readonly rows: NativeRows; readonly texts: string[] }

// Rows from a size on: kinds, forms, each row's kind's string columns as string ids (0 for none),
// and each of its form's lists by length and targets.
export type NativeRows = {
  readonly kinds: Int32Array
  readonly forms: Int32Array
  readonly strings: Int32Array
  readonly lists: Int32Array
}

export type NativeReached = { readonly nodes: Int32Array; readonly dropped: NativeUnknown[] }

// `part` names which of the other members are given: `block` by `key`, `member` by `block` and
// `key`, `overlay` by `name`, `declaration` by `at` and `name`.
export type NativeUnknown = {
  readonly part: string
  readonly block?: string
  readonly key?: string
  readonly name?: string
  readonly at?: number
}

export type NativeValidation = {
  readonly problems: NativeProblem[]
  readonly unknown: NativeUnknown[]
  readonly unchecked: NativeProblem[]
}

// Inputs name stored nodes or each other, `~at` for input `at`. Each input is its kind, each of its
// kind's strings by its length in `text`, in turn, then each of its flags and its forms' slots,
// each name once, as a list by length and targets, which may repeat. -1 is absent, -3 another
// value, and -2 a flag's true. The engine picks the form. Refusals start `record:<rule>`, `text:` or
// `error:` and a newline, and leave the store as it was.
export type NativeStore = {
  readonly size: number
  add(input: Int32Array, text: string): number
  commit(inputs: Int32Array, text: string): Promise<Int32Array>
  mark(): NativeMark
  rollBack(mark: NativeMark): void
  load(document: Uint8Array): Promise<NativeNumbering>
  // Throws `record:<rule>` for a document holding node blocks or members the spec does not know,
  // unless `dropUnknown`, which resolves to what it dropped.
  addDocument(document: Uint8Array, dropUnknown: boolean): Promise<NativeUnknown[]>
  // What the roots among the first `size` nodes reach; no later node joins them. Throws as
  // `addDocument` does where the store holds what its spec does not know.
  reached(size: number, dropUnknown: boolean): Promise<NativeReached>
  // What of the document it loaded the spec does not know.
  readonly unknown: NativeUnknown[]
  addStore(reached: NativeReached): Promise<Int32Array>
  numbering(size: number): Promise<NativeNumbering>
  documentNumbering(size: number): Promise<NativeNumbering>
  // A query engine over the first `size` nodes, as over the document they write.
  engine(size: number, hasOverlays: boolean, unresolvedOverlays: string[], unresolvedKinds: Record<string, string>): Promise<NativeEngine>
  text(numbering: NativeNumbering): NativeText
  rows(from: number): NativeRows
  // The texts of string ids from `from` on; ids start at 1, the empty string's.
  texts(from: number): string[]
}

export type NativeProblem = {
  readonly rule: string
  readonly block?: string
  readonly at?: number
  readonly detail: string
}

export type NativeLockfileMember = {
  readonly groups: Uint32Array
  readonly declarationStarts: Uint32Array
  readonly declarations: Uint32Array
  // The groups' answers for the asked positions, group after group.
  readonly uses: Int32Array
}

export type NativeLockfileEncoding = {
  readonly contents: Int32Array
  readonly dependsOnStarts: Uint32Array
  readonly dependsOn: Uint32Array
  readonly dependencyOf: Int32Array
  readonly directStarts: Uint32Array
  readonly direct: Uint32Array
  readonly replacementStarts: Uint32Array
  // Each replacement's from, then its to.
  readonly replacements: Uint32Array
  readonly unreached: Uint32Array
}

// Contents are a label shifted left by the flag bits, plus a bit per flag. Lists are each list's
// start in their values, and one past the last. The arrays are copied before the call returns.
export type NativeLockfileWorkspace = {
  addMember(
    contents: Int32Array,
    childStarts: Uint32Array,
    children: Uint32Array,
    directStarts: Uint32Array,
    direct: Uint32Array,
    declarations: Uint32Array,
    asked: Uint32Array,
  ): Promise<NativeLockfileMember>
  // `rank` orders the labels, one per label.
  finish(rank: Uint32Array): Promise<NativeLockfileEncoding>
}

// A subject is a stored package, or `~k` for the member keyed `keys[k]`; flag bits are in the
// writer's order of the flags. The arrays are copied before the call returns.
export type NativeLockfileMemberInput = {
  readonly key: string
  readonly package?: number
  readonly groupNames: string[]
  readonly groupFlags: Uint32Array
  readonly directStarts: Uint32Array
  readonly direct: Uint32Array
  readonly subjects: Int32Array
  readonly keys: string[]
  readonly flags: Uint32Array
  readonly childStarts: Uint32Array
  readonly children: Uint32Array
  readonly declarations: Uint32Array
  readonly asked: Uint32Array
}

export type NativeLockfileWritten = {
  readonly workspace: number
  readonly members: Int32Array
  readonly groupStarts: Uint32Array
  readonly groups: Int32Array
  // Per dependency id, its dependency's node, or -1.
  readonly dependencies: Int32Array
}

// Writes to the store it is made for alone. `commit` writes the workspace rooted at the member
// keyed `root` as one batch, refused as `NativeStore.commit` refuses one.
export type NativeLockfileWriter = {
  addMember(member: NativeLockfileMemberInput): Promise<NativeLockfileMember>
  commit(store: NativeStore, root: string): Promise<NativeLockfileWritten>
}

// The root member's package first, then walk order; or why the producer is not one.
export type NativeSingleMember = {
  readonly unwritable?: string
  readonly packages: Int32Array
  readonly flags: Uint32Array
  readonly dependsOnStarts: Uint32Array
  readonly dependsOn: Int32Array
}

export type NativeValidateOptions = {
  readonly lockfileForm: boolean
  readonly itemBudget?: number
  readonly treeBudget?: number
}

export type NativeOverlayPaths = {
  readonly name: string
  readonly subject: string
  // Each path's node positions, a level after another.
  readonly paths: Int32Array
}

export type NativeDocumentOverlay = {
  readonly key: string
  readonly name: string
  readonly subject: string
  readonly repeatable: boolean
  // As JSON text.
  readonly value: string
  readonly uses: number[]
  readonly declared: boolean
  readonly registered: boolean
}

export type NativeDocumentType = {
  readonly name: string
  readonly shared: boolean
  // As JSON text.
  readonly value: string
  readonly uses: number[]
}

export type NativeDocumentOverlays = {
  readonly overlays: NativeDocumentOverlay[]
  readonly types: NativeDocumentType[]
}

declare const registryBrand: unique symbol

// An overlay registry compiled once for a spec: a handle with no members of its own.
export type NativeRegistry = { readonly [registryBrand]: never }

// Overlay values set on the subjects of one store's nodes, each overlay by the number `overlay`
// gives a registry's name, or `own` a host's key of another; `value` numbers a value's text once
// for `setValue`, which sets it as `set` does. `set` and `copy` refuse with
// `overlay:<rule>` as `documentOverlaysOf` does, `text:` for value text that is no I-JSON, and
// `error:` for a path whose nodes are not its subject's kinds; `begin` opens an atomic batch that
// `commit` keeps and `rollBack` drops whole. Values come back as the text of a JSON array of what
// their declared type (§8) accepted at `set`, `under`'s as one array of each subject's. `write`
// refuses with `error:` while a batch is open or a value names a subject the document has no path
// for. Each refuses once the store has rolled back nodes a value names.
// Neither the values nor the store may change until `write` settles.
export type NativeHeld = {
  overlay(key: string): number | null
  own(key: string, name: string, declarations: string | null, at: number | null): number
  set(overlay: number, path: Int32Array, value: string): void
  value(text: string): number
  setValue(overlay: number, path: Int32Array, value: number): void
  begin(): void
  commit(): void
  rollBack(): void
  size(overlay: number): number
  holds(overlay: number, path: Int32Array): boolean
  values(overlay: number, path: Int32Array): string | null
  under(overlay: number, prefix: Int32Array): { readonly nodes: Int32Array; readonly values: string }
  paths(overlay: number): Int32Array
  texts(overlay: number, numbering: NativeNumbering): { readonly positions: Int32Array; readonly texts: string[] }
  copy(from: NativeHeld, overlay: number, into: number, nodes: Int32Array): void
  // Loaded values as set values, of subjects it does not hold yet: `pull` one subject's, whether it
  // did; `holdLoaded` every subject's, how many; `copyLoaded` those of subjects `from` does not
  // hold in `fromOverlay` as `into`'s, each node as `nodes` maps it.
  pull(loaded: NativeLoaded, loadedOverlay: number, overlay: number, path: Int32Array): boolean
  holdLoaded(loaded: NativeLoaded, loadedOverlay: number, overlay: number): number
  copyLoaded(
    from: NativeHeld,
    loaded: NativeLoaded,
    loadedOverlay: number,
    fromOverlay: number | null,
    into: number,
    nodes: Int32Array,
  ): void
  write(): Promise<NativeText>
}

export type NativeLoadOptions = {
  readonly treeBudget?: number
  readonly itemBudget?: number
}

export type NativeLoadedOverlay = {
  readonly key: string
  readonly name: string
  readonly subject: string
  readonly repeatable: boolean
  readonly registered: boolean
  // Index in the declaration block; none for a built-in.
  readonly declaration?: number
  // Subjects holding a value of it.
  readonly valued: number
}

// In the order the read gave keys. `declaration`: the first index in the block of an equal
// declaration, none for a built-in; `read`: the index the first record naming it gave.
export type NativeLoadedOwner = {
  readonly key: string
  readonly name: string
  readonly registered: boolean
  readonly declaration?: number
  readonly read?: number
}

// A declaration record's members as JSON objects' text: the block's keys' by name, others' by key.
export type NativeDeclarationMembers = { readonly at: number; readonly known: string; readonly unknown: string }

// An overlay's values as `NativeEngine.overlayValuesOf` takes them; `texts` gives each value's
// canonical text and its subject's positions, one after another.
export type NativeOverlayValues = { texts(): { readonly positions: Int32Array; readonly texts: string[] } }

// Overlays by their index in `overlays`, subjects by their path of nodes. `overlays`, `owners`,
// `declarations` and `unknown` (what it read around, E3) never change; `refuseUnknown` refuses
// with `record:<rule>` a rewrite that would drop it (E8). The others refuse with `error:` once the
// store drops nodes they were read for, and with `budget:treeBudget` past the tree budget a lookup
// lists trees for; `treeReads` counts what loading and lookups read. `overlayValues` gives way to
// `held`'s values in `heldOverlay`, which follow.
export type NativeLoaded = {
  overlays(): NativeLoadedOverlay[]
  owners(): NativeLoadedOwner[]
  declarations(): NativeDeclarationMembers[]
  unknown(): NativeUnknown[]
  refuseUnknown(): void
  treeReads(): number
  size(overlay: number): number
  holds(overlay: number, path: Int32Array): boolean
  values(overlay: number, path: Int32Array): string | null
  under(overlay: number, prefix: Int32Array): { readonly nodes: Int32Array; readonly values: string }
  paths(overlay: number): Promise<Int32Array>
  overlayValues(
    overlay: number,
    numbering: NativeNumbering,
    held: NativeHeld,
    heldOverlay: number | null,
  ): Promise<NativeOverlayValues>
}

// A micrograph's text in pieces of `size` UTF-16 code units, one fewer where a surrogate pair would
// straddle the end; null past the end. Refuses with `error:` once the store drops nodes it wrote.
export type NativeText = { next(size: number): Promise<string | null> }

export type GraphQueryNative = {
  version(): string
  queryRules(): string[]
  // Compiles a spec's JSON text, refusing duplicate names and numbers beyond binary64; refusals
  // start `spec:` and a newline.
  NativeSpec: new (spec: string) => NativeSpec
  NativeStore: new (spec: NativeSpec) => NativeStore
  NativeEngine: new (
    spec: NativeSpec,
    document: Uint8Array,
    hasOverlays: boolean,
    unresolvedOverlays: string[],
    unresolvedKinds: Record<string, string>,
  ) => NativeEngine
  // `graphCoreProblems` on a document's JSON text, read off the main thread: the bytes must not
  // change until it settles. Throws `text:` for text that is no JSON, has an I-JSON break or
  // nests past `GRAPH_MAX_DEPTH`.
  coreProblemsOf(spec: NativeSpec, document: Uint8Array): Promise<NativeProblem[]>
  // A document's node records as read, each target its position; refuses the first record a
  // reader refuses.
  recordsOf(spec: NativeSpec, document: Uint8Array): Promise<NativeDocumentRecords>
  NativeLockfileWorkspace: new (flags: number) => NativeLockfileWorkspace
  // Flag bits in the order `flags` lists the spec's lockfileForm flags.
  NativeLockfileWriter: new (store: NativeStore, flags: string[]) => NativeLockfileWriter
  // A producer's one workspace of one member whose package it is, with one group named `group`.
  singleMemberGraphOf(store: NativeStore, producer: number, group: string, flags: string[]): Promise<NativeSingleMember>
  // The spec's extensions past its own rules, as `coreProblemsOf` reads the text; a document that
  // breaks those gets their breaks alone. Neither the text nor the overlays' paths may change
  // until it settles.
  extensionProblemsOf(spec: NativeSpec, document: Uint8Array, overlays: NativeOverlayPaths[]): Promise<NativeValidation>
  // A registry as a declaration block's JSON text (§8 Records), its records by their members'
  // names, and the overlays writers leave out. Throws `error:` for one the spec refuses.
  NativeRegistry: new (spec: NativeSpec, declarations: string, unwritten: string[]) => NativeRegistry
  // Throws `error:` for registries of another spec than the store's, or an overlay declared
  // where its shared type is built in, or the reverse.
  NativeHeld: new (store: NativeStore, registry: NativeRegistry, builtIns: NativeRegistry) => NativeHeld
  // Every rule's breaks in a document's JSON text, as `coreProblemsOf` reads it: the spec's own
  // alone where they break, else its overlays' and, with `lockfileForm`, its extensions'. The
  // text must not change until it settles. Throws `budget:<budget>` with the limit past a host
  // budget, and refuses as `documentOverlaysOf` does.
  validateOf(
    spec: NativeSpec,
    document: Uint8Array,
    registry: NativeRegistry,
    builtIns: NativeRegistry,
    options: NativeValidateOptions,
  ): Promise<NativeValidation>
  // The overlays a document's JSON text has records of. The text must not change until it
  // settles. Throws `text:` for text I-JSON refuses, `record:<rule>` for a broken header or
  // layout, `overlay:<rule>` with the overlay's name and detail as a JSON pair, and, at once,
  // `error:` for registries of another spec.
  documentOverlaysOf(
    spec: NativeSpec,
    document: Uint8Array,
    registry: NativeRegistry,
    builtIns: NativeRegistry,
  ): Promise<NativeDocumentOverlays>
  // For the first `size` nodes of `store`, which loaded them from the document and has not
  // changed since. The text must not change until it settles. Refuses as `documentOverlaysOf`
  // does, and with `budget:<budget>` and the limit past a host budget.
  loadOverlaysOf(
    store: NativeStore,
    size: number,
    document: Uint8Array,
    registry: NativeRegistry,
    builtIns: NativeRegistry,
    options: NativeLoadOptions,
  ): Promise<NativeLoaded>
}

// A set or universe of a native answer, by its index in the run's handles.
type NativeHandle = { readonly handle: number }

export type NativeSubjectSet = NativeHandle & { readonly kind: string; readonly complemented: boolean }

export type NativeUniverseRef = NativeHandle & { readonly key: string; readonly kind: number }

export type NativeQueryValue =
  | {
      readonly sort: 'nodes'
      readonly nodes: readonly number[]
      readonly complemented?: true
      readonly universe?: NativeUniverseRef
      readonly within?: string
    }
  | { readonly sort: 'subjects'; readonly set: NativeSubjectSet }
  | {
      readonly sort: 'occurrences'
      readonly occurrences: Omit<GraphOccurrences, 'reached' | 'crossed'> & {
        readonly reached: NativeSubjectSet
        readonly crossed: NativeSubjectSet
      }
    }
  | Extract<
      GraphQueryValue,
      {
        readonly sort:
          | 'rewrites'
          | 'count'
          | 'shortest'
          | 'all'
          | 'reaches'
          | 'graph'
          | 'why'
          | 'dropped'
          | 'variants'
          | 'explain'
      }
    >

export type NativeQueryChunk = { readonly chunk: 'items'; readonly value: NativeQueryValue } | GraphQueryEnd
