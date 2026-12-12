import { GRAPH_MAX_DEPTH, iJsonStringBreak, isPlainArray, isPlainObject } from './i-json.js'

// A member whose value is `undefined` is absent, as in JSON. Any other object
// is written by its own enumerable members, so a Map or a Set is `{}`, and
// anything else I-JSON cannot hold, or nesting past `GRAPH_MAX_DEPTH`, throws.
export function canonicalJson(value: unknown): string {
  return shallowJson(value, 0)
}

function shallowJson(value: unknown, depth: number): string {
  const container = jsonContainer(value)
  if (!container) {
    return jsonScalar(value)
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
      texts.push(shallowJson(element, depth + 1))
    }
    return `[${texts.join(',')}]`
  }
  const texts: string[] = []
  for (const key of definedKeys(container)) {
    texts.push(`${jsonString(key)}:${shallowJson(Reflect.get(container, key), depth + 1)}`)
  }
  return `{${texts.join(',')}}`
}

function jsonContainer(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined
}

function jsonScalar(value: unknown): string {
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
      return jsonString(value)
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
