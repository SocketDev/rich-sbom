import { MICRO_SBOM_SPEC, isObject } from '../format/document.js'
import {
  TextChunks,
  addUnknownParts,
  graphTextBytes,
  graphUnknownParts,
  graphUnknownRefusal,
} from '../graph/graph-builder.js'
import { rebindGraphOverlays } from '../graph/graph-rebind.js'
import { GraphBudgetError, GraphTextError } from '../graph/graph-errors.js'
import {
  GraphOverlayOwners,
  placeGraphDeclarations,
  readGraphDeclarations,
} from './overlay-declarations.js'
import {
  checkGraphOverlayRegistry,
  graphOverlayNames,
  isGraphDeclaredValue,
  isGraphSharedSpec,
  isGraphOverlayName,
} from './overlay-registry.js'
import { MICRO_SBOM_BUILT_INS } from '../format/micro-sbom-built-ins.js'
import { MicroSBOMStore } from '../store/store.js'
import { engine } from '../engine/engine.js'
import { graphOverlayEngineError, nativeOverlayRegistries } from './document-overlays.js'
import { GRAPH_MAX_DEPTH, isPlainArray, isPlainObject } from '../util/i-json.js'
import { GraphTreeMeter, storeSubjectGraph } from './subject-index.js'

import type { MicroSBOM } from '../format/document.js'
import type {
  NativeHeld,
  NativeLoaded,
  NativeNumbering,
  NativeOverlayValues,
  NativeStore,
} from '../query/graph-query-native.js'
import type { GraphRewriteOptions, GraphUnknownPart } from '../graph/graph-builder.js'
import type { GraphRebound } from '../graph/graph-rebind.js'
import type { GraphSpec } from '../graph/graph-spec.js'
import type {
  GraphOverlayDeclaration,
  GraphOverlayName,
  GraphOverlayRegistry,
  GraphOverlaySpec,
} from './overlay-registry.js'
import type {
  GraphDeclarationMembers,
  GraphDeclared,
  GraphOverlayOwner,
  GraphPlacedDeclarations,
} from './overlay-declarations.js'

const SPEC = MICRO_SBOM_SPEC

/** Where each node of a store falls in the document it writes. */
export type GraphOverlayNumbering = {
  readonly end: number
  nodeAt(position: number): number | undefined
  node(position: number): number
  position(node: number): number
  positionsOf(nodes: readonly number[], positions: number[]): boolean
  tableOf(kind: number): readonly number[]
  /** The position of the first node of `kind`'s block. */
  start(kind: number): number
  /** @internal */
  readonly native: NativeNumbering
}

/** The nodes overlays name, as a store of any spec holds them. */
export type GraphOverlayStore = {
  readonly spec: GraphSpec
  readonly size: number
  kindOf(node: number): string
  kindIndexOf(node: number): number
  targetsOf(node: number, slot: number): ArrayLike<number>
  numbering(): Promise<GraphOverlayNumbering>
  /** The numbering of the document read, until the store changes. */
  documentNumbering(): Promise<GraphOverlayNumbering>
  refuse(rule: string, message: string): never
  /** The node blocks and members it loaded that its spec does not know (E3). */
  readonly unknown: GraphUnknownPart[]
  readonly dropped: GraphUnknownPart[]
  serially<T>(run: () => Promise<T>): Promise<T>
  /** @internal */
  readonly native: NativeStore
}

function subjectKinds(spec: GraphSpec, subject: string): readonly string[] {
  const found = spec.subjects.get(subject)
  if (!found) {
    throw new Error(`The spec has no subject kind ${subject}`)
  }
  return found.kinds
}

export { storeSubjectGraph }

export {
  GraphOverlayError,
  GraphOverlayError as MicroSBOMOverlayError,
  type GraphOverlayRule,
  type GraphOverlayRule as MicroSBOMOverlayRule,
} from './overlay-forms.js'

export function graphDeclarationsOf(
  spec: GraphSpec,
  owners: GraphOverlayOwners,
  keys: Iterable<string>,
): GraphPlacedDeclarations {
  const roots = new Set<GraphDeclared>()
  for (const key of keys) {
    const declared = owners.owner(key)?.declared
    if (declared) {
      roots.add(declared)
    }
  }
  return placeGraphDeclarations(roots, spec.declarations)
}

export type GraphOverlayLoadOptions = {
  /**
   * The most items the values as read may hold (§8), counted before they are
   * built, past which reading throws a `GraphBudgetError`; by default one set
   * by the document's size. A host limit, not a rule of the spec.
   */
  itemBudget?: number
} & (
  | {
      /**
       * The most dependencies loading or rebinding may read
       * (`GraphTreeMeter`), past which it throws a `GraphBudgetError`. A host
       * limit, not a rule of the spec.
       */
      treeBudget?: number
      meter?: never
    }
  | {
      /** The host's meter, charged in place of one of the loader's own. */
      meter: GraphTreeMeter
      treeBudget?: never
    }
)

// A document's overlays as the engine read them: each key's overlay there,
// how many of its subjects the held values have not taken yet, and the host's
// meter with the tree reads charged to it.
type LoadedOverlays = {
  readonly native: NativeLoaded
  readonly at: ReadonlyMap<string, number>
  readonly unpulled: number[]
  readonly meter: GraphTreeMeter | undefined
  charged: number
}

type LoadedOverlay = { readonly native: NativeLoaded; readonly at: number; readonly loaded: LoadedOverlays }

export class GraphOverlays<S extends GraphOverlayStore, Values> {
  /**
   * The registry's overlays, by their names, and every other overlay read or
   * copied in, built in or declared, by keys of their own (§8).
   */
  readonly owners: GraphOverlayOwners
  private readonly native: NativeHeld
  // Each key's overlay in `native`, once it is asked for.
  private readonly nativeOverlays = new Map<string, number>()
  private loaded: LoadedOverlays | undefined
  // Bumped by every value added.
  private generation = 0
  private readonly readAround: GraphUnknownPart[] = []
  // A path for the engine, by its length, written over by each call.
  private readonly paths: Int32Array[] = []

  /** `builtIns`: the overlays every reader of the store's spec has, undeclared. */
  constructor(
    readonly store: S,
    readonly registry: GraphOverlayRegistry<Values>,
    builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
  ) {
    checkGraphOverlayRegistry(registry)
    this.owners = GraphOverlayOwners.of(registry, builtIns)
    this.native = this.nativeCall(
      () => new (engine().NativeHeld)(store.native, ...nativeOverlayRegistries(store.spec, registry, builtIns)),
    )
  }

  /**
   * Reads a document's JSON text for the nodes `store` loaded from it and
   * holds since: the registry's overlays by their names, every other
   * declared one by its declaration. Skips undeclared records of names no
   * built-in has, and throws for the first record the overlay checks refuse.
   * Keeps each record in its form, so its cost follows the document and its
   * distinct trees, not its subjects. The bytes must not change until it settles.
   */
  static async read<S extends GraphOverlayStore, Values>(
    store: S,
    doc: Uint8Array | string,
    registry: GraphOverlayRegistry<Values>,
    builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
    options: GraphOverlayLoadOptions = {},
  ): Promise<GraphOverlays<S, Values>> {
    const overlays = new GraphOverlays(store, registry, builtIns)
    await overlays.readDocument(graphTextBytes(doc), options)
    return overlays
  }

  protected async readDocument(
    bytes: Uint8Array,
    { treeBudget, meter, itemBudget }: GraphOverlayLoadOptions,
  ): Promise<void> {
    const { store, registry, owners } = this
    const budget = meter ? meter.limit - meter.used : treeBudget
    let native: NativeLoaded
    try {
      native = await engine().loadOverlaysOf(
        store.native,
        store.size,
        bytes,
        ...nativeOverlayRegistries(store.spec, registry, owners.builtIns),
        {
          ...(budget === undefined ? {} : { treeBudget: budget }),
          ...(itemBudget === undefined ? {} : { itemBudget }),
        },
      )
    } catch (error) {
      const refused = this.refused(error)
      if (meter && budget !== undefined && refused instanceof GraphBudgetError && refused.budget === 'treeBudget') {
        meter.charge(budget + 1)
      }
      throw refused
    }
    const charged = native.treeReads()
    meter?.charge(charged)
    this.ownLoaded(native)
    this.readAround.push(...graphUnknownParts(native.unknown()))
    const overlays = native.overlays()
    this.loaded = {
      native,
      at: new Map(overlays.map(({ key }, at) => [key, at])),
      unpulled: overlays.map(({ valued }) => valued),
      meter,
      charged,
    }
  }

  private loadedOf(key: string): LoadedOverlay | undefined {
    const loaded = this.loaded
    const at = loaded?.at.get(key)
    return loaded && at !== undefined ? { native: loaded.native, at, loaded } : undefined
  }

  // Lookups read trees after loading too, from the budget the host's meter had left.
  private chargeTrees(): void {
    const loaded = this.loaded
    if (!loaded?.meter) {
      return
    }
    const reads = this.nativeCall(() => loaded.native.treeReads())
    const more = reads - loaded.charged
    loaded.charged = reads
    if (more > 0) {
      loaded.meter.charge(more)
    }
  }

  private loadedCall<T>(call: () => T): T {
    const answer = this.nativeCall(call)
    this.chargeTrees()
    return answer
  }

  private async loadedTask<T>(task: () => Promise<T>): Promise<T> {
    const answer = await this.nativeTask(task)
    this.chargeTrees()
    return answer
  }

  // Gives each overlay and shared type the engine keyed the key it gave.
  private ownLoaded(native: NativeLoaded): void {
    const { owners, store } = this
    const records = new Map<number, GraphDeclarationMembers>()
    for (const { at, known, unknown } of native.declarations()) {
      records.set(at, { known: members(known), unknown: members(unknown) })
    }
    const { read } = readGraphDeclarations(records, store.spec.subjects, owners.builtIns)
    for (const { key, name, registered, declaration, read: at } of native.owners()) {
      const declared = declaration === undefined ? undefined : read.get(declaration)
      const owner = registered
        ? owners.ownerOf(key)
        : declared
          ? owners.declaredOf(declared)
          : owners.builtInOf(name)
      if (owner?.key !== key) {
        throw new Error(`The engine keys overlay ${name} as ${key}, not ${owner?.key}`)
      }
      if (at !== undefined) {
        owners.readAt(owner, at)
      }
    }
  }

  get names(): GraphOverlayName<Values>[] {
    return graphOverlayNames(this.registry).filter(
      name => this.size(name) > 0,
    )
  }

  /** Every overlay with a value, the registry's by their names and others by their keys. */
  get keys(): string[] {
    const keys: string[] = []
    for (const { key, spec } of this.owners.all) {
      if (!isGraphSharedSpec(spec) && this.size(key) > 0) {
        keys.push(key)
      }
    }
    return keys
  }

  get writtenKeys(): string[] {
    return this.keys.filter(key => this.isWritten(key))
  }

  private isWritten(key: string): boolean {
    const { spec } = this.ownerOf(key)
    return isGraphSharedSpec(spec) || spec.written !== false
  }

  ownerOf(key: string): GraphOverlayOwner {
    return this.owners.ownerOf(key)
  }

  overlaySpec(key: string): GraphOverlaySpec<unknown> {
    const { spec } = this.ownerOf(key)
    if (isGraphSharedSpec(spec)) {
      throw new Error(`Overlay ${key} is a shared type, not an overlay of subjects`)
    }
    return spec
  }

  /** A subject's values of the overlay `key`: a repeatable one's each, in order. */
  valuesOf(key: string, path: readonly number[]): unknown[] {
    const spec = this.overlaySpec(key)
    return (this.stored(key, path) ?? []).map(value => this.checked(key, spec, value))
  }

  /** Like `state`, for the overlay `key`. */
  stateOf(key: string, path: readonly number[], value: unknown): void {
    this.add(key, path, value)
  }

  size(name: string): number {
    const held = this.knownOverlay(name)
    const read = this.loadedOf(name)
    return (held === undefined ? 0 : this.native.size(held)) + (read ? (read.loaded.unpulled[read.at] ?? 0) : 0)
  }

  set<Name extends GraphOverlayName<Values>>(
    name: Name,
    path: readonly number[],
    value: Values[Name],
  ): void {
    this.state(name, path, value)
  }

  /** Changes whenever a value is added. */
  get revision(): number {
    return this.generation
  }

  get<Name extends GraphOverlayName<Values>>(
    name: Name,
    path: readonly number[],
  ): Values[Name] | undefined {
    const spec = this.registry[name]
    if (isGraphSharedSpec(spec) || spec.repeatable) {
      return undefined
    }
    const [value] = this.stored(name, path) ?? []
    return value === undefined ? undefined : this.checked(name, spec, value)
  }

  all<Name extends GraphOverlayName<Values>>(
    name: Name,
    path: readonly number[],
  ): Values[Name][] {
    const spec = this.registry[name]
    if (isGraphSharedSpec(spec) || !spec.repeatable) {
      return []
    }
    return (this.stored(name, path) ?? []).map(value => this.checked(name, spec, value))
  }

  // A subject's values, those held over those loaded, a repeatable overlay's in order; none for no value.
  private stored(key: string, path: readonly number[]): unknown[] | undefined {
    const nodes = this.pathNodes(path)
    if (!nodes) {
      return undefined
    }
    const overlay = this.knownOverlay(key)
    const held = overlay === undefined ? null : this.nativeCall(() => this.native.values(overlay, nodes))
    const read = held === null ? this.loadedOf(key) : undefined
    const text = read ? this.loadedCall(() => read.native.values(read.at, nodes)) : held
    return text === null ? undefined : valueList(text)
  }

  private declared<Name extends GraphOverlayName<Values>>(name: Name, values: readonly unknown[]): Values[Name][] {
    const spec = this.registry[name]
    return isGraphSharedSpec(spec) ? [] : values.map(value => this.checked(name, spec, value))
  }

  // A path as the engine takes it, written over by the next; none for one naming no node.
  private pathNodes(path: readonly number[]): Int32Array | undefined {
    let nodes = this.paths[path.length]
    if (!nodes) {
      nodes = new Int32Array(path.length)
      this.paths[path.length] = nodes
    }
    for (let at = 0; at < path.length; at++) {
      const node = path[at] ?? -1
      if (!isNode(node)) {
        return undefined
      }
      nodes[at] = node
    }
    return nodes
  }

  // The key's overlay in the engine, once one is asked for or given a value.
  private knownOverlay(key: string): number | undefined {
    const known = this.nativeOverlays.get(key)
    if (known !== undefined) {
      return known
    }
    const found = this.native.overlay(key)
    if (found === null) {
      return undefined
    }
    this.nativeOverlays.set(key, found)
    return found
  }

  private overlayOf(key: string): number {
    const known = this.knownOverlay(key)
    if (known !== undefined) {
      return known
    }
    const owner = this.ownerOf(key)
    this.overlaySpec(key)
    const { declared } = owner
    const placed = declared && placeGraphDeclarations([declared], this.store.spec.declarations)
    const overlay = this.nativeCall(() =>
      placed && declared
        ? this.native.own(key, owner.name, JSON.stringify(placed.records), placed.position(declared))
        : this.native.own(key, owner.name, null, null),
    )
    this.nativeOverlays.set(key, overlay)
    return overlay
  }

  private checked<Value>(key: string, spec: GraphOverlaySpec<Value>, value: unknown): Value {
    if (!isGraphDeclaredValue(spec, value)) {
      throw new Error(`Overlay ${this.owners.written(key)} holds a value its spec refuses`)
    }
    return value
  }

  async under<Name extends GraphOverlayName<Values>>(
    name: Name,
    prefix: readonly number[],
  ): Promise<Map<number, Values[Name][]>> {
    const found = new Map<number, Values[Name][]>()
    const scope = this.pathNodes(prefix)
    if (!scope) {
      return found
    }
    const read = this.loadedOf(name)
    const overlay = this.knownOverlay(name)
    for (const answer of [
      read && this.loadedCall(() => read.native.under(read.at, scope)),
      overlay === undefined ? undefined : this.nativeCall(() => this.native.under(overlay, scope)),
    ]) {
      if (answer) {
        const lists = valueLists(answer.values, answer.nodes.length)
        for (const [k, node] of answer.nodes.entries()) {
          found.set(node, this.declared(name, lists[k] ?? []))
        }
      }
    }
    return found
  }

  subjectOf(name: string): string | undefined {
    if (!isGraphOverlayName(this.registry, name)) {
      return undefined
    }
    const spec = this.registry[name]
    return isGraphSharedSpec(spec) ? undefined : spec.subject
  }

  /** `positions` is reused: it is valid during its visit only. */
  async forEachText(
    name: string,
    visit: (positions: readonly number[], text: string) => void,
  ): Promise<void> {
    const kind = this.subjectOf(name)
    if (kind === undefined) {
      return
    }
    const width = subjectKinds(this.store.spec, kind).length
    let read = (await this.engineValues(name))?.texts()
    if (!read) {
      const overlay = this.knownOverlay(name)
      if (overlay === undefined) {
        return
      }
      const numbering = await this.store.documentNumbering()
      read = this.native.texts(overlay, numbering.native)
    }
    const positions: number[] = Array(width).fill(0)
    for (const [at, text] of read.texts.entries()) {
      for (let level = 0; level < width; level++) {
        positions[level] = read.positions[at * width + level] ?? -1
      }
      visit(positions, text)
    }
  }

  /** @internal The values the engine reads of the registry's overlay `name`, loaded ones and held ones; none for one not loaded. */
  async engineValues(name: string): Promise<NativeOverlayValues | undefined> {
    const read = this.loadedOf(name)
    if (!read || this.subjectOf(name) === undefined) {
      return undefined
    }
    const numbering = await this.store.documentNumbering()
    const held = this.knownOverlay(name) ?? null
    return this.loadedTask(() => read.native.overlayValues(read.at, numbering.native, this.native, held))
  }

  /** Loaded subjects in walk order, then those only the host added. */
  async *subjects(name: string): AsyncGenerator<number[]> {
    const width = subjectKinds(this.store.spec, this.overlaySpec(name).subject).length
    const read = this.loadedOf(name)
    if (read) {
      const paths = await this.loadedTask(() => read.native.paths(read.at))
      for (let k = 0; k < paths.length; k += width) {
        yield Array.from(paths.subarray(k, k + width))
      }
    }
    const overlay = this.knownOverlay(name)
    if (overlay === undefined) {
      return
    }
    const paths = this.native.paths(overlay)
    for (let k = 0; k < paths.length; k += width) {
      const path = paths.subarray(k, k + width)
      if (!(read && this.loadedCall(() => read.native.holds(read.at, path)))) {
        yield Array.from(path)
      }
    }
  }

  /** What it holds that its spec and registry do not know (E3), which a rewrite would drop (E8). */
  get unknown(): GraphUnknownPart[] {
    return [...this.store.unknown, ...this.readAround]
  }

  /** What rewrites into it dropped. */
  get dropped(): GraphUnknownPart[] {
    return this.store.dropped
  }

  /** Refuses a rewrite that would drop what it read around (E8), unless `dropUnknown`; gives what it drops. */
  dropping({ dropUnknown = false }: GraphRewriteOptions): GraphUnknownPart[] {
    if (!dropUnknown) {
      this.refuseReadAround()
    }
    return [...this.readAround]
  }

  /** Refuses to write what would drop what it holds that its spec and registry do not know (E8). */
  refuseUnknown(): void {
    const rule = this.store.spec.rules.unknown
    const refused = graphUnknownRefusal(rule, this.store.unknown)
    if (refused !== undefined) {
      this.store.refuse(rule, refused)
    }
    this.refuseReadAround()
  }

  private refuseReadAround(): void {
    const loaded = this.loaded
    if (!loaded) {
      return
    }
    try {
      loaded.native.refuseUnknown()
    } catch (error) {
      throw this.refused(error)
    }
  }

  copyTo(
    target: GraphOverlays<GraphOverlayStore, Values>,
    nodeOf: (node: number) => number,
    options: GraphRewriteOptions = {},
  ): void {
    addUnknownParts(target.store.dropped, this.dropping(options))
    const nodes = new Int32Array(this.store.size)
    for (let node = 0; node < nodes.length; node++) {
      nodes[node] = reachedNode(nodeOf, node)
    }
    for (const name of this.keys) {
      const into = target.owners.adopt(this.ownerOf(name)).key
      const overlay = this.knownOverlay(name)
      const read = this.loadedOf(name)
      const to = target.overlayOf(into)
      target.holdLoadedOf(into, to)
      if (read) {
        this.loadedCall(() => target.native.copyLoaded(this.native, read.native, read.at, overlay ?? null, to, nodes))
      }
      if (overlay !== undefined) {
        target.nativeCall(() => target.native.copy(this.native, overlay, to, nodes))
      }
      target.generation++
    }
  }

  /** The store's micrograph text, in pieces of `size` UTF-16 code units, none ending inside a surrogate pair. */
  async *chunks(size = 1 << 16): AsyncGenerator<string> {
    const pieces = new TextChunks(size)
    this.refuseUnknown()
    const text = await this.nativeTask(() =>
      this.store.serially(() => {
        for (const [name] of this.loaded?.at ?? []) {
          if (this.isWritten(name)) {
            this.holdLoadedOf(name, this.overlayOf(name))
          }
        }
        return this.nativeCall(() => this.native.write())
      }),
    )
    // Each read from the engine is a round trip, so small pieces are cut from large reads.
    const units = Math.min(Math.max(size, 1 << 16), 0xffffffff)
    for (;;) {
      const read = await this.nativeTask(() => text.next(units))
      if (read === null) {
        yield* pieces.end()
        return
      }
      yield* pieces.write(read)
    }
  }

  async document(): Promise<unknown> {
    return JSON.parse(await this.text())
  }

  protected async text(): Promise<string> {
    const pieces: string[] = []
    for await (const piece of this.chunks(1 << 24)) {
      pieces.push(piece)
    }
    return pieces.join('')
  }

  // Every loaded value of `key`, held in the engine as values of `overlay`.
  private holdLoadedOf(key: string, overlay: number): void {
    const read = this.loadedOf(key)
    const unpulled = read?.loaded.unpulled[read.at] ?? 0
    if (read && unpulled > 0) {
      read.loaded.unpulled[read.at] = unpulled - this.loadedCall(() => this.native.holdLoaded(read.native, read.at, overlay))
    }
  }

  /** Runs `write`, keeping the values it states only if it does not throw. */
  atomically(write: () => undefined): void {
    const unpulled = this.loaded && [...this.loaded.unpulled]
    this.nativeCall(() => this.native.begin())
    try {
      write()
      this.nativeCall(() => this.native.commit())
    } catch (error) {
      if (this.loaded && unpulled) {
        this.loaded.unpulled.splice(0, unpulled.length, ...unpulled)
      }
      this.nativeCall(() => this.native.rollBack())
      throw error
    }
  }

  /** Like `set`, for a value of unknown type, which its overlay's declared type checks. */
  state(
    name: GraphOverlayName<Values>,
    path: readonly number[],
    value: unknown,
  ): void {
    this.add(name, path, value)
  }

  private add(name: string, path: readonly number[], value: unknown): void {
    const overlay = this.overlayOf(name)
    const nodes = this.held(name, overlay, path)
    const text = graphOverlayValueText(value)
    try {
      this.native.set(overlay, nodes, text)
    } catch (error) {
      const refused = graphOverlayEngineError(error)
      // A host's string that is not I-JSON is its TypeError (§3).
      throw refused instanceof GraphTextError ? new TypeError(refused.message) : refused
    }
  }

  // The subject's nodes, once the engine holds its loaded values too.
  private held(name: string, overlay: number, path: readonly number[]): Int32Array {
    const nodes = this.subjectNodes(name, path)
    this.generation++
    const read = this.loadedOf(name)
    const unpulled = read?.loaded.unpulled[read.at] ?? 0
    if (read && unpulled > 0 && this.loadedCall(() => this.native.pull(read.native, read.at, overlay, nodes))) {
      read.loaded.unpulled[read.at] = unpulled - 1
    }
    return nodes
  }

  private subjectNodes(key: string, path: readonly number[]): Int32Array {
    const nodes = this.pathNodes(path)
    if (!nodes) {
      const kinds = subjectKinds(this.store.spec, this.overlaySpec(key).subject)
      const at = path.findIndex(node => !isNode(node))
      throw new Error(`Overlay ${this.owners.written(key)} names ${path[at]} as a ${kinds[at] ?? 'node'}`)
    }
    return nodes
  }

  private nativeCall<T>(call: () => T): T {
    try {
      return call()
    } catch (error) {
      throw graphOverlayEngineError(error)
    }
  }

  private async nativeTask<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task()
    } catch (error) {
      throw graphOverlayEngineError(error)
    }
  }

  // An engine refusal, a record rule's as the store refuses it.
  private refused(error: unknown): unknown {
    return graphOverlayEngineError(error, (rule, message) => this.store.refuse(rule, message))
  }
}

function valueList(text: string): unknown[] {
  const values: unknown = JSON.parse(text)
  if (!Array.isArray(values)) {
    throw new TypeError('The engine answered values that are no list')
  }
  return values
}

function valueLists(text: string, count: number): unknown[][] {
  const lists = valueList(text)
  if (lists.length !== count || !lists.every((list): list is unknown[] => Array.isArray(list))) {
    throw new TypeError('The engine answered values that are no list for each subject')
  }
  return lists
}

function members(text: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(text)
  if (!isObject(parsed)) {
    throw new Error('The engine gives declaration members that are no object')
  }
  return parsed
}

function isNode(node: number): boolean {
  return Number.isInteger(node) && node >= 0 && node <= 0x7fffffff
}

// `nodeOf`'s node, or -1 for one it does not reach.
function reachedNode(nodeOf: (node: number) => number, node: number): number {
  try {
    return nodeOf(node)
  } catch {
    return -1
  }
}

// What JSON.stringify would drop or write otherwise is refused, not written.
function jsonBreak(value: unknown, depth: number): string | undefined {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return undefined
    case 'number':
      return Number.isFinite(value) ? undefined : `holds ${value}, which is no JSON number`
    case 'object':
      if (value === null) {
        return undefined
      }
      if (depth >= GRAPH_MAX_DEPTH) {
        return `nests deeper than ${GRAPH_MAX_DEPTH}`
      }
      if (isPlainArray(value)) {
        for (const element of value) {
          const broken = jsonBreak(element, depth + 1)
          if (broken) {
            return broken
          }
        }
        return undefined
      }
      if (!isPlainObject(value)) {
        return 'holds an object JSON cannot hold'
      }
      for (const member of Object.values(value)) {
        // An undefined member is an absent one, as JSON.stringify leaves it.
        const broken = member === undefined ? undefined : jsonBreak(member, depth + 1)
        if (broken) {
          return broken
        }
      }
      return undefined
    default:
      return `holds a ${typeof value}, which JSON cannot hold`
  }
}

/** A host's overlay value as JSON text, refusing what JSON cannot hold. */
function graphOverlayValueText(value: unknown): string {
  const broken = jsonBreak(value, 0)
  if (broken) {
    throw new TypeError(`An overlay value ${broken}`)
  }
  return JSON.stringify(value)
}

/** The overlays of a MicroSBOM store. */
export class MicroSBOMOverlays<P, Values> extends GraphOverlays<
  MicroSBOMStore<P>,
  Values
> {
  /** Every CycloneDX, SPDX and MicroSBOM overlay is built in (§8 Registry). */
  constructor(store: MicroSBOMStore<P>, registry: GraphOverlayRegistry<Values>) {
    super(store, registry, MICRO_SBOM_BUILT_INS)
  }

  /** A document's JSON text, whose bytes must not change until it settles. */
  static async load<P, Values>(
    doc: Uint8Array | string,
    idOf: (id: P) => string,
    registry: GraphOverlayRegistry<Values>,
    options: GraphOverlayLoadOptions = {},
  ): Promise<MicroSBOMOverlays<P, Values>> {
    const bytes = graphTextBytes(doc)
    const { store } = await MicroSBOMStore.load(bytes, idOf)
    const overlays = new MicroSBOMOverlays(store, registry)
    await overlays.readDocument(bytes, options)
    return overlays
  }

  override async document(): Promise<MicroSBOM> {
    const doc: MicroSBOM = JSON.parse(await this.text())
    return doc
  }
}

/** Refuses parts holding what their spec or registry does not know (E8), unless `dropUnknown`; the result lists what it dropped. */
export async function composeMicroSBOMOverlays<P, Values>(
  registry: GraphOverlayRegistry<Values>,
  idOf: (id: P) => string,
  parts: readonly MicroSBOMOverlays<P, Values>[],
  options: GraphRewriteOptions = {},
): Promise<MicroSBOMOverlays<P, Values>> {
  const composed = new MicroSBOMOverlays(new MicroSBOMStore(idOf), registry)
  for (const part of parts) {
    part.copyTo(composed, await composed.store.addStore(part.store, options), options)
  }
  return composed
}
// In `from`'s document: the dependencies cut out of each workspace, by their
// indices in the dependency block, by the workspace's in the workspace block.
export type MicroSBOMCut = ReadonlyMap<number, readonly number[]>

export type MicroSBOMRebinding = GraphRebound

/** `to`'s store must be `from`'s graph with `cut` cut out (§6). */
export async function rebindMicroSBOMOverlays<P, Q, Values>(
  from: MicroSBOMOverlays<P, Values>,
  to: MicroSBOMOverlays<Q, Values>,
  cut: MicroSBOMCut,
  options: GraphOverlayLoadOptions & GraphRewriteOptions = {},
): Promise<MicroSBOMRebinding> {
  const numbering = await from.store.documentNumbering()
  const positionOf = (kind: 'workspace' | 'dependency', at: number) => {
    const index = SPEC.kindIndex.get(kind) ?? -1
    if (!Number.isInteger(at) || at < 0 || at >= numbering.tableOf(index).length) {
      throw new Error(`The document has no ${kind} ${at}`)
    }
    return numbering.start(index) + at
  }
  const positions = new Map<number, number[]>()
  for (const [workspace, dependencies] of cut) {
    positions.set(
      positionOf('workspace', workspace),
      dependencies.map(at => positionOf('dependency', at)),
    )
  }
  return rebindGraphOverlays(from, to, positions, options)
}

export type MicroSBOMLoadOptions = GraphOverlayLoadOptions
