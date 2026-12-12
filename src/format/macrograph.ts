import { canonicalJson, compareCodeUnits } from '../util/canonical-json.js'
import { GRAPH_MAX_DEPTH } from '../util/i-json.js'
import {
  MICRO_SBOM_NAME,
  MICRO_SBOM_SPEC,
  MICRO_SBOM_VERSION,
  isObject,
  microSBOMListFlags,
  microSBOMRole,
  microSBOMSlot,
} from './document.js'
import { TextChunks } from '../graph/graph-builder.js'
import { graphDeclarationsOf } from '../overlay/overlay.js'
import {
  GraphSubjectIndex,
  GraphTreeMeter,
  storeSubjectGraph,
} from '../overlay/subject-index.js'
import { shouldYieldEventLoop, yieldEventLoop } from '../util/yield.js'

import type {
  MicroSBOMKind,
  MicroSBOMListFlags,
  MicroSBOMRoles,
} from './document.js'
import type { MicroSBOMOverlays } from '../overlay/overlay.js'
import type {
  GraphDeclarationRecord,
  GraphDeclared,
  GraphOverlayOwners,
} from '../overlay/overlay-declarations.js'
import type { MicroSBOMSubjectKind } from '../overlay/overlay-registry.js'
import type { MicroSBOMNumbering, MicroSBOMStore } from '../store/store.js'
import type { GraphSubjectGraph } from '../overlay/subject-index.js'

const MACROGRAPH_ENCODING = 'macrograph'

export type MicroSBOMMacrographOverlays = { [name: string]: unknown }

/** A declaration record without its type, `uses` indices into `declarations`. */
export type MicroSBOMMacrographDeclaration = GraphDeclarationRecord

export type MicroSBOMMacrographPackage = {
  id: string
  overlays?: MicroSBOMMacrographOverlays
}

export type MicroSBOMMacrographPackageValues = {
  package: { id: string }
  overlays: MicroSBOMMacrographOverlays
}

export type MicroSBOMMacrographDependencyValues = {
  dependency: number
  overlays: MicroSBOMMacrographOverlays
}

export type MicroSBOMMacrographReplacement = { from: number; to: number }

export type MicroSBOMMacrographDependency =
  | { member: string; dependsOn?: number[] }
  | ({
      package: MicroSBOMMacrographPackage
      dependsOn?: number[]
    } & MicroSBOMListFlags)

// Read only as the text is written, so the macrograph is never held whole.
class LazyList<T> implements Iterable<T> {
  constructor(private readonly items: () => Iterable<T>) {}

  [Symbol.iterator](): Iterator<T> {
    return this.items()[Symbol.iterator]()
  }
}

interface Lists<T> {
  array: T[]
  lazy: LazyList<T>
}

type ListKind = keyof Lists<unknown>

type List<K extends ListKind, T> = Lists<T>[K]

type Group<K extends ListKind> = {
  name: string
  direct?: number[]
  replacements?: MicroSBOMMacrographReplacement[]
  overlays?: MicroSBOMMacrographOverlays
  uses?: List<K, MicroSBOMMacrographDependencyValues>
} & MicroSBOMListFlags

type Member<K extends ListKind> = {
  key: string
  package?: MicroSBOMMacrographPackage
  dependencyGroups?: List<K, Group<K>>
  overlays?: MicroSBOMMacrographOverlays
  dependencies?: List<K, MicroSBOMMacrographDependencyValues>
}

type Workspace<K extends ListKind> = {
  root: string
  members: List<K, Member<K>>
  dependencies?: List<K, MicroSBOMMacrographDependency>
  unreached?: number[]
  overlays?: MicroSBOMMacrographOverlays
}

type Producer<K extends ListKind> = {
  tool: string
  source?: string
  run?: string
  workspaces: List<K, Workspace<K>>
  overlays?: MicroSBOMMacrographOverlays
}

type Macrograph<K extends ListKind> = {
  spec: typeof MICRO_SBOM_NAME
  encoding: typeof MACROGRAPH_ENCODING
  version: typeof MICRO_SBOM_VERSION
  declarations?: MicroSBOMMacrographDeclaration[]
  producers: List<K, Producer<K>>
  packages?: List<K, MicroSBOMMacrographPackageValues>
}

export type MicroSBOMMacrographDependencyGroup = Group<'array'>
export type MicroSBOMMacrographMember = Member<'array'>
export type MicroSBOMMacrographWorkspace = Workspace<'array'>
export type MicroSBOMMacrographProducer = Producer<'array'>
export type MicroSBOMMacrograph = Macrograph<'array'>

/** The macrograph of §3a. */
export async function microSBOMMacrograph<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
): Promise<MicroSBOMMacrograph> {
  return macrographOf<P, Values, 'array'>(overlays, items =>
    Array.from(items()),
  )
}

/** `macrographText(await microSBOMMacrograph(overlays))` in pieces of `size`. */
export async function* macrographChunks<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
  size: number,
): AsyncGenerator<string> {
  const chunks = new TextChunks(size)
  const macrograph = await macrographOf<P, Values, 'lazy'>(
    overlays,
    items => new LazyList(items),
  )
  for (const text of layOut(macrograph)) {
    for (const chunk of chunks.write(text)) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      yield chunk
    }
  }
  yield* chunks.end()
}

/** Where `macrograph` differs from the one `overlays` writes, if anywhere. */
export async function macrographDifference<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
  macrograph: MicroSBOMMacrograph,
  meter: GraphTreeMeter,
): Promise<string | undefined> {
  const written = await macrographOf<P, Values, 'lazy'>(
    overlays,
    items => new LazyList(items),
    meter,
  )
  return difference(written, macrograph, '')
}

function difference(
  written: unknown,
  given: unknown,
  at: string,
): string | undefined {
  if (typeof written !== 'object' || written === null) {
    return written === given ? undefined : at
  }
  if (isList(written)) {
    if (!Array.isArray(given)) {
      return at
    }
    const elements: unknown[] = given
    let index = 0
    for (const element of written) {
      const found = difference(element, elements[index], `${at}[${index}]`)
      if (found !== undefined) {
        return found
      }
      index++
    }
    return index === elements.length ? undefined : `${at}[${index}]`
  }
  if (!isObject(written) || !isObject(given)) {
    return at
  }
  const names = new Set([...Object.keys(written), ...Object.keys(given)])
  for (const name of names) {
    const path = `${at}.${name}`
    const found =
      name === 'overlays'
        ? sameJson(written[name], given[name], path)
        : difference(written[name], given[name], path)
    if (found !== undefined) {
      return found
    }
  }
  return undefined
}

function sameJson(
  written: unknown,
  given: unknown,
  at: string,
): string | undefined {
  const same =
    written !== undefined &&
    given !== undefined &&
    (identical(written, given) ||
      canonicalJson(written) === canonicalJson(given))
  return same ? undefined : at
}

function identical(written: unknown, given: unknown, grouped = true): boolean {
  if (!isObject(written) || !isObject(given)) {
    return false
  }
  const names = Object.keys(written)
  return (
    names.length === Object.keys(given).length &&
    names.every(name => {
      const value = written[name]
      const other = given[name]
      if (Array.isArray(value) && Array.isArray(other)) {
        const elements: unknown[] = other
        return (
          value.length === elements.length &&
          value.every((element, index) => element === elements[index])
        )
      }
      return (
        Object.hasOwn(given, name) &&
        (value === other || (grouped && identical(value, other, false)))
      )
    })
  )
}

async function macrographOf<P, Values, K extends ListKind>(
  overlays: MicroSBOMOverlays<P, Values>,
  list: Lister<K>,
  meter = new GraphTreeMeter(),
): Promise<Macrograph<K>> {
  overlays.refuseUnknown()
  const { store } = overlays
  const numbering = await store.numbering()
  const graph = storeSubjectGraph(store, numbering)
  const keys = overlays.writtenKeys
  const placed = graphDeclarationsOf(MICRO_SBOM_SPEC, overlays.owners, keys)
  const writer = new MacrographWriter(
    store,
    numbering,
    treeView(graph),
    await subjectValues(
      overlays,
      keys,
      macrographKeys(overlays.owners, keys, placed.position),
      graph,
      numbering,
      meter,
    ),
    list,
  )
  return writer.macrograph([...placed.records])
}

// Each overlay's name, or, for a declared one sharing its name with a built-in
// or another declared one, its name, `#` and its declaration's index (§3a).
export function macrographKeys(
  owners: GraphOverlayOwners,
  keys: readonly string[],
  index: (declared: GraphDeclared) => number,
): Map<string, string> {
  const declaredNames = new Map<string, number>()
  for (const key of keys) {
    const { name, declared } = owners.ownerOf(key)
    if (declared) {
      declaredNames.set(name, (declaredNames.get(name) ?? 0) + 1)
    }
  }
  return new Map(
    keys.map(key => {
      const { name, declared } = owners.ownerOf(key)
      const clashes =
        declared &&
        (owners.isBuiltIn(name) || (declaredNames.get(name) ?? 0) > 1)
      return [key, clashes ? `${name}#${index(declared)}` : name]
    }),
  )
}

type Lister<K extends ListKind> = <T>(items: () => Iterable<T>) => List<K, T>

function* mapped<T, U>(
  items: Iterable<T>,
  map: (item: T) => U,
): Generator<U> {
  for (const item of items) {
    yield map(item)
  }
}

// By subject kind, by the subject's path without its last position, by that
// position, ascending.
type SubjectValues = Map<
  string,
  Map<string, Map<number, MicroSBOMMacrographOverlays>>
>

async function subjectValues<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
  keys: readonly string[],
  macroKeys: ReadonlyMap<string, string>,
  graph: GraphSubjectGraph,
  numbering: MicroSBOMNumbering,
  meter: GraphTreeMeter,
): Promise<SubjectValues> {
  const index = new GraphSubjectIndex(graph, meter, MICRO_SBOM_SPEC)
  type Named = {
    name: string
    macroKey: string
    repeatable: boolean
    space: Namespaced | undefined
  }
  const named = new Set<string>([
    ...Object.keys(overlays.registry),
    ...keys.map(key => overlays.ownerOf(key).name),
  ])
  for (const name of named) {
    const space = namespaceOf(name)
    if (space && named.has(space.namespace)) {
      throw new Error(
        `Overlay ${space.namespace} is named as the namespace of ${name}, so a macrograph cannot group them`,
      )
    }
  }
  const names = new Map<string, Named[]>()
  for (const name of keys) {
    const { subject, repeatable } = overlays.overlaySpec(name)
    const macroKey = macroKeys.get(name) ?? name
    const space = namespaceOf(macroKey)
    const ofKind = names.get(subject) ?? []
    ofKind.push({ name, macroKey, repeatable, space })
    names.set(subject, ofKind)
  }
  const values: SubjectValues = new Map()
  for (const [kind, ofKind] of names) {
    const byPrefix = new Map<string, Map<number, MicroSBOMMacrographOverlays>>()
    values.set(kind, byPrefix)
    const written = new Map(ofKind.map(({ name }) => [name, 0]))
    await index.forEach(kind, path => {
      const nodes = path.map(position => numbering.node(position))
      const found: MicroSBOMMacrographOverlays = {}
      for (const { name, macroKey, repeatable, space } of ofKind) {
        const values = overlays.valuesOf(name, nodes)
        if (values.length === 0) {
          continue
        }
        const value = repeatable ? values : values[0]
        if (space) {
          const group = Object.hasOwn(found, space.namespace)
            ? found[space.namespace]
            : undefined
          defineMember(
            isObject(group) ? group : defineMember(found, space.namespace, {}),
            space.member,
            value,
          )
        } else {
          defineMember(found, macroKey, value)
        }
        written.set(name, (written.get(name) ?? 0) + 1)
      }
      if (Object.keys(found).length === 0) {
        return
      }
      const prefix = path.slice(0, -1).join(',')
      let byLast = byPrefix.get(prefix)
      if (!byLast) {
        byLast = new Map()
        byPrefix.set(prefix, byLast)
      }
      byLast.set(path.at(-1) ?? -1, found)
    })
    for (const [prefix, byLast] of byPrefix) {
      byPrefix.set(prefix, new Map([...byLast].sort(([x], [y]) => x - y)))
    }
    for (const [name, count] of written) {
      if (count !== overlays.size(name)) {
        throw new Error(
          `Overlay ${name} has ${overlays.size(name) - count} values for subjects the document has no ${kind} for`,
        )
      }
    }
  }
  return values
}

type Namespaced = { namespace: string; member: string }

function namespaceOf(name: string): Namespaced | undefined {
  const dot = name.indexOf('.')
  return dot < 0
    ? undefined
    : { namespace: name.slice(0, dot), member: name.slice(dot + 1) }
}

function defineMember<T>(object: MicroSBOMMacrographOverlays, name: string, value: T): T {
  if (name === '__proto__') {
    // Assigning would set the prototype.
    Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true })
  } else {
    object[name] = value
  }
  return value
}

const SPEC = MICRO_SBOM_SPEC

const WORKSPACE_ROOT = microSBOMSlot('workspace', 'root')

type TreeView = {
  readonly size: number
  readonly producers: readonly number[]
  workspaces(producer: number): ArrayLike<number>
  members(workspace: number): ArrayLike<number>
  unreached(workspace: number): ArrayLike<number>
  memberPackage(member: number): number | undefined
  groups(member: number): ArrayLike<number>
  direct(group: number): ArrayLike<number>
  replacements(group: number): ReadonlyMap<number, number>
  dependsOn(dependency: number): ArrayLike<number>
  dependencyPackage(dependency: number): number | undefined
}

// This macrograph is a view of MicroSBOM's own kinds, so it names them.
function treeView(graph: GraphSubjectGraph): TreeView {
  const walk = SPEC.walks.get('group')
  if (!walk) {
    throw new Error('The spec has no group walk')
  }
  const of = <Kind extends MicroSBOMKind>(
    kind: Kind,
    role: MicroSBOMRoles[Kind],
  ) => {
    const at = microSBOMRole(kind, role)
    return (node: number) => graph.targets(node, at)
  }
  const kind = (name: MicroSBOMKind) => SPEC.kindIndex.get(name) ?? -1
  const memberPackage = of('member', 'package')
  const subject = of('dependency', 'subject')
  const pkg = kind('package')
  return {
    size: graph.size,
    producers: graph.block(kind('producer')),
    workspaces: of('producer', 'workspaces'),
    members: of('workspace', 'members'),
    unreached: of('workspace', 'unreached'),
    memberPackage: member => memberPackage(member)[0],
    groups: of('member', 'dependencyGroups'),
    direct: of('dependencyGroup', 'direct'),
    replacements: group => graph.rewrites(group, walk),
    dependsOn: of('dependency', 'dependsOn'),
    dependencyPackage: dependency => {
      const [target] = Array.from(subject(dependency))
      return target !== undefined && graph.kindOf(target) === pkg
        ? target
        : undefined
    },
  }
}
// Both dependency forms keep their package or member in this slot.
const DEPENDENCY_SUBJECT = microSBOMSlot('dependency', 'package')

const NO_VALUES: ReadonlyMap<number, MicroSBOMMacrographOverlays> = new Map()

// By workspace, by the member or dependency whose package object holds them.
type Placed = ReadonlyMap<number, ReadonlyMap<number, MicroSBOMMacrographOverlays>>

type Prepared = {
  readonly at: number
  readonly members: readonly number[]
  readonly keys: ReadonlyMap<number, string>
  readonly root: string
  readonly order: readonly number[]
  readonly localOf: (dependency: number) => number
}

class MacrographWriter<P, K extends ListKind> {
  private readonly reachedIn: Uint32Array
  private turn = 0
  // A lazy list is read again for each line it may fit on.
  private prepared: Prepared | undefined
  private placement: { readonly at: number; readonly placed: Placed } | undefined

  constructor(
    private readonly store: MicroSBOMStore<P>,
    private readonly numbering: MicroSBOMNumbering,
    private readonly graph: TreeView,
    private readonly values: SubjectValues,
    private readonly list: Lister<K>,
  ) {
    this.reachedIn = new Uint32Array(graph.size)
  }

  macrograph(declarations: MicroSBOMMacrographDeclaration[]): Macrograph<K> {
    const packages = this.packageValues()
    return {
      spec: MICRO_SBOM_NAME,
      encoding: MACROGRAPH_ENCODING,
      version: MICRO_SBOM_VERSION,
      ...(declarations.length ? { declarations } : {}),
      producers: this.list(() =>
        mapped(this.graph.producers, producer => this.producer(producer)),
      ),
      ...(packages ? { packages } : {}),
    }
  }

  private producer(at: number): Producer<K> {
    const tool = this.required(at, 'tool')
    const source = this.identity(at, 'source')
    const run = this.identity(at, 'run')
    const workspaces = Array.from(this.graph.workspaces(at))
    const overlays = this.overlaysOf('producer', [], at)
    const placed = this.placed(at, workspaces)
    return {
      tool,
      ...(source === undefined ? {} : { source }),
      ...(run === undefined ? {} : { run }),
      workspaces: this.list(() =>
        mapped(workspaces, workspace =>
          this.workspace([at], workspace, placed.get(workspace)),
        ),
      ),
      ...(overlays ? { overlays } : {}),
    }
  }

  private placed(producer: number, workspaces: readonly number[]): Placed {
    if (this.placement?.at === producer) {
      return this.placement.placed
    }
    const values = this.under('producerPackage', [producer])
    const placed = new Map<number, Map<number, MicroSBOMMacrographOverlays>>()
    const seen = new Set<number>()
    for (const workspace of values.size ? workspaces : []) {
      const here = new Map<number, MicroSBOMMacrographOverlays>()
      const place = (pkg: number | undefined, node: number) => {
        if (pkg === undefined || seen.has(pkg)) {
          return
        }
        seen.add(pkg)
        const found = values.get(pkg)
        if (found) {
          here.set(node, found)
        }
      }
      const { members, order } = this.prepare(workspace)
      for (const member of members) {
        place(this.graph.memberPackage(member), member)
      }
      for (const dependency of order) {
        place(this.graph.dependencyPackage(dependency), dependency)
      }
      placed.set(workspace, here)
    }
    this.placement = { at: producer, placed }
    return placed
  }

  private packageValues(): List<K, MicroSBOMMacrographPackageValues> | undefined {
    const values = this.under('package', [])
    if (!values.size) {
      return undefined
    }
    return this.list(() =>
      mapped(values, ([pkg, overlays]) => ({
        package: this.package(pkg),
        overlays,
      })),
    )
  }

  private workspace(
    prefix: readonly number[],
    at: number,
    placed: ReadonlyMap<number, MicroSBOMMacrographOverlays> | undefined,
  ): Workspace<K> {
    const path = [...prefix, at]
    const { members, keys, root, order, localOf } = this.prepare(at)
    const unreached = Array.from(this.graph.unreached(at), localOf)
    const overlays = this.overlaysOf('workspace', prefix, at)
    return {
      root,
      members: this.list(() =>
        mapped(members, member =>
          this.member(path, member, localOf, placed?.get(member)),
        ),
      ),
      ...(order.length
        ? {
            dependencies: this.list(() =>
              mapped(order, dependency =>
                this.dependency(
                  at,
                  dependency,
                  keys,
                  localOf,
                  placed?.get(dependency),
                ),
              ),
            ),
          }
        : {}),
      ...(unreached.length ? { unreached } : {}),
      ...(overlays ? { overlays } : {}),
    }
  }

  private prepare(at: number): Prepared {
    if (this.prepared?.at === at) {
      return this.prepared
    }
    const members = Array.from(this.graph.members(at))
    const keys = new Map(
      members.map(member => [member, this.required(member, 'key')]),
    )
    const root = keys.get(this.target(at, WORKSPACE_ROOT))
    if (root === undefined) {
      throw new Error(`W3: workspace ${at}'s root is not its member`)
    }
    const order = this.reached(at, members)
    const local = new Map(order.map((dependency, index) => [dependency, index]))
    const localOf = (dependency: number) => {
      const index = local.get(dependency)
      if (index === undefined) {
        throw new Error(`Dependency ${dependency} is not in workspace ${at}`)
      }
      return index
    }
    this.prepared = { at, members, keys, root, order, localOf }
    return this.prepared
  }

  private dependency(
    workspace: number,
    at: number,
    keys: ReadonlyMap<number, string>,
    localOf: (dependency: number) => number,
    values: MicroSBOMMacrographOverlays | undefined,
  ): MicroSBOMMacrographDependency {
    const dependsOn = Array.from(this.graph.dependsOn(at), localOf)
    const rest = dependsOn.length ? { dependsOn } : {}
    const pkg = this.graph.dependencyPackage(at)
    if (pkg !== undefined) {
      return {
        package: this.package(pkg, values),
        ...this.listFlags(at),
        ...rest,
      }
    }
    const member = this.target(at, DEPENDENCY_SUBJECT)
    const key = keys.get(member)
    if (key === undefined) {
      throw new Error(
        `W3b: dependency ${at} names member ${member}, not of workspace ${workspace}`,
      )
    }
    return { member: key, ...rest }
  }

  // In document order: children first, except within a cycle.
  private reached(workspace: number, members: readonly number[]): number[] {
    const turn = ++this.turn
    const reached: number[] = []
    const reach = (dependencies: ArrayLike<number>) => {
      for (const dependency of Array.from(dependencies)) {
        if (this.reachedIn[dependency] !== turn) {
          this.reachedIn[dependency] = turn
          reached.push(dependency)
        }
      }
    }
    reach(this.graph.unreached(workspace))
    for (const member of members) {
      for (const group of Array.from(this.graph.groups(member))) {
        reach(this.graph.direct(group))
        for (const [from, to] of this.graph.replacements(group)) {
          reach([from, to])
        }
      }
    }
    for (let next = 0; next < reached.length; next++) {
      reach(this.graph.dependsOn(reached[next] ?? -1))
    }
    return reached.sort((x, y) => x - y)
  }

  private member(
    prefix: readonly number[],
    at: number,
    localOf: (dependency: number) => number,
    values: MicroSBOMMacrographOverlays | undefined,
  ): Member<K> {
    const path = [...prefix, at]
    const pkg = this.graph.memberPackage(at)
    const groups = Array.from(this.graph.groups(at))
    const overlays = this.overlaysOf('member', prefix, at)
    const dependencies = this.dependencyValues(
      'memberDependency',
      path,
      localOf,
    )
    return {
      key: this.required(at, 'key'),
      ...(pkg === undefined ? {} : { package: this.package(pkg, values) }),
      ...(groups.length
        ? {
            dependencyGroups: this.list(() =>
              mapped(groups, group => this.group(path, group, localOf)),
            ),
          }
        : {}),
      ...(overlays ? { overlays } : {}),
      ...(dependencies ? { dependencies } : {}),
    }
  }

  private group(
    prefix: readonly number[],
    at: number,
    localOf: (dependency: number) => number,
  ): Group<K> {
    const path = [...prefix, at]
    const direct = Array.from(this.graph.direct(at), localOf)
    const replacements = Array.from(
      this.graph.replacements(at),
      ([from, to]) => ({ from: localOf(from), to: localOf(to) }),
    ).sort((x, y) => x.from - y.from)
    const overlays = this.overlaysOf('group', prefix, at)
    const uses = this.dependencyValues('use', path, localOf)
    return {
      name: this.required(at, 'name'),
      ...this.listFlags(at),
      ...(direct.length ? { direct } : {}),
      ...(replacements.length ? { replacements } : {}),
      ...(overlays ? { overlays } : {}),
      ...(uses ? { uses } : {}),
    }
  }

  private listFlags(at: number): MicroSBOMListFlags {
    const flags = this.store.flagsOf(this.numbering.node(at))
    return microSBOMListFlags({
      unresolved: flags.includes('unresolved'),
      incomplete: flags.includes('incomplete'),
    })
  }

  private dependencyValues(
    kind: 'use' | 'memberDependency',
    prefix: readonly number[],
    localOf: (dependency: number) => number,
  ): List<K, MicroSBOMMacrographDependencyValues> | undefined {
    const values = this.under(kind, prefix)
    if (!values.size) {
      return undefined
    }
    return this.list(() =>
      mapped(values, ([dependency, overlays]) => ({
        dependency: localOf(dependency),
        overlays,
      })),
    )
  }

  private package(
    at: number,
    overlays?: MicroSBOMMacrographOverlays,
  ): MicroSBOMMacrographPackage {
    const id = this.required(at, 'id')
    return overlays ? { id, overlays } : { id }
  }

  private identity(at: number, field: string): string | undefined {
    return this.store.identity(this.numbering.node(at), field)
  }

  private required(at: number, field: string): string {
    const value = this.identity(at, field)
    if (value === undefined) {
      throw new Error(`Record ${at} has no ${field}`)
    }
    return value
  }

  private target(at: number, slot: number): number {
    const [target] = this.store.targetsOf(this.numbering.node(at), slot)
    if (target === undefined) {
      throw new Error(`Record ${at} has no edge in slot ${slot}`)
    }
    return this.numbering.position(target)
  }

  private overlaysOf(
    kind: MicroSBOMSubjectKind,
    prefix: readonly number[],
    at: number,
  ): MicroSBOMMacrographOverlays | undefined {
    return this.under(kind, prefix).get(at)
  }

  private under(
    kind: MicroSBOMSubjectKind,
    prefix: readonly number[],
  ): ReadonlyMap<number, MicroSBOMMacrographOverlays> {
    return this.values.get(kind)?.get(prefix.join(',')) ?? NO_VALUES
  }
}

const WIDTH = 80

/**
 * JSON, each object and list on one line where it fits in 80 columns.
 * Overlay values have their members in code-unit order, whatever order the
 * host gave them in.
 */
export function macrographText(macrograph: MicroSBOMMacrograph): string {
  return [...layOut(macrograph)].join('')
}

// A JS object lists integer-like keys first, so only the writer can put
// members in code-unit order.
function sortsBelow(sorted: boolean, name: string | undefined): boolean {
  return sorted || name === 'overlays' || name === 'value'
}

function isList(value: object): value is readonly unknown[] | LazyList<unknown> {
  return Array.isArray(value) || value instanceof LazyList
}

type Entry = readonly [string | undefined, unknown]

type BlockFrame = {
  readonly entries: Iterator<Entry>
  readonly sorted: boolean
  readonly list: boolean
  readonly indent: string
  readonly depth: number
  // Read ahead: a member's comma counts in its line.
  held: Entry | undefined
  first: boolean
}

function* layOut(root: object): Generator<string> {
  const stack: BlockFrame[] = []
  const place = (
    value: unknown,
    sorted: boolean,
    room: number,
    indent: string,
    depth: number,
  ): string => {
    if (typeof value !== 'object' || value === null) {
      return canonicalJson(value)
    }
    if (depth === GRAPH_MAX_DEPTH) {
      throw new TypeError(`A macrograph nests deeper than ${GRAPH_MAX_DEPTH}`)
    }
    const line = oneLine(value, sorted, room)
    if (line !== undefined) {
      return line
    }
    const list = isList(value)
    const entries = membersOf(value, sorted)[Symbol.iterator]()
    const next = entries.next()
    if (next.done) {
      return list ? '[]' : '{}'
    }
    const held = next.value
    stack.push({ entries, sorted, list, indent, depth, held, first: true })
    return list ? '[' : '{'
  }
  yield place(root, false, WIDTH, '', 0)
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const { held, sorted, indent, depth } = frame
    if (!held) {
      stack.pop()
      yield `\n${indent}${frame.list ? ']' : '}'}`
      continue
    }
    const next = frame.entries.next()
    frame.held = next.done ? undefined : next.value
    const [name, member] = held
    const inner = `${indent}  `
    const key = name === undefined ? '' : `${canonicalJson(name)}: `
    const lead = `${frame.first ? '\n' : ',\n'}${inner}${key}`
    frame.first = false
    const below = sortsBelow(sorted, name)
    const room = WIDTH - inner.length - key.length - (next.done ? 0 : 1)
    yield lead + place(member, below, room, inner, depth + 1)
  }
  yield '\n'
}

// A list's elements have no name.
function membersOf(value: object, sorted: boolean): Iterable<Entry> {
  if (isList(value)) {
    return mapped(value, (element): Entry => [undefined, element])
  }
  const entries = Object.entries(value).filter(([, member]) => {
    return member !== undefined
  })
  return sorted ? entries.sort(([x], [y]) => compareCodeUnits(x, y)) : entries
}

// Stops at `room`, so laying out a large document stays linear.
function oneLine(
  value: unknown,
  sorted: boolean,
  room: number,
): string | undefined {
  if (typeof value !== 'object' || value === null) {
    const text = canonicalJson(value)
    return text.length <= room ? text : undefined
  }
  if (room < 2) {
    return undefined
  }
  const list = isList(value)
  let text = ''
  let used = list ? 2 : 4
  const add = (name: string | undefined, member: unknown) => {
    const key = name === undefined ? '' : `${canonicalJson(name)}: `
    const lead = (text ? ', ' : '') + key
    const left = room - used - lead.length
    const written = oneLine(member, sortsBelow(sorted, name), left)
    if (written === undefined) {
      return false
    }
    text += lead + written
    used += lead.length + written.length
    return true
  }
  if (list) {
    for (const element of value) {
      if (!add(undefined, element)) {
        return undefined
      }
    }
    return `[${text}]`
  }
  for (const [name, member] of membersOf(value, sorted)) {
    if (!add(name, member)) {
      return undefined
    }
  }
  return text ? `{ ${text} }` : '{}'
}

