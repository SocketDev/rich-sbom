import { compareCodeUnits, isJsonValue } from '../util/canonical-json.js'
import { engine } from '../engine/engine.js'
import { GraphSpecError, engineError } from './graph-errors.js'

import type { NativeSpec } from '../query/graph-query-native.js'

export { GraphSpecError }

export type GraphArity = 'one' | 'optional' | 'ordered' | 'set'

export type GraphSlot = {
  readonly role: string
  // The record member that holds the slot in this form.
  readonly name: string
  // The member's short key in the micrograph.
  readonly key: string
  readonly arity: GraphArity
  // A record of the form always has it, empty or not.
  readonly required: boolean
  readonly target: string
  readonly targetKind: number
}

export type GraphParseStep =
  { readonly string: number } | { readonly slot: number }

export type GraphForm = {
  readonly index: number
  readonly name: string
  readonly slots: readonly GraphSlot[]
  // One per flag field of the kind.
  readonly flags: readonly boolean[]
  readonly parse: readonly GraphParseStep[]
  readonly required: readonly string[]
  readonly allowed: ReadonlySet<string>
}

export type GraphStringField = {
  readonly name: string
  readonly key: string
  readonly optional: boolean
  // Given to the builder as a host value, written as the host's string.
  readonly host: boolean
}

export type GraphIdentityField =
  { readonly string: number } | { readonly flag: number }

export type GraphKind = {
  readonly index: number
  readonly name: string
  readonly block: number
  readonly blockKey: string
  readonly strings: readonly GraphStringField[]
  readonly flagNames: readonly string[]
  // Each member a record of the kind may have, by name: its short key.
  readonly keys: ReadonlyMap<string, string>
  readonly identity: readonly GraphIdentityField[]
  readonly roles: readonly string[]
  readonly arities: readonly GraphArity[]
  readonly forms: readonly GraphForm[]
  readonly defaultForm: GraphForm
  readonly discriminators: readonly string[]
}

export type GraphBreak = { readonly rule: string; readonly detail: string }

// A trie of slot paths: each step's targets in turn, every branch below a
// target before the next target.
export type GraphPathTrie = {
  readonly slot: number
  readonly leaf: boolean
  readonly below: readonly GraphPathTrie[]
}

export type GraphWalk = {
  readonly name: string
  readonly from: number
  readonly roots: number
  readonly step: number
  readonly node: number
  readonly rewrite:
    | { readonly slot: number; readonly from: number; readonly to: number }
    | undefined
}

export type GraphSubjectLevel =
  | { readonly type: 'block'; readonly kind: number }
  | { readonly type: 'slot'; readonly slot: number; readonly kind: number }
  | { readonly type: 'walk'; readonly walk: GraphWalk; readonly kind: number }
  | {
      readonly type: 'union'
      readonly parts: readonly (
        | { readonly each: number; readonly walk: GraphWalk }
        | { readonly level: number; readonly walk: GraphWalk }
      )[]
      readonly kind: number
    }
  | {
      readonly type: 'reach'
      readonly roots: readonly GraphPathTrie[]
      readonly step: number
      readonly collect: readonly GraphPathTrie[]
      readonly reached: number
      readonly kind: number
    }

export type GraphSubject = {
  readonly name: string
  readonly levels: readonly GraphSubjectLevel[]
  readonly kinds: readonly string[]
  readonly keys: readonly string[]
}

export type GraphMatch =
  | { readonly identity: readonly number[]; readonly via: number | undefined }
  | { readonly position: true }

export type GraphRebinding = {
  readonly match: ReadonlyMap<number, GraphMatch>
  // By the kind of node a walk reads: the slot its reading stands for.
  readonly via: ReadonlyMap<number, number>
  // The kinds subject paths pass through, which a cut may sit beneath.
  readonly prefixes: ReadonlySet<number>
}

export type GraphValueType =
  | {
      // `shared`: an item of the type's own space (§8 Items).
      readonly type: 'ref' | 'shared'
      readonly name: string
      readonly value: GraphValueType
    }
  | { readonly type: 'string' }
  // Lowercase hex digits, a byte's two at a time; written base64 (§8).
  | { readonly type: 'hex' }
  | { readonly type: 'natural' }
  | { readonly type: 'true' }
  | { readonly type: 'boolean' }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'map'; readonly values: GraphValueType }
  | { readonly type: 'list'; readonly items: GraphValueType }
  | { readonly type: 'json' }
  | {
      // A value is written as the first alternative that accepts it.
      readonly type: 'union'
      readonly alternatives: ReadonlyMap<string, GraphValueType>
    }
  | {
      readonly type: 'object'
      readonly properties: ReadonlyMap<string, GraphValueType>
      readonly required: readonly string[]
    }

export type GraphDeclaredOverlay = {
  readonly name: string
  readonly subject: string
  readonly repeatable: boolean
  readonly value: GraphValueType
  // `agree`: values that meet on one subject must be equal.
  readonly merge: 'agree'
  readonly written: boolean
}

// The members every micrograph's header has (§3).
export const GRAPH_HEADER_MEMBERS: readonly string[] = ['spec', 'version']
// A block of records of no node kind, and its records' members' short keys.
export type GraphRecordBlock = {
  readonly name: string
  readonly key: string
  readonly keys: ReadonlyMap<string, string>
}

export type GraphSpec = {
  readonly name: string
  readonly version: number
  // The member naming a builder input's kind.
  readonly inputTypeMember: string
  readonly rules: GraphRuleNames
  readonly kinds: readonly GraphKind[]
  readonly kindIndex: ReadonlyMap<string, number>
  readonly blocks: readonly number[]
  readonly declarations: GraphRecordBlock
  readonly chunks: GraphRecordBlock
  readonly overlays: GraphRecordBlock
  readonly walks: ReadonlyMap<string, GraphWalk>
  readonly subjects: ReadonlyMap<string, GraphSubject>
  readonly rebinding: GraphRebinding | undefined
  readonly extensions: readonly GraphExtensionUse[]
  /** @internal */
  readonly native: NativeSpec
}

export type GraphExtensionUse = {
  readonly name: string
  readonly rule: string
  readonly params: ReadonlyMap<string, string | readonly string[]>
}

export type GraphRuleNames = {
  readonly header: string
  readonly version: string
  readonly record: string
  readonly member: string
  readonly target: string
  readonly form: string
  readonly emptyList: string
  readonly lists: string
  readonly blocks: string
  readonly shared: string
  readonly reachable: string
  readonly unknown: string
}

export function graphKindAt(spec: GraphSpec, kind: number): GraphKind {
  const found = spec.kinds[kind]
  if (!found) {
    throw new Error(`No ${spec.name} kind ${kind}`)
  }
  return found
}

/** The key a record writes a member under (§3). */
export function graphMemberKey(keys: ReadonlyMap<string, string>, member: string): string {
  const key = keys.get(member)
  if (key === undefined) {
    throw new GraphSpecError(`The spec gives ${member} no key`)
  }
  return key
}

type Json = { readonly [name: string]: unknown }

function fail(where: string, detail: string): never {
  throw new GraphSpecError(`Spec ${where}: ${detail}`)
}

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function object(value: unknown, where: string): Json {
  return isJson(value) ? value : fail(where, 'is no object')
}

function list(value: unknown, where: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(where, 'is no list')
}

function text(value: unknown, where: string): string {
  return typeof value === 'string' ? value : fail(where, 'is no string')
}

function texts(value: unknown, where: string): string[] {
  return list(value, where).map((entry, at) => text(entry, `${where}[${at}]`))
}

function flag(value: unknown, where: string, absent: boolean): boolean {
  if (value === undefined) {
    return absent
  }
  return typeof value === 'boolean' ? value : fail(where, 'is no boolean')
}

function entries(value: unknown, where: string): [string, unknown][] {
  return Object.entries(object(value, where))
}

type DeclaredTypes = {
  readonly types: ReadonlyMap<string, unknown>
  readonly shared: ReadonlySet<string>
}

export type GraphNamedValueType = Extract<GraphValueType, { type: 'ref' | 'shared' }>

type NamedResolver = (name: string, where: string) => GraphNamedValueType

function setResolver(
  declared: DeclaredTypes,
  resolving: ReadonlySet<string>,
): NamedResolver {
  return (name, where) => {
    if (resolving.has(name)) {
      fail(where, `names type ${name} within itself`)
    }
    return {
      type: declared.shared.has(name) ? 'shared' : 'ref',
      name,
      value: valueType(
        declared.types.get(name) ?? fail(where, `names no type ${name}`),
        setResolver(declared, new Set([...resolving, name])),
        `type ${name}`,
      ),
    }
  }
}

/** The value types `valueType` reads (§8). */
export const GRAPH_VALUE_TYPES: ReadonlySet<string> = new Set(['string', 'hex', 'natural', 'true', 'boolean', 'json', 'enum', 'list', 'map', 'object', 'union'])

function valueType(
  value: unknown,
  named: NamedResolver,
  where: string,
  canonical = false,
): GraphValueType {
  const spec = object(value, where)
  const ref = spec['ref']
  if (ref !== undefined) {
    return named(text(ref, `${where}.ref`), where)
  }
  const below = (member: unknown, at: string) =>
    valueType(member, named, at, canonical)
  switch (spec['type']) {
    case 'string':
    case 'hex':
    case 'natural':
    case 'true':
    case 'boolean':
    case 'json':
      return { type: spec['type'] }
    case 'union': {
      // A document's canonical JSON keeps no other order, and a JS object
      // lists integer-like names first.
      const listed = entries(spec['alternatives'], `${where}.alternatives`)
      if (canonical) {
        listed.sort(([x], [y]) => compareCodeUnits(x, y))
      } else if (listed.some(([name], at) => at > 0 && compareCodeUnits(listed[at - 1]?.[0] ?? '', name) > 0)) {
        fail(`${where}.alternatives`, 'are not in code-unit order')
      }
      const alternatives = new Map(
        listed.map(([name, alternative]) => {
          refuseSlash(name, `${where}.alternatives.${name}`)
          return [name, below(alternative, `${where}.${name}`)]
        }),
      )
      if (alternatives.size < 2) {
        fail(`${where}.alternatives`, 'names fewer than two')
      }
      return { type: 'union', alternatives }
    }
    case 'enum':
      return { type: 'enum', values: texts(spec['values'], `${where}.values`) }
    case 'map':
      return { type: 'map', values: below(spec['values'], `${where}.values`) }
    case 'list':
      return { type: 'list', items: below(spec['items'], `${where}.items`) }
    case 'object': {
      const properties = new Map(
        entries(spec['properties'], `${where}.properties`).map(
          ([name, property]) => [name, below(property, `${where}.${name}`)],
        ),
      )
      const required =
        spec['required'] === undefined
          ? []
          : texts(spec['required'], `${where}.required`)
      for (const name of required) {
        if (!properties.has(name)) {
          fail(`${where}.required`, `names no property ${name}`)
        }
      }
      return { type: 'object', properties, required }
    }
    default:
      return fail(where, 'has no value type')
  }
}

type DescribedTrie = { readonly depth: number; readonly slot: number; readonly leaf: boolean }

type DescribedBlock = { readonly name: string; readonly key: string; readonly keys: Readonly<Record<string, string>> }

type DescribedKind = Omit<GraphKind, 'keys' | 'forms' | 'defaultForm'> & {
  readonly flagKeys: readonly string[]
  readonly cyclic: boolean
  readonly keys: Readonly<Record<string, string>>
  readonly forms: readonly (Omit<GraphForm, 'allowed'> & { readonly allowed: readonly string[] })[]
  readonly defaultForm: number
}

type DescribedWalk = Omit<GraphWalk, 'rewrite'> & { readonly rewrite: NonNullable<GraphWalk['rewrite']> | null }

type DescribedLevel =
  | Extract<GraphSubjectLevel, { type: 'block' | 'slot' }>
  | { readonly type: 'walk'; readonly walk: string; readonly kind: number }
  | {
      readonly type: 'union'
      readonly parts: readonly ({ readonly each: number; readonly walk: string } | { readonly level: number; readonly walk: string })[]
      readonly kind: number
    }
  | {
      readonly type: 'reach'
      readonly roots: readonly DescribedTrie[]
      readonly step: number
      readonly collect: readonly DescribedTrie[]
      readonly reached: number
      readonly kind: number
    }

// The parts of `Spec::describe` this side reads.
type DescribedSpec = {
  readonly name: string
  readonly version: number
  readonly inputTypeMember: string
  readonly rules: GraphRuleNames
  readonly kinds: readonly DescribedKind[]
  readonly blocks: readonly number[]
  readonly declarations: DescribedBlock
  readonly chunks: DescribedBlock
  readonly overlays: DescribedBlock
  readonly walks: readonly DescribedWalk[]
  readonly subjects: readonly (Omit<GraphSubject, 'levels'> & { readonly levels: readonly DescribedLevel[] })[]
  readonly rebinding: {
    readonly match: readonly (
      | { readonly kind: number; readonly position: true }
      | { readonly kind: number; readonly identity: readonly number[]; readonly via: number | null }
    )[]
    readonly via: readonly { readonly kind: number; readonly slot: number }[]
    readonly prefixes: readonly number[]
  } | null
  readonly extensions: readonly {
    readonly name: string
    readonly rule: string
    readonly params: readonly { readonly name: string; readonly value: string | readonly string[] }[]
  }[]
}

/** Compiled by the engine, which refuses with a `GraphSpecError`. */
export function compileGraphSpec(json: unknown): GraphSpec {
  let text: string | undefined
  try {
    text = JSON.stringify(json)
  } catch (error) {
    if (error instanceof TypeError) {
      fail('root', 'is no JSON')
    }
    throw error
  }
  if (text === undefined) {
    fail('root', 'is no object')
  }
  let native: NativeSpec
  try {
    native = new (engine().NativeSpec)(text)
  } catch (error) {
    throw engineError(error, (_, message) => new GraphSpecError(message))
  }
  return decodedSpec(JSON.parse(native.compiled()), native)
}

// A loop, not recursion: the engine takes paths of any length.
function tries(flat: readonly DescribedTrie[]): GraphPathTrie[] {
  const roots: GraphPathTrie[] = []
  const open: GraphPathTrie[][] = [roots]
  for (const { depth, slot, leaf } of flat) {
    const level = open[depth]
    if (!level) {
      throw new Error(`The engine gives a trie step at depth ${depth} with no parent`)
    }
    const below: GraphPathTrie[] = []
    level.push({ slot, leaf, below })
    open.length = depth + 1
    open.push(below)
  }
  return roots
}

function recordBlock({ name, key, keys }: DescribedBlock): GraphRecordBlock {
  return { name, key, keys: new Map(Object.entries(keys)) }
}

function decodedSpec(described: DescribedSpec, native: NativeSpec): GraphSpec {
  const kinds = described.kinds.map((kind): GraphKind => {
    const forms = kind.forms.map((form): GraphForm => ({ ...form, allowed: new Set(form.allowed) }))
    const defaultForm = forms[kind.defaultForm]
    if (!defaultForm) {
      throw new Error(`The engine gives ${kind.name} no form ${kind.defaultForm}`)
    }
    const { flagKeys: _flagKeys, cyclic: _cyclic, ...read } = kind
    return { ...read, keys: new Map(Object.entries(kind.keys)), forms, defaultForm }
  })
  const walks = new Map(
    described.walks.map(({ name, from, roots, step, node, rewrite }): [string, GraphWalk] => [
      name,
      { name, from, roots, step, node, rewrite: rewrite ?? undefined },
    ]),
  )
  const walkNamed = (name: string): GraphWalk => {
    const found = walks.get(name)
    if (!found) {
      throw new Error(`The engine names no walk ${name}`)
    }
    return found
  }
  const level = (at: DescribedLevel): GraphSubjectLevel => {
    switch (at.type) {
      case 'block':
      case 'slot':
        return at
      case 'walk':
        return { ...at, walk: walkNamed(at.walk) }
      case 'union':
        return {
          ...at,
          parts: at.parts.map(part => ({ ...part, walk: walkNamed(part.walk) })),
        }
      case 'reach':
        return { ...at, roots: tries(at.roots), collect: tries(at.collect) }
    }
  }
  const { rebinding } = described
  return {
    name: described.name,
    version: described.version,
    inputTypeMember: described.inputTypeMember,
    rules: described.rules,
    kinds,
    kindIndex: new Map(kinds.map(kind => [kind.name, kind.index])),
    blocks: described.blocks,
    declarations: recordBlock(described.declarations),
    chunks: recordBlock(described.chunks),
    overlays: recordBlock(described.overlays),
    walks,
    subjects: new Map(
      described.subjects.map(subject => [subject.name, { ...subject, levels: subject.levels.map(level) }]),
    ),
    rebinding: rebinding === null ? undefined : {
      match: new Map(
        rebinding.match.map(({ kind, ...match }): [number, GraphMatch] => [
          kind,
          'position' in match ? { position: true } : { identity: match.identity, via: match.via ?? undefined },
        ]),
      ),
      via: new Map(rebinding.via.map(({ kind, slot }) => [kind, slot])),
      prefixes: new Set(rebinding.prefixes),
    },
    extensions: described.extensions.map(({ name, rule, params }) => ({
      name,
      rule,
      params: new Map(params.map(param => [param.name, param.value])),
    })),
    native,
  }
}

export type GraphNamedType = {
  readonly name: string
  readonly description: string | undefined
  readonly value: GraphValueType
}

export type GraphOverlaySet = {
  readonly types: readonly GraphNamedType[]
  readonly shared: readonly string[]
  readonly overlays: readonly GraphDeclaredOverlay[]
}

/** `subjects` are the subject kinds of the graph spec the set is for. */
export function compileOverlaySet(
  json: unknown,
  subjects: readonly string[],
): GraphOverlaySet {
  const set = object(json, 'overlay set')
  const typed = new Map(
    set['types'] === undefined ? [] : entries(set['types'], 'types'),
  )
  const shared =
    set['shared'] === undefined ? [] : texts(set['shared'], 'shared')
  for (const name of shared) {
    if (!typed.has(name)) {
      fail('shared', `names no type ${name}`)
    }
    refuseSlash(name, `shared ${name}`)
  }
  const declared: DeclaredTypes = { types: typed, shared: new Set(shared) }
  const types = [...typed].map(([name, value]): GraphNamedType => {
    const where = `type ${name}`
    const description = object(value, where)['description']
    return {
      name,
      description:
        description === undefined
          ? undefined
          : text(description, `${where}.description`),
      value: valueType(value, setResolver(declared, new Set([name])), where),
    }
  })
  const names = new Set<string>()
  const overlays = list(set['overlays'], 'overlays').map(
    (entry): GraphDeclaredOverlay => {
      const spec = object(entry, 'overlay')
      const name = text(spec['name'], 'overlay.name')
      const where = `overlay ${name}`
      if (names.has(name)) {
        fail(where, 'is named twice')
      }
      if (declared.shared.has(name)) {
        fail(where, 'is named as a shared type')
      }
      refuseSlash(name, where)
      names.add(name)
      if (spec['merge'] !== undefined && spec['merge'] !== 'agree') {
        fail(where, 'has no merge rule but agree')
      }
      const subject = text(spec['subject'], `${where}.subject`)
      if (!subjects.includes(subject)) {
        fail(where, `has no subject kind ${subject}`)
      }
      const value = valueType(
        spec['value'],
        setResolver(declared, new Set()),
        `${where}.value`,
      )
      const repeatable = flag(spec['repeatable'], `${where}.repeatable`, false)
      if (!repeatable && isGraphUnion(value)) {
        fail(`${where}.value`, 'is a union, which no record of its own holds')
      }
      return {
        name,
        subject,
        repeatable,
        value,
        merge: 'agree',
        written: flag(spec['written'], `${where}.written`, true),
      }
    },
  )
  return { types, shared, overlays }
}

/** Descriptions dropped. */
export type GraphTypeJson = {
  readonly json: unknown
  readonly named: ReadonlyMap<string, GraphNamedValueType>
}

export function graphTypeJson(type: GraphValueType): GraphTypeJson {
  const named = new Map<string, GraphNamedValueType>()
  const json = (at: GraphValueType): unknown => {
    switch (at.type) {
      case 'ref':
      case 'shared': {
        const known = named.get(at.name)
        if (known && !sameGraphValueType(known, at)) {
          throw new Error(`A type names two types ${at.name}`)
        }
        named.set(at.name, at)
        return { ref: at.name }
      }
      case 'enum':
        return { type: at.type, values: [...at.values] }
      case 'map':
        return { type: at.type, values: json(at.values) }
      case 'list':
        return { type: at.type, items: json(at.items) }
      case 'union':
        return {
          type: at.type,
          alternatives: Object.fromEntries(
            [...at.alternatives].map(([name, alternative]) => [name, json(alternative)]),
          ),
        }
      case 'object': {
        const required = [...new Set(at.required)].sort(compareCodeUnits)
        return {
          type: at.type,
          properties: Object.fromEntries(
            [...at.properties].map(([name, property]) => [name, json(property)]),
          ),
          ...(required.length ? { required } : {}),
        }
      }
      default:
        return { type: at.type }
    }
  }
  return { json: json(type), named }
}

export function compileGraphDeclaredType(
  json: unknown,
  use: (name: string) => GraphNamedValueType | undefined,
): GraphValueType {
  return valueType(
    json,
    (name, where) => use(name) ?? fail(where, `names no type ${name} it uses`),
    'value',
    true,
  )
}

export function isGraphUnion(type: GraphValueType): boolean {
  return type.type === 'union' || (type.type === 'ref' && isGraphUnion(type.value))
}

type GraphUnionType = Extract<GraphValueType, { type: 'union' }>

const alternativeChecks = new WeakMap<GraphUnionType, ((value: unknown) => boolean)[]>()

/** The first of a union's alternatives that accepts `value` (§8 Union), or -1. */
export function graphAlternativeOf(union: GraphUnionType, value: unknown): number {
  let checks = alternativeChecks.get(union)
  if (!checks) {
    checks = [...union.alternatives.values()].map(graphValueCheck)
    alternativeChecks.set(union, checks)
  }
  return checks.findIndex(check => check(value))
}

// Chunk names (§8) start with their owner's name and a `/`.
function refuseSlash(name: string, where: string): void {
  if (name.includes('/')) {
    fail(where, 'has a / in its name')
  }
}

export function graphOverlayType(
  set: GraphOverlaySet,
  name: string,
): GraphValueType {
  const overlay = set.overlays.find(candidate => candidate.name === name)
  if (!overlay) {
    throw new Error(`The overlay set has no overlay ${name}`)
  }
  return overlay.value
}

export function graphSharedType(
  set: GraphOverlaySet,
  name: string,
): GraphValueType {
  const type = set.shared.includes(name)
    ? set.types.find(candidate => candidate.name === name)
    : undefined
  if (!type) {
    throw new Error(`The overlay set has no shared type ${name}`)
  }
  return type.value
}

export function graphSharedCheck(
  set: GraphOverlaySet,
  name: string,
): (value: unknown) => boolean {
  return graphValueCheck(graphSharedType(set, name))
}

export function sameGraphValueType(
  x: GraphValueType,
  y: GraphValueType,
): boolean {
  switch (x.type) {
    case 'ref':
    case 'shared':
      return (
        y.type === x.type &&
        y.name === x.name &&
        sameGraphValueType(x.value, y.value)
      )
    case 'enum':
      return (
        y.type === 'enum' &&
        y.values.length === x.values.length &&
        x.values.every((value, at) => y.values[at] === value)
      )
    case 'map':
      return y.type === 'map' && sameGraphValueType(x.values, y.values)
    case 'list':
      return y.type === 'list' && sameGraphValueType(x.items, y.items)
    case 'union':
      return (
        y.type === 'union' &&
        y.alternatives.size === x.alternatives.size &&
        [...x.alternatives].every(([name, alternative], at) => {
          const other = [...y.alternatives][at]
          return other?.[0] === name && sameGraphValueType(alternative, other[1])
        })
      )
    case 'object':
      return (
        y.type === 'object' &&
        y.properties.size === x.properties.size &&
        y.required.length === x.required.length &&
        x.required.every(name => y.required.includes(name)) &&
        [...x.properties].every(([name, property]) => {
          const other = y.properties.get(name)
          return other !== undefined && sameGraphValueType(property, other)
        })
      )
    default:
      return y.type === x.type
  }
}

export function graphOverlayCheck(
  set: GraphOverlaySet,
  name: string,
): (value: unknown) => boolean {
  return graphValueCheck(graphOverlayType(set, name))
}

/** A member's type, and its step in a path (§8 Spot): empty for a map's. */
export function graphMemberType(
  type: Extract<GraphValueType, { type: 'map' | 'object' }>,
  key: string,
): { readonly type: GraphValueType; readonly step: string } | undefined {
  if (type.type === 'map') {
    return { type: type.values, step: '' }
  }
  const below = type.properties.get(key)
  return below && { type: below, step: key }
}

const structuredTypes = new WeakMap<GraphValueType, boolean>()

// Whether a value of the type may hold a list or a shared value.
export function graphValueStructured(type: GraphValueType): boolean {
  switch (type.type) {
    case 'list':
    case 'shared':
      return true
    case 'ref':
    case 'map':
    case 'object':
    case 'union':
      break
    default:
      return false
  }
  let found = structuredTypes.get(type)
  if (found === undefined) {
    found = holdsStructure(type)
    structuredTypes.set(type, found)
  }
  return found
}

function holdsStructure(type: GraphValueType): boolean {
  switch (type.type) {
    case 'ref':
      return graphValueStructured(type.value)
    case 'map':
      return graphValueStructured(type.values)
    case 'object':
      return [...type.properties.values()].some(graphValueStructured)
    case 'union':
      return [...type.alternatives.values()].some(graphValueStructured)
    default:
      return false
  }
}

export function isGraphHex(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]*$/.test(value)
}

function checkCost(type: GraphValueType): number {
  switch (type.type) {
    case 'string':
    case 'natural':
    case 'true':
    case 'boolean':
    case 'enum':
      return 0
    case 'hex':
      return 1
    default:
      return 2
  }
}

export function graphValueCheck(
  type: GraphValueType,
): (value: unknown) => boolean {
  switch (type.type) {
    case 'ref':
    case 'shared':
      return graphValueCheck(type.value)
    case 'string':
      return value => typeof value === 'string'
    case 'hex':
      return isGraphHex
    case 'union': {
      // Any alternative accepting will do, so the cheapest are tried first.
      const checks = [...type.alternatives.values()]
        .sort((x, y) => checkCost(x) - checkCost(y))
        .map(graphValueCheck)
      return value => checks.some(check => check(value))
    }
    case 'natural':
      return value =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0
    case 'true':
      return value => value === true
    case 'boolean':
      return value => typeof value === 'boolean'
    case 'enum': {
      const values: ReadonlySet<string> = new Set(type.values)
      return value => typeof value === 'string' && values.has(value)
    }
    case 'map': {
      const check = graphValueCheck(type.values)
      return value => isJson(value) && Object.values(value).every(check)
    }
    case 'list': {
      const check = graphValueCheck(type.items)
      return value => {
        if (!Array.isArray(value)) {
          return false
        }
        for (let at = 0; at < value.length; at++) {
          if (!(at in value) || !check(value[at])) {
            return false
          }
        }
        return true
      }
    }
    case 'json':
      return isJsonValue
    case 'object': {
      const checks = new Map(
        [...type.properties].map(([name, property]) => [
          name,
          graphValueCheck(property),
        ]),
      )
      const required: ReadonlySet<string> = new Set(type.required)
      return value => {
        if (!isJson(value)) {
          return false
        }
        let present = 0
        for (const key of Object.keys(value)) {
          const check = checks.get(key)
          const member = value[key]
          if (!check || (member !== undefined && !check(member))) {
            return false
          }
          if (member !== undefined && required.has(key)) {
            present++
          }
        }
        return present === required.size
      }
    }
  }
}

/**
 * The form a record or input of `kind` has, by which of its discriminating
 * members it holds; undefined when it has none of its kind's forms.
 */
export function graphFormOf(
  kind: GraphKind,
  has: (member: string) => boolean,
  isTrue: (member: string) => boolean,
): GraphForm | undefined {
  const { forms, discriminators } = kind
  if (forms.length === 1) {
    return forms[0]
  }
  for (const form of forms) {
    if (
      form.required.every(member => has(member)) &&
      discriminators.every(member => !has(member) || form.allowed.has(member))
    ) {
      return kind.flagNames.every((name, at) => !form.flags[at] || isTrue(name))
        ? form
        : undefined
    }
  }
  return undefined
}

/** Why a record or input of `kind` has none of its forms. */
export function graphFormFailure(
  kind: GraphKind,
  has: (member: string) => boolean,
  isTrue: (member: string) => boolean,
): string {
  const isFlag = (member: string) => kind.flagNames.includes(member)
  const variants = [
    ...new Set(
      kind.forms.flatMap(form =>
        form.required.filter(member => !isFlag(member)),
      ),
    ),
  ]
  if (variants.length && variants.filter(has).length !== 1) {
    return `names exactly one of ${variants.join(' and ')}`
  }
  const set = kind.flagNames.filter(has)
  const untrue = set.find(name => !isTrue(name))
  if (untrue !== undefined) {
    return `has ${untrue} other than true`
  }
  const sets = (form: GraphForm) =>
    kind.flagNames.filter((_, at) => form.flags[at])
  const form = kind.forms
    .filter(candidate => set.every(name => sets(candidate).includes(name)))
    .sort((a, b) => sets(a).length - sets(b).length)[0]
  if (!form || !set.length) {
    return 'has none of its forms'
  }
  const missing = sets(form).filter(name => !set.includes(name))
  if (missing.length) {
    return `is ${set.join(' and ')} only when ${missing.join(' and ')} too`
  }
  const others = kind.discriminators.filter(
    member =>
      !form.allowed.has(member) && !variants.includes(member) && !isFlag(member),
  )
  const slots = form.required.filter(member => !isFlag(member))
  const without = others.length ? ` with no ${others.join(' or ')}` : ''
  return `is ${set.join(' and ')} only as a ${slots.join(' and ')} ${kind.name}${without}`
}

export function graphKindSlot(
  spec: GraphSpec,
  kind: string,
  slot: string,
): number {
  const index = spec.kindIndex.get(kind)
  const found =
    index === undefined ? -1 : (spec.kinds[index]?.roles.indexOf(slot) ?? -1)
  if (found < 0) {
    throw new Error(`${kind} has no ${slot}`)
  }
  return found
}

