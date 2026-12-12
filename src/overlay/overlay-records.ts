import { hash } from 'node:crypto'

import { canonicalJson, compareCodeUnits } from '../util/canonical-json.js'
import { isPosition } from '../format/document.js'
import { GraphOverlayError } from './overlay-forms.js'
import { GraphBudgetError } from '../graph/graph-errors.js'
import { pointerToken } from '../util/json-difference.js'
import { nestsDeeperThan } from '../util/i-json.js'
import { GraphValueTexts } from './value-texts.js'
import { xxh32 } from '../util/xxh32.js'

import type { GraphValueType } from '../graph/graph-spec.js'

// §8 Chunks.
const GRAPH_CHUNK_INLINE = 8
const CHUNK_MAX = 64
const CHUNK_AVERAGE = 4
const BOUNDARY = (2 ** 32 * CHUNK_AVERAGE) / CHUNK_MAX
const INLINE_BYTES = 1024
const LEAF_BYTES = 16384

// A position's digest as a JSON string.
const DIGEST_TEXT_BYTES = 66

const symbolBytes = (width: number): number => width + 2

// An element's text as its digest counts it (§8 Chunks): a reference's is its digest's.
type Measured = { readonly text: string; readonly size: number; readonly ref: GraphRecordRef | undefined }

// `text`, if given, is `item`'s canonical JSON, used where `item` holds no reference.
function measured(item: unknown, text: string | undefined): Measured {
  if (item instanceof GraphRecordRef) {
    return { text: JSON.stringify(item.digest.toString('hex')), size: DIGEST_TEXT_BYTES, ref: item }
  }
  const known = text !== undefined && !holdsRefs(item) ? text : refText(item)
  return { text: known, size: Buffer.byteLength(known), ref: undefined }
}

// An element of `size` bytes ends a leaf with odds size / 4096.
function leafCuts(ref: GraphRecordRef | undefined, text: string, size: number): boolean {
  const cut = ref ? ref.digest.readUInt32BE(0) : xxh32(text, size)
  return cut < size * 2 ** 20
}

function leafEnds(cuts: boolean, total: number): boolean {
  return cuts || total >= LEAF_BYTES
}

function inPlaceSized(count: number, bytes: () => number): boolean {
  return count <= GRAPH_CHUNK_INLINE || bytes() <= INLINE_BYTES
}

// The first elements' measures, through the one past 1024 bytes; none if the list stays in place.
function heldUntilChunked(
  items: readonly unknown[],
  texts: readonly string[] | undefined,
): Measured[] | undefined {
  if (items.length <= GRAPH_CHUNK_INLINE) {
    return undefined
  }
  const held: Measured[] = []
  let total = 0
  for (const [at, item] of items.entries()) {
    const each = measured(item, texts?.[at])
    held.push(each)
    total += each.size
    if (total > INLINE_BYTES) {
      return held
    }
  }
  return undefined
}

// Each leaf's end, the index after its last element; `held` gains every element's measure.
function leafBoundaries(
  items: readonly unknown[],
  texts: readonly string[] | undefined,
  held: Measured[],
): number[] {
  const boundaries: number[] = []
  let total = 0
  for (const [at, item] of items.entries()) {
    const each = held[at] ?? measured(item, texts?.[at])
    held[at] = each
    const { text, size, ref } = each
    total += size
    if (at === items.length - 1 || leafEnds(leafCuts(ref, text, size), total)) {
      boundaries.push(at + 1)
      total = 0
    }
  }
  return boundaries
}

export const GRAPH_ITEM_FLOOR = 10_000_000
// Past the floor, a document resolving more items per JSON value it holds
// than this is refused, as a chunk tree's exponential reach is.
export const GRAPH_ITEMS_PER_VALUE = 256

/** The deepest an overlay value nests as read (§8): within `GRAPH_MAX_DEPTH` in either encoding. */
export const GRAPH_MAX_VALUE_DEPTH = 48

/** The default `itemBudget` of a document, by the JSON values it holds. */
export function graphItemBudget(doc: unknown): number {
  return Math.max(GRAPH_ITEM_FLOOR, GRAPH_ITEMS_PER_VALUE * graphJsonCounted(doc).items)
}

const sha256 = (text: string): Buffer => hash('sha256', text, 'buffer')

/** A chunk record, as a writer builds it or a reader finds it. */
export class GraphRecordRef {
  position = -1
  #text: string | undefined
  #digest: Buffer | undefined

  constructor(
    readonly name: string,
    // The value as written, a reference where it holds a position.
    readonly value: unknown,
    readonly level: number,
    text?: string,
  ) {
    this.#text = text
  }

  // Canonical JSON, each reference as its digest in hex: the value as written
  // where it holds none.
  get text(): string {
    this.#text ??= refText(this.value)
    return this.#text
  }

  get digest(): Buffer {
    this.#digest ??= sha256(this.text)
    return this.#digest
  }
}

// Containers holding a reference, at any depth. Only these are walked, so a
// value's plain JSON, however deep, is never.
const holdingRefs = new WeakSet<object>()

function members(container: object): unknown[] {
  return Array.isArray(container) ? container : Object.values(container)
}

function holdsRefs(value: unknown): value is object {
  return (
    value instanceof GraphRecordRef ||
    (typeof value === 'object' && value !== null && holdingRefs.has(value))
  )
}

// `container`, built from written values, marked if it holds a reference.
function writtenContainer<T extends object>(container: T): T {
  if (members(container).some(holdsRefs)) {
    holdingRefs.add(container)
  }
  return container
}

function mapRefs(
  value: unknown,
  of: (ref: GraphRecordRef) => unknown,
): unknown {
  if (value instanceof GraphRecordRef) {
    return of(value)
  }
  if (!holdsRefs(value)) {
    return value
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value
    return items.map(item => mapRefs(item, of))
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [key, mapRefs(member, of)]),
  )
}

function levelOf(value: unknown): number {
  if (value instanceof GraphRecordRef) {
    return value.level + 1
  }
  return holdsRefs(value)
    ? members(value).reduce<number>(
        (level, member) => Math.max(level, levelOf(member)),
        0,
      )
    : 0
}

/** A reference's is its record's; any other value's hashes its JSON with each reference's digest in hex. */
export function graphDigest(value: unknown): Buffer {
  return value instanceof GraphRecordRef
    ? value.digest
    : sha256(refText(value))
}

function refText(value: unknown): string {
  return canonicalJson(mapRefs(value, ref => ref.digest.toString('hex')))
}

export function graphRecordPosition(ref: GraphRecordRef): number {
  if (ref.position < 0) {
    throw new Error(`A reference to ${ref.name}, which has no position`)
  }
  return ref.position
}

export function graphWrittenJson(value: unknown): unknown {
  return mapRefs(value, graphRecordPosition)
}

export function graphWrittenText(written: unknown, text: string): string {
  return holdsRefs(written) ? canonicalJson(graphWrittenJson(written)) : text
}

// Member names are escaped as in JSON Pointer (RFC 6901, section 3).
export function graphChunkSpot(owner: string, path: readonly string[]): string {
  return [
    owner,
    ...path.map(pointerToken),
  ].join('/')
}

type Chunker = (name: string, value: unknown, text?: string) => GraphRecordRef

function chunkTree(
  spot: string,
  items: readonly unknown[],
  texts: readonly string[] | undefined,
  held: Measured[],
  make: Chunker,
  pack: (chunk: unknown[]) => unknown,
  // A leaf's text from its elements' texts, where `pack` keeps them apart.
  packText?: (texts: string[]) => string,
): GraphRecordRef {
  let start = 0
  const bottom = leafBoundaries(items, texts, held).map(end => {
    const texts = packText && held.slice(start, end).map(({ text }) => text)
    const leaf = make(`${spot}/chunk`, pack(items.slice(start, end)), texts && packText?.(texts))
    start = end
    return leaf
  })
  return indexTree(spot, bottom, make)
}

function indexTree(spot: string, bottom: readonly GraphRecordRef[], make: Chunker): GraphRecordRef {
  const name = `${spot}/chunks`
  let level = bottom
  for (;;) {
    const [root] = level
    if (!root) {
      throw new Error(`${spot} has no chunk`)
    }
    if (level.length === 1) {
      return root
    }
    const refs: GraphRecordRef[] = []
    let chunk: unknown[] = []
    for (const [at, ref] of level.entries()) {
      chunk.push(ref)
      if (chunk.length === CHUNK_MAX || at === level.length - 1 || cuts(ref.digest)) {
        refs.push(make(name, asList(chunk)))
        chunk = []
      }
    }
    level = refs
  }
}

const asList = (chunk: unknown[]): unknown => writtenContainer(chunk)
const asSymbols = (chunk: unknown[]): unknown => chunk.join('')
const listText = (texts: string[]): string => `[${texts.join(',')}]`

function symbolsOf(column: string, width: number): string[] {
  return column.match(new RegExp(`.{${width}}`, 'gs')) ?? []
}

function isChunkOf(spot: string, name: string | undefined): boolean {
  return name === `${spot}/chunk` || name === `${spot}/chunks`
}

const symbolCount =
  (width: number): LeafItems =>
  value => ({
    items: typeof value === 'string' ? Math.floor(value.length / width) : 0,
    depth: 0,
  })

function newRecord(name: string, value: unknown, text?: string): GraphRecordRef {
  return new GraphRecordRef(name, value, levelOf(value), text)
}

/** The chunks a writer adds, each once. */
export class GraphRecordPool {
  private readonly records = new Map<string, GraphRecordRef>()
  private readonly make: Chunker = (name, value, text) => this.record(name, value, text)

  /** `text`, if given, is `value`'s as `GraphRecordRef` gives it. */
  record(name: string, value: unknown, text?: string): GraphRecordRef {
    const made = newRecord(
      name,
      typeof value === 'object' && value !== null
        ? writtenContainer(value)
        : value,
      text,
    )
    const key = `${name}\n${made.digest.toString('hex')}`
    const found = this.records.get(key)
    if (found) {
      return found
    }
    this.records.set(key, made)
    return made
  }

  /** `texts`, if given, are the canonical JSON of `items` that hold no reference. */
  list<T>(spot: string, items: readonly T[], texts?: readonly string[]): readonly T[] | GraphRecordRef {
    const held = heldUntilChunked(items, texts)
    return held ? chunkTree(spot, items, texts, held, this.make, asList, listText) : items
  }

  column(spot: string, column: string, width: number): string | GraphRecordRef {
    const count = column.length / width
    return inPlaceSized(count, () => count * symbolBytes(width))
      ? column
      : chunkTree(spot, symbolsOf(column, width), undefined, [], this.make, asSymbols)
  }

  /** `value` as written (§8 Items): a list of item numbers in chunks where long. */
  value(owner: string, value: unknown, type: GraphValueType): unknown {
    if (type.type !== 'list' || !Array.isArray(value)) {
      return value
    }
    const items: unknown[] = value
    return this.list(graphChunkSpot(owner, ['value']), items)
  }

  /**
   * Gives each record its index in the chunk block: by level, then
   * declaration, none first, then name, then canonical JSON as written (§6),
   * so each refers only to earlier ones. `writtenAs` gives a record's name and
   * declaration for the name it is pooled by.
   */
  place(
    writtenAs: (name: string) => { readonly name: string; readonly declaration: number | undefined } = name => ({
      name,
      declaration: undefined,
    }),
  ): { name: string; declaration: number | undefined; text: string; ref: GraphRecordRef }[] {
    const byLevel: GraphRecordRef[][] = []
    for (const ref of this.records.values()) {
      const refs = byLevel[ref.level] ?? []
      byLevel[ref.level] = refs
      refs.push(ref)
    }
    const placed: { name: string; declaration: number | undefined; text: string; ref: GraphRecordRef }[] = []
    for (const refs of byLevel) {
      const written = (refs ?? []).map(ref => ({
        ref,
        ...writtenAs(ref.name),
        text: holdsRefs(ref.value)
          ? canonicalJson(graphWrittenJson(ref.value))
          : ref.text,
      }))
      written.sort(
        (x, y) =>
          (x.declaration ?? -1) - (y.declaration ?? -1) ||
          compareCodeUnits(x.name, y.name) ||
          compareCodeUnits(x.text, y.text),
      )
      for (const { ref, name, declaration, text } of written) {
        ref.position = placed.length
        placed.push({ name, declaration, text, ref })
      }
    }
    return placed
  }
}

export type GraphUnscoped = ReadonlyMap<
  number,
  { readonly name: string; readonly value: unknown }
>

function shown(value: unknown): string {
  return isPosition(value) ? String(value) : 'no position'
}

function refuse(rule: 'O3' | 'O4', owner: string, detail: string): never {
  throw new GraphOverlayError(rule, owner, detail)
}

function deeper(owner: string): GraphOverlayError {
  return new GraphOverlayError('O3', owner, `has a value nesting deeper than ${GRAPH_MAX_VALUE_DEPTH}`)
}

/** Refuses a value a host states, as read: a repeatable overlay's is the list of those stated. */
export function graphDeepValueError(
  name: string,
  { repeatable }: { readonly repeatable: boolean },
  value: unknown,
): GraphOverlayError | undefined {
  const deepest = GRAPH_MAX_VALUE_DEPTH - (repeatable ? 1 : 0)
  return nestsDeeperThan(value, deepest) ? deeper(name) : undefined
}

/** A value as read and as written, its references as records. */
export type GraphDecoded = {
  readonly plain: unknown
  readonly written: unknown
}

// The cut rule (§8) checked where a chunk is read: `inner`, it has no cut
// before its last element; `full`, it and every chunk below it end at a cut;
// `right`, so does each below it but those ending where it ends.
type Chunk = {
  readonly ref: GraphRecordRef
  readonly items: GraphDecoded[]
  readonly bytes: number
  readonly height: number
  readonly full: boolean
  readonly right: boolean
}

// What is read of chunks for lists, or for columns of one symbol width: a
// column chunk's symbols depend on the width of the record reading it.
type ChunkCache = {
  readonly chunks: Map<number, Chunk>
  readonly counted: Map<number, Counted>
}

function newCache(): ChunkCache {
  return { chunks: new Map(), counted: new Map() }
}

const cuts = (digest: Buffer) => digest.readUInt32BE(0) < BOUNDARY

function cutsOf(digests: readonly Buffer[]): { inner: boolean; ends: boolean } {
  const last = digests.at(-1)
  return {
    inner:
      last !== undefined &&
      digests.length <= CHUNK_MAX &&
      digests.slice(0, -1).every(digest => !cuts(digest)),
    ends: digests.length === CHUNK_MAX || (last !== undefined && cuts(last)),
  }
}

// A chunk whose items are not yet counted, its leaves as `leaf` counts them.
type Uncounted = {
  readonly position: number
  readonly spot: string
  readonly leaf: LeafItems
  readonly counted: Map<number, Counted>
}

/** Items as read (§8), and how deep they nest. */
export type GraphCounted = { readonly items: number; readonly depth: number }

type Counted = GraphCounted

export const GRAPH_NOTHING: Counted = { items: 0, depth: 0 }
export const GRAPH_SCALAR: Counted = { items: 1, depth: 0 }

export const graphBeside = (one: Counted, other: Counted): Counted => ({
  items: one.items + other.items,
  depth: Math.max(one.depth, other.depth),
})

export const graphHolding = ({ items, depth }: Counted): Counted => ({
  items: items + 1,
  depth: depth + 1,
})

type LeafItems = (value: unknown, position: number, uncounted: Uncounted[]) => Counted

/** What a JSON value counts as read (§8 Size as read), and how deep it nests. */
export function graphJsonCounted(value: unknown): Counted {
  let items = 0
  let deepest = 0
  const pending = [value]
  const depths = [0]
  for (let depth = depths.pop(); depth !== undefined; depth = depths.pop()) {
    const next = pending.pop()
    items++
    if (typeof next === 'object' && next !== null) {
      deepest = Math.max(deepest, depth + 1)
      for (const member of members(next)) {
        pending.push(member)
        depths.push(depth + 1)
      }
    }
  }
  return { items, depth: deepest }
}

function writtenCounted(written: unknown, type: GraphValueType): Counted {
  return type.type === 'json' ? graphJsonCounted(written) : GRAPH_SCALAR
}

/**
 * Reads the lists of a document's scoped records out of their chunks,
 * checking each reference (O4) and that each list is chunked as §8 says.
 * Past `itemBudget` items as read, counted before they are built, it throws a
 * `GraphBudgetError`; at a value nesting past `GRAPH_MAX_VALUE_DEPTH` as
 * read, a `GraphOverlayError`.
 */
export class GraphRecordReader {
  private readonly lists = newCache()
  private readonly columns = new Map<number, ChunkCache>()
  private used = 0
  readonly texts: GraphValueTexts

  constructor(
    private readonly records: GraphUnscoped,
    private readonly itemBudget = GRAPH_ITEM_FLOOR,
    texts = new GraphValueTexts(),
  ) {
    this.texts = texts.reading()
  }

  // As `graphDigest` hashes it.
  private readText(value: unknown): string {
    return holdsRefs(value) ? refText(value) : this.texts.text(value)
  }

  /** A record member's list of numbers, as written. */
  list(spot: string, written: unknown, before: number): GraphDecoded[] {
    this.charge(spot, uncounted =>
      this.listItems(spot, written, before, uncounted, () => GRAPH_SCALAR),
    )
    return this.listed(spot, written, before, element => ({
      plain: element,
      written: element,
    })).items
  }

  /** A record member's list of `owner`'s values as written, each of `type` (§8 Items). */
  values(
    spot: string,
    written: unknown,
    before: number,
    owner: string,
    type: GraphValueType,
  ): GraphDecoded[] {
    this.charge(owner, uncounted =>
      this.listItems(
        spot,
        written,
        before,
        uncounted,
        (element, from, below) =>
          graphBeside(GRAPH_SCALAR, this.items(owner, element, type, from, below)),
      ),
    )
    return this.listed(spot, written, before, (element, from) =>
      this.decode(owner, element, type, from),
    ).items
  }

  /** Charges what the values read from item spaces hold beyond their item numbers. */
  chargeItems(owner: string, counted: Counted): void {
    if (counted.depth > GRAPH_MAX_VALUE_DEPTH) {
      throw deeper(owner)
    }
    this.used += counted.items
    if (this.used > this.itemBudget) {
      throw new GraphBudgetError('itemBudget', this.itemBudget)
    }
  }

  private charge(owner: string, count: (uncounted: Uncounted[]) => Counted): void {
    for (;;) {
      const uncounted: Uncounted[] = []
      const counted = count(uncounted)
      if (uncounted.length === 0) {
        this.chargeItems(owner, counted)
        return
      }
      this.countAll(uncounted)
    }
  }

  // Each record names only earlier ones, so this ends, however deep the trees.
  private countAll(pending: Uncounted[]): void {
    for (let next = pending.at(-1); next; next = pending.at(-1)) {
      const { counted } = next
      if (counted.has(next.position)) {
        pending.pop()
        continue
      }
      const uncounted: Uncounted[] = []
      const value = this.records.get(next.position)?.value
      const items = this.chunkItems(next.spot, value, next.position, next.leaf, counted, uncounted)
      if (uncounted.length === 0) {
        counted.set(next.position, items)
        pending.pop()
      } else {
        for (const each of uncounted) {
          pending.push(each)
        }
      }
    }
  }

  // Items of a value as written: a list of item numbers, or a scalar.
  private items(
    owner: string,
    written: unknown,
    type: GraphValueType,
    before: number,
    uncounted: Uncounted[],
  ): Counted {
    if (type.type !== 'list') {
      return writtenCounted(written, type)
    }
    return graphHolding(
      this.listItems(
        graphChunkSpot(owner, ['value']),
        written,
        before,
        uncounted,
        () => GRAPH_SCALAR,
      ),
    )
  }

  private listItems(
    spot: string,
    written: unknown,
    before: number,
    uncounted: Uncounted[],
    item: (element: unknown, before: number, uncounted: Uncounted[]) => Counted,
  ): Counted {
    const leaf: LeafItems = (value, position, below) => {
      let count = GRAPH_NOTHING
      if (Array.isArray(value)) {
        const elements: unknown[] = value
        for (const element of elements) {
          count = graphBeside(count, item(element, position, below))
        }
      }
      return count
    }
    return isPosition(written)
      ? this.rootItems(spot, written, before, leaf, this.lists.counted, uncounted)
      : leaf(written, before, uncounted)
  }

  private rootItems(
    spot: string,
    position: number,
    before: number,
    leaf: LeafItems,
    counted: Map<number, Counted>,
    uncounted: Uncounted[],
  ): Counted {
    const name = position < before ? this.records.get(position)?.name : undefined
    return isChunkOf(spot, name)
      ? this.countedAt(position, counted, uncounted, {
          position,
          spot,
          leaf,
          counted,
        })
      : GRAPH_NOTHING
  }

  private chunkItems(
    spot: string,
    value: unknown,
    position: number,
    leaf: LeafItems,
    counted: Map<number, Counted>,
    uncounted: Uncounted[],
  ): Counted {
    if (this.records.get(position)?.name === `${spot}/chunk`) {
      return leaf(value, position, uncounted)
    }
    let count = GRAPH_NOTHING
    if (Array.isArray(value)) {
      const children: unknown[] = value
      for (const child of children) {
        if (isPosition(child)) {
          count = graphBeside(count, this.rootItems(spot, child, position, leaf, counted, uncounted))
        }
      }
    }
    return count
  }

  private countedAt(
    position: number,
    counted: ReadonlyMap<number, Counted>,
    uncounted: Uncounted[],
    pending: Uncounted,
  ): Counted {
    const count = counted.get(position)
    if (count === undefined) {
      uncounted.push(pending)
      return GRAPH_NOTHING
    }
    return count
  }

  // A list's items, and the list as written: in place, or its root.
  private listed(
    spot: string,
    written: unknown,
    before: number,
    item: (written: unknown, before: number) => GraphDecoded,
  ): { items: GraphDecoded[]; written: unknown } {
    if (Array.isArray(written)) {
      const elements: unknown[] = written
      // Each element's text has a byte at least.
      if (elements.length > INLINE_BYTES) {
        refuse('O4', spot, `has ${elements.length} elements in place`)
      }
      const items = elements.map(element => item(element, before))
      const bytes = () => items.reduce((sum, { written }) => sum + Buffer.byteLength(this.readText(written)), 0)
      if (!inPlaceSized(elements.length, bytes)) {
        refuse('O4', spot, `has ${elements.length} elements of ${bytes()} bytes in place`)
      }
      const kept = items.every((each, at) => each.written === elements[at])
      return {
        items,
        written: kept ? written : writtenContainer(items.map(each => each.written)),
      }
    }
    const leaf = (value: unknown, position: number) => {
      if (!Array.isArray(value)) {
        return refuse('O4', spot, `has a chunk at ${position} that holds no list`)
      }
      const elements: unknown[] = value
      return elements.map(element => item(element, position))
    }
    const { items, ref } = this.chunked(spot, written, before, leaf, asList, this.lists)
    return { items, written: ref }
  }

  /** A column member, its symbols of `width` characters. */
  column(spot: string, written: unknown, before: number, width: number): string {
    let cache = this.columns.get(width)
    if (!cache) {
      cache = newCache()
      this.columns.set(width, cache)
    }
    const { counted } = cache
    this.charge(spot, uncounted =>
      isPosition(written)
        ? this.rootItems(spot, written, before, symbolCount(width), counted, uncounted)
        : symbolCount(width)(written, before, uncounted),
    )
    if (typeof written === 'string') {
      const count = written.length / width
      if (!inPlaceSized(count, () => count * symbolBytes(width))) {
        refuse('O4', spot, `has ${count} symbols in place`)
      }
      return written
    }
    const leaf = (value: unknown, position: number) =>
      typeof value === 'string' && value.length % width === 0
        ? symbolsOf(value, width).map(symbol => ({
            plain: symbol,
            written: symbol,
          }))
        : refuse('O4', spot, `has a chunk at ${position} that holds no symbols`)
    return this.chunked(spot, written, before, leaf, asSymbols, cache)
      .items.map(({ written }) => written)
      .join('')
  }

  // The items of a chunk tree, which must be the one §8 gives them.
  private chunked(
    spot: string,
    root: unknown,
    before: number,
    leaf: (value: unknown, position: number) => GraphDecoded[],
    pack: (chunk: unknown[]) => unknown,
    cache: ChunkCache,
  ): { items: GraphDecoded[]; ref: GraphRecordRef } {
    const { ref, items, bytes, height, right } = this.chunk(spot, root, before, leaf, pack, cache)
    if (
      !right ||
      inPlaceSized(items.length, () => bytes) ||
      (height > 0 && (!Array.isArray(ref.value) || ref.value.length < 2))
    ) {
      refuse('O4', spot, 'is not chunked as §8 says')
    }
    return { items, ref }
  }

  // Children first, without recursion: a tree's depth is the document's to
  // choose until its root is checked.
  private chunk(
    spot: string,
    root: unknown,
    before: number,
    leaf: (value: unknown, position: number) => GraphDecoded[],
    pack: (chunk: unknown[]) => unknown,
    { chunks }: ChunkCache,
  ): Chunk {
    const known = (position: unknown) =>
      isPosition(position) && isChunkOf(spot, this.records.get(position)?.name)
        ? chunks.get(position)
        : undefined
    const pending = [{ position: root, before }]
    for (let next = pending.at(-1); next; next = pending.at(-1)) {
      const { position } = next
      const record =
        isPosition(position) && position < next.before
          ? this.records.get(position)
          : undefined
      if (!isPosition(position) || !record) {
        return refuse('O4', spot, `names ${shown(position)}, no earlier chunk`)
      }
      if (known(position)) {
        pending.pop()
        continue
      }
      if (record.name === `${spot}/chunk`) {
        const items = leaf(record.value, position)
        const written = items.map(each => each.written)
        const texts: string[] = []
        let bytes = 0
        let inner = written.length > 0
        let ends = false
        for (const [at, each] of written.entries()) {
          const text = this.readText(each)
          const size = Buffer.byteLength(text)
          texts.push(text)
          bytes += size
          ends = leafEnds(leafCuts(each instanceof GraphRecordRef ? each : undefined, text, size), bytes)
          inner &&= !ends || at === written.length - 1
        }
        const packed = pack(written)
        chunks.set(position, {
          ref: newRecord(
            record.name,
            packed,
            Array.isArray(packed) ? listText(texts) : undefined,
          ),
          items,
          bytes,
          height: 0,
          full: inner && ends,
          right: inner,
        })
        pending.pop()
        continue
      }
      if (record.name !== `${spot}/chunks` || !Array.isArray(record.value)) {
        return refuse('O4', spot, `names ${position}, no chunk of its own`)
      }
      const below: unknown[] = record.value
      const children: Chunk[] = []
      for (const child of below) {
        const chunk =
          isPosition(child) && child < position ? known(child) : undefined
        if (chunk) {
          children.push(chunk)
        } else {
          pending.push({ position: child, before: position })
        }
      }
      if (children.length === below.length) {
        const [first] = children
        const height = (first?.height ?? 0) + 1
        const { inner, ends } = cutsOf(children.map(({ ref }) => ref.digest))
        const level =
          inner && children.every(child => child.height === height - 1)
        const leftFull = children.slice(0, -1).every(child => child.full)
        const last = children.at(-1)
        const right = level && leftFull && last?.right === true
        chunks.set(position, {
          ref: newRecord(
            record.name,
            writtenContainer(children.map(({ ref }) => ref)),
          ),
          items: children.flatMap(({ items }) => items),
          bytes: children.reduce((sum, { bytes }) => sum + bytes, 0),
          height,
          full: right && ends && last?.full === true,
          right,
        })
        pending.pop()
      }
    }
    return known(root) ?? refuse('O4', spot, `names ${shown(root)}, no earlier chunk`)
  }

  private decode(
    owner: string,
    written: unknown,
    type: GraphValueType,
    before: number,
  ): GraphDecoded {
    if (type.type !== 'list') {
      return { plain: written, written }
    }
    if (!Array.isArray(written) && !isPosition(written)) {
      return refuse('O3', owner, 'holds no list where its type has one')
    }
    const spot = graphChunkSpot(owner, ['value'])
    if (Array.isArray(written) && written.length <= INLINE_BYTES) {
      const elements: unknown[] = written
      // Elements hold no position: their texts are the list's, less brackets and commas.
      const bytes = () => Buffer.byteLength(this.texts.text(elements)) - elements.length - 1
      if (!inPlaceSized(elements.length, bytes)) {
        refuse('O4', spot, `has ${elements.length} elements of ${bytes()} bytes in place`)
      }
      return { plain: written, written }
    }
    const { items, written: list } = this.listed(spot, written, before, element => ({
      plain: element,
      written: element,
    }))
    return list === written
      ? { plain: written, written }
      : { plain: items.map(({ plain }) => plain), written: list }
  }

}
