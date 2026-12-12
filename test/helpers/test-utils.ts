import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { documentOf } from './test-record-list.js'

import type { MicroSBOM } from '../../src/format/document.js'
import type { GraphOverlayStore, GraphOverlays } from '../../src/overlay/overlay.js'
import type { GraphQueryFailure, GraphQueryResult, GraphQueryValue } from '../../src/query/graph-query.js'
import type { MicroSBOMBatch, MicroSBOMNodeInput } from '../../src/store/store.js'

type Node = MicroSBOMNodeInput<string>

export type Adder = { add(node: Node): number }

export function unwrapped<T>(
  outcome: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: GraphQueryFailure },
): T {
  if (!outcome.ok) {
    throw new Error(`${outcome.error.kind}: ${outcome.error.message}`)
  }
  return outcome.value
}

/** The caveat is every problem's nodes, ascending; `incomplete` those of which more exist. */
export function answered(result: GraphQueryResult): {
  value: GraphQueryValue
  caveat: readonly number[]
  incomplete: readonly number[]
} {
  return {
    value: unwrapped(result),
    caveat: result.problems.flatMap(problem => problem.nodes).sort((a, b) => a - b),
    incomplete: result.problems.flatMap(problem => (problem.kind === 'incomplete' ? problem.nodes : [])),
  }
}

export function nestedObjectText(depth: number): string {
  return `${'{"notes":'.repeat(depth - 1)}{}${'}'.repeat(depth - 1)}`
}

/** What `promise` rejects with, or undefined once it fulfils. */
export function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (thrown: unknown) => thrown)
}

export function identity(id: string): string {
  return id
}

export function nameOf(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1)
}

export function newStore(): MicroSBOMStore<string> {
  return new MicroSBOMStore(identity)
}

export function pkg(id: string): Node {
  return { kind: 'package', id }
}

export function dep(pkg: number, ...dependsOn: number[]): Node {
  return dependsOn.length
    ? { kind: 'dependency', package: pkg, dependsOn }
    : { kind: 'dependency', package: pkg }
}

export function unresolvedDep(pkg: number): Node {
  return { kind: 'dependency', package: pkg, unresolved: true }
}

export function moduleDep(member: number, ...dependsOn: number[]): Node {
  return dependsOn.length
    ? { kind: 'dependency', member, dependsOn }
    : { kind: 'dependency', member }
}

export const FAILUREACCESS =
  'pkg:maven/com.google.guava/failureaccess@1.0.2?ext=jar'
export const GUAVA = 'pkg:maven/com.google.guava/guava@33.0.0-jre?ext=jar'
export const MODULE_A = 'pkg:maven/org.example/a@1.0'

// Modules a and b share a parent. a uses guava, which uses failureaccess,
// in its main and test groups; b uses guava and module a.
export function reactor(store: MicroSBOMStore<string>) {
  const failureaccess = store.add(pkg(FAILUREACCESS))
  const guava = store.add(pkg(GUAVA))
  const aPackage = store.add(pkg(MODULE_A))
  const usesFailureaccess = store.add(dep(failureaccess))
  const usesGuava = store.add(dep(guava, usesFailureaccess))
  const aMain = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesGuava],
  })
  const aTest = store.add({
    kind: 'dependencyGroup',
    name: 'test',
    direct: [usesGuava],
  })
  const a = store.add({
    kind: 'member',
    key: 'org.example:a',
    package: aPackage,
    dependencyGroups: [aMain, aTest],
  })
  const usesA = store.add(moduleDep(a))
  const bMain = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesGuava, usesA],
  })
  const b = store.add({
    kind: 'member',
    key: 'org.example:b',
    dependencyGroups: [bMain],
  })
  const parent = store.add({ kind: 'member', key: 'org.example:parent' })
  const workspace = store.add({
    kind: 'workspace',
    root: parent,
    members: [parent, a, b],
  })
  const producer = store.add({
    kind: 'producer',
    tool: 'maven',
    source: 'pom.xml',
    workspaces: [workspace],
  })
  return {
    store,
    producer,
    workspace,
    parent,
    a,
    b,
    aMain,
    aTest,
    bMain,
    usesFailureaccess,
    usesGuava,
    usesA,
    failureaccess,
    guava,
    aPackage,
  }
}

// The reactor's document, its members in the order the workspace lists them.
export function reactorRecords(): unknown[] {
  return [
    { type: 'package', id: FAILUREACCESS },
    { type: 'package', id: GUAVA },
    { type: 'package', id: MODULE_A },
    { type: 'dependency', package: 0 },
    { type: 'dependency', package: 1, dependsOn: [3] },
    { type: 'dependency', member: 10 },
    { type: 'dependencyGroup', name: 'main', direct: [4] },
    { type: 'dependencyGroup', name: 'test', direct: [4] },
    { type: 'dependencyGroup', name: 'main', direct: [4, 5] },
    { type: 'member', key: 'org.example:parent' },
    { type: 'member', key: 'org.example:a', package: 2, dependencyGroups: [6, 7] },
    { type: 'member', key: 'org.example:b', dependencyGroups: [8] },
    { type: 'workspace', root: 9, members: [9, 10, 11] },
    { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [12] },
  ]
}

// Another producer, whose one member uses guava in groups of these names.
export function guavaUser(store: MicroSBOMStore<string>, groups: string[]) {
  const guava = store.add(pkg(GUAVA))
  const usesGuava = store.add(dep(guava))
  const consumer = store.add({
    kind: 'member',
    key: 'consumer',
    dependencyGroups: groups.map(name =>
      store.add({ kind: 'dependencyGroup', name, direct: [usesGuava] }),
    ),
  })
  const workspace = store.add({
    kind: 'workspace',
    root: consumer,
    members: [consumer],
  })
  const producer = store.add({
    kind: 'producer',
    tool: 'gradle',
    source: 'consumer',
    workspaces: [workspace],
  })
  return { store, producer, workspace, consumer, guava }
}

// A workspace whose members a and b depend on each other as modules.
export function mutualWorkspace(batch: MicroSBOMBatch<string>) {
  const a = batch.reserve()
  const b = batch.reserve()
  const usesA = batch.add(moduleDep(a))
  const usesB = batch.add(moduleDep(b))
  const aMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesB],
  })
  const bMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
  })
  batch.define(a, { kind: 'member', key: 'a', dependencyGroups: [aMain] })
  batch.define(b, { kind: 'member', key: 'b', dependencyGroups: [bMain] })
  const workspace = batch.add({ kind: 'workspace', root: a, members: [a, b] })
  return { workspace, a, b, aMain, bMain, usesA, usesB }
}

export async function mutualModules(
  store: MicroSBOMStore<string>,
  source: string,
) {
  const batch = store.batch()
  const { workspace, ...nodes } = mutualWorkspace(batch)
  const producer = batch.add({
    kind: 'producer',
    tool: 'maven',
    source,
    workspaces: [workspace],
  })
  const node = await batch.commit()
  return {
    store,
    producer: node(producer),
    workspace: node(workspace),
    a: node(nodes.a),
    b: node(nodes.b),
    aMain: node(nodes.aMain),
    bMain: node(nodes.bMain),
    usesA: node(nodes.usesA),
    usesB: node(nodes.usesB),
  }
}

// A producer whose one member app has a main group, and a test group if
// given, of these direct dependencies.
export function app(
  to: Adder,
  main: number[],
  { test, source = '.' }: { test?: number[]; source?: string } = {},
): void {
  const groups = [to.add({ kind: 'dependencyGroup', name: 'main', direct: main })]
  if (test) {
    groups.push(to.add({ kind: 'dependencyGroup', name: 'test', direct: test }))
  }
  const member = to.add({ kind: 'member', key: 'app', dependencyGroups: groups })
  const workspace = to.add({ kind: 'workspace', root: member, members: [member] })
  to.add({ kind: 'producer', tool: 'maven', source, workspaces: [workspace] })
}

// Members app and lib both depend on a, which brings in b, but b brings in
// c@1 for app and c@2 for lib: lib's group replaces b.
export function replaced(store: MicroSBOMStore<string>) {
  const a = store.add(pkg('pkg:maven/x/a'))
  const b = store.add(pkg('pkg:maven/x/b'))
  const c1 = store.add(pkg('pkg:maven/x/c@1'))
  const c2 = store.add(pkg('pkg:maven/x/c@2'))
  const usesC1 = store.add(dep(c1))
  const bOnC1 = store.add(dep(b, usesC1))
  const usesA = store.add(dep(a, bOnC1))
  const usesC2 = store.add(dep(c2))
  const bOnC2 = store.add(dep(b, usesC2))
  const replacement = store.add({ kind: 'replacement', from: bOnC1, to: bOnC2 })
  const appMain = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
  })
  const libMain = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
    replacements: [replacement],
  })
  const app = store.add({
    kind: 'member',
    key: 'app',
    dependencyGroups: [appMain],
  })
  const lib = store.add({
    kind: 'member',
    key: 'lib',
    dependencyGroups: [libMain],
  })
  const workspace = store.add({
    kind: 'workspace',
    root: app,
    members: [app, lib],
  })
  const producer = store.add({
    kind: 'producer',
    tool: 'maven',
    source: '.',
    workspaces: [workspace],
  })
  return {
    store,
    producer,
    workspace,
    app,
    lib,
    appMain,
    libMain,
    replacement,
    usesA,
    bOnC1,
    usesC1,
    bOnC2,
    usesC2,
    a,
    b,
    c1,
    c2,
  }
}

// The document replaced() writes.
export function replacedRecords(): unknown[] {
  return [
    { type: 'package', id: 'pkg:maven/x/a' },
    { type: 'package', id: 'pkg:maven/x/b' },
    { type: 'package', id: 'pkg:maven/x/c@1' },
    { type: 'package', id: 'pkg:maven/x/c@2' },
    { type: 'dependency', package: 2 },
    { type: 'dependency', package: 1, dependsOn: [4] },
    { type: 'dependency', package: 0, dependsOn: [5] },
    { type: 'dependency', package: 3 },
    { type: 'dependency', package: 1, dependsOn: [7] },
    { type: 'replacement', from: 5, to: 8 },
    { type: 'dependencyGroup', name: 'main', direct: [6] },
    { type: 'dependencyGroup', name: 'main', direct: [6], replacements: [9] },
    { type: 'member', key: 'app', dependencyGroups: [10] },
    { type: 'member', key: 'lib', dependencyGroups: [11] },
    { type: 'workspace', root: 12, members: [12, 13] },
    { type: 'producer', tool: 'maven', source: '.', workspaces: [14] },
  ]
}

/** A record list (`test-record-list.ts`) laid out as a micrograph, or a document as it is. */
export function microSBOMOf(doc: unknown): unknown {
  return documentOf(MICRO_SBOM_SPEC, doc)
}

export function push(doc: unknown[], record: unknown): number {
  return doc.push(record) - 1
}

// g1 reads a unrewritten; g2 and g3 rewrite key, below top, differently, and read a and c
// outside their shadows; c crosses into m2, whose test group also reads b.
export function rewrittenCrossedCycle(): unknown[] {
  const doc: unknown[] = []
  const [p, q, r] = ['p@1', 'q@1', 'r@1'].map(id => push(doc, { type: 'package', id }))
  const target = push(doc, { type: 'dependency', package: q })
  const a = doc.length
  const c = a + 1
  push(doc, { type: 'dependency', package: p, dependsOn: [c, target] })
  push(doc, {})
  const b = push(doc, { type: 'dependency', package: p, dependsOn: [a, target] })
  const key = push(doc, { type: 'dependency', package: r, dependsOn: [target] })
  const top = push(doc, { type: 'dependency', package: p, dependsOn: [key, a] })
  const toLeaf = push(doc, { type: 'replacement', from: key, to: push(doc, { type: 'dependency', package: r }) })
  const toTarget = push(doc, { type: 'replacement', from: key, to: target })
  const g1 = push(doc, { type: 'dependencyGroup', name: 'main', direct: [a] })
  const g2 = push(doc, { type: 'dependencyGroup', name: 'main', direct: [b, top], replacements: [toLeaf] })
  const test = push(doc, { type: 'dependencyGroup', name: 'test', direct: [b] })
  const g3 = push(doc, { type: 'dependencyGroup', name: 'main', direct: [top], replacements: [toTarget] })
  const m1 = push(doc, { type: 'member', key: 'm1', dependencyGroups: [g1] })
  const m2 = push(doc, { type: 'member', key: 'm2', dependencyGroups: [g2, test] })
  const m3 = push(doc, { type: 'member', key: 'm3', dependencyGroups: [g3] })
  doc[c] = { type: 'dependency', member: m2, dependsOn: [target] }
  const workspace = push(doc, { type: 'workspace', root: m1, members: [m1, m2, m3] })
  push(doc, { type: 'producer', tool: 't', workspaces: [workspace] })
  return doc
}

// Two dependencies per layer, each on both of the layer below, so one group
// reaches x by 2^layers paths.
export function dependencyLayers(layers: number): unknown[] {
  const doc: unknown[] = [{ type: 'package', id: 'x@1' }, { type: 'dependency', package: 0 }]
  let below = [1]
  for (let layer = 0; layer < layers; layer++) {
    below = ['a', 'b'].map(side => {
      const pkg = doc.push({ type: 'package', id: `${side}${layer}@1` }) - 1
      return doc.push({ type: 'dependency', package: pkg, dependsOn: below }) - 1
    })
  }
  const group = doc.push({ type: 'dependencyGroup', name: 'main', direct: below }) - 1
  const member = doc.push({ type: 'member', key: 'm', dependencyGroups: [group] }) - 1
  const workspace = doc.push({ type: 'workspace', root: member, members: [member] }) - 1
  doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
  return doc
}

// One group with direct dependencies t0..t(targets-1) and, beside them, a
// cycle c0 -> c1 -> ... -> c0.
export function shortBesideLong(targets: number, cycle: number): unknown[] {
  const doc: unknown[] = []
  const first = cycle
  for (let at = 0; at < cycle; at++) {
    doc.push({ type: 'package', id: `c${at}@1` })
  }
  for (let at = 0; at < cycle; at++) {
    doc.push({ type: 'dependency', package: at, dependsOn: [first + ((at + 1) % cycle)] })
  }
  const direct = [first]
  for (let at = 0; at < targets; at++) {
    const pkg = doc.push({ type: 'package', id: `t${at}@1` }) - 1
    direct.push(doc.push({ type: 'dependency', package: pkg }) - 1)
  }
  const group = doc.push({ type: 'dependencyGroup', name: 'main', direct }) - 1
  const member = doc.push({ type: 'member', key: 'm', dependencyGroups: [group] }) - 1
  const workspace = doc.push({ type: 'workspace', root: member, members: [member] }) - 1
  doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
  return doc
}

// Two members per layer, each bringing in both of the layer below; the
// bottom two depend on x.
export function memberLayers(layers: number): unknown[] {
  const doc: unknown[] = [
    { type: 'package', id: 'x@1' },
    { type: 'dependency', package: 0 },
  ]
  const firstModule = doc.length
  const members = 2 * layers
  const firstGroup = firstModule + members
  const firstMember = firstGroup + members
  for (let at = 0; at < members; at++) {
    doc.push({ type: 'dependency', member: firstMember + at })
  }
  for (let at = 0; at < members; at++) {
    const layer = Math.floor(at / 2)
    const below = layer
      ? [firstModule + 2 * (layer - 1), firstModule + 2 * (layer - 1) + 1]
      : [1]
    doc.push({ type: 'dependencyGroup', name: `g${at}`, direct: below })
  }
  for (let at = 0; at < members; at++) {
    doc.push({
      type: 'member',
      key: `m${String(at).padStart(4, '0')}`,
      dependencyGroups: [firstGroup + at],
    })
  }
  const all = Array.from({ length: members }, (_, at) => firstMember + at)
  const workspace =
    doc.push({ type: 'workspace', root: all[0], members: all }) - 1
  doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
  return doc
}

export function withoutUniverse(value: GraphQueryValue): GraphQueryValue {
  if (value.sort !== 'nodes') {
    return value
  }
  const { universe: _, ...rest } = value
  return rest
}

// A workspace of members whose dependencies form random cyclic graphs, some
// replaced in some groups; `scale` multiplies its members and dependencies.
export function randomModules(seed: number, scale = 1): unknown[] {
  let state = seed
  const random = (below: number) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
  const pick = (from: number, count: number, most: number) => {
    const found = new Set<number>()
    for (let left = random(most + 1); left > 0; left--) {
      found.add(from + random(count))
    }
    return [...found].sort((a, b) => a - b)
  }
  const flags = () => {
    const roll = random(8)
    return roll === 0 ? { unresolved: true } : roll === 1 ? { unresolved: true, incomplete: true } : {}
  }
  const doc: unknown[] = []
  const packages = 3
  for (let at = 0; at < packages; at++) {
    doc.push({ type: 'package', id: `p${at}@1` })
  }
  const members = (2 + random(4)) * scale
  const deps = (6 + random(10)) * scale
  const firstDep = doc.length
  const firstReplacement = firstDep + deps
  const replacements = random(3) * scale
  const firstGroup = firstReplacement + replacements
  const groups = members + random(members)
  const firstMember = firstGroup + groups
  for (let at = 0; at < deps; at++) {
    const dependsOn = pick(firstDep, deps, 2).filter(next => next !== firstDep + at)
    const rest = dependsOn.length ? { dependsOn } : {}
    doc.push(
      random(3) === 0
        ? { type: 'dependency', member: firstMember + random(members), ...rest }
        : { type: 'dependency', package: random(packages), ...flags(), ...rest },
    )
  }
  for (let at = 0; at < replacements; at++) {
    const from = firstDep + random(deps)
    doc.push({ type: 'replacement', from, to: firstDep + ((from - firstDep + 1 + random(deps - 1)) % deps) })
  }
  for (let at = 0; at < groups; at++) {
    const direct = pick(firstDep, deps, 3)
    const replaced = pick(firstReplacement, replacements, replacements)
    doc.push({
      type: 'dependencyGroup',
      name: random(2) ? 'main' : 'test',
      ...flags(),
      ...(direct.length ? { direct } : {}),
      ...(replaced.length ? { replacements: replaced } : {}),
    })
  }
  for (let at = 0; at < members; at++) {
    doc.push({
      type: 'member',
      key: `m${at}`,
      dependencyGroups: [firstGroup + (at % groups), ...pick(firstGroup, groups, 1)].filter(
        (group, index, all) => all.indexOf(group) === index,
      ).sort((a, b) => a - b),
    })
  }
  const all = Array.from({ length: members }, (_, at) => firstMember + at)
  const workspace = doc.push({ type: 'workspace', root: all[0], members: all }) - 1
  doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
  return doc
}

export async function collected<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = []
  for await (const item of items) {
    found.push(item)
  }
  return found
}

/** Each subject of the overlay `key`, with its positions in the document read. */
export async function subjectPositions<Values>(
  overlays: GraphOverlays<GraphOverlayStore, Values>,
  key: string,
): Promise<[path: number[], positions: number[]][]> {
  const numbering = await overlays.store.documentNumbering()
  const found: [number[], number[]][] = []
  for await (const path of overlays.subjects(key)) {
    const positions: number[] = []
    if (!numbering.positionsOf(path, positions)) {
      throw new Error(`Overlay ${key} has a subject the document does not number`)
    }
    found.push([path, positions])
  }
  return found
}
