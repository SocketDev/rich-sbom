import { GRAPH_MAX_DEPTH, iJsonStringBreak, isPlainArray, isPlainObject } from './i-json.js'

// A member whose value is `undefined` is absent, as in JSON. Any other object
// is written by its own enumerable members, so a Map or a Set is `{}`, and
// anything else I-JSON cannot hold, or nesting past `GRAPH_MAX_DEPTH`, throws.
export function canonicalJson(value: unknown): string {
  return shallowJson(value, 0, () => undefined, jsonString)
}

/** As `canonicalJson`, taking each container's text `known` gives. */
export function canonicalJsonKnowing(value: unknown, known: KnownTexts): string {
  return shallowJson(value, 0, known, jsonString)
}

/** As `canonicalJsonKnowing`, of a value whose strings are I-JSON. */
export function canonicalJsonOfIJson(value: unknown, known: KnownTexts): string {
  return shallowJson(value, 0, known, JSON.stringify)
}

/** A container's canonical JSON where its caller already has it. */
export type KnownTexts = (container: object) => string | undefined

function shallowJson(
  value: unknown,
  depth: number,
  known: KnownTexts,
  quote: (text: string) => string,
): string {
  const container = jsonContainer(value)
  if (!container) {
    return jsonScalar(value, quote)
  }
  const text = known(container)
  if (text !== undefined) {
    return text
  }
  if (depth === GRAPH_MAX_DEPTH) {
    throw new TypeError(`A JSON value nests deeper than ${GRAPH_MAX_DEPTH}`)
  }
  if (Array.isArray(container)) {
    const elements: unknown[] = container
    const texts: string[] = []
    for (const element of elements) {
      if (element === undefined) {
        throw new TypeError('An array element is undefined')
      }
      texts.push(shallowJson(element, depth + 1, known, quote))
    }
    return `[${texts.join(',')}]`
  }
  const texts: string[] = []
  for (const key of definedKeys(container)) {
    texts.push(`${quote(key)}:${shallowJson(Reflect.get(container, key), depth + 1, known, quote)}`)
  }
  return `{${texts.join(',')}}`
}

function jsonContainer(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined
}

function jsonScalar(value: unknown, quote: (text: string) => string): string {
  if (value === null) {
    return 'null'
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`${value} is not a JSON number`)
      }
      return String(value)
    case 'string':
      return quote(value)
    default:
      throw new TypeError(`A ${typeof value} is not JSON`)
  }
}

/** Each member's value is already canonical JSON; `undefined` is absent. */
export function canonicalJsonOfTexts(
  members: Readonly<Record<string, string | undefined>>,
): string {
  const present: [string, string][] = []
  for (const [key, text] of Object.entries(members)) {
    if (text !== undefined) {
      present.push([key, text])
    }
  }
  present.sort(([a], [b]) => compareCodeUnits(a, b))
  const written = present.map(([key, text]) => `${jsonString(key)}:${text}`)
  return `{${written.join(',')}}`
}

// Writers write only what readers take (RFC 7493 §2.1).
export function refuseNonIJsonString(text: string): void {
  const broken = iJsonStringBreak(text)
  if (broken) {
    throw new TypeError(`A string that ${broken} is not I-JSON`)
  }
}

function jsonString(text: string): string {
  refuseNonIJsonString(text)
  return JSON.stringify(text)
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The order of two I-JSON values' canonical JSON in code units, found without
 * writing either text out where they differ early.
 */
export function compareCanonicalJson(a: unknown, b: unknown): number {
  return compareFollowed(a, b, END, END)
}

const END = -1
const COMMA = 0x2c
const BACKSLASH = 0x5c
const QUOTE = 0x22
const OPEN_LIST = 0x5b
const CLOSE_LIST = 0x5d
const OPEN_OBJECT = 0x7b
const CLOSE_OBJECT = 0x7d

// `a`'s text and then the code unit `afterA` against `b`'s and then `afterB`.
function compareFollowed(a: unknown, b: unknown, afterA: number, afterB: number): number {
  if (a === b) {
    return afterA - afterB
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return compareStrings(a, b)
  }
  if (jsonContainer(a) === undefined && jsonContainer(b) === undefined) {
    return compareTexts(jsonScalar(a, JSON.stringify), afterA, jsonScalar(b, JSON.stringify), afterB)
  }
  const firstA = firstCodeUnit(a)
  const firstB = firstCodeUnit(b)
  if (firstA !== firstB) {
    return firstA - firstB
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return compareLists(a, b, afterA, afterB)
  }
  const objectA = jsonContainer(a)
  const objectB = jsonContainer(b)
  if (!objectA || !objectB) {
    throw new TypeError('A container compares only with a container')
  }
  return compareObjects(objectA, objectB, afterA, afterB)
}

function compareLists(a: readonly unknown[], b: readonly unknown[], afterA: number, afterB: number): number {
  const shorter = Math.min(a.length, b.length)
  for (let at = 0; at < shorter; at++) {
    const order = compareFollowed(
      a[at],
      b[at],
      at + 1 < a.length ? COMMA : CLOSE_LIST,
      at + 1 < b.length ? COMMA : CLOSE_LIST,
    )
    if (order !== 0) {
      return order
    }
  }
  if (shorter === 0 && a.length !== b.length) {
    return (a.length === 0 ? CLOSE_LIST : firstCodeUnit(a[0])) - (b.length === 0 ? CLOSE_LIST : firstCodeUnit(b[0]))
  }
  return afterA - afterB
}

function compareObjects(a: object, b: object, afterA: number, afterB: number): number {
  const keysA = definedKeys(a)
  const keysB = definedKeys(b)
  const shorter = Math.min(keysA.length, keysB.length)
  for (let at = 0; at < shorter; at++) {
    const keyA = keysA[at] ?? ''
    const keyB = keysB[at] ?? ''
    if (keyA !== keyB) {
      return compareStrings(keyA, keyB)
    }
    const order = compareFollowed(
      Reflect.get(a, keyA),
      Reflect.get(b, keyB),
      at + 1 < keysA.length ? COMMA : CLOSE_OBJECT,
      at + 1 < keysB.length ? COMMA : CLOSE_OBJECT,
    )
    if (order !== 0) {
      return order
    }
  }
  if (shorter === 0 && keysA.length !== keysB.length) {
    return keysA.length === 0 ? CLOSE_OBJECT - QUOTE : QUOTE - CLOSE_OBJECT
  }
  return afterA - afterB
}

function firstCodeUnit(value: unknown): number {
  if (Array.isArray(value)) {
    return OPEN_LIST
  }
  if (typeof value === 'object' && value !== null) {
    return OPEN_OBJECT
  }
  return typeof value === 'string' ? QUOTE : jsonScalar(value, JSON.stringify).charCodeAt(0)
}

// Distinct strings' texts: neither is a prefix of the other, so what follows never counts.
function compareStrings(a: string, b: string): number {
  const shorter = Math.min(a.length, b.length)
  let at = 0
  while (at < shorter && a.charCodeAt(at) === b.charCodeAt(at)) {
    at++
  }
  const nextA = at < a.length ? textStart(a.charCodeAt(at)) : QUOTE
  const nextB = at < b.length ? textStart(b.charCodeAt(at)) : QUOTE
  if (nextA !== nextB) {
    return nextA - nextB
  }
  return compareCodeUnits(JSON.stringify(a), JSON.stringify(b))
}

// The first code unit of a string member's text: escaped ones start with a backslash.
function textStart(unit: number): number {
  return unit < 0x20 || unit === QUOTE || unit === BACKSLASH ? BACKSLASH : unit
}

function definedKeys(value: object): string[] {
  const keys = Object.keys(value)
  let previous: string | undefined
  for (const key of keys) {
    if (Reflect.get(value, key) === undefined || (previous !== undefined && previous >= key)) {
      // The default order compares code units.
      return keys.filter(each => Reflect.get(value, each) !== undefined).sort()
    }
    previous = key
  }
  return keys
}

// `a` and then `afterA` against `b` and then `afterB`, code unit by code unit.
function compareTexts(a: string, afterA: number, b: string, afterB: number): number {
  if (a === b) {
    return afterA - afterB
  }
  // A scalar's text never goes on with a code unit that may follow a value.
  if (b.startsWith(a)) {
    return afterA - b.charCodeAt(a.length)
  }
  if (a.startsWith(b)) {
    return a.charCodeAt(b.length) - afterB
  }
  return compareCodeUnits(a, b)
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [name: string]: JsonValue }

export function isJsonObject(
  value: JsonValue | undefined,
): value is { readonly [name: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value JSON.parse could give: plain objects and arrays, finite numbers. */
export function isJsonValue(value: unknown): value is JsonValue {
  const onPath = new Set<object>()
  const stack: { container: object; members: readonly unknown[]; at: number }[] = []
  let next: unknown = value
  for (;;) {
    if (typeof next === 'number' && !Number.isFinite(next)) {
      return false
    }
    if (!isJsonScalar(next)) {
      const members = jsonMembers(next)
      if (!members || typeof next !== 'object' || next === null || onPath.has(next)) {
        return false
      }
      onPath.add(next)
      stack.push({ container: next, members, at: 0 })
    }
    let frame = stack.at(-1)
    while (frame && frame.at === frame.members.length) {
      onPath.delete(frame.container)
      stack.pop()
      frame = stack.at(-1)
    }
    if (!frame) {
      return true
    }
    next = frame.members[frame.at++]
  }
}

function isJsonScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  )
}

function jsonMembers(value: unknown): readonly unknown[] | undefined {
  if (isPlainArray(value)) {
    return value
  }
  return isPlainObject(value) ? Object.values(value) : undefined
}
