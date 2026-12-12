import { microSBOMListFlags } from '@socketsecurity/micrograph/document'
import { LockfileWorkspace, lockfileGraph } from '@socketsecurity/micrograph/lockfile'
import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { MICRO_SBOM_OVERLAYS, defineGraphOverlayRegistry } from '@socketsecurity/micrograph/overlay-registry'
import { SOCKET_OVERLAYS } from '@socketsecurity/micrograph/socket-overlays'
import { MicroSBOMStore } from '@socketsecurity/micrograph/store'

import type { LockfileGroup, LockfileSubject } from '@socketsecurity/micrograph/lockfile'
import type {
  GraphOverlayRegistry,
  MicroSBOMLocation,
  MicroSBOMOverlayValues,
} from '@socketsecurity/micrograph/overlay-registry'
import type { MavenScope, SocketOverlayValues } from '@socketsecurity/micrograph/socket-overlays'

export type StressValues = MicroSBOMOverlayValues & SocketOverlayValues & { 'example.license': string }

export const STRESS_REGISTRY: GraphOverlayRegistry<StressValues> = defineGraphOverlayRegistry<StressValues>({
  ...MICRO_SBOM_OVERLAYS,
  ...SOCKET_OVERLAYS,
  'example.license': {
    subject: 'producerPackage',
    repeatable: false,
    value: { type: 'string' },
  },
})

/** What a generated graph's size follows: everything else is drawn from `seed`. */
export type StressShape = {
  readonly seed: number
  readonly producers: number
  readonly names: number
  // `members` states only the producer's, workspace's and member's own values, none per dependency or package.
  readonly values: StressValueSet
}

export type StressValueSet = 'all' | 'members'

// Fitted to the documents this generator writes, so a target size gives about that many bytes.
const BYTES_PER_PRODUCER: Readonly<Record<StressValueSet, number>> = { all: 26_000, members: 17_000 }

export function stressShape(targetBytes: number, seed: number, values: StressValueSet = 'all'): StressShape {
  const producers = Math.max(1, Math.round(targetBytes / BYTES_PER_PRODUCER[values]))
  return { seed, producers, names: Math.round(2000 * Math.sqrt(producers)), values }
}

const LEVELS = 10
const CHAIN_BLOCK = 1000
const CHAIN_START = 500
const CHAIN_LENGTH = 40
const MAX_VERSIONS = 12
const MAX_FAN_OUT = 60
const MAX_MEMBERS = 400

type EcosystemGroup = {
  readonly name: string
  readonly scope?: MavenScope
  // Its uses are for development, for `socket.dev`.
  readonly dev?: true
}

type Ecosystem = {
  readonly name: 'npm' | 'maven' | 'pypi'
  // Mixed into the draws in place of the name.
  readonly salt: number
  readonly manifest: string
  readonly lockfile?: string
  readonly groups: readonly EcosystemGroup[]
  readonly cycles: boolean
  // The share of packages that depend on none.
  readonly leaves: number
  readonly nested: boolean
  readonly unresolved: number
}

const NPM: Ecosystem = {
  name: 'npm',
  salt: 0,
  manifest: 'package.json',
  lockfile: 'package-lock.json',
  groups: [{ name: 'dependencies' }, { name: 'devDependencies', dev: true }, { name: 'optionalDependencies' }],
  cycles: true,
  leaves: 0.15,
  nested: true,
  unresolved: 0.002,
}

const MAVEN: Ecosystem = {
  name: 'maven',
  salt: 1,
  manifest: 'pom.xml',
  groups: [
    { name: 'compile', scope: 'compile' },
    { name: 'test', scope: 'test' },
    { name: 'runtime', scope: 'runtime' },
  ],
  cycles: false,
  leaves: 0.35,
  nested: false,
  unresolved: 0.002,
}

const PYPI: Ecosystem = {
  name: 'pypi',
  salt: 2,
  manifest: 'pyproject.toml',
  lockfile: 'poetry.lock',
  groups: [{ name: 'main' }, { name: 'dev', dev: true }],
  cycles: true,
  leaves: 0.5,
  nested: false,
  unresolved: 0.01,
}

const ECOSYSTEMS: readonly [Ecosystem, Ecosystem, Ecosystem] = [NPM, MAVEN, PYPI]

const LICENSES = ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'BSD-2-Clause', 'MPL-2.0', 'LGPL-2.1-only', 'MIT OR Apache-2.0']

const SYLLABLES = ['ba', 'ko', 'ri', 'te', 'mu', 'za', 'lo', 'fi', 'ne', 'su', 'dy', 'pa', 'xo', 'ge', 'vi', 'hu']

// A 32-bit mix of the parts, the same for the same parts whatever was drawn before.
function hash(...parts: readonly number[]): number {
  let h = 0x9e3779b9
  for (const part of parts) {
    h = Math.imul(h ^ (part | 0), 0x85ebca6b)
    h ^= h >>> 13
    h = Math.imul(h, 0xc2b2ae35)
    h ^= h >>> 16
  }
  return h >>> 0
}

function at<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new Error(`No element ${index} of ${list.length}`)
  }
  return found
}

function unit(...parts: readonly number[]): number {
  return hash(...parts) / 0x1_0000_0000
}

function pareto(u: number, min: number, alpha: number): number {
  return min / Math.pow(1 - u, 1 / alpha)
}

function word(at: number): string {
  let text = ''
  let rest = at
  do {
    text += SYLLABLES[rest % SYLLABLES.length]
    rest = Math.floor(rest / SYLLABLES.length)
  } while (rest > 0)
  return text
}

const SALT = { pick: 17, ecosystem: 1, versions: 2, fanOut: 3, target: 4, resolve: 5, nested: 6, members: 7, direct: 8, pin: 9, flag: 10, module: 11, extra: 12, workspaces: 13, variant: 14, groupFlag: 15, age: 16 }

class Universe {
  readonly seed: number
  readonly names: number
  private readonly levelSize: number

  constructor(seed: number, names: number) {
    this.seed = seed
    this.names = names
    this.levelSize = Math.max(1, Math.floor(names / LEVELS))
  }

  level(name: number): number {
    return Math.min(LEVELS - 1, Math.floor(name / this.levelSize))
  }

  versions(eco: Ecosystem, name: number): number {
    return 1 + Math.floor((MAX_VERSIONS - 1) * Math.pow(unit(this.seed, SALT.versions, eco.salt, name), 2.5))
  }

  version(eco: Ecosystem, name: number, at: number): string {
    return `${1 + (at >> 2)}.${at & 3}.${hash(this.seed, eco.salt, name, at) % 20}`
  }

  id(eco: Ecosystem, name: number, at: number): string {
    const version = this.version(eco, name, at)
    switch (eco.name) {
      case 'maven':
        return `pkg:maven/org.${word(name >> 4)}/${word(name)}@${version}`
      case 'pypi':
        return `pkg:pypi/${word(name)}@${version}`
      case 'npm':
        return `pkg:npm/${word(name)}@${version}`
    }
  }

  // A name of `level` by a Zipf-like rank, so how many names a graph reaches does not follow the universe's size.
  popular(level: number, u: number): number {
    const start = Math.min(level, LEVELS - 1) * this.levelSize
    const rank = Math.min(this.levelSize - 1, Math.floor(pareto(u, 1, 0.5)) - 1)
    return Math.min(this.names - 1, start + rank)
  }

  // The names a version depends on; adjacent versions mostly share them.
  dependsOn(eco: Ecosystem, name: number, at: number): number[] {
    const level = this.level(name)
    const out = new Set<number>()
    const inChain = name % CHAIN_BLOCK >= CHAIN_START && name % CHAIN_BLOCK < CHAIN_START + CHAIN_LENGTH && name + 1 < this.names
    if (inChain) {
      out.add(name + 1)
    }
    if (level < LEVELS - 1) {
      const era = at >> 1
      const u = unit(this.seed, SALT.fanOut, eco.salt, name, era)
      const leaf = eco.leaves
      const fanOut = u < leaf ? 0 : Math.min(MAX_FAN_OUT, Math.floor(pareto((u - leaf) / (1 - leaf), 2, 1.6)))
      for (let k = 0; k < fanOut; k++) {
        const skip = Math.floor(-Math.log(1 - unit(this.seed, SALT.target, eco.salt, name, era, k, 1)) / Math.log(2))
        out.add(this.popular(level + 1 + skip, unit(this.seed, SALT.target, eco.salt, name, era, k, 2)))
      }
    }
    // A popular name sometimes depends on a popular name a level up, which likely depends on it: a cycle.
    const popular = name - level * this.levelSize < 20
    if (eco.cycles && popular && level > 0 && unit(this.seed, SALT.target, eco.salt, name, at, -1) < 0.1) {
      out.add(this.popular(level - 1, unit(this.seed, SALT.target, eco.salt, name, at, -2)))
    }
    out.delete(name)
    return [...out]
  }
}

type Resolution = (name: number) => number

type MemberGraph = {
  readonly key: string
  readonly packageKey?: number
  readonly subjects: ({ packageKey: number; unresolved: boolean; incomplete: boolean } | { member: string })[]
  readonly children: number[][]
  readonly groups: { group: EcosystemGroup; direct: number[]; unresolved: boolean; incomplete: boolean }[]
  readonly declared: number[]
}

const VERSION_BITS = 4

function packageKey(name: number, at: number): number {
  return name * (1 << VERSION_BITS) + at
}

class MemberBuilder {
  readonly subjects: MemberGraph['subjects'] = []
  readonly children: number[][] = []
  private readonly positions = new Map<number, number>()
  private readonly memberPositions = new Map<string, number>()
  private readonly universe: Universe
  private readonly eco: Ecosystem
  private readonly workspace: number
  private readonly depends: Map<number, number[]>

  constructor(universe: Universe, eco: Ecosystem, workspace: number, depends: Map<number, number[]>) {
    this.universe = universe
    this.eco = eco
    this.workspace = workspace
    this.depends = depends
  }

  private dependsOn(name: number, at: number): number[] {
    const key = packageKey(name, at)
    let found = this.depends.get(key)
    if (found === undefined) {
      found = this.universe.dependsOn(this.eco, name, at)
      this.depends.set(key, found)
    }
    return found
  }

  memberPosition(key: string): number {
    let at = this.memberPositions.get(key)
    if (at === undefined) {
      at = this.subjects.push({ member: key }) - 1
      this.children.push([])
      this.memberPositions.set(key, at)
    }
    return at
  }

  position(name: number, at: number, ctx: number, resolve: Resolution): number {
    const { universe, eco, workspace } = this
    const pending: [name: number, at: number, variant: number, position: number][] = []
    const place = (n: number, v: number, variant: number): number => {
      const key = ((packageKey(n, v) * 2 + variant) * 4 + ctx)
      let found = this.positions.get(key)
      if (found === undefined) {
        const flag = unit(universe.seed, SALT.flag, workspace, n, v)
        const unresolved = flag < eco.unresolved
        found = this.subjects.push({ packageKey: packageKey(n, v), unresolved, incomplete: unresolved && flag < 0.0005 }) - 1
        this.children.push([])
        this.positions.set(key, found)
        if (!unresolved) {
          pending.push([n, v, variant, found])
        }
      }
      return found
    }
    const first = place(name, at, 0)
    for (let next = pending.pop(); next; next = pending.pop()) {
      const [n, v, variant, from] = next
      const targets = this.dependsOn(n, v)
      const out: number[] = []
      for (const [k, target] of targets.entries()) {
        let version = resolve(target)
        if (eco.nested && unit(universe.seed, SALT.nested, eco.salt, n, v, target) < 0.08) {
          version = hash(universe.seed, SALT.nested, eco.salt, n, v, target) % universe.versions(eco, target)
        }
        if (variant === 1 && k === 0) {
          version = (version + 1) % universe.versions(eco, target)
        }
        const peer = eco.nested && unit(universe.seed, SALT.variant, workspace, n, target) < 0.01 ? 1 : 0
        out.push(place(target, version, peer))
      }
      this.children[from]?.push(...out)
    }
    return first
  }
}

export type StressProgress = (producer: number, of: number) => void

export type StressCounts = {
  producers: number
  workspaces: number
  members: number
  positions: number
  values: number
}

export async function buildStressGraph(
  shape: StressShape,
  progress: StressProgress = () => undefined,
): Promise<{ overlays: MicroSBOMOverlays<string, StressValues>; counts: StressCounts }> {
  const store = new MicroSBOMStore((id: string) => id)
  const overlays = new MicroSBOMOverlays(store, STRESS_REGISTRY)
  const universe = new Universe(shape.seed, shape.names)
  const counts: StressCounts = { producers: 0, workspaces: 0, members: 0, positions: 0, values: 0 }
  const set = <Name extends keyof StressValues & string>(name: Name, path: readonly number[], value: StressValues[Name]) => {
    overlays.set(name, path, value)
    counts.values++
  }
  let workspaceId = 0
  for (let p = 0; p < shape.producers; p++) {
    const ecosystem = ecosystemOf(shape.seed, p)
    const workspaceCount = unit(shape.seed, SALT.workspaces, p) < 0.9 ? 1 : 2 + (hash(shape.seed, SALT.workspaces, p) % 3)
    const written: WrittenWorkspace[] = []
    const reached = new Map<number, number>()
    for (let w = 0; w < workspaceCount; w++) {
      written.push(await writeWorkspace(store, universe, ecosystem, workspaceId++, `repo-${p}/${w === 0 ? '' : `w${w}/`}`, reached, shape.values === 'all'))
    }
    const producer = store.add({
      kind: 'producer',
      tool: ecosystem.name,
      source: `repo-${p}/${ecosystem.manifest}`,
      run: hash(shape.seed, p).toString(16).padStart(8, '0'),
      workspaces: written.map(({ workspace }) => workspace),
    })
    set('producer', [producer], { name: `example-${ecosystem.name}-scanner`, version: `2.${p % 7}.0` })
    for (const workspace of written) {
      workspace.state(producer, set)
      counts.workspaces++
      counts.members += workspace.members
      counts.positions += workspace.positions
    }
    for (const [pkg, name] of shape.values === 'all' ? reached : []) {
      set('example.license', [producer, pkg], at(LICENSES, hash(shape.seed, name) % LICENSES.length))
    }
    counts.producers++
    progress(p + 1, shape.producers)
  }
  return { overlays, counts }
}

function ecosystemOf(seed: number, producer: number): Ecosystem {
  const u = unit(seed, SALT.ecosystem, producer)
  return u < 0.5 ? NPM : u < 0.8 ? MAVEN : PYPI
}

type Setter = <Name extends keyof StressValues & string>(name: Name, path: readonly number[], value: StressValues[Name]) => void

type WrittenWorkspace = {
  readonly workspace: number
  readonly members: number
  readonly positions: number
  state(producer: number, set: Setter): void
}

async function writeWorkspace(
  store: MicroSBOMStore<string>,
  universe: Universe,
  ecosystem: Ecosystem,
  workspace: number,
  dir: string,
  // Each package reached, by node, with its name.
  reached: Map<number, number>,
  perDependency: boolean,
): Promise<WrittenWorkspace> {
  const { seed } = universe
  const age = unit(seed, SALT.age, workspace)
  const resolved = new Map<number, number>()
  const resolve: Resolution = name => {
    let at = resolved.get(name)
    if (at === undefined) {
      const latest = universe.versions(ecosystem, name) - 1
      const u = unit(seed, SALT.resolve, workspace, name)
      at = u < 0.75 ? latest : Math.max(0, latest - 1 - Math.floor(age * 3 * unit(seed, SALT.resolve, workspace, name, 1)))
      resolved.set(name, at)
    }
    return at
  }
  const memberCount = Math.min(MAX_MEMBERS, Math.floor(pareto(unit(seed, SALT.members, workspace), 1, 1.1)))
  const keys = Array.from({ length: memberCount }, (_, j) =>
    ecosystem.name === 'maven' ? `org.example${workspace}:${j === 0 ? 'parent' : word(j)}` : `@example-${workspace}/${j === 0 ? 'root' : word(j)}`,
  )
  const depends = new Map<number, number[]>()
  const graphs: MemberGraph[] = []
  for (let j = 0; j < memberCount; j++) {
    graphs.push(memberGraph(universe, ecosystem, workspace, j, keys, resolve, depends))
  }
  const packageKeys = new Set<number>()
  for (const graph of graphs) {
    if (graph.packageKey !== undefined) {
      packageKeys.add(graph.packageKey)
    }
    for (const subject of graph.subjects) {
      if ('packageKey' in subject) {
        packageKeys.add(subject.packageKey)
      }
    }
  }
  const nodes = new Map<number, number>()
  const unknown = new Set<number>()
  const batch = store.batch()
  const refs: [key: number, ref: number][] = []
  for (const key of packageKeys) {
    refs.push([key, batch.add({ kind: 'package', id: packageId(universe, ecosystem, workspace, key) })])
  }
  const node = await batch.commit()
  for (const [key, ref] of refs) {
    nodes.set(key, node(ref))
  }
  const nodeOf = (key: number) => {
    const found = nodes.get(key)
    if (found === undefined) {
      throw new Error(`No package ${key}`)
    }
    return found
  }
  const lockfile = new LockfileWorkspace(store)
  const added: { declarations: number[][]; uses: number[][]; groups: readonly EcosystemGroup[] }[] = []
  let positions = 0
  for (const graph of graphs) {
    const subjects: LockfileSubject[] = graph.subjects.map(subject => {
      if ('member' in subject) {
        return subject
      }
      const pkg = nodeOf(subject.packageKey)
      if (subject.unresolved) {
        unknown.add(pkg)
      }
      if (perDependency) {
        reached.set(pkg, Math.floor(subject.packageKey / (1 << VERSION_BITS)))
      }
      return { package: pkg, ...microSBOMListFlags(subject) }
    })
    const groups: LockfileGroup[] = graph.groups.map(({ group, direct, unresolved, incomplete }) => ({
      name: group.name,
      direct,
      ...microSBOMListFlags({ unresolved, incomplete }),
    }))
    const asked = Array.from(graph.subjects.keys())
    positions += asked.length
    const member = await lockfile.addMember(
      graph.packageKey === undefined ? { key: graph.key, groups } : { key: graph.key, package: nodeOf(graph.packageKey), groups },
      lockfileGraph(subjects, graph.children),
      perDependency ? graph.declared : [],
      perDependency ? asked : [],
    )
    if (perDependency && graph.packageKey !== undefined) {
      reached.set(nodeOf(graph.packageKey), Math.floor(graph.packageKey / (1 << VERSION_BITS)))
    }
    added.push({ ...member, groups: graph.groups.map(({ group }) => group) })
  }
  const lockfileWritten = await lockfile.commit(at(keys, 0))
  return {
    workspace: lockfileWritten.workspace,
    members: memberCount,
    positions,
    state(producer, set) {
      const ws = lockfileWritten.workspace
      // One lockfile per workspace, an entry per dependency, which every member that has it shares.
      const entries = new Map<number, number>()
      const lockfileFile = `${dir}${ecosystem.lockfile}`
      set('environment', [producer, ws], environmentOf(ecosystem, workspace))
      for (const pkg of perDependency ? unknown : []) {
        set('socket.unknown', [pkg], true)
      }
      for (const [j, memberAdded] of added.entries()) {
        const member = lockfileWritten.members[j]
        const groupNodes = lockfileWritten.groups[j]
        if (member === undefined || groupNodes === undefined) {
          throw new Error(`No member ${j} written`)
        }
        const memberDir = j === 0 ? dir : `${dir}${ecosystem.name === 'maven' ? '' : 'packages/'}${word(j)}/`
        const manifest = `${memberDir}${ecosystem.manifest}`
        set('definedAt', [producer, ws, member], { file: manifest })
        for (const [at, ids] of memberAdded.declarations.entries()) {
          const line = 10 + at * 3
          for (const id of new Set(ids)) {
            set('declarations', [producer, ws, member, lockfileWritten.dependency(id)], {
              file: manifest,
              start: line,
              end: line + 2,
            })
          }
        }
        const written = new Set<number>()
        for (const [g, group] of memberAdded.groups.entries()) {
          const groupNode = groupNodes[g]
          const uses = memberAdded.uses[g]
          if (groupNode === undefined || uses === undefined) {
            throw new Error(`No group ${g} of member ${j} written`)
          }
          const { scope, dev } = group
          const used = new Set<number>()
          for (const [at, id] of uses.entries()) {
            if (id < 0) {
              continue
            }
            const dependency = lockfileWritten.dependency(id)
            if (ecosystem.lockfile !== undefined && !written.has(dependency)) {
              written.add(dependency)
              let line = entries.get(dependency)
              if (line === undefined) {
                line = 1 + entries.size * 6
                entries.set(dependency, line)
              }
              set('writtenAt', [producer, ws, member, dependency], { file: lockfileFile, start: line, end: line + 5 })
            }
            if (used.has(dependency)) {
              continue
            }
            used.add(dependency)
            if (scope !== undefined) {
              set('maven.scope', [producer, ws, member, groupNode, dependency], scope)
            } else if (dev) {
              set('socket.dev', [producer, ws, member, groupNode, dependency], true)
            }
          }
        }
      }
    },
  }
}

function environmentOf(ecosystem: Ecosystem, workspace: number): Record<string, string> {
  switch (ecosystem.name) {
    case 'maven':
      return { java: `${17 + (workspace % 3) * 2}`, maven: `3.9.${workspace % 10}` }
    case 'pypi':
      return { python: `3.${10 + (workspace % 4)}` }
    case 'npm':
      return { node: `${18 + (workspace % 4) * 2}.0.0`, npm: `10.${workspace % 9}.0` }
  }
}

// Member packages are the workspace's own, keyed past every universe name.
const MEMBER_PACKAGE = 1 << 26

function packageId(universe: Universe, ecosystem: Ecosystem, workspace: number, key: number): string {
  if (key >= MEMBER_PACKAGE * (1 << VERSION_BITS)) {
    const j = Math.floor(key / (1 << VERSION_BITS)) - MEMBER_PACKAGE
    switch (ecosystem.name) {
      case 'maven':
        return `pkg:maven/org.example${workspace}/${word(j)}@1.0-SNAPSHOT`
      case 'pypi':
        return `pkg:pypi/example-${workspace}-${word(j)}@1.0.0`
      case 'npm':
        return `pkg:npm/%40example-${workspace}/${word(j)}@1.0.0`
    }
  }
  return universe.id(ecosystem, Math.floor(key / (1 << VERSION_BITS)), key % (1 << VERSION_BITS))
}

function memberGraph(
  universe: Universe,
  ecosystem: Ecosystem,
  workspace: number,
  j: number,
  keys: readonly string[],
  workspaceResolve: Resolution,
  depends: Map<number, number[]>,
): MemberGraph {
  const { seed } = universe
  const key = at(keys, j)
  const builder = new MemberBuilder(universe, ecosystem, workspace, depends)
  const pinned = new Map<number, number>()
  const pick = (k: number, salt: number) => {
    const level = Math.floor(-Math.log(1 - unit(seed, SALT.direct, workspace, j, salt, k, 1)) / Math.log(3))
    return universe.popular(level, unit(seed, SALT.pick, workspace, j, salt, k))
  }
  if (unit(seed, SALT.pin, workspace, j) < 0.25) {
    for (let k = 0; k <= hash(seed, SALT.pin, workspace, j) % 3; k++) {
      const name = pick(k, 99)
      pinned.set(name, hash(seed, SALT.pin, workspace, j, k) % universe.versions(ecosystem, name))
    }
  }
  const memberResolve: Resolution = name => pinned.get(name) ?? workspaceResolve(name)
  const groups: MemberGraph['groups'] = []
  const declared = new Set<number>()
  for (const [g, group] of ecosystem.groups.entries()) {
    const u = unit(seed, SALT.direct, workspace, j, g)
    if (g > 0 && u < (g === 1 ? 0.3 : 0.85)) {
      continue
    }
    const count = Math.min(80, Math.floor(pareto(unit(seed, SALT.direct, workspace, j, g, 1), g === 0 ? 3 : 2, 1.6)))
    const groupPins = g > 0 && unit(seed, SALT.pin, workspace, j, g) < 0.3
    const ctx = groupPins ? g : 0
    const groupPinned = new Map<number, number>()
    if (groupPins) {
      const name = pick(g, 77)
      groupPinned.set(name, (memberResolve(name) + 1) % universe.versions(ecosystem, name))
    }
    const resolve: Resolution = name => groupPinned.get(name) ?? memberResolve(name)
    const direct = new Set<number>()
    for (let k = 0; k < count; k++) {
      const pkg = pick(k, g)
      const at = builder.position(pkg, resolve(pkg), ctx, resolve)
      direct.add(at)
      declared.add(at)
    }
    if (g === 0 && j > 0) {
      for (let k = 0; k < hash(seed, SALT.module, workspace, j) % 3; k++) {
        const other = hash(seed, SALT.module, workspace, j, k) % j
        if (other > 0) {
          direct.add(builder.memberPosition(at(keys, other)))
        }
      }
      // Pairs of members that bring each other in, a cycle through their module dependencies.
      if (j + 1 < keys.length && unit(seed, SALT.module, workspace, j, 9) < 0.02) {
        direct.add(builder.memberPosition(at(keys, j + 1)))
      }
      if (j > 1 && unit(seed, SALT.module, workspace, j - 1, 9) < 0.02) {
        direct.add(builder.memberPosition(at(keys, j - 1)))
      }
    }
    const flag = unit(seed, SALT.groupFlag, workspace, j, g)
    if (direct.size > 0) {
      groups.push({ group, direct: [...direct], unresolved: flag < 0.01, incomplete: flag < 0.002 })
    }
  }
  if (ecosystem.lockfile !== undefined && unit(seed, SALT.extra, workspace, j) < 0.1) {
    for (let k = 0; k <= hash(seed, SALT.extra, workspace, j) % 5; k++) {
      const pkg = pick(k, 55)
      builder.position(pkg, memberResolve(pkg), 0, memberResolve)
    }
  }
  const isPackage = j > 0 && unit(seed, SALT.members, workspace, j, 1) < 0.7
  return {
    key,
    ...(isPackage ? { packageKey: packageKey(MEMBER_PACKAGE + j, 0) } : {}),
    subjects: builder.subjects,
    children: builder.children,
    groups,
    declared: [...declared],
  }
}

export function stressTargets(shape: StressShape): { hot: string[]; many: string[]; top: string[] } {
  const universe = new Universe(shape.seed, shape.names)
  const versionsOf = (name: number) => Array.from({ length: universe.versions(NPM, name) }, (_, v) => universe.id(NPM, name, v))
  const hot = versionsOf(universe.popular(2, 0))
  const many: string[] = []
  for (let k = 0; k < 100; k++) {
    const name = universe.popular(k % LEVELS, unit(shape.seed, 1000 + k))
    const eco = at(ECOSYSTEMS, k % ECOSYSTEMS.length)
    many.push(universe.id(eco, name, universe.versions(eco, name) - 1))
  }
  const top = versionsOf(universe.popular(0, 0))
  return { hot, many: [...new Set(many)], top }
}
