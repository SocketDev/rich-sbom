import { canonicalJson, compareCodeUnits } from '../util/canonical-json.js'
import { MICRO_SBOM_SPEC, isObject, isPosition } from '../format/document.js'
import { TextChunks, addUnknownParts, graphUnknownRefusal, graphValueBytes, refuseGraphText } from '../graph/graph-builder.js'
import { graphLayout } from '../graph/graph-layout.js'
import { rebindGraphOverlays } from '../graph/graph-rebind.js'
import {
  GraphOverlayError,
  graphColumnWidth,
  readGraphOverlay,
} from './overlay-forms.js'
import {
  GraphOverlayOwners,
  placeGraphDeclarations,
  readGraphDeclarations,
} from './overlay-declarations.js'
import {
  checkGraphOverlayRegistry,
  graphOverlayNames,
  isGraphDeclaredValue,
  graphSharedTypes,
  graphSubjectValueType,
  isGraphSharedSpec,
  isGraphOverlayName,
} from './overlay-registry.js'
import { MICRO_SBOM_BUILT_INS } from '../format/micro-sbom-built-ins.js'
import {
  GraphRecordReader,
  graphChunkSpot,
  graphItemBudget,
} from './overlay-records.js'
import { GraphValueTexts } from './value-texts.js'
import {
  GraphItemReader,
  graphSharedSpace,
  graphSpaceSpots,
  graphSpotsBelow,
  graphWrittenApart,
  graphWrittenType,
} from './overlay-items.js'
import { MicroSBOMStore } from '../store/store.js'
import { engine } from '../engine/engine.js'
import { GraphTextError } from '../graph/graph-errors.js'
import { graphOverlayEngineError, nativeOverlayRegistries } from './document-overlays.js'
import { GRAPH_MAX_DEPTH, isPlainArray, isPlainObject } from '../util/i-json.js'
import {
  GraphSubjectIndex,
  GraphTreeMeter,
  forEachGraphSubject,
  storeSubjectGraph,
} from './subject-index.js'
import { shouldYieldEventLoop, yieldEventLoop } from '../util/yield.js'

import type { MicroSBOM } from '../format/document.js'
import type { NativeHeld, NativeNumbering, NativeStore } from '../query/graph-query-native.js'
import type { GraphRewriteOptions, GraphUnknownPart } from '../graph/graph-builder.js'
import type { GraphLayout } from '../graph/graph-layout.js'
import type { GraphRebound } from '../graph/graph-rebind.js'
import type { GraphRecordBlock, GraphSpec } from '../graph/graph-spec.js'
import type {
  GraphOverlayReading,
  GraphOverlayRule,
} from './overlay-forms.js'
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
import type { GraphUnscoped } from './overlay-records.js'
import type { GraphItemSpot } from './overlay-items.js'
import type { GraphValueType } from '../graph/graph-spec.js'
import type { GraphSubjectGraph } from './subject-index.js'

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

/** The subject graph of a document's JSON text. */
export async function microSBOMSubjectGraph(doc: Uint8Array | string): Promise<GraphSubjectGraph> {
  const { store, numbering } = await MicroSBOMStore.load(doc, (id: string) => id)
  return storeSubjectGraph(store, numbering)
}

export {
  GraphOverlayError,
  GraphOverlayError as MicroSBOMOverlayError,
  type GraphOverlayRule,
  type GraphOverlayRule as MicroSBOMOverlayRule,
} from './overlay-forms.js'

export type GraphOverlayChunks = GraphUnscoped

/** A document's overlay records, each named by its owner's key (`GraphOverlayOwners`). */
export type GraphOverlayDocument = {
  readonly declarations: ReadonlyMap<number, GraphDeclared>
  readonly scoped: Map<string, Record<string, unknown>[]>
  readonly chunks: GraphOverlayChunks
  // The declarations and undeclared records it skips (E3).
  readonly unknown: GraphUnknownPart[]
}

// A record's members by name, from their keys.
function namedMembers(
  block: GraphRecordBlock,
  record: { readonly [key: string]: unknown },
): Record<string, unknown> {
  const named: Record<string, unknown> = {}
  for (const [name, key] of block.keys) {
    if (key in record) {
      named[name] = record[key]
    }
  }
  return named
}

function declarationMembers(
  block: GraphRecordBlock,
  record: { readonly [key: string]: unknown },
): GraphDeclarationMembers {
  const keys = new Set(block.keys.values())
  return {
    known: namedMembers(block, record),
    unknown: Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key))),
  }
}

/**
 * Scoped records by name, and chunks by their index in their block, each
 * named by its owner's key: a built-in's by its name, a declared one's by its
 * declaration (O1). Leaves out records of names no built-in has and no
 * declaration declares (E3).
 */
export function graphOverlayRecords(
  layout: GraphLayout,
  owners: GraphOverlayOwners,
): GraphOverlayDocument {
  const { spec } = layout
  const scoped = new Map<string, Record<string, unknown>[]>()
  const chunks = new Map<number, { name: string; value: unknown }>()
  const declarationRecords = new Map<number, GraphDeclarationMembers>()
  for (const [at, record] of layout.declarations.entries()) {
    if (isObject(record)) {
      declarationRecords.set(at, declarationMembers(spec.declarations, record))
    }
  }
  const { read: declarations, skipped } = readGraphDeclarations(
    declarationRecords,
    spec.subjects,
    owners.builtIns,
  )
  const unknown: GraphUnknownPart[] = [...skipped].map(([at, { name }]) => ({ part: 'declaration', at, name }))
  const unknownMembers = (block: GraphRecordBlock, records: Iterable<unknown>) => {
    const keys = new Set(block.keys.values())
    const listed = new Set<string>()
    for (const record of records) {
      if (!isObject(record)) {
        continue
      }
      for (const key in record) {
        if (!keys.has(key) && !listed.has(key)) {
          listed.add(key)
          unknown.push({ part: 'member', block: block.name, key })
        }
      }
    }
  }
  unknownMembers(spec.declarations, Array.from(declarationRecords.values(), ({ unknown: members }) => members))
  unknownMembers(spec.chunks, layout.chunks)
  unknownMembers(spec.overlays, layout.overlays)
  const undeclared = new Set<string>()
  const namedSkipped = new Set<number>()
  const named = new Set<GraphDeclared>()
  const keyed = (where: string, name: string, declaration: unknown) => {
    if (declaration === undefined) {
      const slash = name.indexOf('/')
      const written = slash < 0 ? name : name.slice(0, slash)
      const owner = owners.builtInOf(written)
      if (!owner && !undeclared.has(written)) {
        undeclared.add(written)
        unknown.push({ part: 'overlay', name: written })
      }
      return owner && (owner.key === owner.name ? name : owner.key + name.slice(owner.name.length))
    }
    const position = isPosition(declaration) ? declaration : undefined
    const skip = position === undefined ? undefined : skipped.get(position)
    if (skip && position !== undefined) {
      if (name !== skip.name && !name.startsWith(`${skip.name}/`)) {
        throw new GraphOverlayError('O1', name, `has a record, ${where}, declared as ${skip.name}`)
      }
      namedSkipped.add(position)
      return undefined
    }
    const declared =
      position === undefined ? undefined : declarations.get(position)
    if (!declared || position === undefined) {
      throw new GraphOverlayError(
        'O1',
        name,
        `has a record, ${where}, whose declaration ${JSON.stringify(declaration)} is no declaration's index`,
      )
    }
    if (declared.subject === undefined && !declared.shared) {
      throw new GraphOverlayError(
        'O1',
        name,
        `has a record, ${where}, of a declared type with no records`,
      )
    }
    if (name !== declared.name && !name.startsWith(`${declared.name}/`)) {
      throw new GraphOverlayError(
        'O1',
        name,
        `has a record, ${where}, declared as ${declared.name}`,
      )
    }
    named.add(declared)
    const owner = owners.declaredOf(declared)
    owners.readAt(owner, position)
    return owner.key + name.slice(declared.name.length)
  }
  for (const [at, record] of layout.chunks.entries()) {
    if (!isObject(record)) {
      continue
    }
    const { name, declaration, value } = namedMembers(spec.chunks, record)
    const where = `${spec.chunks.name} ${at}`
    if (typeof name !== 'string') {
      throw new GraphOverlayError('O1', '', `${where} has no name`)
    }
    const key = keyed(where, name, declaration)
    if (key !== undefined) {
      chunks.set(at, { name: key, value })
    }
  }
  for (const [at, record] of layout.overlays.entries()) {
    if (!isObject(record)) {
      continue
    }
    const members = namedMembers(spec.overlays, record)
    const { name } = members
    const where = `${spec.overlays.name} ${at}`
    if (typeof name !== 'string') {
      throw new GraphOverlayError('O1', '', `${where} has no name`)
    }
    const key = keyed(where, name, members['declaration'])
    if (key === undefined) {
      continue
    }
    const records = scoped.get(key)
    if (records) {
      records.push(members)
    } else {
      scoped.set(key, [members])
    }
  }
  const skippedPending = [...namedSkipped]
  for (let next = skippedPending.pop(); next !== undefined; next = skippedPending.pop()) {
    for (const position of skipped.get(next)?.uses ?? []) {
      const use = declarations.get(position)
      if (skipped.has(position) && !namedSkipped.has(position)) {
        namedSkipped.add(position)
        skippedPending.push(position)
      } else if (use) {
        named.add(use)
      }
    }
  }
  const pending = [...named]
  for (let next = pending.pop(); next; next = pending.pop()) {
    for (const use of next.uses) {
      if (!named.has(use)) {
        named.add(use)
        pending.push(use)
      }
    }
  }
  const namedDigests = new Set([...named].map(({ digest }) => digest))
  for (const [at, declared] of declarations) {
    if (!namedDigests.has(declared.digest)) {
      throw new GraphOverlayError(
        'O1',
        declared.name,
        `has a declaration, ${at}, that no record or declaration names`,
      )
    }
  }
  for (const [at, { name }] of skipped) {
    if (!namedSkipped.has(at)) {
      throw new GraphOverlayError('O1', name, `has a declaration, ${at}, that no record or declaration names`)
    }
  }
  return { declarations, scoped, chunks, unknown }
}

export type GraphRegisteredOverlay = {
  readonly name: string
  readonly records: readonly Record<string, unknown>[]
  readonly spec: GraphOverlaySpec<unknown>
}

export function graphOverlaysAmong(
  owners: GraphOverlayOwners,
  scoped: ReadonlyMap<string, readonly Record<string, unknown>[]>,
): GraphRegisteredOverlay[] {
  const found: GraphRegisteredOverlay[] = []
  for (const [name, records] of scoped) {
    const spec = owners.spec(name)
    if (spec && !isGraphSharedSpec(spec)) {
      found.push({ name, records, spec })
    }
  }
  return found
}

const ownerSpots = new WeakMap<GraphOverlayOwners, Map<string, ReadonlyMap<string, GraphItemSpot> | undefined>>()

/** The spots of an overlay's or shared type's item spaces (§8 Items). */
export function graphItemSpots(
  owners: GraphOverlayOwners,
  owner: string,
): ReadonlyMap<string, GraphItemSpot> | undefined {
  let spots = ownerSpots.get(owners)
  if (!spots) {
    spots = new Map()
    ownerSpots.set(owners, spots)
  }
  if (spots.has(owner)) {
    return spots.get(owner)
  }
  const spec = owners.spec(owner)
  const found =
    spec &&
    (isGraphSharedSpec(spec)
      ? graphSpaceSpots(graphSharedSpace(owner, spec.value))
      : graphSpotsBelow(owner, graphSubjectValueType(spec)))
  spots.set(owner, found)
  return found
}

/** Reads the records of a document's item spaces in their forms (§8 Items). */
export async function graphItemReader(
  owners: GraphOverlayOwners,
  scoped: ReadonlyMap<string, readonly Record<string, unknown>[]>,
  reader: GraphRecordReader,
): Promise<GraphItemReader> {
  const items = new GraphItemReader((owner, counted) => reader.chargeItems(owner, counted))
  await items.prepare(
    scoped,
    owner => graphItemSpots(owners, owner),
    name => {
      const spec = owners.spec(name)
      return spec !== undefined && !isGraphSharedSpec(spec)
    },
    (name, type, record) => readMembers(reader, name, type, record),
  )
  return items
}

/** A scoped record as read: its lists out of their chunks, its values as read. */
function graphReadRecord(
  reader: GraphRecordReader,
  items: GraphItemReader,
  { name, spec }: Omit<GraphRegisteredOverlay, 'records'>,
  record: Record<string, unknown>,
): Record<string, unknown> {
  const type = graphSubjectValueType(spec)
  const read = readMembers(reader, name, graphWrittenType(type), record)
  if (!graphWrittenApart(type)) {
    return read
  }
  for (const member of ['values', 'entries']) {
    const written = read[member]
    if (Array.isArray(written)) {
      const values: unknown[] = written
      read[member] = values.map(value => {
        const each = items.read(name, type, value)
        reader.chargeItems(name, each)
        return each.value
      })
    }
  }
  return read
}

// A record with its lists out of their chunks, its values as written, each of `type`.
function readMembers(
  reader: GraphRecordReader,
  name: string,
  type: GraphValueType,
  record: Record<string, unknown>,
): Record<string, unknown> {
  // Chunks precede every scoped record (W11).
  const before = Number.POSITIVE_INFINITY
  const read: Record<string, unknown> = { ...record }
  for (const member of ['at', 'lengths', 'values', 'entries']) {
    const written = record[member]
    if (Array.isArray(written) || isPosition(written)) {
      const spot = graphChunkSpot(name, [member])
      read[member] = (
        member === 'values' || member === 'entries'
          ? reader.values(spot, written, before, name, type)
          : reader.list(spot, written, before)
      ).map(({ plain }) => plain)
    }
  }
  const { column, values } = read
  if (
    (typeof column === 'string' || isPosition(column)) &&
    Array.isArray(values)
  ) {
    read['column'] = reader.column(
      graphChunkSpot(name, ['column']),
      column,
      before,
      graphColumnWidth(values.length, 'at' in record),
    )
  }
  return read
}

/** Checks a subject's value as read (O3). */
export function graphOverlayValueCheck(
  { name, spec }: Omit<GraphRegisteredOverlay, 'records'>,
  textOf: (value: unknown) => string = canonicalJson,
): (raw: unknown) => unknown[] | GraphOverlayError {
  const { repeatable } = spec
  const refused = (rule: GraphOverlayRule, detail: string) =>
    new GraphOverlayError(rule, name, detail)
  // Subjects sharing a value read as one object, checked once.
  const checked = new WeakMap<object, unknown[] | GraphOverlayError>()
  return raw => {
    if (typeof raw !== 'object' || raw === null) {
      return check(raw)
    }
    let result = checked.get(raw)
    if (!result) {
      result = check(raw)
      checked.set(raw, result)
    }
    return result
  }

  function check(raw: unknown): unknown[] | GraphOverlayError {
    let elements: unknown[]
    if (!repeatable) {
      elements = [raw]
    } else if (Array.isArray(raw) && raw.length > 0) {
      const listed: unknown[] = raw
      elements = listed
    } else {
      return refused('O3', 'holds no list of values')
    }
    if (!elements.every(element => isGraphDeclaredValue(spec, element))) {
      return refused('O3', 'holds a value its spec refuses')
    }
    if (repeatable) {
      let last: string | undefined
      for (const element of elements) {
        const text = textOf(element)
        if (last !== undefined && compareCodeUnits(last, text) >= 0) {
          return refused('O3', 'holds values out of order or repeated')
        }
        last = text
      }
    }
    return elements
  }
}

// Walks give paths in order, so each prefix key is kept until its positions
// change.
class PrefixKeys {
  private readonly parts: number[] = []
  private readonly keys: string[] = ['']

  of(path: readonly number[], depth: number): readonly string[] {
    let kept = 0
    while (
      kept < depth &&
      kept < this.parts.length &&
      this.parts[kept] === path[kept]
    ) {
      kept++
    }
    this.parts.length = kept
    this.keys.length = kept + 1
    for (let length = kept + 1; length <= depth; length++) {
      const position = path[length - 1] ?? -1
      this.parts.push(position)
      const above = this.keys[length - 1]
      this.keys.push(length > 1 ? `${above},${position}` : `${position}`)
    }
    return this.keys
  }
}

// `scope` by positions; `written` as the record gives it.
type ReadScope = {
  scope: number[]
  written: string
  subjects: number
  reading: GraphOverlayReading
}

type Scope = ReadScope & { count: number; reached: boolean }

type OverlayValues = { path: number[]; value: unknown }[]

type Walked = {
  scopes: Map<string, Scope>
  deepest: number
  found: OverlayValues
}

// One walk per subject kind serves every overlay; one whose records do not
// fit the walk gives its error in place of values.
export function microSBOMOverlayValues(
  graph: GraphSubjectGraph,
  overlays: readonly GraphRegisteredOverlay[],
  reader: GraphRecordReader,
  items: GraphItemReader,
): Promise<(OverlayValues | GraphOverlayError)[]> {
  return graphOverlayValues(SPEC, graph, overlays, reader, items)
}

export async function graphOverlayValues(
  graphSpec: GraphSpec,
  graph: GraphSubjectGraph,
  overlays: readonly GraphRegisteredOverlay[],
  reader: GraphRecordReader,
  items: GraphItemReader,
): Promise<(OverlayValues | GraphOverlayError)[]> {
  const walks: (Walked | GraphOverlayError)[] = []
  const bySubject = new Map<string, Walked[]>()
  for (const overlay of overlays) {
    const { name, records, spec } = overlay
    const read = await scopesOf(
      name,
      subjectKinds(graphSpec, spec.subject).length,
      records,
      record => graphReadRecord(reader, items, overlay, record),
      spec.repeatable ? reader.texts.listText : reader.texts.text,
      graphScopePositions(graphSpec, graph, spec.subject),
    )
    if (read instanceof GraphOverlayError) {
      walks.push(read)
      continue
    }
    const scopes = new Map<string, Scope>()
    for (const [key, scope] of read) {
      scopes.set(key, { ...scope, count: 0, reached: false })
    }
    let deepest = 0
    for (const key of scopes.keys()) {
      deepest = Math.max(deepest, key === '' ? 0 : key.split(',').length)
    }
    const walk = { scopes, deepest, found: [] }
    walks.push(walk)
    const ofSubject = bySubject.get(spec.subject)
    if (ofSubject) {
      ofSubject.push(walk)
    } else {
      bySubject.set(spec.subject, [walk])
    }
  }
  for (const [subject, ofSubject] of bySubject) {
    const keys = new PrefixKeys()
    const deepest = Math.max(...ofSubject.map(walk => walk.deepest))
    await forEachGraphSubject(graphSpec, graph, subject, path => {
      const prefixes = keys.of(path, Math.min(deepest, path.length))
      for (const walk of ofSubject) {
        const depth = Math.min(walk.deepest, path.length)
        for (let length = 0; length <= depth; length++) {
          const scope = walk.scopes.get(prefixes[length] ?? '')
          if (scope) {
            scope.reached = true
            const { listed, indexAt } = scope.reading
            const k = indexAt(scope.count++)
            if (k >= 0) {
              walk.found.push({ path: [...path], value: listed[k] })
            }
            break
          }
        }
      }
    })
  }
  return walks.map((walk, at) => {
    if (walk instanceof GraphOverlayError) {
      return walk
    }
    const name = overlays[at]?.name ?? ''
    for (const { written, reached, count, subjects } of walk.scopes.values()) {
      const refused = scopeCountError(name, written, reached ? count : 0, subjects)
      if (refused) {
        return refused
      }
    }
    return walk.found
  })
}

function scopeCountError(
  name: string,
  key: string,
  count: number | undefined,
  subjects: number,
): GraphOverlayError | undefined {
  if (!count) {
    return new GraphOverlayError(
      'O1',
      name,
      `has scope [${key}], over no subject of its kind`,
    )
  }
  if (count !== subjects) {
    return new GraphOverlayError(
      'O2',
      name,
      `has ${subjects} subjects where scope [${key}] has ${count}`,
    )
  }
  return undefined
}

/**
 * A subject kind's scopes as positions: each step an index in the block of
 * its level's kind (§8), none where a step is past its block.
 */
export function graphScopePositions(
  spec: GraphSpec,
  graph: Pick<GraphSubjectGraph, 'block'>,
  subject: string,
): (scope: readonly number[]) => number[] | undefined {
  const levels = spec.subjects.get(subject)?.levels ?? []
  return scope => {
    const positions: number[] = []
    for (const [depth, index] of scope.entries()) {
      const level = levels[depth]
      const position = level && graph.block(level.kind)[index]
      if (position === undefined) {
        return undefined
      }
      positions.push(position)
    }
    return positions
  }
}

async function scopesOf(
  name: string,
  depth: number,
  records: readonly Record<string, unknown>[],
  read: (record: Record<string, unknown>) => Record<string, unknown>,
  textOf: (value: unknown) => string,
  positionsOf: (scope: readonly number[]) => number[] | undefined,
): Promise<Map<string, ReadScope> | GraphOverlayError> {
  const scopes = new Map<string, ReadScope>()
  const writtenKeys = new Set<string>()
  for (const record of records) {
    const { scope, subjects } = record
    if (
      !Array.isArray(scope) ||
      scope.length > depth ||
      !scope.every(isPosition)
    ) {
      return new GraphOverlayError('O1', name, 'has no scope')
    }
    const indices: number[] = scope
    const written = indices.join(',')
    if (writtenKeys.has(written)) {
      return new GraphOverlayError(
        'O1',
        name,
        `has two records of scope [${written}]`,
      )
    }
    writtenKeys.add(written)
    const positions = positionsOf(indices)
    if (!positions) {
      return new GraphOverlayError(
        'O1',
        name,
        `has scope [${written}], over no subject of its kind`,
      )
    }
    const key = positions.join(',')
    if (!isPosition(subjects)) {
      return new GraphOverlayError('O2', name, 'has no subject count')
    }
    try {
      const reading = await readGraphOverlay(name, read(record), subjects, textOf)
      scopes.set(key, { scope: positions, written, subjects, reading })
    } catch (error) {
      if (error instanceof GraphOverlayError) {
        return error
      }
      throw error
    }
  }
  for (const { scope, written } of scopes.values()) {
    for (let length = 0; length < scope.length; length++) {
      if (scopes.has(scope.slice(0, length).join(','))) {
        return new GraphOverlayError(
          'O1',
          name,
          `has records of scope [${written}] and of a scope over it`,
        )
      }
    }
  }
  return scopes
}

type Entries = Iterable<readonly [string, unknown]>

type EntryList = readonly (readonly [string, unknown])[]

type LoadedRecord = {
  readonly scope: readonly number[]
  readonly reading: GraphOverlayReading
  // The builder writes one record per parent scope, so most lookups need
  // only this index.
  children?: ReadonlyMap<number, number>
  // A subject's values, by `reading`'s index, and their entries once one of
  // their texts is asked for.
  readonly values: readonly (readonly unknown[] | undefined)[]
  readonly entries: (EntryList | undefined)[]
}

// A loaded overlay in its records' forms. A subject the host adds to moves to
// the held values; `pulled` counts those.
type Loaded = {
  readonly kind: string
  readonly records: readonly LoadedRecord[]
  readonly scopes: ScopeTrie
  readonly valued: number
  pulled: number
  // The record last read, which lookups in walk order read again.
  last?: LoadedRecord
  // A subject path's positions, for each lookup, which never yields, to
  // write over.
  readonly positions: number[]
  readonly textOf: (value: unknown) => string
}

type LoadedSlot = {
  readonly overlay: Loaded
  readonly record: LoadedRecord
  readonly k: number
  readonly values: readonly unknown[]
}

function loadedSlot(
  overlay: Loaded,
  record: LoadedRecord,
  k: number,
): LoadedSlot | undefined {
  const values = record.values[k]
  return values && { overlay, record, k, values }
}

function loadedEntries({ overlay, record, k, values }: LoadedSlot): EntryList {
  let entries = record.entries[k]
  if (entries === undefined) {
    entries = values.map(value => [overlay.textOf(value), value] as const)
    record.entries[k] = entries
  }
  return entries
}

type ScopeTrie = {
  record?: LoadedRecord
  readonly below: Map<number, ScopeTrie>
}

// The node of the record whose scope `positions` starts with, else the node
// `positions` ends at.
function scopeAt(
  trie: ScopeTrie,
  positions: readonly number[],
): ScopeTrie | undefined {
  let node: ScopeTrie | undefined = trie
  for (const position of positions) {
    if (!node || node.record) {
      break
    }
    node = node.below.get(position)
  }
  return node
}

function startsWith(path: readonly number[], prefix: readonly number[]) {
  for (let level = 0; level < prefix.length; level++) {
    if (path[level] !== prefix[level]) {
      return false
    }
  }
  return true
}

type LoadedDocument = {
  readonly index: GraphSubjectIndex
  readonly numbering: GraphOverlayNumbering
  readonly overlays: Map<string, Loaded>
}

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
   * built, past which reading throws a `GraphBudgetError`; by default
   * `graphItemBudget` of the document. A host limit, not a rule of the spec.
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

export class GraphOverlays<S extends GraphOverlayStore, Values> {
  /**
   * The registry's overlays, by their names, and every other overlay read or
   * copied in, built in or declared, by keys of their own (§8).
   */
  readonly owners: GraphOverlayOwners
  private readonly native: NativeHeld
  // Each key's overlay in `native`, once it is asked for.
  private readonly nativeOverlays = new Map<string, number>()
  private loaded: LoadedDocument | undefined
  // Bumped by every value added.
  private generation = 0
  // One string per text of a value holding shared values, so subjects sharing
  // one compare by identity rather than by every character.
  private readonly sharedTexts = new Map<string, string>()
  private readonly texts = new GraphValueTexts()
  private readonly sharing = new WeakMap<GraphOverlaySpec<unknown>, boolean>()
  private readonly readAround: GraphUnknownPart[] = []
  // A path for the engine, by its length, written over by each call.
  private readonly paths: Int32Array[] = []
  private readonly pulledValues = new Map<string, number>()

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
   * Reads a document's overlays for the nodes `store` loaded from it: the
   * registry's by their names, every other declared one by its declaration.
   * Skips undeclared records of names no built-in has, and throws for the
   * first record the overlay checks refuse. Keeps each record in its form, so its cost follows
   * the document and its distinct trees, not its subjects.
   */
  static async read<S extends GraphOverlayStore, Values>(
    store: S,
    doc: unknown,
    registry: GraphOverlayRegistry<Values>,
    builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
    options: GraphOverlayLoadOptions = {},
  ): Promise<GraphOverlays<S, Values>> {
    await refuseGraphText(doc)
    const overlays = new GraphOverlays(store, registry, builtIns)
    await overlays.readDocument(doc, options)
    return overlays
  }

  protected async readDocument(
    doc: unknown,
    { treeBudget, meter, itemBudget }: GraphOverlayLoadOptions,
  ): Promise<void> {
    const numbering = await this.store.documentNumbering()
    const { owners, store } = this
    const layout = graphLayout(store.spec, doc)
    if ('rule' in layout) {
      return store.refuse(layout.rule, `${layout.rule}: ${layout.detail}`)
    }
    const { scoped, chunks, unknown } = graphOverlayRecords(layout, owners)
    this.readAround.push(...unknown)
    const graph = storeSubjectGraph(store, numbering)
    const index = new GraphSubjectIndex(
      graph,
      meter ?? new GraphTreeMeter(treeBudget),
      store.spec,
    )
    const loaded = new Map<string, Loaded>()
    const reader = new GraphRecordReader(
      chunks,
      itemBudget ?? graphItemBudget(doc),
      this.texts,
    )
    let items: GraphItemReader | undefined
    try {
      items = await graphItemReader(owners, scoped, reader)
      for (const overlay of graphOverlaysAmong(owners, scoped)) {
        loaded.set(
          overlay.name,
          await this.loadOverlay(overlay, reader, items, index, graph),
        )
      }
      items.finish()
    } catch (error) {
      throw error instanceof GraphOverlayError ? owners.writtenError(error) : error
    }
    this.loaded = { index, numbering, overlays: loaded }
  }

  private async loadOverlay(
    overlay: GraphRegisteredOverlay,
    reader: GraphRecordReader,
    items: GraphItemReader,
    index: GraphSubjectIndex,
    graph: GraphSubjectGraph,
  ): Promise<Loaded> {
    const { name, spec, records } = overlay
    const kind = spec.subject
    const scopes = await scopesOf(
      name,
      subjectKinds(this.store.spec, kind).length,
      records,
      record => graphReadRecord(reader, items, overlay, record),
      spec.repeatable ? this.texts.listText : this.texts.text,
      graphScopePositions(this.store.spec, graph, kind),
    )
    if (scopes instanceof GraphOverlayError) {
      throw scopes
    }
    for (const { scope, written, subjects } of scopes.values()) {
      const refused = scopeCountError(
        name,
        written,
        await index.count(kind, scope),
        subjects,
      )
      if (refused) {
        throw refused
      }
    }
    const ranked = [...scopes.values()].map(read => ({
      read,
      ranks: index.ranks(kind, read.scope),
    }))
    ranked.sort(({ ranks: x }, { ranks: y }) => {
      for (let at = 0; at < x.length && at < y.length; at++) {
        const order = (x[at] ?? 0) - (y[at] ?? 0)
        if (order) {
          return order
        }
      }
      return 0
    })
    const check = graphOverlayValueCheck(overlay, this.texts.text)
    const loaded: LoadedRecord[] = []
    const scopeTrie: ScopeTrie = { below: new Map() }
    let valued = 0
    for (const { read } of ranked) {
      const { scope, reading } = read
      const values: (readonly unknown[] | undefined)[] = Array(
        reading.listed.length,
      ).fill(undefined)
      for (const k of reading.used) {
        if (shouldYieldEventLoop()) {
          await yieldEventLoop()
        }
        const checked = check(reading.listed[k])
        if (checked instanceof GraphOverlayError) {
          throw checked
        }
        values[k] = checked
      }
      const record = { scope, reading, values, entries: [] }
      loaded.push(record)
      let node = scopeTrie
      for (const position of scope) {
        let below = node.below.get(position)
        if (!below) {
          below = { below: new Map() }
          node.below.set(position, below)
        }
        node = below
      }
      node.record = record
      valued += reading.valued
    }
    return {
      kind,
      records: loaded,
      scopes: scopeTrie,
      valued,
      pulled: 0,
      positions: Array(subjectKinds(this.store.spec, kind).length).fill(0),
      textOf: this.loadedTextOf(this.holdsShared(spec)),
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
    const held = this.heldValues(key, path)
    if (held) {
      return held
    }
    const slot = this.loadedAt(key, path)
    return this.answerOf(key, spec, slot?.values[0], () => slot && loadedEntries(slot))
  }

  /** Like `state`, for the overlay `key`. */
  stateOf(key: string, path: readonly number[], value: unknown): void {
    this.add(key, path, value)
  }

  size(name: string): number {
    const overlay = this.loaded?.overlays.get(name)
    const held = this.knownOverlay(name)
    return (held === undefined ? 0 : this.native.size(held)) + (overlay ? overlay.valued - overlay.pulled : 0)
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
    const held = this.heldValues(name, path)
    if (held) {
      return this.one(name, held[0])
    }
    return this.one(name, this.loadedAt(name, path)?.values[0])
  }

  all<Name extends GraphOverlayName<Values>>(
    name: Name,
    path: readonly number[],
  ): Values[Name][] {
    const held = this.heldValues(name, path)
    if (held) {
      return this.isRepeatable(name) ? this.declared(name, held) : []
    }
    const slot = this.loadedAt(name, path)
    return this.every(name, slot && loadedEntries(slot))
  }

  private isRepeatable(name: GraphOverlayName<Values>): boolean {
    const spec = this.registry[name]
    return !isGraphSharedSpec(spec) && spec.repeatable
  }

  private heldValues(key: string, path: readonly number[]): unknown[] | undefined {
    const overlay = this.knownOverlay(key)
    const nodes = overlay === undefined ? undefined : this.pathNodes(path)
    return (overlay !== undefined && nodes && this.native.values(overlay, nodes)) || undefined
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

  private holds(overlay: number, path: readonly number[]): boolean {
    const nodes = this.pathNodes(path)
    return nodes !== undefined && this.native.holds(overlay, nodes)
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

  private loadedAt(
    name: string,
    path: readonly number[],
  ): LoadedSlot | undefined {
    const loaded = this.loaded
    const overlay = loaded?.overlays.get(name)
    if (
      !loaded ||
      !overlay ||
      path.length !== subjectKinds(this.store.spec, overlay.kind).length
    ) {
      return undefined
    }
    const { positions } = overlay
    if (!loaded.numbering.positionsOf(path, positions)) {
      return undefined
    }
    let record = overlay.last
    if (!record || !startsWith(positions, record.scope)) {
      record = scopeAt(overlay.scopes, positions)?.record
      if (!record) {
        return undefined
      }
      overlay.last = record
    }
    let offset: number
    if (record.scope.length + 1 === positions.length) {
      record.children ??= loaded.index.childIndex(overlay.kind, record.scope)
      offset = record.children.get(positions[record.scope.length] ?? -1) ?? -1
    } else {
      offset = loaded.index.offset(overlay.kind, record.scope, positions)
    }
    const k = offset < 0 ? -1 : record.reading.indexAt(offset)
    return loadedSlot(overlay, record, k)
  }

  private one<Name extends GraphOverlayName<Values>>(
    name: Name,
    value: unknown,
  ): Values[Name] | undefined {
    const spec = this.registry[name]
    return isGraphSharedSpec(spec) ? undefined : this.oneOf(name, spec, value)
  }

  private every<Name extends GraphOverlayName<Values>>(
    name: Name,
    entries: Entries | undefined,
  ): Values[Name][] {
    const spec = this.registry[name]
    return isGraphSharedSpec(spec) ? [] : this.everyOf(name, spec, entries)
  }

  private answer<Name extends GraphOverlayName<Values>>(
    name: Name,
    first: unknown,
    entries: () => Entries | undefined,
  ): Values[Name][] {
    const spec = this.registry[name]
    return isGraphSharedSpec(spec) ? [] : this.answerOf(name, spec, first, entries)
  }

  private oneOf<Value>(key: string, spec: GraphOverlaySpec<Value>, value: unknown): Value | undefined {
    if (spec.repeatable || value === undefined) {
      return undefined
    }
    return this.checked(key, spec, value)
  }

  private checked<Value>(key: string, spec: GraphOverlaySpec<Value>, value: unknown): Value {
    if (!isGraphDeclaredValue(spec, value)) {
      throw new Error(`Overlay ${this.owners.written(key)} holds a value its spec refuses`)
    }
    return value
  }

  private everyOf<Value>(key: string, spec: GraphOverlaySpec<Value>, entries: Entries | undefined): Value[] {
    if (!entries || !spec.repeatable) {
      return []
    }
    return [...entries]
      .sort(([x], [y]) => compareCodeUnits(x, y))
      .map(([, value]) => this.checked(key, spec, value))
  }

  // `entries` only where the answer's order needs their texts.
  private answerOf<Value>(
    key: string,
    spec: GraphOverlaySpec<Value>,
    first: unknown,
    entries: () => Entries | undefined,
  ): Value[] {
    if (spec.repeatable) {
      return this.everyOf(key, spec, entries())
    }
    const one = this.oneOf(key, spec, first)
    return one === undefined ? [] : [one]
  }

  private loadedAnswer<Name extends GraphOverlayName<Values>>(
    name: Name,
    slot: LoadedSlot,
  ): Values[Name][] {
    return this.answer(name, slot.values[0], () => loadedEntries(slot))
  }

  async under<Name extends GraphOverlayName<Values>>(
    name: Name,
    prefix: readonly number[],
  ): Promise<Map<number, Values[Name][]>> {
    const found = new Map<number, Values[Name][]>()
    await this.underLoaded(name, prefix, found)
    const overlay = this.knownOverlay(name)
    const nodes = overlay === undefined ? undefined : this.pathNodes(prefix)
    if (overlay === undefined || !nodes) {
      return found
    }
    const held = this.native.under(overlay, nodes)
    for (const [at, node] of held.nodes.entries()) {
      found.set(node, this.declared(name, held.values[at] ?? []))
    }
    return found
  }

  private async underLoaded<Name extends GraphOverlayName<Values>>(
    name: Name,
    prefix: readonly number[],
    found: Map<number, Values[Name][]>,
  ): Promise<void> {
    const loaded = this.loaded
    const overlay = loaded?.overlays.get(name)
    if (
      !loaded ||
      !overlay ||
      prefix.length + 1 !== subjectKinds(this.store.spec, overlay.kind).length
    ) {
      return
    }
    const { index, numbering } = loaded
    const positions: number[] = []
    if (!numbering.positionsOf(prefix, positions)) {
      return
    }
    const node = scopeAt(overlay.scopes, positions)
    const covering = node?.record
    if (!covering) {
      for (const [last, { record }] of node?.below ?? []) {
        const slot =
          record && loadedSlot(overlay, record, record.reading.indexAt(0))
        if (slot) {
          found.set(numbering.node(last), this.loadedAnswer(name, slot))
        }
      }
      return
    }
    const base = index.offset(overlay.kind, covering.scope, positions)
    if (base < 0) {
      return
    }
    for (const [at, child] of index
      .children(overlay.kind, positions)
      .entries()) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      const slot = loadedSlot(
        overlay,
        covering,
        covering.reading.indexAt(base + at),
      )
      if (slot) {
        found.set(numbering.node(child), this.loadedAnswer(name, slot))
      }
    }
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
    if (
      !isGraphOverlayName(this.registry, name) ||
      this.subjectOf(name) === undefined
    ) {
      return
    }
    const numbering = await this.store.documentNumbering()
    const overlay = this.knownOverlay(name)
    const positions: number[] = []
    for (const [path, slot] of this.loadedSubjects(name)) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      positions.length = path.length
      if (slot && !(overlay !== undefined && this.holds(overlay, path)) && numbering.positionsOf(path, positions)) {
        for (const [text] of loadedEntries(slot)) {
          visit(positions, text)
        }
      }
    }
    if (overlay === undefined) {
      return
    }
    const held = this.native.texts(overlay, numbering.native)
    const width = subjectKinds(this.store.spec, this.overlaySpec(name).subject).length
    positions.length = width
    for (const [at, text] of held.texts.entries()) {
      for (let level = 0; level < width; level++) {
        positions[level] = held.positions[at * width + level] ?? -1
      }
      visit(positions, text)
    }
  }

  /** Loaded subjects in walk order, then those only the host added. */
  *subjects(name: string): Generator<number[]> {
    const overlay = this.knownOverlay(name)
    for (const [path] of this.loadedSubjects(name)) {
      yield path
    }
    if (overlay === undefined) {
      return
    }
    const paths = this.native.paths(overlay)
    const width = subjectKinds(this.store.spec, this.overlaySpec(name).subject).length
    for (let at = 0; at < paths.length; at += width) {
      const path = Array.from(paths.subarray(at, at + width))
      if (!this.loadedAt(name, path)) {
        yield path
      }
    }
  }

  // Each loaded subject's path of nodes, in walk order, and its slot.
  private *loadedSubjects(name: string): Generator<[number[], LoadedSlot | undefined]> {
    const loaded = this.loaded
    const overlay = loaded?.overlays.get(name)
    if (!loaded || !overlay) {
      return
    }
    for (const record of overlay.records) {
      const { scope, reading } = record
      for (const position of reading.positions()) {
        const path = loaded.index.pathAt(overlay.kind, scope, position)
        for (const [at, of] of path.entries()) {
          path[at] = loaded.numbering.node(of)
        }
        yield [path, loadedSlot(overlay, record, reading.indexAt(position))]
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
    const rule = this.store.spec.rules.unknown
    const refused = graphUnknownRefusal(rule, this.readAround)
    if (!dropUnknown && refused !== undefined) {
      this.store.refuse(rule, refused)
    }
    return [...this.readAround]
  }

  /** Refuses to write what would drop what it holds that its spec and registry do not know (E8). */
  refuseUnknown(): void {
    const rule = this.store.spec.rules.unknown
    for (const parts of [this.store.unknown, this.readAround]) {
      const refused = graphUnknownRefusal(rule, parts)
      if (refused !== undefined) {
        this.store.refuse(rule, refused)
      }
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
      const into = target.owners.adopt(this.ownerOf(name))
      const overlay = this.knownOverlay(name)
      const values = new Map<string, number>()
      for (const [path, slot] of this.loadedSubjects(name)) {
        if (slot && !(overlay !== undefined && this.holds(overlay, path))) {
          const mapped = path.map(nodeOf)
          for (const [text] of loadedEntries(slot)) {
            target.addValue(into.key, mapped, target.valueOf(values, text))
          }
        }
      }
      if (overlay !== undefined) {
        const to = target.overlayOf(into.key)
        target.nativeCall(() => target.native.copy(this.native, overlay, to, nodes))
        target.generation++
      }
    }
  }

  /** The store's micrograph text, in pieces of `size` UTF-16 code units, none ending inside a surrogate pair. */
  async *chunks(size = 1 << 16): AsyncGenerator<string> {
    const pieces = new TextChunks(size)
    this.refuseUnknown()
    const text = await this.store.serially(() => {
      this.holdLoaded()
      return this.nativeCall(() => this.native.write())
    }).catch((error: unknown) => {
      throw graphOverlayEngineError(error)
    })
    // Each read from the engine is a round trip, so small pieces are cut from large reads.
    const units = Math.min(Math.max(size, 1 << 16), 0xffffffff)
    for (;;) {
      const read = await text.next(units).catch((error: unknown) => {
        throw graphOverlayEngineError(error)
      })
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

  // The values of a loaded document's written overlays, held in the engine to write.
  private holdLoaded(): void {
    for (const [name, loaded] of this.loaded?.overlays ?? []) {
      if (!this.isWritten(name) || loaded.pulled === loaded.valued) {
        continue
      }
      const overlay = this.overlayOf(name)
      for (const [path, slot] of this.loadedSubjects(name)) {
        if (slot && !this.holds(overlay, path)) {
          this.pull(overlay, path, loaded, slot)
        }
      }
    }
  }

  private pull(overlay: number, path: readonly number[], loaded: Loaded, slot: LoadedSlot): void {
    const nodes = this.pathNodes(path)
    if (!nodes) {
      throw new Error(`A loaded subject names no node: ${path.join(',')}`)
    }
    for (const [text] of loadedEntries(slot)) {
      const value = this.valueOf(this.pulledValues, text)
      this.nativeCall(() => this.native.setValue(overlay, nodes, value))
    }
    loaded.pulled++
  }

  private valueOf(values: Map<string, number>, text: string): number {
    let value = values.get(text)
    if (value === undefined) {
      value = this.nativeCall(() => this.native.value(text))
      values.set(text, value)
    }
    return value
  }

  private holdsShared(spec: GraphOverlaySpec<unknown>): boolean {
    let shares = this.sharing.get(spec)
    if (shares === undefined) {
      shares = graphSharedTypes(spec.value).size > 0
      this.sharing.set(spec, shares)
    }
    return shares
  }

  // Built apart from load, whose reader it would otherwise keep.
  private loadedTextOf(shares: boolean): (value: unknown) => string {
    const { texts } = this
    if (!shares) {
      return texts.text
    }
    return value => {
      if (typeof value !== 'object' || value === null) {
        return texts.text(value)
      }
      const read = texts.text(value)
      const text = this.sharedTexts.get(read) ?? read
      this.sharedTexts.set(text, text)
      texts.keep(value, text)
      return text
    }
  }

  /** Runs `write`, keeping the values it states only if it does not throw. */
  atomically(write: () => undefined): void {
    const pulled = new Map<Loaded, number>()
    for (const overlay of this.loaded?.overlays.values() ?? []) {
      pulled.set(overlay, overlay.pulled)
    }
    this.nativeCall(() => this.native.begin())
    try {
      write()
      this.nativeCall(() => this.native.commit())
    } catch (error) {
      this.nativeCall(() => this.native.rollBack())
      for (const [overlay, count] of pulled) {
        overlay.pulled = count
      }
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

  private addValue(name: string, path: readonly number[], value: number): void {
    const overlay = this.overlayOf(name)
    const nodes = this.held(name, overlay, path)
    this.nativeCall(() => this.native.setValue(overlay, nodes, value))
  }

  // The subject's nodes, once the engine holds its loaded values too.
  private held(name: string, overlay: number, path: readonly number[]): Int32Array {
    const nodes = this.subjectNodes(name, path)
    this.generation++
    const loaded = this.loaded?.overlays.get(name)
    if (loaded && loaded.pulled !== loaded.valued) {
      const slot = this.loadedAt(name, path)
      if (slot && !this.holds(overlay, path)) {
        this.pull(overlay, path, loaded, slot)
      }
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

  /** Keeps values of `doc` itself, so the host must not change it afterwards. */
  static async load<P, Values>(
    doc: unknown,
    idOf: (id: P) => string,
    registry: GraphOverlayRegistry<Values>,
    options: GraphOverlayLoadOptions = {},
  ): Promise<MicroSBOMOverlays<P, Values>> {
    const { store } = await MicroSBOMStore.load(await graphValueBytes(doc), idOf)
    const overlays = new MicroSBOMOverlays(store, registry)
    await overlays.readDocument(doc, options)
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

export type MicroSBOMChunks = GraphOverlayChunks
export type MicroSBOMLoadOptions = GraphOverlayLoadOptions

export type MicroSBOMRegisteredOverlay = GraphRegisteredOverlay

export const microSBOMOverlayValueCheck: (
  overlay: Omit<MicroSBOMRegisteredOverlay, 'records'>,
) => (raw: unknown) => unknown[] | GraphOverlayError = graphOverlayValueCheck
