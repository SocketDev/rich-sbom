import { engine } from '../engine/engine.js'
import { GraphRecordError, GraphTextError, engineError } from './graph-errors.js'
import { graphKindAt } from './graph-spec.js'
import { graphBlockKeys } from './graph-layout.js'
import { graphRecordReader } from './graph-records.js'
import { iJsonBreak } from '../util/i-json.js'
import { IntColumn } from '../util/int-column.js'

import type { GraphForm, GraphKind, GraphSpec } from './graph-spec.js'
import type { GraphWrittenRecord } from './graph-layout.js'
import type { GraphRecord, GraphRecordReader } from './graph-records.js'
import type {
  NativeDocumentRecords,
  NativeEngine,
  NativeMark,
  NativeNumbering,
  NativeReached,
  NativeRows,
  NativeStore,
  NativeUnknown,
} from '../query/graph-query-native.js'

// Edges are store nodes or, in a batch, refs it reserved.
export type GraphBuilderInput = { readonly [member: string]: unknown }

/** What a builder needs of one spec, with its typed inputs. */
export type GraphBuilderSpec<Kind extends string, Stored> = {
  readonly spec: GraphSpec
  readonly kinds: readonly Kind[]
  readonly inputOf: (record: GraphRecordReader) => Stored
  readonly refuse: (rule: string, message: string) => Error
}

export { graphKindAt }

export function graphKindNamed(spec: GraphSpec, name: string): GraphKind {
  const index = spec.kindIndex.get(name)
  if (index === undefined) {
    throw new Error(`No ${spec.name} kind ${name}`)
  }
  return graphKindAt(spec, index)
}

/** What a builder needs of any spec, each input its members by name. */
export function graphBuilderSpec(spec: GraphSpec): GraphBuilderSpec<string, GraphBuilderInput> {
  return {
    spec,
    kinds: spec.kinds.map(kind => kind.name),
    inputOf: record => {
      const kind = graphKindNamed(spec, record.kind)
      const form = kind.forms.find(each => each.name === record.form)
      if (!form) {
        throw new Error(`A ${kind.name} has no form ${record.form}`)
      }
      const fields: Record<string, unknown> = { [spec.inputTypeMember]: kind.name }
      for (const [at, name] of kind.flagNames.entries()) {
        if (form.flags[at]) {
          fields[name] = true
        }
      }
      for (const [column, { name }] of kind.strings.entries()) {
        const value = record.optionalString(column)
        if (value !== undefined) {
          fields[name] = value
        }
      }
      for (const [at, slot] of form.slots.entries()) {
        const targets = record.list(at)
        if (slot.arity === 'one' || slot.arity === 'optional') {
          if (targets[0] !== undefined) {
            fields[slot.name] = targets[0]
          }
        } else if (targets.length) {
          fields[slot.name] = targets
        }
      }
      return fields
    },
    refuse: (rule, message) => new GraphRecordError(rule, message),
  }
}

export function graphInputKind(spec: GraphSpec, fields: GraphBuilderInput): GraphKind {
  const name = fields[spec.inputTypeMember]
  if (typeof name !== 'string') {
    throw new Error(`An input has no ${spec.inputTypeMember}`)
  }
  return graphKindNamed(spec, name)
}

export const CHUNK_SIZE = 1 << 16

/** A part of a document its reader's spec does not know (E3), which a rewrite would drop (E8). */
export type GraphUnknownPart =
  | { readonly part: 'block'; readonly key: string }
  | { readonly part: 'member'; readonly block: string; readonly key: string }
  | { readonly part: 'overlay'; readonly name: string }
  | { readonly part: 'declaration'; readonly at: number; readonly name: string }

/** A rewrite refuses to drop what its reader does not know, unless `dropUnknown`. */
export type GraphRewriteOptions = { readonly dropUnknown?: boolean }

export function graphUnknownParts(native: readonly NativeUnknown[]): GraphUnknownPart[] {
  return native.map(({ part, block, key, name, at }) => {
    if (part === 'block' && key !== undefined) {
      return { part, key }
    }
    if (part === 'member' && block !== undefined && key !== undefined) {
      return { part, block, key }
    }
    if (part === 'overlay' && name !== undefined) {
      return { part, name }
    }
    if (part === 'declaration' && at !== undefined && name !== undefined) {
      return { part, at, name }
    }
    throw new Error(`The engine names an unknown part ${part} the types do not`)
  })
}

function partText(part: GraphUnknownPart): string {
  switch (part.part) {
    case 'block':
      return `block ${part.key}`
    case 'member':
      return `member ${part.key} of the ${part.block} block`
    case 'overlay':
      return `overlay ${part.name}`
    case 'declaration':
      return `declaration ${part.at}, of ${part.name}`
  }
}

/** The refusal of a rewrite that would drop `parts` (E8), naming the first; none for none. */
export function graphUnknownRefusal(rule: string, parts: readonly GraphUnknownPart[]): string | undefined {
  const [first] = parts
  if (first === undefined) {
    return undefined
  }
  const more = parts.length > 1 ? ` and ${parts.length - 1} more` : ''
  return `${rule}: the document holds ${partText(first)}${more}, which this reader does not know and a rewrite would drop`
}

export function addUnknownParts(into: GraphUnknownPart[], parts: readonly GraphUnknownPart[]): void {
  const seen = new Set(into.map(each => JSON.stringify(each)))
  for (const part of parts) {
    const text = JSON.stringify(part)
    if (!seen.has(text)) {
      seen.add(text)
      into.push(part)
    }
  }
}

/** A micrograph's text (§3): its header, then each block's records in turn. */
export async function* documentChunks(
  spec: GraphSpec,
  records: AsyncIterable<GraphWrittenRecord>,
  size: number,
): AsyncGenerator<string> {
  const chunks = new TextChunks(size)
  const order = graphBlockKeys(spec)
  let block = -1
  yield* chunks.write(`{"spec":${JSON.stringify(spec.name)},"version":${spec.version}`)
  for await (const record of records) {
    if (record.block === order[block]) {
      yield* chunks.write(`,${record.text}`)
      continue
    }
    const next = order.indexOf(record.block)
    if (next <= block) {
      throw new Error(`A record of block ${record.block} follows a later block`)
    }
    yield* chunks.write(`${block < 0 ? '' : ']'},${JSON.stringify(record.block)}:[${record.text}`)
    block = next
  }
  yield* chunks.write(block < 0 ? '}' : ']}')
  yield* chunks.end()
}

/** A micrograph read back from its records, without its whole text at once. */
export async function graphDocument<D extends object>(
  spec: GraphSpec,
  records: AsyncIterable<GraphWrittenRecord>,
): Promise<D> {
  const doc: D = JSON.parse(`{"spec":${JSON.stringify(spec.name)},"version":${spec.version}}`)
  let block = ''
  let list: unknown[] = []
  for await (const record of records) {
    if (record.block !== block) {
      if (Object.hasOwn(doc, record.block)) {
        throw new Error(`A record of block ${record.block} follows a later block`)
      }
      block = record.block
      list = []
      Object.assign(doc, { [block]: list })
    }
    list.push(JSON.parse(record.text))
  }
  return doc
}

export class TextChunks {
  private buffer = ''

  constructor(private readonly size: number) {
    if (!Number.isInteger(size) || size < 2) {
      throw new RangeError(
        `Pieces of ${size} code units: a size is an integer of at least 2, to ` + 'hold a surrogate pair',
      )
    }
  }

  *write(text: string): Generator<string> {
    const { size } = this
    this.buffer += text
    while (this.buffer.length > size) {
      // A piece never ends inside a surrogate pair, so each encodes alone.
      const high = this.buffer.charCodeAt(size - 1)
      const cut = high >= 0xd800 && high <= 0xdbff ? size - 1 : size
      yield this.buffer.slice(0, cut)
      this.buffer = this.buffer.slice(cut)
    }
  }

  *end(): Generator<string> {
    if (this.buffer) {
      yield this.buffer
    }
  }
}

export async function refuseGraphText(doc: unknown): Promise<void> {
  const text = await iJsonBreak(doc)
  if (text) {
    throw new GraphTextError(`Document text: ${text}`)
  }
}

/** A document's JSON text, refusing a value JSON cannot hold, that is not I-JSON or that nests past `GRAPH_MAX_DEPTH`. */
export async function graphValueBytes(doc: unknown): Promise<Uint8Array> {
  // JSON.stringify drops or rewrites what JSON cannot hold or I-JSON refuses, so the value is checked first.
  await refuseGraphText(doc)
  return new TextEncoder().encode(JSON.stringify(doc))
}

/** A document's JSON text as the engine reads it, refusing a lone surrogate, which UTF-8 cannot hold. */
export function graphTextBytes(document: Uint8Array | string): Uint8Array {
  if (typeof document !== 'string') {
    return document
  }
  if (/\p{Cs}/u.test(document)) {
    throw new GraphTextError('Document text: has a lone surrogate')
  }
  return new TextEncoder().encode(document)
}

function graphDocumentBytes(doc: unknown): Promise<Uint8Array> {
  return doc instanceof Uint8Array ? Promise.resolve(doc) : graphValueBytes(doc)
}

const ABSENT = -1
const TRUE = -2
const OTHER = -3

function isInt32(value: unknown): value is number {
  return typeof value === 'number' && (value | 0) === value
}

// One input as the engine takes it, which picks its form; gives its strings' text.
function encodeInput(spec: GraphSpec, fields: GraphBuilderInput, out: IntColumn): string {
  const kind = graphInputKind(spec, fields)
  out.push(kind.index)
  let text = ''
  for (const { name } of kind.strings) {
    const value = fields[name]
    if (typeof value === 'string') {
      out.push(value.length)
      text += value
    } else {
      out.push(value === undefined ? ABSENT : OTHER)
    }
  }
  for (const name of kind.inputMembers) {
    const value = fields[name]
    const targets: readonly unknown[] = Array.isArray(value) ? value : [value]
    if (value === undefined) {
      out.push(ABSENT)
    } else if (value === true) {
      out.push(TRUE)
    } else if (targets.every(isInt32)) {
      out.push(targets.length)
      for (const target of targets) {
        out.push(target)
      }
    } else {
      out.push(OTHER)
    }
  }
  return text
}

// The nodes the engine holds, read into this thread as reads need them.
function rowValue(values: Int32Array, at: number): number {
  const value = values[at]
  if (value === undefined) {
    throw new Error("The engine's rows end early")
  }
  return value
}

class StoredView {
  readonly kinds = new IntColumn()
  readonly forms = new IntColumn()
  private readonly stringStart = new IntColumn()
  private readonly stringIds = new IntColumn()
  private readonly listStart = new IntColumn()
  private readonly lists = new IntColumn()
  // By string id less one.
  private readonly texts: string[] = []

  constructor(private readonly spec: GraphSpec) {}

  get size(): number {
    return this.kinds.length
  }

  // The engine's rows past this view's, and its texts past this view's.
  append({ kinds, forms, strings, lists }: NativeRows, texts: readonly string[]): void {
    let string = 0
    let list = 0
    for (let at = 0; at < kinds.length; at++) {
      const kind = rowValue(kinds, at)
      this.kinds.push(kind)
      this.forms.push(rowValue(forms, at))
      this.stringStart.push(this.stringIds.length)
      for (let column = graphKindAt(this.spec, kind).strings.length; column > 0; column--) {
        this.stringIds.push(rowValue(strings, string++))
      }
      this.listStart.push(this.lists.length)
      for (let slot = this.formOf(this.size - 1).slots.length; slot > 0; slot--) {
        for (const end = list + rowValue(lists, list) + 1; list < end; list++) {
          this.lists.push(rowValue(lists, list))
        }
      }
    }
    if (string !== strings.length || list !== lists.length) {
      throw new Error("The engine's rows do not match the spec")
    }
    for (const text of texts) {
      this.texts.push(text)
    }
  }

  get textCount(): number {
    return this.texts.length
  }

  record(node: number): GraphRecord {
    const kind = graphKindAt(this.spec, this.kinds.at(node))
    const form = this.formOf(node)
    return {
      kind,
      form,
      strings: kind.strings.map((_, column) => this.string(node, column)),
      lists: form.slots.map((_, slot) => Array.from(this.targetsOf(node, slot))),
    }
  }

  truncate(mark: NativeMark): void {
    if (this.size > mark.size) {
      this.kinds.truncate(mark.size)
      this.forms.truncate(mark.size)
      this.stringIds.truncate(this.stringStart.at(mark.size))
      this.stringStart.truncate(mark.size)
      this.lists.truncate(this.listStart.at(mark.size))
      this.listStart.truncate(mark.size)
    }
    if (this.texts.length > mark.strings) {
      this.texts.length = mark.strings
    }
  }

  kindOf(node: number): number {
    return this.kinds.at(node)
  }

  formOf(node: number): GraphForm {
    const kind = graphKindAt(this.spec, this.kinds.at(node))
    const form = kind.forms[this.forms.at(node)]
    if (!form) {
      throw new Error(`No form ${this.forms.at(node)} of kind ${kind.name}`)
    }
    return form
  }

  string(node: number, column: number): string | undefined {
    const id = this.stringIds.at(this.stringStart.at(node) + column)
    return id === 0 ? undefined : this.texts[id - 1]
  }

  targetsOf(node: number, slot: number): Int32Array {
    let at = this.listStart.at(node)
    for (let skipped = 0; skipped < slot; skipped++) {
      at += this.lists.at(at) + 1
    }
    return this.lists.view(at + 1, at + 1 + this.lists.at(at))
  }
}

/** A document's node records as read, each target its position. */
export async function graphDocumentRecords<T>(
  spec: GraphSpec,
  doc: Uint8Array | string,
  refuse: (rule: string, message: string) => Error,
  read: (record: GraphRecord) => T,
): Promise<T[]> {
  const bytes = graphTextBytes(doc)
  let records: NativeDocumentRecords
  try {
    records = await engine().recordsOf(spec.native, bytes)
  } catch (error) {
    throw engineError(error, refuse)
  }
  const view = new StoredView(spec)
  view.append(records.rows, records.texts)
  return Array.from({ length: view.size }, (_, node) => read(view.record(node)))
}

/** Nodes are stored, merged, numbered and written by the Rust engine. */
export class GraphBuilder<Kind extends string, Input, Stored extends GraphBuilderInput> {
  readonly spec: GraphSpec
  /** @internal */
  readonly native: NativeStore
  private readonly view: StoredView
  // Nodes the engine holds outside a write in flight.
  private held = 0
  // What the store is doing that takes no other writes.
  private writing: string | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private numbered: Promise<GraphBuilderNumbering<Kind>> | undefined
  private documentNumbered: Promise<GraphBuilderNumbering<Kind>> | undefined
  /** What adding documents and stores with `dropUnknown` dropped. */
  readonly dropped: GraphUnknownPart[] = []

  constructor(
    readonly bound: GraphBuilderSpec<Kind, Stored>,
    private readonly toStored: (node: Input) => Stored,
  ) {
    this.spec = bound.spec
    this.native = new (engine().NativeStore)(bound.spec.native)
    this.view = new StoredView(bound.spec)
  }

  get size(): number {
    return this.held
  }

  /** The node blocks and members of the document it loaded that its spec does not know (E3), which a rewrite would drop (E8). */
  get unknown(): GraphUnknownPart[] {
    return graphUnknownParts(this.native.unknown)
  }

  kindOf(node: number): Kind {
    const kind = this.bound.kinds[this.kindIndexOf(node)]
    if (kind === undefined) {
      throw new Error(`No node ${node}`)
    }
    return kind
  }

  kindIndexOf(node: number): number {
    if (!Number.isInteger(node) || node < 0 || node >= this.held) {
      throw new Error(`No node ${node}`)
    }
    if (this.view.size <= node) {
      this.view.append(this.native.rows(this.view.size), this.native.texts(this.view.textCount + 1))
    }
    return this.view.kindOf(node)
  }

  /** Whether the node's form sets the identity flag `name`. */
  flag(node: number, name: string): boolean {
    const at = graphKindAt(this.spec, this.kindIndexOf(node)).flagNames.indexOf(name)
    return at >= 0 && this.view.formOf(node).flags[at] === true
  }

  /** The identity flags the node's form sets, by name. */
  flagsOf(node: number): string[] {
    const { flagNames } = graphKindAt(this.spec, this.kindIndexOf(node))
    const { flags } = this.view.formOf(node)
    return flagNames.filter((_, at) => flags[at] === true)
  }

  identity(node: number, name: string): string | undefined {
    const { strings } = graphKindAt(this.spec, this.kindIndexOf(node))
    const column = strings.findIndex(field => field.name === name)
    return column < 0 ? undefined : this.view.string(node, column)
  }

  targetsOf(node: number, slot: number): Int32Array {
    this.kindIndexOf(node)
    return this.view.targetsOf(node, slot)
  }

  readStored(node: number): Stored {
    this.kindIndexOf(node)
    return this.bound.inputOf(graphRecordReader(this.view.record(node)))
  }

  refuse(rule: string, message: string): never {
    throw this.bound.refuse(rule, message)
  }

  private refused(error: unknown): unknown {
    return engineError(error, this.bound.refuse)
  }

  /** @internal */
  engine<T>(call: Promise<T>): Promise<T> {
    return call.catch((error: unknown) => {
      throw this.refused(error)
    })
  }

  /** Refused while a batch commits or a document loads; `serially` queues it. */
  add(node: Input): number {
    this.writable()
    return this.addRow(node)
  }

  /** @internal As `add`, within `exclusively`'s write. */
  addWithin(node: Input): number {
    if (!this.writing) {
      throw new Error('addWithin adds only within an exclusive write')
    }
    return this.addRow(node)
  }

  private addRow(node: Input): number {
    const row = new IntColumn()
    const text = encodeInput(this.spec, this.toStored(node), row)
    let added: number
    try {
      added = this.native.add(row.view(0, row.length), text)
    } catch (error) {
      throw this.refused(error)
    }
    this.settle()
    return added
  }

  /** @internal */
  stored(node: Input): Stored {
    return this.toStored(node)
  }

  batch(): GraphBuilderBatch<Kind, Input, Stored> {
    return new GraphBuilderBatch(this)
  }

  /**
   * Runs `run` after the store's queued writes, so its writes are not
   * refused; `run` must not await another write to this store.
   */
  serially<T>(run: () => Promise<T>): Promise<T> {
    const done = this.queue.then(run)
    this.queue = done.catch(() => undefined)
    return done
  }

  /** @internal */
  exclusively<T>(writing: string, write: () => Promise<T>): Promise<T> {
    return this.serially(async () => {
      const mark = this.native.mark()
      this.writing = writing
      try {
        const written = await write()
        this.settle()
        return written
      } catch (error) {
        try {
          this.native.rollBack(mark)
        } catch {
          // Refused only once a failed write broke the store; `error` says why.
        } finally {
          this.view.truncate(mark)
          this.numbered = undefined
          this.documentNumbered = undefined
          this.held = this.native.size
        }
        throw error
      } finally {
        this.writing = undefined
      }
    })
  }

  /** @internal */
  settle(): void {
    const size = this.native.size
    if (size !== this.held) {
      this.held = size
      this.numbered = undefined
      this.documentNumbered = undefined
    }
  }

  // A refused load or commit leaves the store as it was, so nothing else
  // writes during one.
  private writable(): void {
    if (this.writing) {
      throw new Error(`A store ${this.writing} takes no other writes`)
    }
  }

  /**
   * Into an empty store, takes a document, or its JSON text as bytes. The
   * numbering is the document's own (§3).
   */
  loadWritten(doc: unknown): Promise<GraphBuilderNumbering<Kind>> {
    return this.exclusively('loading a document', async () => {
      if (this.size) {
        throw new Error('Only an empty store loads a written document')
      }
      const native = await this.engine(this.native.load(await graphDocumentBytes(doc)))
      this.held = this.native.size
      const numbering = new GraphBuilderNumbering(this.bound, native, this.held)
      this.numbered = Promise.resolve(numbering)
      this.documentNumbered = this.numbered
      return numbering
    })
  }

  /**
   * Unlike `load`, takes each block's records in any order. Refuses a
   * document holding node blocks or members its spec does not know (E8),
   * unless `dropUnknown`; gives what it dropped.
   */
  async addDocument(doc: unknown, { dropUnknown = false }: GraphRewriteOptions = {}): Promise<GraphUnknownPart[]> {
    const bytes = await graphDocumentBytes(doc)
    const dropped = graphUnknownParts(
      await this.exclusively('committing a batch', () => this.engine(this.native.addDocument(bytes, dropUnknown))),
    )
    addUnknownParts(this.dropped, dropped)
    return dropped
  }

  /** Refuses a store holding what its spec does not know (E8), unless `dropUnknown`. */
  async addStore(
    other: GraphBuilder<Kind, never, Stored>,
    { dropUnknown = false }: GraphRewriteOptions = {},
  ): Promise<(node: number) => number> {
    if (other.spec !== this.spec) {
      throw new Error(`A store of ${other.spec.name} adds to no store of ${this.spec.name}`)
    }
    const reached = await other.reached(dropUnknown)
    const nodes = await this.exclusively('committing a batch', () => this.engine(this.native.addStore(reached)))
    addUnknownParts(this.dropped, [...graphUnknownParts(reached.dropped), ...other.dropped])
    const local = new Int32Array(other.size).fill(-1)
    for (const [at, node] of reached.nodes.entries()) {
      local[node] = at
    }
    return node => {
      const found = nodes[local[node] ?? -1]
      if (found === undefined) {
        throw new Error(`Node ${node} is not reached`)
      }
      return found
    }
  }

  // A write in flight may yet be refused and drop its nodes, so a read
  // waits for it; otherwise it reads the nodes held when it starts.
  private settled<T>(read: () => Promise<T>): Promise<T> {
    return this.writing ? this.queue.then(() => this.settled(read)) : read()
  }

  numbering(): Promise<GraphBuilderNumbering<Kind>> {
    return this.settled(() => {
      this.numbered ??= this.numberedBy(size => this.native.numbering(size))
      return this.numbered
    })
  }

  /** The numbering of the document loaded, until the store changes. */
  documentNumbering(): Promise<GraphBuilderNumbering<Kind>> {
    return this.settled(() => {
      this.documentNumbered ??= this.numberedBy(size => this.native.documentNumbering(size))
      return this.documentNumbered
    })
  }

  private numberedBy(number: (size: number) => Promise<NativeNumbering>): Promise<GraphBuilderNumbering<Kind>> {
    const size = this.size
    return this.engine(number(size)).then(native => new GraphBuilderNumbering(this.bound, native, size))
  }

  /** @internal */
  nativeEngine(hasOverlays: boolean, unresolvedOverlays: string[], unresolvedKinds: Record<string, string>): Promise<NativeEngine> {
    return this.settled(() => this.native.engine(this.size, hasOverlays, unresolvedOverlays, unresolvedKinds))
  }

  /** @internal */
  reached(dropUnknown = false): Promise<NativeReached> {
    return this.settled(() => this.engine(this.native.reached(this.size, dropUnknown)))
  }

  chunks(size = CHUNK_SIZE): AsyncGenerator<string> {
    return documentChunks(this.spec, this.records(), size)
  }

  async *records(): AsyncGenerator<GraphWrittenRecord> {
    const numbering = await this.numbering()
    const records = this.native.records(numbering.native)
    for (;;) {
      const { block, text } = await records.next(CHUNK_SIZE)
      if (block === undefined) {
        return
      }
      for (const line of text.split('\n')) {
        yield { block, text: line }
      }
    }
  }
}

export class GraphBuilderNumbering<Kind extends string> {
  readonly end: number
  private readonly starts: number[]
  private readonly counts: number[]
  private readonly tables: (readonly number[] | undefined)[]
  // The engine copies it out on each read.
  private readonly order: Int32Array
  private positions: Int32Array | undefined

  constructor(
    private readonly bound: GraphBuilderSpec<Kind, unknown>,
    /** @internal */
    readonly native: NativeNumbering,
    private readonly size: number,
  ) {
    const { spec } = bound
    this.starts = spec.kinds.map(() => 0)
    this.counts = Array.from(native.counts)
    this.order = native.order
    this.tables = spec.kinds.map(() => undefined)
    let start = 0
    for (const kind of spec.blocks) {
      this.starts[kind] = start
      start += this.counts[kind] ?? 0
    }
    this.end = start
  }

  /** The position of the first node of `kind`'s block. */
  start(kind: number): number {
    return this.starts[kind] ?? 0
  }

  table(kind: Kind): readonly number[] {
    return this.tableOf(graphKindNamed(this.bound.spec, kind).index)
  }

  tableOf(kind: number): readonly number[] {
    let table = this.tables[kind]
    if (!table) {
      const start = this.start(kind)
      table = Array.from(this.order.subarray(start, start + (this.counts[kind] ?? 0)))
      this.tables[kind] = table
    }
    return table
  }

  nodeAt(position: number): number | undefined {
    return Number.isInteger(position) && position >= 0 ? this.order[position] : undefined
  }

  position(node: number): number {
    const at = this.positionOf(node)
    if (at === undefined) {
      throw new Error(`Node ${node} is not numbered`)
    }
    return at
  }

  node(position: number): number {
    const node = this.nodeAt(position)
    if (node === undefined) {
      throw new Error(`No node at ${position}`)
    }
    return node
  }

  positionsOf(nodes: readonly number[], positions: number[]): boolean {
    for (let at = 0; at < nodes.length; at++) {
      const position = this.positionOf(nodes[at] ?? -1)
      if (position === undefined) {
        return false
      }
      positions[at] = position
    }
    return true
  }

  positionOf(node: number): number | undefined {
    if (!this.positions) {
      this.positions = new Int32Array(this.size).fill(-1)
      for (const [at, found] of this.order.entries()) {
        this.positions[found] = at
      }
    }
    const at = this.positions[node] ?? -1
    return at < 0 ? undefined : at
  }
}

export class GraphBuilderBatch<Kind extends string, Input, Stored extends GraphBuilderInput> {
  private readonly rows = new IntColumn()
  // Per ref: where its row starts and ends in `rows`, -1 until defined, and its text.
  private readonly rowStart = new IntColumn()
  private readonly rowEnd = new IntColumn()
  private readonly texts: string[] = []
  private defined = 0
  private inOrder = true
  private committed = false

  constructor(private readonly store: GraphBuilder<Kind, Input, Stored>) {}

  reserve(): number {
    this.writable()
    this.texts.push('')
    this.rowEnd.push(-1)
    return ~this.rowStart.push(-1)
  }

  define(ref: number, node: Input): void {
    this.defineStored(ref, this.store.stored(node))
  }

  /** @internal */
  defineStored(ref: number, node: Stored): void {
    this.writable()
    const at = ~ref
    if (!Number.isInteger(ref) || at < 0 || at >= this.rowStart.length || this.rowStart.at(at) >= 0) {
      throw new Error(`Ref ${ref} is not reserved or already defined`)
    }
    const { spec } = this.store
    const start = this.rows.length
    try {
      this.texts[at] = encodeInput(spec, node, this.rows)
    } catch (error) {
      this.rows.truncate(start)
      throw error
    }
    this.rowStart.set(at, start)
    this.rowEnd.set(at, this.rows.length)
    this.inOrder &&= at === this.defined
    this.defined++
  }

  add(node: Input): number {
    const ref = this.reserve()
    this.define(ref, node)
    return ref
  }

  /**
   * `within` writes what needs the batch's nodes, such as overlay values, in
   * the same write: when it throws, the commit is refused.
   */
  commit(within?: (node: (ref: number) => number) => undefined): Promise<(ref: number) => number> {
    this.writable()
    this.committed = true
    return this.store.exclusively('committing a batch', async () => {
      const { rows, text } = this.ordered()
      const nodes = await this.store.engine(this.store.native.commit(rows, text))
      this.store.settle()
      const node = (ref: number) => {
        if (ref >= 0) {
          return ref
        }
        const found = nodes[~ref]
        if (found === undefined) {
          throw new Error(`Ref ${ref} is not committed yet`)
        }
        return found
      }
      within?.(node)
      return node
    })
  }

  // The rows by ref, as the engine numbers them.
  private ordered(): { rows: Int32Array; text: string } {
    for (let at = 0; at < this.rowStart.length; at++) {
      if (this.rowStart.at(at) < 0) {
        throw new Error(`Ref ${~at} is not defined`)
      }
    }
    const text = this.texts.join('')
    if (this.inOrder) {
      return { rows: this.rows.view(0, this.rows.length), text }
    }
    const rows = new Int32Array(this.rows.length)
    let filled = 0
    for (let at = 0; at < this.rowStart.length; at++) {
      const row = this.rows.view(this.rowStart.at(at), this.rowEnd.at(at))
      rows.set(row, filled)
      filled += row.length
    }
    return { rows, text }
  }

  private writable(): void {
    if (this.committed) {
      throw new Error('The batch is committed')
    }
  }
}
