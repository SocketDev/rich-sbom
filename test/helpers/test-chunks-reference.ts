import { createHash } from 'node:crypto'

import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { graphValueCheck } from '../../src/graph/graph-spec.js'
import { graphKeyedRecord } from '../../src/overlay/overlay-declarations.js'
import { canonicalJson, compareCodeUnits } from '../../src/util/canonical-json.js'
import { xxh32 } from './test-xxh32.js'

import type { GraphRecordBlock, GraphValueType } from '../../src/graph/graph-spec.js'

const INLINE = 8
const INLINE_BYTES = 1024
const LEAF_BYTES = 16384
const CHUNK_MOST = 64
const BOUNDARY = 2 ** 28

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

function base62(index: number): string {
  let digits = ''
  for (let left = index; ; left = Math.floor(left / 62)) {
    digits = (BASE62[left % 62] ?? '') + digits
    if (left < 62) {
      return digits
    }
  }
}

function symbols(indices: readonly number[], largest: number): string[] {
  const width = base62(largest).length
  return indices.map(index => base62(index).padStart(width, '0'))
}

function decimalDigits(value: number): number {
  return String(Math.floor(value)).length
}

export type ReferenceRecord = {
  readonly name: string
  readonly scope: readonly number[]
  readonly subjects: number
  readonly at?: readonly number[]
  readonly entries?: readonly unknown[]
  readonly values?: readonly unknown[]
  readonly lengths?: readonly number[]
  readonly column?: readonly string[]
}

/**
 * RS §8's record of one overlay or spot over one scope's subjects, `values` a value, a repeatable
 * overlay's list or undefined per subject, by its rules for choosing a form; undefined where no
 * subject has one.
 */
export function referenceOverlayRecord(
  name: string,
  scope: readonly number[],
  values: readonly unknown[],
  repeatable: boolean,
): ReferenceRecord | undefined {
  const listed = values.map(value =>
    repeatable && Array.isArray(value)
      ? [...new Map(value.map(each => [canonicalJson(each), each])).entries()]
          .sort(([a], [b]) => compareCodeUnits(a, b))
          .map(([, each]) => each)
      : value,
  )
  const texts = listed.map(value => (value === undefined ? undefined : canonicalJson(value)))
  const distinct = [...new Set(texts.filter(text => text !== undefined))].sort(compareCodeUnits)
  const n = values.length
  const s = texts.filter(text => text !== undefined).length
  const k = distinct.length
  if (s === 0) {
    return undefined
  }
  const head: ReferenceRecord = { name, scope, subjects: n }
  const at = texts.flatMap((text, position) => (text === undefined ? [] : [position]))
  const gaps = at.map((position, index) => (index === 0 ? position : position - (at[index - 1] ?? 0)))
  const indexOf = (text: string | undefined) => (text === undefined ? k : distinct.indexOf(text))
  const parsed = distinct.map(text => JSON.parse(text))
  if (3 * k > s) {
    const entries = at.map(position => listed[position])
    return s === n ? { ...head, entries } : { ...head, at: gaps, entries }
  }
  const runs: { index: number; length: number }[] = []
  for (const text of texts) {
    const index = indexOf(text)
    const last = runs.at(-1)
    if (last && last.index === index) {
      last.length++
    } else {
      runs.push({ index, length: 1 })
    }
  }
  const r = runs.length
  const w = base62(k).length
  const sparseWidth = base62(Math.max(k - 1, 0)).length
  const sizes = [n * w, r * (w + decimalDigits(n / r) + 1), s * (sparseWidth + decimalDigits(n / s) + 1)]
  const smallest = sizes.indexOf(Math.min(...sizes))
  if (smallest === 0) {
    return { ...head, column: symbols(texts.map(indexOf), k), values: parsed }
  }
  if (smallest === 1) {
    return {
      ...head,
      column: symbols(
        runs.map(run => run.index),
        k,
      ),
      lengths: runs.map(run => run.length),
      values: parsed,
    }
  }
  return {
    ...head,
    at: gaps,
    column: symbols(
      at.map(position => indexOf(texts[position])),
      Math.max(k - 1, 0),
    ),
    values: parsed,
  }
}

type Unscoped = { readonly name: string; readonly value: unknown; readonly digest: string; readonly level: number }

class Held {
  constructor(readonly record: Unscoped) {}
}

function replaced(value: unknown, by: (held: Held) => unknown): unknown {
  if (value instanceof Held) {
    return by(value)
  }
  if (Array.isArray(value)) {
    return value.map(each => replaced(each, by))
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, replaced(member, by)]))
  }
  return value
}

function hashedText(value: unknown): string {
  return canonicalJson(replaced(value, held => held.record.digest))
}

function digestOf(value: unknown): string {
  if (value instanceof Held) {
    return value.record.digest
  }
  return createHash('sha256').update(hashedText(value)).digest('hex')
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(hashedText(value))
}

function cutValue(value: unknown): number {
  return value instanceof Held ? Number.parseInt(value.record.digest.slice(0, 8), 16) : xxh32(hashedText(value))
}

function levelOf(value: unknown): number {
  let level = 0
  replaced(value, held => {
    level = Math.max(level, held.record.level + 1)
    return held
  })
  return level
}

function pointerStep(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1')
}

function resolved(type: GraphValueType): GraphValueType {
  return type.type === 'ref' ? resolved(type.value) : type
}

function entryType(type: GraphValueType): GraphValueType {
  return {
    type: 'object',
    properties: new Map([
      ['key', { type: 'string' }],
      ['value', type],
    ]),
    required: ['key', 'value'],
  }
}

function spaceOf(spot: string, type: GraphValueType): string {
  const at = resolved(type)
  return at.type === 'shared' ? at.name : spot
}

function entriesOf(map: object): { key: string; value: unknown }[] {
  return Object.entries(map)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, value]) => ({ key, value }))
}

type Space = { readonly type: GraphValueType; readonly items: Map<string, unknown>; numbers?: Map<string, number> }

type Pending = { readonly record: ReferenceRecord; readonly type: GraphValueType }

/**
 * RS §8's writing of scoped records, their item spaces and lists: the chunk block in RS §6's order,
 * and the scoped records, as canonical JSON under their blocks' keys.
 */
export class ReferenceWriter {
  readonly #pool = new Map<string, Unscoped>()
  readonly #pending: Pending[] = []
  readonly #spaces = new Map<string, Space>()

  /** Adds a scoped record, its `column` given as a list of symbols, its values as read and of `type`. */
  scoped(record: ReferenceRecord, type: GraphValueType): void {
    this.#pending.push({ record, type })
  }

  #collect(spot: string, type: GraphValueType, value: unknown): void {
    const at = resolved(type)
    switch (at.type) {
      case 'shared':
        this.#item(at.name, at.value, value)
        return
      case 'object':
        this.#item(spot, at, value)
        return
      case 'list':
        if (Array.isArray(value)) {
          for (const element of value) {
            this.#element(`${spot}/`, at.items, element)
          }
        }
        return
      case 'map':
        if (isObject(value)) {
          for (const entry of entriesOf(value)) {
            this.#element(`${spot}/`, entryType(at.values), entry)
          }
        }
        return
      case 'union': {
        const [name, alternative] = [...at.alternatives].find(([, each]) => graphValueCheck(each)(value)) ?? []
        if (name !== undefined && alternative !== undefined) {
          this.#collect(`${spot}/${pointerStep(name)}`, alternative, value)
        }
        return
      }
      default:
        return
    }
  }

  // A list's element or a map's entry: an item of `spot`'s space, or of its shared type's.
  #element(spot: string, type: GraphValueType, value: unknown): void {
    const at = resolved(type)
    if (at.type === 'shared') {
      this.#item(at.name, at.value, value)
    } else {
      this.#item(spot, at, value)
    }
  }

  #item(id: string, type: GraphValueType, value: unknown): void {
    const space = this.#spaces.get(id) ?? { type, items: new Map() }
    this.#spaces.set(id, space)
    const text = canonicalJson(value)
    if (space.items.has(text)) {
      return
    }
    space.items.set(text, value)
    const at = resolved(type)
    if (at.type === 'object' && isObject(value)) {
      for (const [member, below] of at.properties) {
        const each = Object.getOwnPropertyDescriptor(value, member)?.value
        if (each !== undefined) {
          this.#collect(`${id}/${pointerStep(member)}`, below, each)
        }
      }
    } else {
      this.#collect(id, at, value)
    }
  }

  #number(id: string, value: unknown): number {
    const number = this.#spaces.get(id)?.numbers?.get(canonicalJson(value))
    if (number === undefined) {
      throw new Error(`${id} has no item ${canonicalJson(value)}`)
    }
    return number
  }

  // A value at `spot`, of a type other than a union, as written.
  #written(spot: string, type: GraphValueType, value: unknown, record: string): unknown {
    const at = resolved(type)
    switch (at.type) {
      case 'shared':
        return this.#number(at.name, value)
      case 'object':
        return this.#number(spot, value)
      case 'list':
        return Array.isArray(value)
          ? this.#chunked(
              [record, 'value'],
              value.map(element => this.#number(spaceOf(`${spot}/`, at.items), element)),
              chunk => chunk,
            )
          : value
      case 'map':
        return isObject(value)
          ? this.#chunked(
              [record, 'value'],
              entriesOf(value).map(entry => this.#number(`${spot}/`, entry)),
              chunk => chunk,
            )
          : value
      case 'hex':
        return typeof value === 'string' ? Buffer.from(value, 'hex').toString('base64') : value
      default:
        return value
    }
  }

  #record(name: string, value: unknown): Held {
    const digest = digestOf(value)
    const key = `${name}\u0000${digest}`
    const found = this.#pool.get(key) ?? { name, value, digest, level: levelOf(value) }
    this.#pool.set(key, found)
    return new Held(found)
  }

  #chunked(spot: readonly string[], elements: readonly unknown[], leaf: (chunk: unknown[]) => unknown): unknown {
    const total = elements.reduce<number>((sum, element) => sum + bytesOf(element), 0)
    if (elements.length <= INLINE || total <= INLINE_BYTES) {
      return leaf([...elements])
    }
    const name = spot.join('/')
    const split = (items: readonly unknown[], ends: (item: unknown, chunk: readonly unknown[]) => boolean): unknown[][] => {
      const chunks: unknown[][] = [[]]
      for (const [at, item] of items.entries()) {
        const chunk = chunks.at(-1) ?? []
        chunk.push(item)
        if (ends(item, chunk) && at < items.length - 1) {
          chunks.push([])
        }
      }
      return chunks
    }
    const byBytes = (item: unknown, chunk: readonly unknown[]) =>
      cutValue(item) < bytesOf(item) * 2 ** 20 ||
      chunk.reduce<number>((sum, each) => sum + bytesOf(each), 0) >= LEAF_BYTES
    const byCount = (item: unknown, chunk: readonly unknown[]) =>
      cutValue(item) < BOUNDARY || chunk.length === CHUNK_MOST
    let level = split(elements, byBytes).map(chunk => this.#record(`${name}/chunk`, leaf(chunk)))
    while (level.length > 1) {
      level = split(level, byCount).map(chunk => this.#record(`${name}/chunks`, chunk))
    }
    const [root] = level
    return root
  }

  // A record's values as written, its lists in chunks.
  #write({ record, type }: Pending): Record<string, unknown> {
    const { name, at, entries, values, lengths, column } = record
    const list = (member: string, items: readonly unknown[] | undefined) =>
      items && this.#chunked([name, member], items, chunk => chunk)
    const written = (items: readonly unknown[] | undefined) =>
      items?.map(item => this.#written(name, type, item, name))
    return {
      ...record,
      at: list('at', at),
      entries: list('entries', written(entries)),
      values: list('values', written(values)),
      lengths: list('lengths', lengths),
      column: column && this.#chunked([name, 'column'], column, chunk => chunk.join('')),
    }
  }

  // Each space's records: a member's or the space's own spot each, alternatives apart.
  #spaceRecords(): Pending[] {
    const pending: Pending[] = []
    const add = (spot: string, type: GraphValueType, values: readonly unknown[]) => {
      const at = resolved(type)
      if (at.type === 'union') {
        const checks = [...at.alternatives].map(([name, alternative]) => ({ name, alternative, check: graphValueCheck(alternative) }))
        const chosen = values.map(value => (value === undefined ? -1 : checks.findIndex(({ check }) => check(value))))
        for (const [index, { name, alternative }] of checks.entries()) {
          add(
            `${spot}/${pointerStep(name)}`,
            alternative,
            values.map((value, item) => (chosen[item] === index ? value : undefined)),
          )
        }
        return
      }
      const record = referenceOverlayRecord(spot, [], values, false)
      if (record) {
        pending.push({ record, type: at })
      }
    }
    for (const [id, { type, numbers, items }] of this.#spaces) {
      const ordered = [...(numbers?.keys() ?? [])].map(text => items.get(text))
      const at = resolved(type)
      if (at.type === 'object') {
        for (const [member, below] of at.properties) {
          add(
            `${id}/${pointerStep(member)}`,
            below,
            ordered.map(item => (isObject(item) ? Object.getOwnPropertyDescriptor(item, member)?.value : undefined)),
          )
        }
      } else {
        add(id, at, ordered)
      }
    }
    return pending
  }

  /** `declarationOf` gives the declaration (RS §8) a spot's records name, if any. */
  records(
    declarationOf: (spot: string) => number | undefined = () => undefined,
  ): { readonly chunks: string[]; readonly scoped: string[] } {
    const declared = (name: string) => {
      const declaration = declarationOf(name)
      return declaration === undefined ? {} : { declaration }
    }
    for (const { record, type } of this.#pending) {
      for (const value of [...(record.entries ?? []), ...(record.values ?? [])]) {
        this.#collect(record.name, type, value)
      }
    }
    for (const space of this.#spaces.values()) {
      space.numbers = new Map([...space.items.keys()].sort(compareCodeUnits).map((text, at) => [text, at]))
    }
    const scoped = [...this.#pending, ...this.#spaceRecords()].map(pending => ({
      ...this.#write(pending),
      ...declared(pending.record.name),
    }))
    const positions = new Map<Unscoped, number>()
    const placed = (value: unknown) => replaced(value, held => positions.get(held.record) ?? Number.NaN)
    const written = (value: unknown) => canonicalJson(placed(value))
    const keyed = (block: GraphRecordBlock, record: Record<string, unknown>) =>
      canonicalJson(graphKeyedRecord(block, record))
    const unscoped = [...this.#pool.values()]
    const lines: string[] = []
    const levels = Math.max(-1, ...unscoped.map(record => record.level))
    for (let level = 0; level <= levels; level++) {
      const ordered = unscoped
        .filter(record => record.level === level)
        .map(record => ({ record, text: written(record.value) }))
        .sort(
          (a, b) =>
            (declarationOf(a.record.name) ?? -1) - (declarationOf(b.record.name) ?? -1) ||
            compareCodeUnits(a.record.name, b.record.name) ||
            compareCodeUnits(a.text, b.text),
        )
      for (const { record } of ordered) {
        positions.set(record, lines.length)
        lines.push(keyed(MICRO_SBOM_SPEC.chunks, { name: record.name, ...declared(record.name), value: placed(record.value) }))
      }
    }
    return {
      chunks: lines,
      scoped: scoped.map(record =>
        keyed(
          MICRO_SBOM_SPEC.overlays,
          Object.fromEntries(Object.entries(record).map(([member, value]) => [member, placed(value)])),
        ),
      ),
    }
  }
}
