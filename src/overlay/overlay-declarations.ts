import { hash } from 'node:crypto'

import { canonicalJson, compareCodeUnits } from '../util/canonical-json.js'
import { isObject, isPosition } from '../format/document.js'
import {
  GRAPH_VALUE_TYPES,
  GraphSpecError,
  compileGraphDeclaredType,
  graphTypeJson,
  graphValueCheck,
  isGraphUnion,
} from '../graph/graph-spec.js'
import { GraphOverlayError } from './overlay-forms.js'
import {
  graphNameBreak,
  graphOverlaySpecs,
  graphSharedTypes,
  isGraphSharedSpec,
} from './overlay-registry.js'

import type {
  GraphNamedValueType,
  GraphRecordBlock,
  GraphValueType,
} from '../graph/graph-spec.js'
import type {
  GraphOverlayDeclaration,
  GraphOverlayRegistry,
} from './overlay-registry.js'

/** A declaration (§8): an overlay's, with a subject, else a named type's. */
export type GraphDeclared = {
  readonly name: string
  readonly subject: string | undefined
  readonly repeatable: boolean
  readonly shared: boolean
  // In the one spelling `graphTypeJson` writes.
  readonly value: unknown
  // By name, in code-unit order.
  readonly uses: readonly GraphDeclared[]
  readonly level: number
  // Of the members this version knows, so declarations rewriting merges have one.
  readonly digest: string
  // Of every member, unknown ones included, for W8.
  readonly exact: string
}

/** A declaration record's members by name, and those of no key it knows, by key. */
export type GraphDeclarationMembers = {
  readonly known: Readonly<Record<string, unknown>>
  readonly unknown: Readonly<Record<string, unknown>>
}

function declared(
  name: string,
  subject: string | undefined,
  repeatable: boolean,
  shared: boolean,
  value: unknown,
  uses: readonly GraphDeclared[],
  unknown: Readonly<Record<string, unknown>> = {},
): GraphDeclared {
  const sorted = [...uses].sort((x, y) => compareCodeUnits(x.name, y.name))
  const known = {
    name,
    subject,
    repeatable: repeatable || undefined,
    shared: shared || undefined,
    value,
  }
  const digest = hash('sha256', canonicalJson({ ...known, uses: sorted.map(use => use.digest) }), 'hex')
  const exact =
    Object.keys(unknown).length || sorted.some(use => use.exact !== use.digest)
      ? hash('sha256', canonicalJson({ ...known, uses: sorted.map(use => use.exact), unknown }), 'hex')
      : digest
  return {
    name,
    subject,
    repeatable,
    shared,
    value,
    uses: sorted,
    level: sorted.reduce((level, use) => Math.max(level, use.level + 1), 0),
    digest,
    exact,
  }
}

const typeDeclarations = new WeakMap<GraphNamedValueType, GraphDeclared>()

function usesOf(type: GraphValueType): { value: unknown; uses: GraphDeclared[] } {
  const { json, named } = graphTypeJson(type)
  return { value: json, uses: [...named.values()].map(typeDeclaration) }
}

function typeDeclaration(type: GraphNamedValueType): GraphDeclared {
  let found = typeDeclarations.get(type)
  if (!found) {
    const { value, uses } = usesOf(type.value)
    found = declared(type.name, undefined, false, type.type === 'shared', value, uses)
    typeDeclarations.set(type, found)
  }
  return found
}

export function graphDeclarationOf(
  name: string,
  spec: GraphOverlayDeclaration<unknown>,
): GraphDeclared {
  const { value, uses } = usesOf(spec.value)
  return isGraphSharedSpec(spec)
    ? declared(name, undefined, false, true, value, uses)
    : declared(name, spec.subject, spec.repeatable, false, value, uses)
}

function compiled(
  declaration: GraphDeclared,
  typeOf: (use: GraphDeclared) => GraphValueType,
  nameOf: (use: GraphDeclared) => string,
  asked: Set<string> = new Set(),
): GraphValueType {
  return compileGraphDeclaredType(declaration.value, name => {
    const use = declaration.uses.find(each => each.name === name)
    if (!use) {
      return undefined
    }
    asked.add(name)
    return { type: use.shared ? 'shared' : 'ref', name: nameOf(use), value: typeOf(use) }
  })
}

function typeIn(types: ReadonlyMap<GraphDeclared, GraphValueType>, use: GraphDeclared): GraphValueType {
  const type = types.get(use)
  if (!type) {
    throw new Error(`Declaration ${use.name} was not read`)
  }
  return type
}

function refused(name: string, detail: string): GraphOverlayError {
  return new GraphOverlayError('O1', name, detail)
}

/** A declaration a reader skips (E3), as the engine does; `uses` by index. */
export type GraphSkippedDeclaration = { readonly name: string; readonly subject: boolean; readonly uses: readonly number[] }

function namesUnknownType(value: unknown): boolean {
  if (!isObject(value) || 'ref' in value) {
    return false
  }
  const below = (members: unknown) => isObject(members) && Object.values(members).some(namesUnknownType)
  switch (value['type']) {
    case 'list':
      return namesUnknownType(value['items'])
    case 'map':
      return namesUnknownType(value['values'])
    case 'object':
      return below(value['properties'])
    case 'union':
      return below(value['alternatives'])
    default:
      return typeof value['type'] === 'string' && !GRAPH_VALUE_TYPES.has(value['type'])
  }
}

/** Each record by its index, checked as O1 says, and those of subject kinds or types it does not know, skipped. */
export function readGraphDeclarations(
  records: ReadonlyMap<number, GraphDeclarationMembers>,
  subjects: ReadonlyMap<string, unknown>,
  builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
): { read: Map<number, GraphDeclared>; skipped: Map<number, GraphSkippedDeclaration> } {
  const read = new Map<number, GraphDeclared>()
  const skipped = new Map<number, GraphSkippedDeclaration>()
  const types = new Map<GraphDeclared, GraphValueType>()
  for (const [at, { known, unknown }] of records) {
    const name = known['name']
    if (typeof name !== 'string') {
      throw refused('', `has a declaration, ${at}, with no name`)
    }
    const character = graphNameBreak(name)
    if (character) {
      throw refused(name, `is declared with a ${character} in its name`)
    }
    const { subject, repeatable, shared, value, uses } = known
    if (subject !== undefined && typeof subject !== 'string') {
      throw refused(name, `is declared of ${JSON.stringify(subject)}, no subject kind`)
    }
    const unknownSubject = subject !== undefined && !subjects.has(subject)
    if ((repeatable !== undefined && repeatable !== true) || (shared !== undefined && shared !== true)) {
      throw refused(name, 'is declared with a flag other than true')
    }
    if (subject === undefined ? repeatable !== undefined : shared !== undefined) {
      throw refused(name, `is declared ${subject === undefined ? 'repeatable with no subject' : 'shared with a subject'}`)
    }
    const used: GraphDeclared[] = []
    const positions: number[] = []
    let usesSkipped = false
    if (uses !== undefined) {
      const listed: unknown[] = Array.isArray(uses) && uses.length > 0 ? uses : []
      if (listed.length === 0) {
        throw refused(name, `is declared using ${JSON.stringify(uses)}, no list of declarations`)
      }
      const names = new Set<string>()
      for (const position of listed) {
        const last = positions.at(-1) ?? -1
        const index = isPosition(position) && position > last ? position : undefined
        const use = index === undefined ? undefined : read.get(index)
        const skippedUse = index === undefined ? undefined : skipped.get(index)
        const useName = use?.name ?? skippedUse?.name
        if (index === undefined || useName === undefined) {
          throw refused(name, `is declared using ${JSON.stringify(position)}, no earlier declaration in order`)
        }
        if (use ? use.subject !== undefined : skippedUse?.subject === true) {
          throw refused(name, `is declared using ${useName}, an overlay`)
        }
        if (names.has(useName)) {
          throw refused(name, `is declared using two types ${useName}`)
        }
        names.add(useName)
        positions.push(index)
        if (use) {
          used.push(use)
        } else {
          usesSkipped = true
        }
      }
    }
    if (unknownSubject || usesSkipped || namesUnknownType(value)) {
      skipped.set(at, { name, subject: subject !== undefined, uses: positions })
      continue
    }
    const declaration = declared(name, subject, repeatable === true, shared === true, value, used, unknown)
    const asked = new Set<string>()
    let type: GraphValueType
    try {
      type = compiled(declaration, use => typeIn(types, use), use => use.name, asked)
    } catch (error) {
      if (error instanceof GraphSpecError) {
        throw refused(name, `is declared with a type that does not compile: ${error.message}`)
      }
      throw error
    }
    const unasked = used.find(use => !asked.has(use.name))
    if (unasked) {
      throw refused(name, `is declared using ${unasked.name}, which its type names not`)
    }
    if (subject !== undefined && repeatable !== true && isGraphUnion(type)) {
      throw refused(name, 'is declared single-valued with a union for its value')
    }
    if (canonicalJson(graphTypeJson(type).json) !== canonicalJson(value)) {
      throw refused(name, 'is declared with a type not in its one spelling')
    }
    const builtIn = builtIns.get(name)
    if (builtIn && graphDeclarationOf(name, builtIn).digest === declaration.digest) {
      throw refused(name, 'is declared, though it is a built-in')
    }
    types.set(declaration, type)
    read.set(at, declaration)
  }
  return { read, skipped }
}

export type GraphDeclarationRecord = {
  name: string
  subject?: string
  repeatable?: true
  shared?: true
  value: unknown
  uses?: number[]
}

// In the grammar's order (§8).
function written(
  declaration: GraphDeclared,
  positionOf: (use: GraphDeclared) => number,
): GraphDeclarationRecord {
  const { name, subject, repeatable, shared, value } = declaration
  const uses = declaration.uses.map(positionOf).sort((x, y) => x - y)
  return {
    name,
    ...(subject === undefined ? {} : { subject }),
    ...(repeatable ? { repeatable } : {}),
    ...(shared ? { shared } : {}),
    value,
    ...(uses.length ? { uses } : {}),
  }
}

/** A record's members under their keys in its block; members it lacks are left out. */
export function graphKeyedRecord<T>(
  block: GraphRecordBlock,
  members: { readonly [name: string]: T | undefined },
): { [key: string]: T } {
  const out: { [key: string]: T } = {}
  for (const [name, value] of Object.entries(members)) {
    const key = block.keys.get(name)
    if (key === undefined) {
      throw new Error(`${block.name} records have no member ${name}`)
    }
    if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

export type GraphPlacedDeclarations = {
  // In block order.
  readonly records: readonly GraphDeclarationRecord[]
  position(declaration: GraphDeclared): number
}

/**
 * The declaration block (§3) of `roots` and every type they use: by level,
 * then by the canonical JSON of the record as written, under its keys.
 */
export function placeGraphDeclarations(
  roots: Iterable<GraphDeclared>,
  block: GraphRecordBlock,
): GraphPlacedDeclarations {
  const all = new Map<string, GraphDeclared>()
  const pending = [...roots]
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (!all.has(next.digest)) {
      all.set(next.digest, next)
      pending.push(...next.uses)
    }
  }
  const byLevel: GraphDeclared[][] = []
  for (const declaration of all.values()) {
    const level = byLevel[declaration.level] ?? []
    byLevel[declaration.level] = level
    level.push(declaration)
  }
  const positions = new Map<string, number>()
  const position = (declaration: GraphDeclared) => {
    const found = positions.get(declaration.digest)
    if (found === undefined) {
      throw new Error(`Declaration ${declaration.name} has no position`)
    }
    return found
  }
  const records: GraphDeclarationRecord[] = []
  for (const level of byLevel) {
    const each = (level ?? []).map(declaration => {
      const record = written(declaration, position)
      return { declaration, record, text: canonicalJson(graphKeyedRecord(block, record)) }
    })
    each.sort((x, y) => compareCodeUnits(x.text, y.text))
    for (const { declaration, record } of each) {
      positions.set(declaration.digest, records.length)
      records.push(record)
    }
  }
  return { records, position }
}

export type GraphOverlayOwner = {
  // Its spots' names start with it: a registry's name, else its name, `#` and a number.
  readonly key: string
  readonly name: string
  readonly spec: GraphOverlayDeclaration<unknown>
  // None for a built-in.
  readonly declared: GraphDeclared | undefined
  readonly registered: boolean
}

function retyped(type: GraphValueType, keyOf: (shared: string) => string): GraphValueType {
  switch (type.type) {
    case 'shared': {
      const key = keyOf(type.name)
      const value = retyped(type.value, keyOf)
      return key === type.name && value === type.value ? type : { type: 'shared', name: key, value }
    }
    case 'ref': {
      const value = retyped(type.value, keyOf)
      return value === type.value ? type : { ...type, value }
    }
    case 'list': {
      const items = retyped(type.items, keyOf)
      return items === type.items ? type : { type: 'list', items }
    }
    case 'map': {
      const values = retyped(type.values, keyOf)
      return values === type.values ? type : { type: 'map', values }
    }
    case 'union': {
      const alternatives = new Map([...type.alternatives].map(([name, below]) => [name, retyped(below, keyOf)]))
      return [...alternatives].every(([name, below]) => type.alternatives.get(name) === below)
        ? type
        : { type: 'union', alternatives }
    }
    case 'object': {
      const properties = new Map([...type.properties].map(([name, below]) => [name, retyped(below, keyOf)]))
      return [...properties].every(([name, below]) => type.properties.get(name) === below)
        ? type
        : { ...type, properties }
    }
    default:
      return type
  }
}

function checked(type: GraphValueType): (value: unknown) => value is unknown {
  const check = graphValueCheck(type)
  return (value: unknown): value is unknown => check(value)
}

/**
 * The overlays and shared types a reader or writer holds: its registry's, by
 * their names, and every other a document gives it, declared or built in, by
 * a key no registry name has.
 */
export class GraphOverlayOwners {
  private readonly byKey = new Map<string, GraphOverlayOwner>()
  private readonly byDigest = new Map<string, GraphOverlayOwner>()
  private readonly byBuiltIn = new Map<string, GraphOverlayOwner>()
  private readonly types = new Map<string, GraphValueType>()
  private readonly positions = new Map<string, number>()
  private others = 0

  private constructor(
    readonly builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
  ) {}

  static of<Values>(
    registry: GraphOverlayRegistry<Values>,
    builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
  ): GraphOverlayOwners {
    const owners = new GraphOverlayOwners(builtIns)
    for (const [name, spec] of graphOverlaySpecs(registry)) {
      owners.register(name, spec)
    }
    for (const owner of owners.byKey.values()) {
      for (const shared of graphSharedTypes(owner.spec.value).keys()) {
        if ((owners.byKey.get(shared)?.declared === undefined) !== (owner.declared === undefined)) {
          throw new Error(
            `Overlay ${owner.name} is ${owner.declared ? 'declared' : 'built in'}, but its shared type ${shared} is not`,
          )
        }
      }
    }
    return owners
  }

  private register(name: string, spec: GraphOverlayDeclaration<unknown>): void {
    const builtIn = this.builtIns.get(name)
    const declaration = graphDeclarationOf(name, spec)
    const declaredAs = builtIn && graphDeclarationOf(name, builtIn).digest === declaration.digest ? undefined : declaration
    const owner = { key: name, name, spec, declared: declaredAs, registered: true }
    this.byKey.set(name, owner)
    if (declaredAs) {
      this.byDigest.set(declaredAs.digest, owner)
      this.types.set(declaredAs.digest, spec.value)
    } else {
      this.byBuiltIn.set(name, owner)
    }
  }

  get all(): Iterable<GraphOverlayOwner> {
    return this.byKey.values()
  }

  owner(key: string): GraphOverlayOwner | undefined {
    return this.byKey.get(key)
  }

  ownerOf(key: string): GraphOverlayOwner {
    const owner = this.byKey.get(key)
    if (!owner) {
      throw new Error(`No overlay ${key}`)
    }
    return owner
  }

  spec(key: string): GraphOverlayDeclaration<unknown> | undefined {
    return this.byKey.get(key)?.spec
  }

  /** The owner of the spot `name`, a key and the steps below it. */
  ownerOfSpot(name: string): GraphOverlayOwner | undefined {
    const slash = name.indexOf('/')
    return this.byKey.get(slash < 0 ? name : name.slice(0, slash))
  }

  isBuiltIn(name: string): boolean {
    return this.builtIns.has(name)
  }

  get builtInNames(): Iterable<string> {
    return this.builtIns.keys()
  }

  builtInOf(name: string): GraphOverlayOwner | undefined {
    const found = this.byBuiltIn.get(name)
    if (found) {
      return found
    }
    const spec = this.builtIns.get(name)
    if (!spec) {
      return undefined
    }
    const keyOf = (shared: string) => this.builtInOf(shared)?.key ?? shared
    const value = retyped(spec.value, keyOf)
    const owner = this.add({
      key: this.otherKey(name),
      name,
      spec: value === spec.value ? spec : { ...spec, value },
      declared: undefined,
      registered: false,
    })
    this.byBuiltIn.set(name, owner)
    return owner
  }

  declaredOf(declaration: GraphDeclared): GraphOverlayOwner {
    const found = this.byDigest.get(declaration.digest)
    if (found) {
      return found
    }
    const type = this.typeOf(declaration)
    const isValue = checked(type)
    const spec: GraphOverlayDeclaration<unknown> =
      declaration.subject === undefined
        ? { shared: true, value: type, isValue }
        : { subject: declaration.subject, repeatable: declaration.repeatable, value: type, isValue }
    const owner = this.add({
      key: this.otherKey(declaration.name),
      name: declaration.name,
      spec,
      declared: declaration,
      registered: false,
    })
    this.byDigest.set(declaration.digest, owner)
    return owner
  }

  /** For messages only. */
  readAt(owner: GraphOverlayOwner, at: number): void {
    if (!this.positions.has(owner.key)) {
      this.positions.set(owner.key, at)
    }
  }

  written(spot: string): string {
    const owner = this.ownerOfSpot(spot)
    if (!owner) {
      return spot
    }
    const name = owner.name + spot.slice(owner.key.length)
    const at = this.positions.get(owner.key)
    return at === undefined ? name : `${name} of declaration ${at}`
  }

  writtenText(text: string): string {
    if (!text.includes('#')) {
      return text
    }
    const keys = [...this.byKey.values()]
      .filter(({ key, name }) => key !== name)
      .map(({ key }) => key)
      .sort((x, y) => y.length - x.length)
    if (!keys.length) {
      return text
    }
    const escaped = keys.map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return text.replace(new RegExp(`(?:${escaped.join('|')})(?:/[^\\s,]*)?`, 'g'), spot => this.written(spot))
  }

  writtenError(error: GraphOverlayError): GraphOverlayError {
    return new GraphOverlayError(error.rule, this.written(error.overlay), this.writtenText(error.detail))
  }

  /** `owner`, another reader's, as this one holds it. */
  adopt(owner: GraphOverlayOwner): GraphOverlayOwner {
    if (owner.declared) {
      return this.declaredOf(owner.declared)
    }
    const found = this.builtInOf(owner.name)
    if (!found) {
      throw new Error(`Overlay ${owner.name} is no built-in`)
    }
    return found
  }

  private typeOf(declaration: GraphDeclared): GraphValueType {
    const known = this.types.get(declaration.digest)
    if (known) {
      return known
    }
    const type = compiled(
      declaration,
      use => this.typeOf(use),
      use => (use.shared ? this.declaredOf(use).key : use.name),
    )
    this.types.set(declaration.digest, type)
    return type
  }

  private otherKey(name: string): string {
    return `${name}#${this.others++}`
  }

  private add(owner: GraphOverlayOwner): GraphOverlayOwner {
    this.byKey.set(owner.key, owner)
    return owner
  }
}
