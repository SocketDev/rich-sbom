import {
  MICRO_SBOM_NAME,
  MICRO_SBOM_SPEC,
  MICRO_SBOM_VERSION,
  isObject,
  isPosition,
  microSBOMListFlags,
} from './document.js'
import { addUnknownParts, graphUnknownRefusal, refuseGraphText } from '../graph/graph-builder.js'
import { GraphTextError } from '../graph/graph-errors.js'
import { macrographDifference } from './macrograph.js'
import { MicroSBOMOverlays } from '../overlay/overlay.js'
import {
  GraphOverlayOwners,
  readGraphDeclarations,
} from '../overlay/overlay-declarations.js'
import { GraphOverlayError } from '../overlay/overlay-forms.js'
import { isGraphDeclaredValue, isGraphSharedSpec } from '../overlay/overlay-registry.js'
import { MICRO_SBOM_BUILT_INS } from './micro-sbom-built-ins.js'
import { GraphTreeMeter } from '../overlay/subject-index.js'
import { MicroSBOMRecordError, MicroSBOMStore } from '../store/store.js'

import type {
  MicroSBOMMacrograph,
  MicroSBOMMacrographDeclaration,
  MicroSBOMMacrographDependency,
  MicroSBOMMacrographDependencyGroup,
  MicroSBOMMacrographDependencyValues,
  MicroSBOMMacrographMember,
  MicroSBOMMacrographOverlays,
  MicroSBOMMacrographPackage,
  MicroSBOMMacrographPackageValues,
  MicroSBOMMacrographProducer,
  MicroSBOMMacrographReplacement,
  MicroSBOMMacrographWorkspace,
} from './macrograph.js'
import type { MicroSBOMListFlags } from './document.js'
import type { GraphRewriteOptions, GraphUnknownPart } from '../graph/graph-builder.js'
import type { MicroSBOMLoadOptions } from '../overlay/overlay.js'
import type {
  GraphDeclared,
  GraphOverlayOwner,
} from '../overlay/overlay-declarations.js'
import type {
  GraphOverlayRegistry,
  MicroSBOMSubjectKind,
} from '../overlay/overlay-registry.js'
import type { MicroSBOMBatch } from '../store/store.js'

export type MicroSBOMMacrographRule =
  | 'encoding'
  | 'grammar'
  | 'unknownPackage'
  | 'notCanonical'

export class MicroSBOMMacrographError extends Error {
  constructor(
    readonly rule: MicroSBOMMacrographRule,
    message: string,
  ) {
    super(message)
  }
}

function parsedText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new GraphTextError(`Document text: is no JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The overlays of a micrograph or a macrograph, whichever `text` is. Refuses
 * a macrograph's members and overlay names it does not know, which it cannot
 * hold (E8), unless `dropUnknown`; the result lists what it dropped.
 */
export async function importMicroSBOM<P, Values>(
  text: string,
  idOf: (id: P) => string,
  registry: GraphOverlayRegistry<Values>,
  options: MicroSBOMLoadOptions & GraphRewriteOptions = {},
): Promise<MicroSBOMOverlays<P, Values>> {
  const parsed = parsedText(text)
  if (isObject(parsed) && !('encoding' in parsed)) {
    return MicroSBOMOverlays.load(text, idOf, registry, options)
  }
  if (!isObject(parsed) || parsed['encoding'] !== 'macrograph') {
    throw new MicroSBOMMacrographError(
      'encoding',
      'The text is neither a micrograph nor a macrograph',
    )
  }
  await refuseGraphText(parsed)
  const reader = new MacrographReader(
    GraphOverlayOwners.of(registry, MICRO_SBOM_BUILT_INS),
    parsed,
  )
  const macrograph = reader.macrograph()
  const refused = graphUnknownRefusal(MICRO_SBOM_SPEC.rules.unknown, reader.skipped)
  if (refused !== undefined && options.dropUnknown !== true) {
    throw new MicroSBOMRecordError('E8', refused)
  }
  const { store, values, nodeOf } = await graphOf(macrograph, reader)
  const numbered = await store.numbering()
  const meter = options.meter ?? new GraphTreeMeter(options.treeBudget)
  const written: string[] = []
  for await (const piece of store.chunks()) {
    written.push(piece)
  }
  const overlays = await MicroSBOMOverlays.load(written.join(''), idOf, registry, { meter })
  const numbering = await overlays.store.documentNumbering()
  for (const { owner, path, value } of values) {
    const nodes = path.map(ref => numbering.node(numbered.position(nodeOf(ref))))
    set(overlays, owner, nodes, value)
  }
  const merged = reader.skipped.some(({ part }) => part === 'member')
  const differs = merged ? undefined : await macrographDifference(overlays, macrograph, meter)
  if (differs !== undefined) {
    throw new MicroSBOMMacrographError(
      'notCanonical',
      `The macrograph is not the one its graph writes, at macrograph${differs}`,
    )
  }
  addUnknownParts(overlays.store.dropped, reader.skipped)
  return overlays
}

type Fields = Record<string, unknown>

class MacrographReader {
  private readonly declarations: MicroSBOMMacrographDeclaration[] | undefined
  private readonly declared: readonly GraphDeclared[]
  private readonly byName = new Map<string, GraphDeclared[]>()
  private readonly owned = new Map<string, GraphOverlayOwner | undefined>()
  private readonly names: ReadonlySet<string>
  private readonly namespaces: ReadonlySet<string>
  readonly skipped: GraphUnknownPart[] = []
  private readonly skippedTexts = new Set<string>()
  private readonly known: Known = (given, block, keys) => {
    for (const key in given) {
      if (!keys.has(key)) {
        this.skip(block === undefined ? { part: 'block', key } : { part: 'member', block, key })
      }
    }
  }

  private skip(part: GraphUnknownPart): void {
    const text = JSON.stringify(part)
    if (!this.skippedTexts.has(text)) {
      this.skippedTexts.add(text)
      this.skipped.push(part)
    }
  }

  constructor(
    private readonly owners: GraphOverlayOwners,
    private readonly given: Fields,
  ) {
    const listed = optional(given, 'declarations', '', (value, at) =>
      declaration(fields(value, at), at),
    )
    this.declarations = listed
    const { read, skipped } = readGraphDeclarations(
      new Map((listed ?? []).map((record, index) => [index, { known: { ...record }, unknown: {} }])),
      MICRO_SBOM_SPEC.subjects,
      owners.builtIns,
    )
    const refused = graphUnknownRefusal(
      MICRO_SBOM_SPEC.rules.unknown,
      [...skipped].map(([at, { name }]) => ({ part: 'declaration', at, name })),
    )
    if (refused !== undefined) {
      throw new MicroSBOMRecordError('E8', refused)
    }
    this.declared = [...read.values()]
    for (const declared of this.declared) {
      if (declared.subject !== undefined) {
        const same = this.byName.get(declared.name)
        if (same) {
          same.push(declared)
        } else {
          this.byName.set(declared.name, [declared])
        }
      }
    }
    const names = new Set<string>([...owners.builtInNames, ...this.byName.keys()])
    this.names = names
    this.namespaces = new Set(
      [...names].flatMap(name => {
        const dot = name.indexOf('.')
        return dot < 0 ? [] : [name.slice(0, dot)]
      }),
    )
  }

  // Keys of names no overlay has are skipped (E3).
  ownerOf(key: string, at: string): GraphOverlayOwner | undefined {
    if (this.owned.has(key)) {
      return this.owned.get(key)
    }
    const owner = this.ownerAt(key, at)
    this.owned.set(key, owner)
    return owner
  }

  private ownerAt(key: string, at: string): GraphOverlayOwner | undefined {
    const hash = key.indexOf('#')
    if (hash >= 0) {
      const name = key.slice(0, hash)
      const index = Number(key.slice(hash + 1))
      if (!this.names.has(name) || !isPosition(index) || String(index) !== key.slice(hash + 1)) {
        return undefined
      }
      const declared = this.declared[index]
      if (!declared || declared.name !== name || declared.subject === undefined) {
        throw shape(`${at}.overlays.${key}`, `names no declared overlay ${name}`)
      }
      return this.owners.declaredOf(declared)
    }
    const builtIn = this.owners.builtInOf(key)
    if (builtIn) {
      return builtIn
    }
    const declared = this.byName.get(key) ?? []
    if (declared.length > 1) {
      throw shape(`${at}.overlays.${key}`, `names ${declared.length} declared overlays`)
    }
    const [one] = declared
    return one && this.owners.declaredOf(one)
  }

  isName(key: string): boolean {
    const hash = key.indexOf('#')
    return this.names.has(hash < 0 ? key : key.slice(0, hash))
  }

  macrograph(): MicroSBOMMacrograph {
    const { given } = this
    if (given['spec'] !== MICRO_SBOM_NAME) {
      throw new MicroSBOMRecordError('W0', `W0: the macrograph is no ${MICRO_SBOM_NAME}`)
    }
    if (given['version'] !== MICRO_SBOM_VERSION) {
      throw new MicroSBOMRecordError(
        'E5',
        `E5: the macrograph is not of version ${MICRO_SBOM_VERSION}`,
      )
    }
    const producers = given['producers']
    if (!Array.isArray(producers)) {
      throw shape('.producers', 'is no list')
    }
    const listed: unknown[] = producers
    this.known(given, undefined, MACROGRAPH_KEYS)
    const packages = this.packageValues(given, '')
    const { declarations } = this
    return {
      spec: MICRO_SBOM_NAME,
      encoding: 'macrograph',
      version: MICRO_SBOM_VERSION,
      ...(declarations ? { declarations } : {}),
      producers: listed.map((producer, index) =>
        this.producer(producer, `.producers[${index}]`),
      ),
      ...(packages ? { packages } : {}),
    }
  }

  private producer(value: unknown, at: string): MicroSBOMMacrographProducer {
    const given = fields(value, at)
    this.known(given, 'producer', PRODUCER_KEYS)
    const source = optionalString(given, 'source', at)
    const run = optionalString(given, 'run', at)
    const overlays = this.overlays(given, at, 'producer')
    return {
      tool: string(given, 'tool', at),
      ...(source === undefined ? {} : { source }),
      ...(run === undefined ? {} : { run }),
      workspaces: required(given, 'workspaces', at, (workspace, place) =>
        this.workspace(workspace, place),
      ),
      ...(overlays ? { overlays } : {}),
    }
  }

  private workspace(value: unknown, at: string): MicroSBOMMacrographWorkspace {
    const given = fields(value, at)
    this.known(given, 'workspace', WORKSPACE_KEYS)
    const listed = given['dependencies']
    const index = indexIn(Array.isArray(listed) ? listed.length : 0)
    const dependencies = optional(given, 'dependencies', at, (entry, place) =>
      dependency(entry, place, index, this.packageIn, this.known),
    )
    const unreached = optional(given, 'unreached', at, index)
    const overlays = this.overlays(given, at, 'workspace')
    return {
      root: string(given, 'root', at),
      members: required(given, 'members', at, (member, place) =>
        this.member(member, place, index),
      ),
      ...(dependencies ? { dependencies } : {}),
      ...(unreached ? { unreached } : {}),
      ...(overlays ? { overlays } : {}),
    }
  }

  private member(value: unknown, at: string, index: Index): MicroSBOMMacrographMember {
    const given = fields(value, at)
    this.known(given, 'member', MEMBER_KEYS)
    const pkg = given['package']
    const groups = optional(given, 'dependencyGroups', at, (group, place) =>
      this.group(group, place, index),
    )
    const overlays = this.overlays(given, at, 'member')
    const dependencies = this.dependencyValues(
      given,
      'dependencies',
      at,
      'memberDependency',
      index,
    )
    return {
      key: string(given, 'key', at),
      ...(pkg === undefined ? {} : { package: this.package(pkg, `${at}.package`) }),
      ...(groups ? { dependencyGroups: groups } : {}),
      ...(overlays ? { overlays } : {}),
      ...(dependencies ? { dependencies } : {}),
    }
  }

  private group(
    value: unknown,
    at: string,
    index: Index,
  ): MicroSBOMMacrographDependencyGroup {
    const given = fields(value, at)
    this.known(given, 'dependencyGroup', GROUP_KEYS)
    const direct = optional(given, 'direct', at, index)
    const replacements = optional(
      given,
      'replacements',
      at,
      (replacement, place): MicroSBOMMacrographReplacement => {
        const pair = fields(replacement, place)
        this.known(pair, 'replacement', REPLACEMENT_KEYS)
        return {
          from: index(pair['from'], `${place}.from`),
          to: index(pair['to'], `${place}.to`),
        }
      },
    )
    const overlays = this.overlays(given, at, 'group')
    const uses = this.dependencyValues(given, 'uses', at, 'use', index)
    return {
      name: string(given, 'name', at),
      ...listFlags(given, at),
      ...(direct ? { direct } : {}),
      ...(replacements ? { replacements } : {}),
      ...(overlays ? { overlays } : {}),
      ...(uses ? { uses } : {}),
    }
  }

  private readonly packageIn = (value: unknown, at: string) => this.package(value, at)

  private package(value: unknown, at: string): MicroSBOMMacrographPackage {
    const given = fields(value, at)
    this.known(given, 'package', PACKAGE_KEYS)
    const overlays = this.overlays(given, at, 'producerPackage')
    return { id: string(given, 'id', at), ...(overlays ? { overlays } : {}) }
  }

  private packageValues(
    given: Fields,
    at: string,
  ): MicroSBOMMacrographPackageValues[] | undefined {
    return this.valuesOf(given, 'packages', at, 'package', (entry, place) => ({
      package: packageOf(entry['package'], `${place}.package`, this.known),
    }))
  }

  private dependencyValues(
    given: Fields,
    name: string,
    at: string,
    kind: 'use' | 'memberDependency',
    index: Index,
  ): MicroSBOMMacrographDependencyValues[] | undefined {
    return this.valuesOf(given, name, at, kind, (entry, place) => ({
      dependency: index(entry['dependency'], `${place}.dependency`),
    }))
  }

  private valuesOf<Subject>(
    given: Fields,
    name: string,
    at: string,
    kind: MicroSBOMSubjectKind,
    subject: (entry: Fields, at: string) => Subject,
  ): (Subject & { overlays: MicroSBOMMacrographOverlays })[] | undefined {
    const listed = optional(given, name, at, (value, place) => {
      const entry = fields(value, place)
      this.known(entry, kind, kind === 'package' ? PACKAGE_VALUE_KEYS : DEPENDENCY_VALUE_KEYS)
      const read = subject(entry, place)
      if (entry['overlays'] === undefined) {
        throw shape(`${place}.overlays`, 'is missing')
      }
      const overlays = this.overlays(entry, place, kind)
      return overlays && { ...read, overlays }
    })
    const kept = listed?.filter(entry => entry !== undefined)
    return kept?.length ? kept : undefined
  }

  // Skips overlays the document neither declares nor has built in, and those
  // writers leave out, as a micrograph's reader and writer do.
  private overlays(
    given: Fields,
    at: string,
    kind: MicroSBOMSubjectKind,
  ): MicroSBOMMacrographOverlays | undefined {
    const value = given['overlays']
    if (value === undefined) {
      return undefined
    }
    const named = Object.entries(fields(value, `${at}.overlays`))
    if (!named.length) {
      throw shape(`${at}.overlays`, 'is empty')
    }
    const kept: [string, unknown][] = []
    for (const [name, values] of named) {
      if (this.isName(name)) {
        if (this.keeps(this.ownerOf(name, at), at, kind)) {
          kept.push([name, values])
        }
      } else if (this.namespaces.has(name)) {
        const entries = isObject(values) ? Object.entries(values) : []
        if (!entries.length) {
          throw shape(`${at}.overlays.${name}`, 'is no object with members')
        }
        const members = entries.filter(([member]) => {
          const full = `${name}.${member}`
          const owner = this.ownerOf(full, at)
          if (!owner) {
            this.skip({ part: 'overlay', name: full })
          }
          return this.keeps(owner, at, kind)
        })
        if (members.length) {
          kept.push([name, Object.fromEntries(members)])
        }
      } else {
        this.skip({ part: 'overlay', name })
      }
    }
    return kept.length ? Object.fromEntries(kept) : undefined
  }

  private keeps(
    owner: GraphOverlayOwner | undefined,
    at: string,
    kind: MicroSBOMSubjectKind,
  ): boolean {
    if (!owner) {
      return false
    }
    const { name, spec } = owner
    if (isGraphSharedSpec(spec)) {
      throw new GraphOverlayError('O1', name, `is a shared type, but has a value at ${at}`)
    }
    if (spec.written === false) {
      return false
    }
    if (spec.subject !== kind) {
      throw new GraphOverlayError(
        'O1',
        name,
        `is of ${spec.subject} subjects, but has a value on a ${kind} at ${at}`,
      )
    }
    return true
  }

  // Kept overlays name an overlay, or a namespace of overlays.
  *flat(overlays: MicroSBOMMacrographOverlays): Generator<readonly [GraphOverlayOwner, unknown]> {
    for (const [name, value] of Object.entries(overlays)) {
      const owner = this.ownerOf(name, '')
      if (owner) {
        yield [owner, value]
      } else if (isObject(value)) {
        for (const [member, held] of Object.entries(value)) {
          const each = this.ownerOf(`${name}.${member}`, '')
          if (each) {
            yield [each, held]
          }
        }
      }
    }
  }
}

function declaration(given: Fields, at: string): MicroSBOMMacrographDeclaration {
  const subject = optionalString(given, 'subject', at)
  const uses = optional(given, 'uses', at, (use, place) => {
    if (!isPosition(use)) {
      throw shape(place, 'is no index')
    }
    return use
  })
  const flag = (name: string) => {
    const value = given[name]
    if (value !== undefined && value !== true) {
      throw shape(`${at}.${name}`, 'is other than true')
    }
    return value === true
  }
  const repeatable = flag('repeatable')
  const shared = flag('shared')
  if (!Object.hasOwn(given, 'value')) {
    throw shape(`${at}.value`, 'is missing')
  }
  const record: MicroSBOMMacrographDeclaration = {
    name: string(given, 'name', at),
    value: given['value'],
  }
  if (subject !== undefined) {
    record.subject = subject
  }
  if (repeatable) {
    record.repeatable = true
  }
  if (shared) {
    record.shared = true
  }
  if (uses) {
    record.uses = uses
  }
  return record
}

function shape(at: string, detail: string): MicroSBOMMacrographError {
  return new MicroSBOMMacrographError('grammar', `Macrograph${at} ${detail}`)
}

function fields(value: unknown, at: string): Fields {
  if (!isObject(value)) {
    throw shape(at, 'is no object')
  }
  return value
}

function string(given: Fields, name: string, at: string): string {
  const value = optionalString(given, name, at)
  if (value === undefined) {
    throw shape(`${at}.${name}`, 'is missing')
  }
  return value
}

function optionalString(
  given: Fields,
  name: string,
  at: string,
): string | undefined {
  const value = given[name]
  if (value !== undefined && typeof value !== 'string') {
    throw shape(`${at}.${name}`, 'is no string')
  }
  return value
}

function packageOf(value: unknown, at: string, known: Known): { id: string } {
  const given = fields(value, at)
  known(given, 'package', PACKAGE_ID_KEYS)
  return { id: string(given, 'id', at) }
}

function dependency(
  value: unknown,
  at: string,
  index: Index,
  packageIn: (value: unknown, at: string) => MicroSBOMMacrographPackage,
  known: Known,
): MicroSBOMMacrographDependency {
  const given = fields(value, at)
  known(given, 'dependency', DEPENDENCY_KEYS)
  const member = optionalString(given, 'member', at)
  const pkg = given['package']
  const flags = listFlags(given, at)
  const dependsOn = optional(given, 'dependsOn', at, index)
  const rest = dependsOn ? { dependsOn } : {}
  if ((member === undefined) === (pkg === undefined)) {
    throw new MicroSBOMRecordError(
      'W2',
      `W2: macrograph${at} names ${member === undefined ? 'neither' : 'both'} a member and a package`,
    )
  }
  if (member === undefined) {
    return { package: packageIn(pkg, `${at}.package`), ...flags, ...rest }
  }
  if (flags.unresolved) {
    throw new MicroSBOMRecordError('W2', `W2: macrograph${at} is an unresolved module`)
  }
  return { member, ...rest }
}

function listFlags(given: Fields, at: string): MicroSBOMListFlags {
  const unresolved = flag(given, 'unresolved', at)
  const incomplete = flag(given, 'incomplete', at)
  if (incomplete && !unresolved) {
    throw new MicroSBOMRecordError(
      'W2',
      `W2: macrograph${at} is incomplete only when unresolved too`,
    )
  }
  return microSBOMListFlags({ unresolved, incomplete })
}

function flag(given: Fields, name: string, at: string): boolean {
  const value = given[name]
  if (value !== undefined && value !== true) {
    throw new MicroSBOMRecordError('W2', `W2: macrograph${at}.${name} is other than true`)
  }
  return value === true
}

type Index = (value: unknown, at: string) => number

// Lists the members of `given` other than `keys`, of a `block`'s object, or of the macrograph.
type Known = (given: Fields, block: string | undefined, keys: ReadonlySet<string>) => void

const MACROGRAPH_KEYS: ReadonlySet<string> = new Set(['spec', 'encoding', 'version', 'declarations', 'producers', 'packages'])
const PRODUCER_KEYS: ReadonlySet<string> = new Set(['tool', 'source', 'run', 'workspaces', 'overlays'])
const WORKSPACE_KEYS: ReadonlySet<string> = new Set(['root', 'members', 'dependencies', 'unreached', 'overlays'])
const MEMBER_KEYS: ReadonlySet<string> = new Set(['key', 'package', 'dependencyGroups', 'overlays', 'dependencies'])
const GROUP_KEYS: ReadonlySet<string> = new Set(['name', 'unresolved', 'incomplete', 'direct', 'replacements', 'overlays', 'uses'])
const REPLACEMENT_KEYS: ReadonlySet<string> = new Set(['from', 'to'])
const PACKAGE_KEYS: ReadonlySet<string> = new Set(['id', 'overlays'])
const DEPENDENCY_KEYS: ReadonlySet<string> = new Set(['member', 'package', 'unresolved', 'incomplete', 'dependsOn'])
const PACKAGE_ID_KEYS: ReadonlySet<string> = new Set(['id'])
const PACKAGE_VALUE_KEYS: ReadonlySet<string> = new Set(['package', 'overlays'])
const DEPENDENCY_VALUE_KEYS: ReadonlySet<string> = new Set(['dependency', 'overlays'])

function indexIn(size: number): Index {
  return (index, at) => {
    if (!isPosition(index)) {
      throw shape(at, 'is no index')
    }
    if (index >= size) {
      throw new MicroSBOMRecordError(
        'W1',
        `W1: macrograph${at} is ${index}, past the workspace's ${size} dependencies`,
      )
    }
    return index
  }
}

function optional<T>(
  given: Fields,
  name: string,
  at: string,
  read: (value: unknown, at: string) => T,
): T[] | undefined {
  const value = given[name]
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw shape(`${at}.${name}`, 'is no list')
  }
  const listed: unknown[] = value
  if (!listed.length) {
    throw new MicroSBOMRecordError('W5', `W5: macrograph${at}.${name} is empty`)
  }
  return listed.map((element, index) => read(element, `${at}.${name}[${index}]`))
}

function required<T>(
  given: Fields,
  name: string,
  at: string,
  read: (value: unknown, at: string) => T,
): T[] {
  const listed = optional(given, name, at, read)
  if (!listed) {
    throw shape(`${at}.${name}`, 'is missing')
  }
  return listed
}

type Value = {
  owner: GraphOverlayOwner
  path: readonly number[]
  value: unknown
}

async function graphOf(
  macrograph: MicroSBOMMacrograph,
  reader: MacrographReader,
): Promise<{
  store: MicroSBOMStore<string>
  values: Value[]
  nodeOf: (ref: number) => number
}> {
  const store = new MicroSBOMStore((id: string) => id)
  const batch = store.batch()
  const packages = new Map<string, number>()
  const pkg = (id: string) => {
    const found = packages.get(id)
    if (found !== undefined) {
      return found
    }
    const added = batch.add({ kind: 'package', id })
    packages.set(id, added)
    return added
  }
  const values: Value[] = []
  const valued = (
    path: readonly number[],
    overlays: MicroSBOMMacrographOverlays | undefined,
  ) => {
    if (overlays) {
      for (const [owner, value] of reader.flat(overlays)) {
        values.push({ owner, path, value })
      }
    }
  }
  const producers = macrograph.producers.map(producer => {
    const at = batch.reserve()
    const workspaces = producer.workspaces.map(workspace =>
      workspaceOf(batch, pkg, valued, at, workspace),
    )
    const { tool, source, run } = producer
    batch.define(at, {
      kind: 'producer',
      tool,
      ...(source === undefined ? {} : { source }),
      ...(run === undefined ? {} : { run }),
      workspaces,
    })
    valued([at], producer.overlays)
    return at
  })
  for (const entry of macrograph.packages ?? []) {
    valued([known(packages, entry.package.id)], entry.overlays)
  }
  return { store, values, nodeOf: await batch.commit() }
}

function known(packages: ReadonlyMap<string, number>, id: string): number {
  const found = packages.get(id)
  if (found === undefined) {
    throw new MicroSBOMMacrographError(
      'unknownPackage',
      `The macrograph has values of package ${id}, which it has not`,
    )
  }
  return found
}

function workspaceOf(
  batch: MicroSBOMBatch<string>,
  pkg: (id: string) => number,
  valued: (
    path: readonly number[],
    overlays: MicroSBOMMacrographOverlays | undefined,
  ) => void,
  producer: number,
  workspace: MicroSBOMMacrographWorkspace,
): number {
  const at = batch.reserve()
  const members = workspace.members.map(() => batch.reserve())
  const keys = new Map<string, number>()
  for (const [index, { key }] of workspace.members.entries()) {
    if (keys.has(key)) {
      throw new MicroSBOMRecordError('W3c', `W3c: a workspace has two members ${key}`)
    }
    keys.set(key, nth(members, index))
  }
  const keyed = (key: string, rule: 'W3' | 'W3b') => {
    const member = keys.get(key)
    if (member === undefined) {
      throw new MicroSBOMRecordError(rule, `${rule}: a workspace has no member ${key}`)
    }
    return member
  }
  const given = workspace.dependencies ?? []
  const dependencies = given.map(() => batch.reserve())
  const dependencyAt = (index: number) => nth(dependencies, index)
  for (const [index, written] of given.entries()) {
    const ref = dependencyAt(index)
    const dependsOn = written.dependsOn?.map(dependencyAt)
    const rest = dependsOn ? { dependsOn } : {}
    if ('member' in written) {
      batch.define(ref, {
        kind: 'dependency',
        member: keyed(written.member, 'W3b'),
        ...rest,
      })
    } else {
      const node = pkg(written.package.id)
      batch.define(ref, {
        kind: 'dependency',
        package: node,
        ...microSBOMListFlags(written),
        ...rest,
      })
      valued([producer, node], written.package.overlays)
    }
  }
  const path = [producer, at]
  for (const [index, member] of workspace.members.entries()) {
    const ref = nth(members, index)
    const memberPath = [...path, ref]
    const groups = (member.dependencyGroups ?? []).map(group => {
      const direct = group.direct?.map(dependencyAt)
      const replacements = group.replacements?.map(({ from, to }) =>
        batch.add({
          kind: 'replacement',
          from: dependencyAt(from),
          to: dependencyAt(to),
        }),
      )
      const added = batch.add({
        kind: 'dependencyGroup',
        name: group.name,
        ...microSBOMListFlags(group),
        ...(direct ? { direct } : {}),
        ...(replacements ? { replacements } : {}),
      })
      valued([...memberPath, added], group.overlays)
      for (const use of group.uses ?? []) {
        valued([...memberPath, added, dependencyAt(use.dependency)], use.overlays)
      }
      return added
    })
    const node = member.package && pkg(member.package.id)
    batch.define(ref, {
      kind: 'member',
      key: member.key,
      ...(node === undefined ? {} : { package: node }),
      ...(groups.length ? { dependencyGroups: groups } : {}),
    })
    if (node !== undefined) {
      valued([producer, node], member.package?.overlays)
    }
    valued(memberPath, member.overlays)
    for (const entry of member.dependencies ?? []) {
      valued([...memberPath, dependencyAt(entry.dependency)], entry.overlays)
    }
  }
  const unreached = workspace.unreached?.map(dependencyAt)
  batch.define(at, {
    kind: 'workspace',
    root: keyed(workspace.root, 'W3'),
    members,
    ...(unreached ? { unreached } : {}),
  })
  valued(path, workspace.overlays)
  return at
}

function nth(refs: readonly number[], index: number): number {
  const ref = refs[index]
  if (ref === undefined) {
    throw new Error(`No ref ${index} of ${refs.length}`)
  }
  return ref
}

function set<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
  owner: GraphOverlayOwner,
  path: readonly number[],
  value: unknown,
): void {
  const { key } = overlays.owners.adopt(owner)
  const spec = overlays.overlaySpec(key)
  const each: unknown[] = spec.repeatable && Array.isArray(value) ? value : [value]
  if (spec.repeatable && (!Array.isArray(value) || !each.length)) {
    throw new GraphOverlayError('O3', owner.name, 'is repeatable, but a value is no list of values')
  }
  for (const one of each) {
    if (!isGraphDeclaredValue(spec, one)) {
      throw new GraphOverlayError('O3', owner.name, 'has a value its spec refuses')
    }
    overlays.stateOf(key, path, one)
  }
}
