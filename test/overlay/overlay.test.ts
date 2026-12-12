import { describe, expect, it, vi } from 'vitest'

import { canonicalJson, isJsonValue } from '../../src/util/canonical-json.js'
import { GRAPH_MAX_VALUE_DEPTH } from '../../src/overlay/overlay-records.js'
import { graphKeyedRecord } from '../../src/overlay/overlay-declarations.js'
import { GraphItemWriter } from '../../src/overlay/overlay-items.js'
import { GraphBudgetError, GraphTextError } from '../../src/graph/graph-errors.js'
import { graphLayout } from '../../src/graph/graph-layout.js'
import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
  graphScopedSpec,
} from '../../src/overlay/overlay-registry.js'
import {
  GraphOverlayError,
} from '../../src/overlay/overlay-forms.js'
import {
  GraphOverlays,
  MicroSBOMOverlays,
  composeMicroSBOMOverlays,
  graphOverlayRecordsOf,
  rebindMicroSBOMOverlays,
  storeSubjectGraph,
} from '../../src/overlay/overlay.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { recordSubjectGraph } from '../helpers/test-subject-graph.js'
import {
  MICRO_SBOM_SUBJECT_PATHS,
  GraphTreeMeter,
  forEachGraphSubject,
  forEachMicroSBOMSubject,
} from '../../src/overlay/subject-index.js'
import { below, random } from '../helpers/test-scenarios.js'
import { nodeListOf } from '../helpers/test-record-list.js'
import {
  GUAVA,
  app,
  dep,
  guavaUser,
  identity,
  moduleDep,
  mutualModules,
  nameOf,
  newStore,
  pkg,
  reactor,
  replaced,
  unresolvedDep,
} from '../helpers/test-utils.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'

import type {
  MicroSBOM,
  MicroSBOMKind,
} from '../../src/format/document.js'
import type {
  MicroSBOMOverlayValues,
  GraphOverlayRegistry,
  MicroSBOMSubjectKind,
} from '../../src/overlay/overlay-registry.js'
import type {
  GraphOverlayLayout,
  MicroSBOMCut,
  MicroSBOMLoadOptions,
} from '../../src/overlay/overlay.js'
import type { Adder } from '../helpers/test-utils.js'
import type { JsonValue } from '../../src/util/canonical-json.js'
import type { GraphValueType } from '../../src/graph/graph-spec.js'
import type { MicroSBOMNodeInput } from '../../src/store/store.js'
import type { Random } from '../helpers/test-scenarios.js'

// Overlays a host would register, for these tests only.
type Choice = { pick: string } | { conflict: true }

type HostValues = MicroSBOMOverlayValues & {
  'test.dev': true
  'test.notes': string
  'test.labels': { type: number; key: string }
  'test.paths': { path: string }
  'test.choices': Choice
  'example.advisory': Advisory
  'example.affects': Advisory
  'example.fixedBy': Advisory
}

type Advisory = { id: string; summary: string }

function isAdvisory(value: unknown): value is Advisory {
  return (
    isObject(value) &&
    typeof value['id'] === 'string' &&
    typeof value['summary'] === 'string'
  )
}

function isChoice(value: unknown): value is Choice {
  return (
    isObject(value) &&
    (typeof value['pick'] === 'string' || value['conflict'] === true)
  )
}

const HOST: GraphOverlayRegistry<HostValues> = {
  ...MICRO_SBOM_OVERLAYS,
  'example.advisory': { shared: true, value: { type: 'json' }, isValue: isAdvisory },
  'example.affects': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
    isValue: isAdvisory,
  },
  'example.fixedBy': {
    subject: 'use',
    repeatable: false,
    value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
    isValue: isAdvisory,
  },
  'test.dev': {
    subject: 'group',
    repeatable: false,
    value: { type: 'json' },
    isValue: (value: unknown): value is true => value === true,
  },
  'test.notes': {
    subject: 'producerPackage',
    repeatable: false,
    value: { type: 'json' },
    isValue: (value: unknown): value is string => typeof value === 'string',
  },
  'test.labels': {
    subject: 'package',
    repeatable: true,
    value: { type: 'json' },
    isValue: (value: unknown): value is { type: number; key: string } =>
      isObject(value) &&
      typeof value['type'] === 'number' &&
      typeof value['key'] === 'string',
  },
  'test.paths': {
    subject: 'use',
    repeatable: true,
    value: { type: 'json' },
    isValue: (value: unknown): value is { path: string } =>
      isObject(value) && typeof value['path'] === 'string',
  },
  'test.choices': {
    subject: 'use',
    repeatable: false,
    value: { type: 'json' },
    isValue: isChoice,
    merge: values => {
      const [first] = values
      return isChoice(first) &&
        values.every(
          value => isChoice(value) && JSON.stringify(value) === JSON.stringify(first),
        )
        ? first
        : { conflict: true }
    },
  },
}

type Overlays = MicroSBOMOverlays<string, HostValues>

function overlaysOf(store: MicroSBOMStore<string>): Overlays {
  return new MicroSBOMOverlays(store, HOST)
}

type Fixture = (store: MicroSBOMStore<string>) => unknown

async function storeOf(fixture: Fixture): Promise<MicroSBOMStore<string>> {
  const store = newStore()
  await fixture(store)
  return store
}

type Encoded = Awaited<ReturnType<Overlays['encode']>>

function encodedIn(doc: MicroSBOM): Encoded {
  return { declarations: doc.e ?? [], chunks: doc.c ?? [], overlays: doc.o ?? [] }
}

async function subjects(
  store: MicroSBOMStore<string>,
  kind: MicroSBOMSubjectKind,
): Promise<number[][]> {
  const numbering = await store.numbering()
  const paths: number[][] = []
  await forEachMicroSBOMSubject(
    recordSubjectGraph(MICRO_SBOM_SPEC, await store.document()),
    kind,
    path => {
      paths.push(path.map(position => numbering.nodeAt(position) ?? -1))
    },
  )
  return paths
}

async function positionPaths(
  doc: MicroSBOM,
  kind: MicroSBOMSubjectKind,
): Promise<number[][]> {
  const paths: number[][] = []
  await forEachMicroSBOMSubject(recordSubjectGraph(MICRO_SBOM_SPEC, doc), kind, path => {
    paths.push([...path])
  })
  return paths
}

function workspaceOf(
  store: Adder,
  root: number,
  members: number[],
) {
  const workspace = store.add({ kind: 'workspace', root, members })
  const producer = store.add({
    kind: 'producer',
    tool: 'maven',
    source: '.',
    workspaces: [workspace],
  })
  return { producer, workspace }
}

// Members x and y list one group node.
function sharedGroup(store: MicroSBOMStore<string>) {
  const usesA = store.add(dep(store.add(pkg('pkg:maven/x/a'))))
  const usesB = store.add(dep(store.add(pkg('pkg:maven/x/b')), usesA))
  const main = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesB],
  })
  const x = store.add({ kind: 'member', key: 'x', dependencyGroups: [main] })
  const y = store.add({ kind: 'member', key: 'y', dependencyGroups: [main] })
  return { store, ...workspaceOf(store, x, [x, y]), x, y, main, usesA, usesB }
}

// sharedGroup() with b alone left of its group.
function sharedGroupCut(store: MicroSBOMStore<string>) {
  const main = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [store.add(dep(store.add(pkg('pkg:maven/x/b'))))],
  })
  const x = store.add({ kind: 'member', key: 'x', dependencyGroups: [main] })
  const y = store.add({ kind: 'member', key: 'y', dependencyGroups: [main] })
  workspaceOf(store, x, [x, y])
}

// Member b depends on module a, which brings in package c here.
function moduleBringingIn(store: MicroSBOMStore<string>) {
  const a = store.add({ kind: 'member', key: 'a' })
  const usesC = store.add(dep(store.add(pkg('pkg:maven/x/c'))))
  const usesA = store.add(moduleDep(a, usesC))
  const main = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
  })
  const b = store.add({ kind: 'member', key: 'b', dependencyGroups: [main] })
  return { store, ...workspaceOf(store, a, [a, b]), a, b, main, usesA, usesC }
}

// a and b depend on each other; app's main group uses a, its test group b.
async function cyclePair(store: MicroSBOMStore<string>) {
  const a = store.add(pkg('pkg:maven/x/a'))
  const b = store.add(pkg('pkg:maven/x/b'))
  const batch = store.batch()
  const onA = batch.reserve()
  const onB = batch.reserve()
  batch.define(onA, dep(a, onB))
  batch.define(onB, dep(b, onA))
  const main = batch.add({ kind: 'dependencyGroup', name: 'main', direct: [onA] })
  const test = batch.add({ kind: 'dependencyGroup', name: 'test', direct: [onB] })
  const member = batch.add({
    kind: 'member',
    key: 'app',
    dependencyGroups: [main, test],
  })
  const workspace = batch.add({
    kind: 'workspace',
    root: member,
    members: [member],
  })
  const producer = batch.add({
    kind: 'producer',
    tool: 'maven',
    source: '.',
    workspaces: [workspace],
  })
  const node = await batch.commit()
  return {
    store,
    producer: node(producer),
    workspace: node(workspace),
    member: node(member),
    main: node(main),
    test: node(test),
    onA: node(onA),
    onB: node(onB),
  }
}

// Two dependencies of b under a, one in a cycle back to a.
async function twoCopies(store: MicroSBOMStore<string>) {
  const a = store.add(pkg('pkg:maven/x/a'))
  const b = store.add(pkg('pkg:maven/x/b'))
  const c = store.add(pkg('pkg:maven/x/c'))
  const batch = store.batch()
  const onA = batch.reserve()
  const cOnA = batch.reserve()
  batch.define(onA, dep(a, batch.add(dep(b, cOnA)), batch.add(dep(b))))
  batch.define(cOnA, dep(c, onA))
  app(batch, [onA])
  await batch.commit()
}

// Two copies of p0 under the root, one over 30 levels of two packages that
// each depend on both of the next level.
function diamondLadder(store: MicroSBOMStore<string>) {
  const p = (at: number) => store.add(pkg(`pkg:maven/x/p${at}`))
  let level: number[] = []
  for (let at = 58; at >= 0; at -= 2) {
    level = [store.add(dep(p(at), ...level)), store.add(dep(p(at + 1), ...level))]
  }
  const [overLadder = -1] = level
  app(store, [store.add(dep(p(60), overLadder, store.add(dep(p(0)))))])
}

// Every path round the cycle meets two copies at each level.
async function cyclicLadder(store: MicroSBOMStore<string>) {
  const leaf = store.add(dep(store.add(pkg('pkg:maven/x/leaf'))))
  const batch = store.batch()
  const root = batch.reserve()
  let next = [root]
  for (let at = 15; at >= 0; at--) {
    const q = store.add(pkg(`pkg:maven/x/q${at}`))
    next = [batch.add(dep(q, ...next, leaf)), batch.add(dep(q, ...next))]
  }
  batch.define(root, dep(store.add(pkg('pkg:maven/x/r')), ...next))
  app(batch, [root])
  await batch.commit()
}

// A replacement makes the two copies of a read alike; each named package
// depends on both.
// Members after the first, `app`, share its group.
function copiesReadAlike(parents: readonly string[], members = 1): Fixture {
  return store => {
    const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
    const cOnNothing = store.add(dep(p('c')))
    const cOnA = store.add(dep(p('c'), store.add(dep(p('a')))))
    const copies = [
      store.add(dep(p('a'), cOnNothing)),
      store.add(dep(p('a'), cOnA)),
    ]
    const main = store.add({
      kind: 'dependencyGroup',
      name: 'main',
      direct: parents.map(parent => store.add(dep(p(parent), ...copies))),
      replacements: [
        store.add({ kind: 'replacement', from: cOnA, to: cOnNothing }),
      ],
    })
    const member = (key: string) =>
      store.add({ kind: 'member', key, dependencyGroups: [main] })
    const first = member('app')
    const rest = Array.from({ length: members - 1 }, (_, at) =>
      member(`app${at + 1}`),
    )
    workspaceOf(store, first, [first, ...rest])
  }
}

describe('MicroSBOM subjects', () => {
  it("lists a group's uses through its replacements, each the first time", async () => {
    const { store, producer, workspace, ...node } = replaced(newStore())
    const inApp = [producer, workspace, node.app, node.appMain]
    const inLib = [producer, workspace, node.lib, node.libMain]
    expect(await subjects(store, 'use')).toEqual([
      [...inApp, node.usesA],
      [...inApp, node.bOnC1],
      [...inApp, node.usesC1],
      [...inLib, node.usesA],
      [...inLib, node.bOnC2],
      [...inLib, node.usesC2],
    ])
  })

  it('lists each dependency of a cycle once', async () => {
    const { store, producer, workspace, member, main, test, onA, onB } =
      await cyclePair(newStore())
    expect(await subjects(store, 'use')).toEqual([
      [producer, workspace, member, main, onA],
      [producer, workspace, member, main, onB],
      [producer, workspace, member, test, onB],
      [producer, workspace, member, test, onA],
    ])
  })

  it('lists a module dependency and what it brings in, not its member', async () => {
    const mutual = await mutualModules(newStore(), 'a')
    const { producer, workspace } = mutual
    expect(await subjects(mutual.store, 'use')).toEqual([
      [producer, workspace, mutual.a, mutual.aMain, mutual.usesB],
      [producer, workspace, mutual.b, mutual.bMain, mutual.usesA],
    ])
    const module = moduleBringingIn(newStore())
    const inB = [module.producer, module.workspace, module.b, module.main]
    expect(await subjects(module.store, 'use')).toEqual([
      [...inB, module.usesA],
      [...inB, module.usesC],
    ])
  })

  it('lists a group shared by two members once in each', async () => {
    const { store, producer, workspace, x, y, main, usesA, usesB } =
      sharedGroup(newStore())
    expect(await subjects(store, 'group')).toEqual([
      [producer, workspace, x, main],
      [producer, workspace, y, main],
    ])
    expect(await subjects(store, 'use')).toEqual([
      [producer, workspace, x, main, usesB],
      [producer, workspace, x, main, usesA],
      [producer, workspace, y, main, usesB],
      [producer, workspace, y, main, usesA],
    ])
  })

  it("lists a member's dependencies across its groups, each once", async () => {
    const { store, producer, workspace, a, b, ...uses } = reactor(newStore())
    expect(await subjects(store, 'memberDependency')).toEqual([
      [producer, workspace, a, uses.usesGuava],
      [producer, workspace, a, uses.usesFailureaccess],
      [producer, workspace, b, uses.usesGuava],
      [producer, workspace, b, uses.usesFailureaccess],
      [producer, workspace, b, uses.usesA],
    ])
  })

  it("lists the packages each producer reaches, members' among them", async () => {
    const { store, producer, failureaccess, guava, aPackage } = reactor(
      newStore(),
    )
    expect(await subjects(store, 'producerPackage')).toEqual([
      [producer, failureaccess],
      [producer, guava],
      [producer, aPackage],
    ])
    expect(await subjects(store, 'package')).toEqual([
      [failureaccess],
      [guava],
      [aPackage],
    ])
  })

  it('lists producers, workspaces and members by occurrence', async () => {
    const { store, producer, workspace, parent, a, b } = reactor(newStore())
    expect(await subjects(store, 'producer')).toEqual([[producer]])
    expect(await subjects(store, 'workspace')).toEqual([[producer, workspace]])
    expect(await subjects(store, 'member')).toEqual([
      [producer, workspace, parent],
      [producer, workspace, a],
      [producer, workspace, b],
    ])
  })

  it("lists a stored document's subjects as its written document does", async () => {
    const fixtures: Fixture[] = [
      reactor,
      replaced,
      sharedGroup,
      moduleBringingIn,
    ]
    for (const fixture of fixtures) {
      const store = await storeOf(fixture)
      const graph = storeSubjectGraph(store, await store.numbering())
      const written = await store.document()
      const kinds: MicroSBOMSubjectKind[] = [
        'use',
        'memberDependency',
        'producerPackage',
        'group',
      ]
      for (const kind of kinds) {
        const paths: number[][] = []
        await forEachMicroSBOMSubject(graph, kind, path => {
          paths.push([...path])
        })
        expect(paths).toEqual(await positionPaths(written, kind))
      }
    }
  })
})

function groupsOf(store: MicroSBOMStore<string>, member: number): number[] {
  const read = store.readStored(member)
  if (read.kind !== 'member') {
    throw new Error(`Node ${member} is not a member`)
  }
  return read.dependencyGroups ?? []
}

describe('MicroSBOMOverlays', () => {
  it('refuses a value that is not I-JSON as it is set', () => {
    const { store, producer } = reactor(newStore())
    const overlays = overlaysOf(store)
    expect(() => overlays.set('producer', [producer], { name: 'tool\uffff' })).toThrow(
      new TypeError('A string that has noncharacter U+FFFF is not I-JSON'),
    )
  })

  it('lays each overlay out over the subjects of its scopes, and reads it back', async () => {
    const { store, producer, workspace, a, aTest, failureaccess, guava } =
      reactor(newStore())
    const numbering = await store.numbering()
    const overlays = overlaysOf(store)
    overlays.set('producer', [producer], { name: 'example-tool' })
    overlays.set('test.dev', [producer, workspace, a, aTest], true)
    for (const [at, subject] of [failureaccess, guava].entries()) {
      overlays.set('test.notes', [producer, subject], `C${at}`)
    }
    const encoded = await overlays.encode()
    const at = (nodes: number[]) => nodes.map(n => numbering.position(n) - numbering.start(store.kindIndexOf(n)))
    expect(encoded).toEqual({
      declarations: [
        { n: 'test.dev', s: 'group', v: { type: 'json' } },
        { n: 'test.notes', s: 'producerPackage', v: { type: 'json' } },
      ],
      chunks: [],
      overlays: [
        { n: 'producer', s: [], u: 1, e: [0] },
        { n: 'producer/name', s: [], u: 1, e: ['example-tool'] },
        { n: 'test.dev', d: 0, s: at([producer, workspace, a]), u: 2, a: [1], e: [true] },
        { n: 'test.notes', d: 1, s: at([producer]), u: 3, a: [0, 1], e: ['C0', 'C1'] },
      ],
    })
    const doc: MicroSBOM = JSON.parse(JSON.stringify(await overlays.document()))
    expect(encodedIn(doc)).toEqual(encoded)
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(await read.encode()).toEqual(encoded)
    const loaded = await read.store.numbering()
    const nodeAt = (kind: MicroSBOMKind, index: number) =>
      loaded.table(kind)[index] ?? -1
    const [loadedMain, loadedTest] = groupsOf(read.store, nodeAt('member', 0))
    const loadedA = [
      nodeAt('producer', 0),
      nodeAt('workspace', 0),
      nodeAt('member', 0),
    ]
    expect(read.get('test.dev', [...loadedA, loadedTest ?? -1])).toBe(true)
    expect(read.get('test.dev', [...loadedA, loadedMain ?? -1])).toBeUndefined()
  })

  it('lays out each value on what it describes', async () => {
    const { store, producer, workspace, lib, libMain, usesC2, a, c2 } =
      replaced(newStore())
    const numbering = await store.numbering()
    const overlays = overlaysOf(store)
    overlays.set('producer', [producer], { name: 'example-tool' })
    overlays.set('environment', [producer, workspace], { java: '21' })
    overlays.set('definedAt', [producer, workspace, lib], {
      file: 'lib/pom.xml',
    })
    overlays.set('test.dev', [producer, workspace, lib, libMain], true)
    overlays.set('test.paths', [producer, workspace, lib, libMain, usesC2], {
      path: 'c@2',
    })
    overlays.set('writtenAt', [producer, workspace, lib, usesC2], {
      file: 'lib/pom.xml',
      start: 1,
    })
    overlays.set('test.notes', [producer, a], 'files of a')
    overlays.set('test.labels', [a], { type: 1, key: 'k' })
    const doc = await overlays.document()
    const encoded = (await overlays.encode()).overlays
    const at = (nodes: number[]) => nodes.map(n => numbering.position(n) - numbering.start(store.kindIndexOf(n)))
    expect(
      encoded.map(({ n, s, u }) => [n, s, u]),
    ).toEqual([
      ['definedAt', at([producer, workspace]), 2],
      ['definedAt//file', [], 1],
      ['environment', at([producer]), 1],
      ['environment//key', [], 1],
      ['environment//value', [], 1],
      ['producer', [], 1],
      ['producer/name', [], 1],
      ['writtenAt', at([producer, workspace, lib]), 3],
      ['writtenAt//file', [], 1],
      ['writtenAt//start', [], 1],
      ['test.dev', at([producer, workspace, lib]), 1],
      ['test.labels', [], 4],
      ['test.labels/', [], 1],
      ['test.notes', at([producer]), 4],
      ['test.paths', at([producer, workspace, lib, libMain]), 3],
      ['test.paths/', [], 1],
    ])
    const scopes = encoded.flatMap(({ s }) => (Array.isArray(s) ? s : []))
    expect(scopes.every(at => at < numbering.end)).toBe(true)
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(await read.encode()).toEqual(await overlays.encode())
  })

  it("keeps a repeatable overlay's values of a subject as a sorted set", async () => {
    const { store, guava } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.labels', [guava], { type: 2, key: 'b' })
    overlays.set('test.labels', [guava], { type: 1, key: 'a' })
    overlays.set('test.labels', [guava], { type: 1, key: 'a' })
    const [encoded, items] = (await overlays.encode()).overlays
    expect(encoded).toMatchObject({
      s: [],
      u: 3,
      a: [1],
      e: [[0, 1]],
    })
    expect(items).toMatchObject({
      n: 'test.labels/',
      e: [
        { key: 'a', type: 1 },
        { key: 'b', type: 2 },
      ],
    })
  })

  it('refuses to load a repeatable value out of order or repeated (O3)', async () => {
    const { store, guava } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.labels', [guava], { type: 2, key: 'b' })
    overlays.set('test.labels', [guava], { type: 1, key: 'a' })
    const doc = await overlays.document()
    const listed = (entries: unknown[]) => ({
      ...doc,
      o: (doc.o ?? []).map(record => (record.n === 'test.labels' ? { ...record, e: [entries] } : record)),
    })
    const [a, b] = overlays.all('test.labels', [guava])
    await expect(
      MicroSBOMOverlays.load(listed([1, 0]), identity, HOST),
    ).rejects.toThrow(/O3/)
    await expect(
      MicroSBOMOverlays.load(listed([0, 0]), identity, HOST),
    ).rejects.toThrow(/O3/)
    expect(
      (await MicroSBOMOverlays.load(listed([0, 1]), identity, HOST)).all(
        'test.labels',
        [guava],
      ),
    ).toEqual([a, b])
  })

  it('refuses a second value of a single-valued subject, and a bad value', async () => {
    const { store, producer, failureaccess } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('producer', [producer], { name: 'example-tool' })
    overlays.set('producer', [producer], { name: 'example-tool' })
    expect(() =>
      overlays.set('producer', [producer], { name: 'other-tool' }),
    ).toThrow(/two values/)
    expect(() =>
      overlays.set('producer', [failureaccess], { name: 'example-tool' }),
    ).toThrow(/as a producer/)
    for (const value of [false, 'true', 1, null]) {
      expect(() =>
        overlays.state('producer', [producer], value),
      ).toThrow(/refuses/)
    }
  })

  it('keeps none of the values an atomic write states when it throws', async () => {
    const { store, producer, guava, failureaccess, aPackage } = reactor(newStore())
    const overlays = overlaysOf(store)
    const [use] = await storeSubjects(store, 'use')
    if (!use) {
      throw new Error('The reactor has uses')
    }
    const labels = [
      { type: 1, key: 'a' },
      { type: 2, key: 'b' },
    ]
    overlays.set('producer', [producer], { name: 'example-tool' })
    for (const label of labels) {
      overlays.set('test.labels', [guava], label)
    }
    overlays.set('test.labels', [aPackage], { type: 1, key: 'a' })
    overlays.set('test.choices', use, { pick: 'one' })
    const tool = overlays.get('producer', [producer])
    const before = JSON.stringify(await overlays.document())
    expect(() =>
      overlays.atomically(() => {
        overlays.set('test.labels', [guava], { type: 3, key: 'c' })
        overlays.set('test.labels', [aPackage], { type: 2, key: 'b' })
        overlays.set('test.choices', use, { pick: 'two' })
        overlays.set('test.labels', [failureaccess], { type: 1, key: 'a' })
        overlays.set('test.notes', [producer, guava], 'note')
        overlays.set('producer', [producer], { name: 'example-tool' })
        overlays.set('producer', [producer], { name: 'other-tool' })
      }),
    ).toThrow(/two values/)
    expect(JSON.stringify(await overlays.document())).toBe(before)
    expect(overlays.all('test.labels', [guava])).toEqual(labels)
    expect(overlays.all('test.labels', [aPackage])).toEqual([{ type: 1, key: 'a' }])
    expect(overlays.get('test.choices', use)).toEqual({ pick: 'one' })
    expect(overlays.get('producer', [producer])).toBe(tool)
    expect(() =>
      overlays.atomically(() => {
        overlays.atomically(() => undefined)
      }),
    ).toThrow('An atomic write takes no other')
    overlays.atomically(() => {
      overlays.set('test.labels', [failureaccess], { type: 3, key: 'c' })
    })
    expect(overlays.all('test.labels', [failureaccess])).toEqual([{ type: 3, key: 'c' }])
  })

  it('counts loaded values once after an atomic write that read them throws', async () => {
    const { store, guava, failureaccess, aPackage } = reactor(newStore())
    const written = overlaysOf(store)
    const labels = [
      { type: 1, key: 'a' },
      { type: 2, key: 'b' },
    ]
    for (const label of labels) {
      written.set('test.labels', [guava], label)
    }
    const overlays = await MicroSBOMOverlays.load(await written.document(), identity, HOST)
    overlays.set('test.labels', [failureaccess], { type: 1, key: 'a' })
    const size = overlays.size('test.labels')
    expect(() =>
      overlays.atomically(() => {
        overlays.set('test.labels', [guava], { type: 3, key: 'c' })
        throw new Error('refused')
      }),
    ).toThrow('refused')
    expect(overlays.size('test.labels')).toBe(size)
    expect(overlays.all('test.labels', [guava])).toEqual(labels)
    overlays.set('test.labels', [aPackage], { type: 4, key: 'd' })
    expect(overlays.all('test.labels', [aPackage])).toEqual([{ type: 4, key: 'd' }])
  })

  it('refuses records whose scope or subject count do not fit, and skips an unknown name', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('producer', [producer], { name: 'example-tool' })
    const doc = await overlays.document()
    const [record, items] = doc.o ?? []
    const changed = (change: Record<string, unknown>, space?: Record<string, unknown>) => ({
      ...doc,
      o: [{ ...record, ...change }, { ...items, ...space }],
    })
    await expect(
      MicroSBOMOverlays.load(changed({ u: 2 }), identity, HOST),
    ).rejects.toThrow(/2 subjects/)
    await expect(
      MicroSBOMOverlays.load(changed({ s: [1] }), identity, HOST),
    ).rejects.toThrow(/O1/)
    const unknown = await MicroSBOMOverlays.load(
      changed({ n: 'x.unknown' }, { n: 'x.unknown/name' }),
      identity,
      HOST,
    )
    expect(unknown.names).toEqual([])
  })

  it('maps values to another store through a node map', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('producer', [producer], { name: 'example-tool' })
    const composed = new MicroSBOMStore(identity)
    const nodeOf = await composed.addStore(store)
    const mapped = overlaysOf(composed)
    overlays.copyTo(mapped, nodeOf)
    expect(await mapped.encode()).toEqual(await overlays.encode())
  })

  it('refuses a value for a subject the document lacks', async () => {
    const { store, producer, workspace, parent, aMain } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.dev', [producer, workspace, parent, aMain], true)
    await expect(overlays.encode()).rejects.toThrow(/no group for/)
  })
})

// `doc` with a member of no block before `block`.
function withUnknownMember(doc: MicroSBOM, block: string, value: unknown): { [member: string]: unknown } {
  const out: { [member: string]: unknown } = {}
  for (const [member, each] of Object.entries(doc)) {
    if (member === block) {
      out['x'] = value
    }
    out[member] = each
  }
  return out
}

describe('Reading a document with members of no block', () => {
  it('binds overlays by the blocks, the member ignored', async () => {
    const { store, producer, workspace, a, aTest } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.dev', [producer, workspace, a, aTest], true)
    overlays.set('definedAt', [producer, workspace, a], { file: 'a/pom.xml' })
    const doc = await overlays.document()
    const later = withUnknownMember(doc, 'd', [{ note: 'a block from a later version' }])
    expect(await validateMicroSBOM(JSON.stringify(later), HOST)).toEqual([])
    const read = await MicroSBOMOverlays.load(later, identity, HOST)
    expect(read.unknown).toEqual([{ part: 'block', key: 'x' }])
    await expect(read.encode()).rejects.toMatchObject({ rule: 'E8' })
    await expect(read.document()).rejects.toMatchObject({ rule: 'E8' })
    const kept = await composeMicroSBOMOverlays(HOST, identity, [read], { dropUnknown: true })
    expect(kept.dropped).toEqual([{ part: 'block', key: 'x' }])
    expect(await kept.encode()).toEqual(await overlays.encode())
    expect(await kept.document()).toEqual(doc)
  })

  it('lists values at the positions of the document they were read from', async () => {
    const later = await definedAtLater()
    const read = await MicroSBOMOverlays.load(later, identity, HOST)
    expect(await listedIn(read, 'definedAt', later)).toEqual(DEFINED_AT)
  })

  it('reads a document at the positions a builder loaded it at', async () => {
    const later = await definedAtLater()
    const store = newStore()
    await store.loadWritten(later)
    const read = await GraphOverlays.read(store, later, HOST, MICRO_SBOM_BUILT_INS)
    expect(await listedIn(read, 'definedAt', later)).toEqual(DEFINED_AT)
  })

  it('refuses a document that is not I-JSON, whatever its store loaded', async () => {
    const later = await definedAtLater()
    const store = newStore()
    await store.loadWritten(later)
    const broken = { ...later, o: [...(later.o ?? []), { n: 'x\ud800', s: [], u: 1, e: [1] }] }
    const error = await GraphOverlays.read(store, broken, HOST, MICRO_SBOM_BUILT_INS).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(GraphTextError)
    expect(error).toHaveProperty('message', 'Document text: has a lone surrogate')
  })

  it('lists values at the written positions once the store changes', async () => {
    const read = await MicroSBOMOverlays.load(
      await definedAtLater(),
      identity,
      HOST,
    )
    const added = read.store.add(pkg('org.example:added'))
    const member = read.store.add({
      kind: 'member',
      key: 'org.example:added',
      package: added,
    })
    const workspace = read.store.add({
      kind: 'workspace',
      root: member,
      members: [member],
    })
    const gradle = read.store.add({
      kind: 'producer',
      tool: 'gradle',
      source: 'build.gradle',
      workspaces: [workspace],
    })
    read.set('example.affects', [added], advisory('EX-1'))
    read.set('definedAt', [gradle, workspace, member], { file: 'build.gradle' })
    const written = await read.document()
    expect(await listedIn(read, 'example.affects', written)).toEqual([
      ['package', 'org.example:added'],
    ])
    expect(await listedIn(read, 'definedAt', written)).toEqual([
      ...DEFINED_AT,
      ['producer', 'gradle'],
      ['workspace', undefined],
      ['member', 'org.example:added'],
    ])
  })
})

const DEFINED_AT = [
  ['producer', 'maven'],
  ['workspace', undefined],
  ['member', 'org.example:a'],
]

async function definedAtLater(): Promise<MicroSBOM> {
  const { store, producer, workspace, a } = reactor(newStore())
  const overlays = overlaysOf(store)
  overlays.set('definedAt', [producer, workspace, a], { file: 'a/pom.xml' })
  return overlays.document()
}

async function listedIn(
  overlays: GraphOverlays<MicroSBOMStore<string>, HostValues>,
  name: string,
  doc: MicroSBOM,
): Promise<unknown[]> {
  const nodes = nodeListOf(MICRO_SBOM_SPEC, doc)
  const listed: unknown[] = []
  await overlays.forEachText(name, positions => {
    for (const position of positions) {
      const record = nodes[position]
      listed.push(
        isObject(record)
          ? [record['type'], record['tool'] ?? record['key'] ?? record['id']]
          : record,
      )
    }
  })
  return listed
}

async function textsOf(written: {
  records(): AsyncIterable<{ block: string; text: string }>
}): Promise<string[]> {
  const texts: string[] = []
  for await (const { block, text } of written.records()) {
    texts.push(`${block} ${text}`)
  }
  return texts
}

describe('Writing overlay records', () => {
  it('writes the canonical JSON of the records it encodes', async () => {
    const { store } = reactor(newStore())
    const overlays = overlaysOf(store)
    const numbering = await store.numbering()
    const uses = await storeSubjects(store, 'use')
    for (const [at, pkg] of numbering.table('package').entries()) {
      overlays.set('example.affects', [pkg], advisory(`EX-${at % 2}`))
      overlays.set('example.affects', [pkg], advisory('EX-9'))
      overlays.set('test.labels', [pkg], { type: at, key: 'é\u2028"' })
    }
    for (const [at, use] of uses.entries()) {
      overlays.set('test.choices', use, { pick: 'one' })
      overlays.set('test.choices', use, { pick: at % 2 ? 'two' : 'one' })
      overlays.set('example.fixedBy', use, advisory('EX-1'))
    }
    const read = await MicroSBOMOverlays.load(
      await overlays.document(),
      identity,
      HOST,
    )
    const composed = await composeMicroSBOMOverlays(
      HOST,
      identity,
      [overlays, read],
    )
    for (const written of [overlays, read, composed]) {
      const { declarations, chunks, overlays: scoped } = await written.encode()
      const texts = (block: string, records: readonly unknown[]) =>
        records.map(record => `${block} ${canonicalJson(record)}`)
      expect(await textsOf(written)).toEqual([
        ...(await textsOf(written.store)),
        ...texts('e', declarations),
        ...texts('c', chunks),
        ...texts('o', scoped),
      ])
    }
  })

  it('keeps the values of an overlay that is not written', async () => {
    const isString = (value: unknown): value is string =>
      typeof value === 'string'
    const registry = defineGraphOverlayRegistry({
      'test.unwritten': {
        subject: 'package',
        repeatable: false,
        value: { type: 'json' },
        written: false,
        isValue: isString,
      },
      'test.written': {
        subject: 'package',
        repeatable: false,
        value: { type: 'json' },
        isValue: isString,
      },
    })
    const { store } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, registry)
    const [pkg = -1] = (await store.numbering()).table('package')
    overlays.set('test.unwritten', [pkg], 'kept')
    overlays.set('test.written', [pkg], 'written')
    expect(overlays.get('test.unwritten', [pkg])).toBe('kept')
    expect(
      (await overlays.encode()).overlays.map(record => record['n']),
    ).toEqual(['test.written'])
  })
})

describe('Writing a loaded document again', () => {
  const linesWritten = (written: boolean) =>
    defineGraphOverlayRegistry({
      ...MICRO_SBOM_OVERLAYS,
      'example.advisory': { shared: true, value: { type: 'json' }, isValue: isAdvisory },
      'example.affects': {
        subject: 'package',
        repeatable: true,
        value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
        isValue: isAdvisory,
      },
      'test.lines': {
        subject: 'package',
        repeatable: false,
        value: { type: 'list', items: { type: 'shared', name: 'example.advisory', value: { type: 'json' } } },
        written,
        isValue: (value: unknown): value is readonly Advisory[] => Array.isArray(value) && value.every(isAdvisory),
      },
    })

  it('writes a loaded document as read, from its spaces until a value changes', async () => {
    const { store, a, b, c1 } = replaced(newStore())
    const overlays = overlaysOf(store)
    for (const [subject, id] of [[a, 'EX-2'], [b, 'EX-1'], [c1, 'EX-2']] as const) {
      overlays.set('example.affects', [subject], advisory(id))
    }
    const doc = await overlays.document()
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    const seed = vi.spyOn(GraphItemWriter.prototype, 'seed')
    try {
      expect(await read.document()).toEqual(doc)
      expect(seed).toHaveBeenCalledTimes(1)
      overlays.set('example.affects', [a], advisory('EX-0'))
      read.set('example.affects', [await packageIn(read.store, 'pkg:maven/x/a')], advisory('EX-0'))
      expect(await read.document()).toEqual(await overlays.document())
      expect(seed).toHaveBeenCalledTimes(1)
    } finally {
      seed.mockRestore()
    }
  })

  it('collects the items again after a refused atomic write', async () => {
    const { store, a } = replaced(newStore())
    const overlays = overlaysOf(store)
    overlays.set('example.affects', [a], advisory('EX-1'))
    const doc = await overlays.document()
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    const [subject = -1] = (await read.store.numbering()).table('package')
    expect(() =>
      read.atomically(() => {
        read.set('example.affects', [subject], advisory('EX-0'))
        throw new Error('refused')
      }),
    ).toThrow('refused')
    const seed = vi.spyOn(GraphItemWriter.prototype, 'seed')
    try {
      expect(await read.document()).toEqual(doc)
      expect(seed).not.toHaveBeenCalled()
    } finally {
      seed.mockRestore()
    }
  })

  it('collects the items again where a listed value is one no subject uses', async () => {
    const store = newStore()
    app(store, Array.from({ length: 40 }, (_, at) => store.add(dep(store.add(pkg(`pkg:maven/x/p${at}`))))))
    const overlays = overlaysOf(store)
    const uses = await storeSubjects(store, 'use')
    for (const [at, use] of uses.entries()) {
      overlays.set('example.fixedBy', use, advisory(`EX-${at % 12}`))
    }
    const doc = await overlays.document()
    const unused = {
      ...doc,
      o: (doc.o ?? []).map(record =>
        record.n === 'example.fixedBy' && 'c' in record && typeof record.c === 'string'
          ? { ...record, c: record.c.replaceAll('b', '0') }
          : record,
      ),
    }
    expect(unused).not.toEqual(doc)
    const read = await MicroSBOMOverlays.load(unused, identity, HOST)
    const seed = vi.spyOn(GraphItemWriter.prototype, 'seed')
    try {
      const written = await read.document()
      expect(advisoriesOf(written)).toEqual(advisoriesOf(doc).slice(0, -1))
      expect(await validateMicroSBOM(JSON.stringify(written), HOST)).toEqual([])
      expect(seed).not.toHaveBeenCalled()
    } finally {
      seed.mockRestore()
    }
  })

  it('collects the items again where a shared space has one no value holds', async () => {
    const { store, a } = replaced(newStore())
    const overlays = overlaysOf(store)
    overlays.set('example.affects', [a], advisory('EX-1'))
    const doc = await overlays.document()
    const unheld = {
      ...doc,
      o: (doc.o ?? []).map(record =>
        record.n === 'example.advisory' ? { ...record, u: 2, e: [advisory('EX-1'), advisory('EX-9')] } : record,
      ),
    }
    expect(await validateMicroSBOM(JSON.stringify(unheld), HOST)).toEqual([])
    const read = await MicroSBOMOverlays.load(unheld, identity, HOST)
    const seed = vi.spyOn(GraphItemWriter.prototype, 'seed')
    try {
      expect(await read.document()).toEqual(doc)
      expect(seed).not.toHaveBeenCalled()
    } finally {
      seed.mockRestore()
    }
  })

  const affecting = async () => {
    const { store, a, b, c1 } = replaced(newStore())
    const overlays = overlaysOf(store)
    for (const [subject, id] of [[a, 'EX-2'], [b, 'EX-1'], [c1, 'EX-2']] as const) {
      overlays.set('example.affects', [subject], advisory(id))
    }
    return overlays.document()
  }

  const seeding = async (write: () => Promise<unknown>): Promise<{ written: unknown; seeded: number }> => {
    const seed = vi.spyOn(GraphItemWriter.prototype, 'seed')
    try {
      const written = await write()
      return { written, seeded: seed.mock.calls.length }
    } finally {
      seed.mockRestore()
    }
  }

  it('writes the spaces of overlays its host does not register as read, as collected', async () => {
    const doc = await affecting()
    const read = await MicroSBOMOverlays.load(doc, identity, MICRO_SBOM_OVERLAYS)
    expect(await seeding(() => read.document())).toEqual({ written: doc, seeded: 1 })
    const collected = await composeMicroSBOMOverlays(MICRO_SBOM_OVERLAYS, identity, [read])
    expect(await seeding(() => collected.document())).toEqual({ written: doc, seeded: 0 })
  })

  it('writes the spaces of a shared type declared twice as one, as collected', async () => {
    const doc = await affecting()
    const e = doc.e ?? []
    const at = e.findIndex(record => record.n === 'example.advisory')
    const after = (position: number) => (position > at ? position + 1 : position)
    const declared = <R extends { n: string; d?: number }>(record: R): R =>
      record.d === undefined ? record : { ...record, d: record.n === 'example.advisory' ? at + 1 : after(record.d) }
    const twice = {
      ...doc,
      e: e.flatMap(record => {
        const placed = record.u ? { ...record, u: record.u.map(after) } : record
        return record.n === 'example.advisory' ? [placed, placed] : [placed]
      }),
      ...(doc.c ? { c: doc.c.map(declared) } : {}),
      o: (doc.o ?? []).map(declared),
    }
    expect((await validateMicroSBOM(JSON.stringify(twice), HOST)).map(({ rule }) => rule)).toEqual(['W8'])
    const rewritten = async <Values>(registry: GraphOverlayRegistry<Values>) => {
      const read = await MicroSBOMOverlays.load(twice, identity, registry)
      expect(await seeding(() => read.document())).toEqual({ written: doc, seeded: 1 })
      const collected = await composeMicroSBOMOverlays(registry, identity, [read])
      expect(await seeding(() => collected.document())).toEqual({ written: doc, seeded: 0 })
    }
    await rewritten(HOST)
    await rewritten(MICRO_SBOM_OVERLAYS)
  })

  it('writes none of the items only an overlay that is not written holds', async () => {
    const { store, guava } = reactor(newStore())
    const both = new MicroSBOMOverlays(store, linesWritten(true))
    const affectsOnly = new MicroSBOMOverlays(store, linesWritten(false))
    for (const overlays of [both, affectsOnly]) {
      overlays.set('example.affects', [guava], advisory('EX-1'))
      overlays.set('test.lines', [guava], [advisory('EX-2'), advisory('EX-1')])
    }
    const read = await MicroSBOMOverlays.load(await both.document(), identity, linesWritten(false))
    const doc = await read.document()
    expect(doc).toEqual(await affectsOnly.document())
    expect(advisoriesOf(doc)).toEqual([advisory('EX-1')])
    expect(await validateMicroSBOM(JSON.stringify(doc), linesWritten(false))).toEqual([])
  })
})

describe('Merging the values of positions one use stands for', () => {
  it('merges a second value set on one use by its spec', async () => {
    const { store } = reactor(newStore())
    const overlays = overlaysOf(store)
    const [use] = await storeSubjects(store, 'use')
    if (!use) {
      throw new Error('The reactor has uses')
    }
    overlays.set('test.choices', use, { pick: 'one' })
    overlays.set('test.choices', use, { pick: 'two' })
    expect(overlays.get('test.choices', use)).toEqual({ conflict: true })
  })

  it('refuses a merged value its spec refuses', async () => {
    const { store } = reactor(newStore())
    const digits: GraphOverlayRegistry<{ 'test.digit': number }> = {
      'test.digit': {
        subject: 'use',
        repeatable: false,
        value: { type: 'json' },
        isValue: (value: unknown): value is number =>
          typeof value === 'number' && value >= 0 && value < 10,
        merge: values =>
          values.reduce<number>(
            (sum, value) => sum + (typeof value === 'number' ? value : 0),
            0,
          ),
      },
    }
    const overlays = new MicroSBOMOverlays(store, digits)
    const [use] = await storeSubjects(store, 'use')
    if (!use) {
      throw new Error('The reactor has uses')
    }
    overlays.set('test.digit', use, 4)
    overlays.set('test.digit', use, 5)
    expect(overlays.get('test.digit', use)).toBe(9)
    expect(() => overlays.set('test.digit', use, 6)).toThrow(
      /merges to 15, which its spec refuses/,
    )
    expect(overlays.get('test.digit', use)).toBe(9)
  })
})

describe('Values as deep as the limit', () => {
  const nested = (depth: number): JsonValue => (depth ? [nested(depth - 1)] : 1)
  const registry = defineGraphOverlayRegistry({
    'test.single': { subject: 'package', repeatable: false, value: { type: 'json' }, isValue: isJsonValue },
    'test.many': { subject: 'package', repeatable: true, value: { type: 'json' }, isValue: isJsonValue },
    'test.wrapped': {
      subject: 'use',
      repeatable: false,
      value: { type: 'json' },
      isValue: isJsonValue,
      merge: values => ({ merged: values.filter(isJsonValue) }),
    },
  })

  it.for<{ name: 'test.single' | 'test.many'; deepest: number }>([
    { name: 'test.single', deepest: GRAPH_MAX_VALUE_DEPTH },
    { name: 'test.many', deepest: GRAPH_MAX_VALUE_DEPTH - 1 },
  ])('writes and reads $name values $deepest deep, and refuses deeper', async ({ name, deepest }) => {
    const { store } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, registry)
    const [pkg = -1] = (await store.numbering()).table('package')
    expect(() => overlays.set(name, [pkg], nested(deepest + 1))).toThrow(
      new GraphOverlayError('O3', name, `has a value nesting deeper than ${GRAPH_MAX_VALUE_DEPTH}`),
    )
    overlays.set(name, [pkg], nested(deepest))
    const read = await MicroSBOMOverlays.load(await overlays.document(), identity, registry)
    const encoded = await overlays.encode()
    expect(JSON.stringify(encoded)).toContain(JSON.stringify(nested(deepest)))
    expect(await read.encode()).toEqual(encoded)
  })

  it('refuses a merged value that nests past the limit', async () => {
    const { store } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, registry)
    const [use] = await storeSubjects(store, 'use')
    if (!use) {
      throw new Error('The reactor has uses')
    }
    const deepest = nested(GRAPH_MAX_VALUE_DEPTH - 1)
    overlays.set('test.wrapped', use, deepest)
    expect(() => overlays.set('test.wrapped', use, 'other')).toThrow(
      `has a value nesting deeper than ${GRAPH_MAX_VALUE_DEPTH}`,
    )
    expect(overlays.get('test.wrapped', use)).toEqual(deepest)
  })
})

async function storeSubjects(
  store: MicroSBOMStore<string>,
  kind: MicroSBOMSubjectKind,
): Promise<number[][]> {
  const numbering = await store.numbering()
  const kinds = MICRO_SBOM_SUBJECT_PATHS[kind]
  const paths: number[][] = []
  await forEachMicroSBOMSubject(
    storeSubjectGraph(store, numbering),
    kind,
    path => {
      paths.push(
        path.map((position, at) => {
          const found = numbering.nodeAt(position)
          if (found === undefined || store.kindOf(found) !== kinds[at]) {
            throw new Error(`No ${kinds[at]} at ${position}`)
          }
          return found
        }),
      )
    },
  )
  return paths
}

// A use as `member group dependency -> its dependencies`.
function labelOfUse(
  store: MicroSBOMStore<string>,
  path: readonly number[],
): string {
  const [, , member, group, dependency] = path
  const name = (node: number): string => {
    const read = store.readStored(node)
    if (read.kind === 'member') {
      return `member ${read.key}`
    }
    if (read.kind === 'package') {
      return nameOf(read.id)
    }
    if (read.kind === 'dependency') {
      return 'member' in read ? name(read.member) : name(read.package)
    }
    if (read.kind === 'dependencyGroup') {
      return read.name
    }
    throw new Error(`Node ${node} is a ${read.kind}`)
  }
  const read = store.readStored(dependency ?? -1)
  const below =
    read.kind === 'dependency' ? (read.dependsOn ?? []).map(name) : []
  return `${name(member ?? -1)} ${name(group ?? -1)} ${name(dependency ?? -1)} -> ${below.join(', ')}`
}

// Every workspace's dependencies on the named packages, or named as
// `package -> packages below`.
async function cutOf(
  store: MicroSBOMStore<string>,
  names: readonly string[],
): Promise<MicroSBOMCut> {
  const doc = await store.document()
  const dependencies = doc.d ?? []
  const packageOf = (at: number) => {
    const p = dependencies[at]?.p
    const read = p === undefined ? undefined : doc.k?.[p]
    return read && nameOf(read.i)
  }
  const cut = dependencies.flatMap((record, at) => {
    const name = packageOf(at)
    if (name === undefined) {
      return []
    }
    const below = (record.d ?? []).map(packageOf).join(', ')
    return names.includes(name) || names.includes(`${name} -> ${below}`)
      ? [at]
      : []
  })
  return new Map((doc.w ?? []).map((_, at) => [at, cut] as const))
}

async function rebound(
  from: Fixture,
  to: Fixture,
  cut: readonly string[] = [],
  gap = false,
): Promise<string[]> {
  return (await rebinding(from, to, cut, gap)).uses
}

async function rebinding(
  from: Fixture,
  to: Fixture,
  cut: readonly string[] = [],
  gap = false,
  options: MicroSBOMLoadOptions = {},
): Promise<{ uses: string[]; ambiguous: number }> {
  const before = await storeOf(from)
  const after = await storeOf(to)
  const values = overlaysOf(before)
  for (const path of await storeSubjects(before, 'use')) {
    values.set('test.paths', path, { path: labelOfUse(before, path) })
  }
  const target = overlaysOf(after)
  const cutAt = await cutOf(before, cut)
  const { ambiguous } = gap
    ? await rebindMicroSBOMOverlays(
        await MicroSBOMOverlays.load(
          withUnknownMember(await values.document(), 'k', [{ note: 'a block from a later version' }]),
          identity,
          HOST,
        ),
        target,
        cutAt,
        options,
      )
    : await rebindMicroSBOMOverlays(values, target, cutAt, options)
  const uses = (await storeSubjects(after, 'use')).map(
    path =>
      `${labelOfUse(after, path)}: ${target
        .all('test.paths', path)
        .map(record => record.path)
        .join(' | ')}`,
  )
  return { uses, ambiguous }
}

async function boundToItself(fixture: Fixture): Promise<string[]> {
  const store = await storeOf(fixture)
  return (await storeSubjects(store, 'use')).map(path => {
    const label = labelOfUse(store, path)
    return `${label}: ${label}`
  })
}

describe('rebindMicroSBOMOverlays', () => {
  const vectors: [string, Fixture][] = [
    ['a cycle', cyclePair],
    ['a replacement', replaced],
    ['module dependencies', store => mutualModules(store, '.')],
    ['a shared group', sharedGroup],
    ['a module bringing in a package', moduleBringingIn],
    ['two copies of a package under one, one in a cycle', twoCopies],
    ['two copies of a package over a deep diamond ladder', diamondLadder],
    ['two copies of each package of a ladder in a cycle', cyclicLadder],
  ]
  for (const [name, fixture] of vectors) {
    it(`gives each use of ${name} its own value again`, async () => {
      expect(await rebound(fixture, fixture)).toEqual(
        await boundToItself(fixture),
      )
    })
  }

  it('binds no use of a resolved package to an unresolved one', async () => {
    const usingK =
      (unresolved: boolean): Fixture =>
      store => {
        const k = store.add(pkg('pkg:npm/k@1'))
        const usesK = store.add(unresolved ? unresolvedDep(k) : dep(k))
        app(store, [usesK])
      }
    expect(await rebound(usingK(false), usingK(true))).toEqual([
      'member app main k@1 -> : ',
    ])
    expect(await rebound(usingK(true), usingK(true))).toEqual(
      await boundToItself(usingK(true)),
    )
  })

  it('binds a cycle to one that reads the same around fewer dependencies', async () => {
    // Before, the cycle goes round twice: a replacement makes its second a
    // read as the first.
    const cycle =
      (twice: boolean): Fixture =>
      async store => {
        const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
        const cOnNothing = store.add(dep(p('c')))
        const cOnE = store.add(dep(p('c'), store.add(dep(p('e')))))
        const batch = store.batch()
        const first = batch.reserve()
        const second = twice ? batch.reserve() : first
        batch.define(first, dep(p('a'), batch.add(dep(p('b'), second)), cOnNothing))
        if (twice) {
          batch.define(second, dep(p('a'), batch.add(dep(p('b'), first)), cOnE))
        }
        const main = batch.add({
          kind: 'dependencyGroup',
          name: 'main',
          direct: [batch.add(dep(p('q'), first, batch.add(dep(p('a')))))],
          ...(twice && {
            replacements: [
              batch.add({ kind: 'replacement', from: cOnE, to: cOnNothing }),
            ],
          }),
        })
        const member = batch.add({
          kind: 'member',
          key: 'app',
          dependencyGroups: [main],
        })
        workspaceOf(batch, member, [member])
        await batch.commit()
      }
    expect(await rebound(cycle(true), cycle(false))).toEqual([
      'member app main q -> a, a: member app main q -> a, a',
      'member app main a -> : member app main a -> ',
      'member app main a -> c, b: member app main a -> c, b',
      'member app main c -> : member app main c -> ',
      'member app main b -> a: member app main b -> a',
    ])
  })

  it('counts and drops the values of a use two counterparts read alike to', async () => {
    const copies = copiesReadAlike(['q'])
    expect(await rebinding(copies, copies)).toEqual({
      uses: [
        'member app main q -> a, a: member app main q -> a, a',
        'member app main a -> c: ',
        'member app main c -> : ',
        'member app main a -> c: ',
      ],
      ambiguous: 2,
    })
  })

  it('counts a use two counterparts read alike to once for each member', async () => {
    const shared = copiesReadAlike(['q'], 3)
    expect((await rebinding(shared, shared)).ambiguous).toBe(3 * 2)
  })

  it('counts a use two counterparts read alike to once, however many lead to it', async () => {
    const both = copiesReadAlike(['q', 'r'])
    expect((await rebinding(both, both)).ambiguous).toBe(2)
  })

  it('drops the values of uses a cut takes out', async () => {
    const kept = [
      'member x main b -> : member x main b -> a',
      'member y main b -> : member y main b -> a',
    ]
    expect(await rebound(sharedGroup, sharedGroupCut, ['a'])).toEqual(kept)
    expect(await rebound(sharedGroup, sharedGroupCut, ['a'], true)).toEqual(
      kept,
    )
  })

  describe('nodes whose key two new ones share', () => {
    // Runs of npm on one input, each with an app using a and its own, and a
    // member of its own when it names one: one producer per run, or one
    // workspace per run under one producer.
    const runs =
      (
        libs: readonly (string | undefined)[],
        usesA: boolean,
        oneProducer: boolean,
      ): Fixture =>
      store => {
        const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
        const workspaces = libs.map((lib, at) => {
          const own = store.add(dep(p(`own${at}`)))
          const direct = usesA ? [store.add(dep(p('a'))), own] : [own]
          const app = store.add({
            kind: 'member',
            key: 'app',
            dependencyGroups: [
              store.add({ kind: 'dependencyGroup', name: 'main', direct }),
            ],
          })
          const members = lib
            ? [app, store.add({ kind: 'member', key: lib })]
            : [app]
          return store.add({ kind: 'workspace', root: app, members })
        })
        const producer = (of: number[]) =>
          store.add({
            kind: 'producer',
            tool: 'npm',
            source: '.',
            workspaces: of,
          })
        if (oneProducer) {
          producer(workspaces)
        } else {
          workspaces.forEach(workspace => producer([workspace]))
        }
      }
    // The key of the last member of a workspace, or of a producer's first.
    const lastMember = (store: MicroSBOMStore<string>, node: number) => {
      const read = store.readStored(node)
      const workspace =
        read.kind === 'producer'
          ? store.readStored(read.workspaces[0] ?? -1)
          : read
      const member =
        workspace.kind === 'workspace'
          ? store.readStored(workspace.members.at(-1) ?? -1)
          : workspace
      return member.kind === 'member' ? member.key : ''
    }
    const rebindRuns = async (
      libs: readonly (string | undefined)[],
      cut: readonly string[],
      { nowLibs = libs, oneProducer = false } = {},
    ) => {
      const before = await storeOf(runs(libs, true, oneProducer))
      const after = await storeOf(runs(nowLibs, cut.length === 0, oneProducer))
      const values = overlaysOf(before)
      const useLabel = (store: MicroSBOMStore<string>, path: number[]) =>
        `${lastMember(store, path[1] ?? -1)} ${labelOfUse(store, path)}`
      for (const [producer = -1] of await storeSubjects(before, 'producer')) {
        values.set('producer', [producer], {
          name: lastMember(before, producer),
        })
      }
      for (const path of await storeSubjects(before, 'workspace')) {
        values.set('environment', path, {
          lib: lastMember(before, path[1] ?? -1),
        })
      }
      for (const path of await storeSubjects(before, 'use')) {
        values.set('test.paths', path, { path: useLabel(before, path) })
      }
      const target = overlaysOf(after)
      const { ambiguous } = await rebindMicroSBOMOverlays(
        values,
        target,
        await cutOf(before, cut),
      )
      const producers = (await storeSubjects(after, 'producer')).map(
        ([producer = -1]) => target.get('producer', [producer])?.name,
      )
      const workspaces = (await storeSubjects(after, 'workspace')).map(
        path => [
          lastMember(after, path[1] ?? -1),
          target.get('environment', path)?.['lib'],
        ],
      )
      const uses = (await storeSubjects(after, 'use')).map(path => [
        useLabel(after, path),
        target.all('test.paths', path).map(value => value.path).join(),
      ])
      return { ambiguous, producers, workspaces, uses }
    }
    const kept = [
      ['lib1', 'lib1'],
      ['lib2', 'lib2'],
    ]

    it('binds each producer to the one with its members', async () => {
      const { ambiguous, producers, workspaces, uses } = await rebindRuns(
        ['lib1', 'lib2'],
        ['a'],
      )
      expect(ambiguous).toBe(0)
      expect(producers).toEqual(['lib1', 'lib2'])
      expect(workspaces).toEqual(kept)
      expect(uses).toHaveLength(2)
      for (const [label, value] of uses) {
        expect(value).toBe(label)
      }
    })

    it('binds each workspace to the one with its members', async () => {
      const { ambiguous, workspaces } = await rebindRuns(
        ['lib1', 'lib2'],
        ['a'],
        { oneProducer: true },
      )
      expect(ambiguous).toBe(0)
      expect(workspaces).toEqual(kept)
    })

    it('binds neither when their members are alike', async () => {
      const { ambiguous, producers, uses } = await rebindRuns(
        [undefined, undefined],
        ['a'],
      )
      expect(ambiguous).toBe(2)
      expect(producers).toEqual([undefined, undefined])
      expect(uses.map(([, value]) => value)).toEqual(['', ''])
    })

    it('binds neither that differs in dependencies alone', async () => {
      const { ambiguous, producers } = await rebindRuns(
        [undefined, undefined],
        [],
      )
      expect(ambiguous).toBe(2)
      expect(producers).toEqual([undefined, undefined])
    })

    it('binds neither when none has its skeleton', async () => {
      const { ambiguous, producers } = await rebindRuns(['lib1', 'lib2'], [], {
        nowLibs: ['lib3', 'lib4'],
      })
      expect(ambiguous).toBe(2)
      expect(producers).toEqual([undefined, undefined])
    })
  })

  it('reads no more dependencies than its budget', async () => {
    const pairs: [Fixture, Fixture, string[]][] = [
      [sharedGroup, sharedGroupCut, ['a']],
      [cyclePair, cyclePair, []],
    ]
    for (const [from, to, cut] of pairs) {
      const meter = new GraphTreeMeter()
      const unbounded = await rebinding(from, to, cut, false, { meter })
      expect(meter.used).toBeGreaterThan(0)
      await expect(
        rebinding(from, to, cut, false, { treeBudget: meter.used - 1 }),
      ).rejects.toEqual(new GraphBudgetError('treeBudget', meter.used - 1))
      expect(
        await rebinding(from, to, cut, false, { treeBudget: meter.used }),
      ).toEqual(unbounded)
      expect(await rebinding(from, to, cut)).toEqual(unbounded)
    }
  })

  it('reads a group many members share as one', async () => {
    const sharing =
      (members: number): Fixture =>
      store => {
        const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
        const usesA = store.add(dep(p('a'), store.add(dep(p('b')))))
        const main = store.add({
          kind: 'dependencyGroup',
          name: 'main',
          direct: [usesA],
        })
        const member = (key: string) =>
          store.add({ kind: 'member', key, dependencyGroups: [main] })
        const first = member('m0')
        const rest = Array.from({ length: members - 1 }, (_, at) =>
          member(`m${at + 1}`),
        )
        workspaceOf(store, first, [first, ...rest])
      }
    const used = async (members: number) => {
      const meter = new GraphTreeMeter()
      await rebinding(sharing(members), sharing(members), [], false, { meter })
      return meter.used
    }
    expect(await used(4)).toBe(await used(1))
  })

  it('keeps a use whose edge a replacement leads away from the cut', async () => {
    // lib's group replaces b on c@1, which the cut takes out, with b on c@2.
    const cut: Fixture = store => {
      const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
      const onC2 = store.add(dep(p('b'), store.add(dep(p('c@2')))))
      const group = (direct: number) =>
        store.add({ kind: 'dependencyGroup', name: 'main', direct: [direct] })
      const app = store.add({
        kind: 'member',
        key: 'app',
        dependencyGroups: [group(store.add(dep(p('a'))))],
      })
      const lib = store.add({
        kind: 'member',
        key: 'lib',
        dependencyGroups: [group(store.add(dep(p('a'), onC2)))],
      })
      workspaceOf(store, app, [app, lib])
    }
    expect(await rebound(replaced, cut, ['b -> c@1'])).toEqual([
      'member app main a -> : member app main a -> b',
      'member lib main a -> b: member lib main a -> b',
      'member lib main b -> c@2: member lib main b -> c@2',
      'member lib main c@2 -> : member lib main c@2 -> ',
    ])
  })

  it('drops a use whose edge a replacement leads into the cut', async () => {
    // lib's group reads b on c@1 as b on c@2, which the cut takes out.
    const cut: Fixture = store => {
      const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
      const onC1 = store.add(dep(p('b'), store.add(dep(p('c@1')))))
      const group = (direct: number) =>
        store.add({ kind: 'dependencyGroup', name: 'main', direct: [direct] })
      const app = store.add({
        kind: 'member',
        key: 'app',
        dependencyGroups: [group(store.add(dep(p('a'), onC1)))],
      })
      const lib = store.add({
        kind: 'member',
        key: 'lib',
        dependencyGroups: [group(store.add(dep(p('a'))))],
      })
      workspaceOf(store, app, [app, lib])
    }
    expect(await rebound(replaced, cut, ['b -> c@2'])).toEqual([
      'member app main a -> b: member app main a -> b',
      'member app main b -> c@1: member app main b -> c@1',
      'member app main c@1 -> : member app main c@1 -> ',
      'member lib main a -> : member lib main a -> b',
    ])
  })

  it('binds a dependency two others share to the one it became', async () => {
    const shared =
      (withA: boolean): Fixture =>
      store => {
        const p = (name: string) => store.add(pkg(`pkg:maven/x/${name}`))
        const below = withA ? [store.add(dep(p('a')))] : []
        const onX = store.add(dep(p('x'), ...below))
        const onB = store.add(dep(p('b'), onX))
        const onC = store.add(dep(p('c'), onX))
        app(store, [store.add(dep(p('p'), onB, onC))])
      }
    expect(await rebound(shared(true), shared(false), ['a'])).toEqual([
      'member app main p -> b, c: member app main p -> b, c',
      'member app main b -> x: member app main b -> x',
      'member app main x -> : member app main x -> a',
      'member app main c -> x: member app main c -> x',
    ])
  })

  it('binds nothing a cut it is not told of changed', async () => {
    expect(await rebound(sharedGroup, sharedGroupCut)).toEqual([
      'member x main b -> : ',
      'member y main b -> : ',
    ])
  })

  it('binds a member two workspaces share to what each workspace made of it', async () => {
    // y's workspace lists x, or a member x of its own.
    const sharing =
      (ownX: boolean): Fixture =>
      store => {
        const usesA = store.add(dep(store.add(pkg('pkg:maven/x/a'))))
        const usesB = store.add(dep(store.add(pkg('pkg:maven/x/b')), usesA))
        const x = store.add({
          kind: 'member',
          key: 'x',
          dependencyGroups: [
            store.add({ kind: 'dependencyGroup', name: 'main', direct: [usesB] }),
          ],
        })
        const y = store.add({ kind: 'member', key: 'y' })
        const xOfY = ownX
          ? store.add({
              kind: 'member',
              key: 'x',
              dependencyGroups: [
                store.add({
                  kind: 'dependencyGroup',
                  name: 'main',
                  direct: [usesA],
                }),
              ],
            })
          : x
        store.add({
          kind: 'producer',
          tool: 'maven',
          source: '.',
          workspaces: [
            store.add({ kind: 'workspace', root: x, members: [x] }),
            store.add({ kind: 'workspace', root: y, members: [y, xOfY] }),
          ],
        })
      }
    const rootOf = (store: MicroSBOMStore<string>, workspace: number) => {
      const read = store.readStored(workspace)
      const root = read.kind === 'workspace' ? store.readStored(read.root) : read
      return root.kind === 'member' ? root.key : ''
    }
    const before = await storeOf(sharing(false))
    const after = await storeOf(sharing(true))
    const values = overlaysOf(before)
    for (const path of await storeSubjects(before, 'member')) {
      values.set('definedAt', path, {
        file: `${rootOf(before, path[1] ?? -1)}.xml`,
      })
    }
    const target = overlaysOf(after)
    await rebindMicroSBOMOverlays(values, target, new Map())
    const bound = (await storeSubjects(after, 'member')).map(path => [
      rootOf(after, path[1] ?? -1),
      target.all('definedAt', path),
    ])
    expect(bound).toEqual([
      ['x', [{ file: 'x.xml' }]],
      ['y', [{ file: 'y.xml' }]],
      ['y', [{ file: 'y.xml' }]],
    ])
  })

  it("binds a member's dependency to each node its groups' readings became", async () => {
    // app's test group reads a over b on c@2 by a replacement, or directly.
    const readings =
      (replacing: boolean): Fixture =>
      store => {
        const a = store.add(pkg('pkg:maven/x/a'))
        const b = store.add(pkg('pkg:maven/x/b'))
        const bOnC1 = store.add(dep(b, store.add(dep(store.add(pkg('pkg:maven/x/c@1'))))))
        const bOnC2 = store.add(dep(b, store.add(dep(store.add(pkg('pkg:maven/x/c@2'))))))
        const usesA = store.add(dep(a, bOnC1))
        const test: MicroSBOMNodeInput<string> = replacing
          ? {
              kind: 'dependencyGroup',
              name: 'test',
              direct: [usesA],
              replacements: [
                store.add({ kind: 'replacement', from: bOnC1, to: bOnC2 }),
              ],
            }
          : {
              kind: 'dependencyGroup',
              name: 'test',
              direct: [store.add(dep(a, bOnC2))],
            }
        const member = store.add({
          kind: 'member',
          key: 'app',
          dependencyGroups: [
            store.add({ kind: 'dependencyGroup', name: 'main', direct: [usesA] }),
            store.add(test),
          ],
        })
        workspaceOf(store, member, [member])
      }
    const label = (store: MicroSBOMStore<string>, path: readonly number[]) => {
      const dependency = store.readStored(path.at(-1) ?? -1)
      const read =
        dependency.kind === 'dependency' && 'package' in dependency
          ? store.readStored(dependency.package)
          : dependency
      return read.kind === 'package' ? nameOf(read.id) : ''
    }
    const before = await storeOf(readings(true))
    const after = await storeOf(readings(false))
    const values = overlaysOf(before)
    for (const path of await storeSubjects(before, 'memberDependency')) {
      values.set('declarations', path, { file: label(before, path) })
    }
    const target = overlaysOf(after)
    await rebindMicroSBOMOverlays(values, target, new Map())
    expect(
      (await storeSubjects(after, 'memberDependency')).map(path => [
        label(after, path),
        target.all('declarations', path).map(({ file }) => file),
      ]),
    ).toEqual([
      ['a', ['a']],
      ['b', ['b']],
      ['c@1', ['c@1']],
      ['a', ['a']],
      ['b', ['b']],
      ['c@2', ['c@2']],
    ])
  })

  it('binds a replaced use to the use it replaced', async () => {
    // lib's group replaces b on c@1 with b on nothing.
    const cut: Fixture = store => {
      const b = store.add(pkg('pkg:maven/x/b'))
      const bOnC1 = store.add(dep(b, store.add(dep(store.add(pkg('pkg:maven/x/c@1'))))))
      const usesA = store.add(dep(store.add(pkg('pkg:maven/x/a')), bOnC1))
      const appMember = store.add({
        kind: 'member',
        key: 'app',
        dependencyGroups: [
          store.add({ kind: 'dependencyGroup', name: 'main', direct: [usesA] }),
        ],
      })
      const lib = store.add({
        kind: 'member',
        key: 'lib',
        dependencyGroups: [
          store.add({
            kind: 'dependencyGroup',
            name: 'main',
            direct: [usesA],
            replacements: [
              store.add({ kind: 'replacement', from: bOnC1, to: store.add(dep(b)) }),
            ],
          }),
        ],
      })
      workspaceOf(store, appMember, [appMember, lib])
    }
    expect(await rebound(replaced, cut, ['c@2'])).toEqual([
      'member app main a -> b: member app main a -> b',
      'member app main b -> c@1: member app main b -> c@1',
      'member app main c@1 -> : member app main c@1 -> ',
      'member lib main a -> b: member lib main a -> b',
      'member lib main b -> : member lib main b -> c@2',
    ])
  })

  it('drops the values of packages a producer no longer reaches', async () => {
    const build = (cut: boolean) => {
      const store = newStore()
      const x = store.add(dep(store.add(pkg('pkg:maven/x/x'))))
      const y = store.add(dep(store.add(pkg('pkg:maven/x/y'))))
      const producer = (source: string, direct: number[]) => {
        const group = store.add({ kind: 'dependencyGroup', name: 'main', direct })
        const member = store.add({ kind: 'member', key: 'app', dependencyGroups: [group] })
        const workspace = store.add({ kind: 'workspace', root: member, members: [member] })
        store.add({ kind: 'producer', tool: 'maven', source, workspaces: [workspace] })
        return workspace
      }
      return { store, x, a: producer('a', cut ? [y] : [x, y]), b: producer('b', [x]) }
    }
    const label = (store: MicroSBOMStore<string>, path: readonly number[]) => {
      const producer = store.readStored(path[0] ?? -1)
      const read = store.readStored(path[1] ?? -1)
      return `${producer.kind === 'producer' ? producer.source : ''} ${read.kind === 'package' ? nameOf(read.id) : ''}`
    }
    const before = build(false)
    const after = build(true)
    const values = overlaysOf(before.store)
    for (const path of await storeSubjects(before.store, 'producerPackage')) {
      values.set('test.notes', path, label(before.store, path))
    }
    const target = overlaysOf(after.store)
    const numbering = await before.store.numbering()
    const index = (node: number) => numbering.position(node) - numbering.start(before.store.kindIndexOf(node))
    const cut = new Map([[index(before.a), [index(before.x)]]])

    expect(await rebindMicroSBOMOverlays(values, target, cut)).toEqual({
      ambiguous: 0,
      dropped: [],
    })

    expect(
      (await storeSubjects(after.store, 'producerPackage')).map(path => [
        label(after.store, path),
        target.get('test.notes', path),
      ]),
    ).toEqual([
      ['a y', 'a y'],
      ['b x', 'b x'],
    ])
    expect(await validateMicroSBOM(JSON.stringify(await target.document()), HOST)).toEqual([])
  })
})

async function packageIn(
  store: MicroSBOMStore<string>,
  id: string,
): Promise<number> {
  const doc = await store.document()
  const at = (doc.k ?? []).findIndex(record => record.i === id)
  return (await store.numbering()).nodeAt(at) ?? -1
}

// Members, workspaces and producers sharing what they list, groups that
// replace, and workspaces with unreached dependencies; each overlay of HOST
// on some of its subjects.
async function randomShared(next: Random): Promise<Overlays> {
  const pick = (n: number) => below(next, n)
  const some = <T>(items: readonly T[], least: number) => {
    const kept = items.filter(() => next() < 0.5)
    return kept.length < least ? items.slice(0, least) : kept
  }
  const store = newStore()
  const batch = store.batch()
  const pkgs = Array.from({ length: 1 + pick(4) }, (_, at) =>
    batch.add({ kind: 'package', id: `p${at}` }),
  )
  const dependencies = Array.from({ length: 2 + pick(10) }, () =>
    batch.reserve(),
  )
  const anyDependency = () => dependencies[pick(dependencies.length)] ?? 0
  // The first dependency is the one groups replace; workspaces list it
  // unreached, so it is numbered whatever replaces it.
  const replaceable = batch.add({ kind: 'package', id: 'replaceable' })
  for (const [at, dependency] of dependencies.entries()) {
    batch.define(
      dependency,
      at
        ? {
            kind: 'dependency',
            package: pkgs[pick(pkgs.length)] ?? 0,
            dependsOn: Array.from({ length: pick(3) }, anyDependency),
          }
        : { kind: 'dependency', package: replaceable },
    )
  }
  const replacement = () => [
    batch.add({
      kind: 'replacement',
      from: dependencies[0] ?? 0,
      to: batch.add({
        kind: 'dependency',
        package: replaceable,
        dependsOn: [anyDependency()],
      }),
    }),
  ]
  const groups = Array.from({ length: 1 + pick(4) }, (_, at) => {
    const replaces = next() < 0.4
    const direct = Array.from({ length: 1 + pick(2) }, anyDependency)
    return batch.add({
      kind: 'dependencyGroup',
      name: `g${at}`,
      direct: replaces ? [dependencies[0] ?? 0, ...direct] : direct,
      replacements: replaces ? replacement() : [],
    })
  })
  const members = Array.from({ length: 1 + pick(5) }, (_, at) =>
    batch.add({
      kind: 'member',
      key: `m${at}`,
      dependencyGroups: some(groups, 0),
    }),
  )
  const workspaces = Array.from({ length: 1 + pick(3) }, () => {
    const listed = some(members, 1)
    return batch.add({
      kind: 'workspace',
      root: listed[0] ?? 0,
      members: listed,
      unreached: [
        dependencies[0] ?? 0,
        ...(next() < 0.5 ? [anyDependency()] : []),
      ],
    })
  })
  Array.from({ length: 1 + pick(2) }, (_, at) =>
    batch.add({
      kind: 'producer',
      tool: `t${at}`,
      workspaces: some(workspaces, 1),
    }),
  )
  await batch.commit()
  const overlays = overlaysOf(store)
  const numbering = await store.numbering()
  const graph = storeSubjectGraph(store, numbering)
  const valueOf = (name: OverlayName, at: number): unknown => {
    switch (name) {
      case 'producer':
        return { name: `tool ${at}` }
      case 'environment':
        return { java: `${at}` }
      case 'test.dev':
        return true
      case 'test.paths':
        return { path: `${at}` }
      case 'test.choices':
        return { pick: `${at}` }
      case 'test.notes':
        return `${at}`
      case 'test.labels':
        return { type: at, key: 'k' }
      case 'example.affects':
      case 'example.fixedBy':
        return advisory(`A${at}`)
      default:
        return { file: `f${at}` }
    }
  }
  for (const name of OVERLAY_NAMES) {
    const { subject, repeatable } = graphScopedSpec(HOST, name)
    const density = [0.1, 0.6, 1][pick(3)] ?? 1
    const paths: number[][] = []
    await forEachGraphSubject(MICRO_SBOM_SPEC, graph, subject, path => {
      if (next() < density) {
        paths.push(path.map(position => numbering.nodeAt(position) ?? -1))
      }
    })
    for (const path of paths) {
      const value = pick(3)
      for (let more = repeatable ? pick(3) : 0; more >= 0; more--) {
        overlays.state(name, path, valueOf(name, value + more))
      }
    }
  }
  return overlays
}

type OverlayName = Exclude<keyof HostValues, 'example.advisory'>

const OVERLAY_NAMES: readonly OverlayName[] = [
  'producer',
  'environment',
  'definedAt',
  'test.dev',
  'test.paths',
  'test.choices',
  'example.fixedBy',
  'declarations',
  'writtenAt',
  'test.notes',
  'test.labels',
  'example.affects',
]

// What `overlays` holds, read through every subject of its document.
async function readings(overlays: Overlays) {
  const numbering = await overlays.store.numbering()
  const graph = storeSubjectGraph(overlays.store, numbering)
  const positionsOf = (nodes: readonly number[]) =>
    nodes.map(node => numbering.position(node)).join()
  const read: Record<string, unknown> = {}
  for (const name of OVERLAY_NAMES) {
    const { subject, repeatable } = graphScopedSpec(HOST, name)
    const values: unknown[] = []
    const parents = new Map<string, number[]>()
    await forEachGraphSubject(MICRO_SBOM_SPEC, graph, subject, path => {
      const nodes = path.map(position => numbering.nodeAt(position) ?? -1)
      values.push(
        repeatable ? overlays.all(name, nodes) : overlays.get(name, nodes),
      )
      parents.set(path.slice(0, -1).join(), nodes.slice(0, -1))
    })
    const under: unknown[] = []
    for (const parent of parents.values()) {
      const found = await overlays.under(name, parent)
      under.push(
        [...found]
          .map(([node, listed]) => [numbering.position(node), listed] as const)
          .sort(([x], [y]) => x - y),
      )
    }
    read[name] = {
      size: overlays.size(name),
      values,
      under,
      subjects: [...overlays.subjects(name)].map(positionsOf).sort(),
    }
  }
  return read
}

// The document with each overlay's values laid out under scopes of one
// random length, from the empty scope to full paths.
async function rescoped(doc: MicroSBOM, next: Random): Promise<{ [member: string]: unknown }> {
  const { e: _e, c: _c, o: _o, ...nodes } = doc
  const graph = recordSubjectGraph(MICRO_SBOM_SPEC, doc)
  const layout = graphLayout(MICRO_SBOM_SPEC, doc)
  if ('rule' in layout) {
    throw new Error(layout.detail)
  }
  const { starts } = layout
  const kindIndex = (kind: string | undefined) => MICRO_SBOM_SPEC.kindIndex.get(kind ?? '') ?? -1
  const loaded = await MicroSBOMOverlays.load(doc, identity, HOST)
  const numbering = await loaded.store.numbering()
  const layouts: GraphOverlayLayout[] = []
  for (const name of loaded.names) {
    const spec = graphScopedSpec(HOST, name)
    const kinds = MICRO_SBOM_SPEC.subjects.get(spec.subject)?.kinds ?? []
    const levels = kinds.length
    const length = below(next, levels + 1)
    const laid = new Map<string, GraphOverlayLayout>()
    await forEachGraphSubject(MICRO_SBOM_SPEC, graph, spec.subject, path => {
      const subject = path.map(at => numbering.nodeAt(at) ?? -1)
      const all = loaded.all(name, subject)
      const value = spec.repeatable ? (all.length > 0 ? all : undefined) : loaded.get(name, subject)
      const scope = path.slice(0, length).map((at, step) => at - (starts[kindIndex(kinds[step])] ?? 0))
      let into = laid.get(scope.join())
      if (!into) {
        into = { name, spec, scope, texts: [], valueOf: new Map() }
        laid.set(scope.join(), into)
      }
      const text = value === undefined ? undefined : canonicalJson(value)
      into.texts.push(text)
      if (text !== undefined) {
        into.valueOf.set(text, value)
      }
    })
    layouts.push(...laid.values())
  }
  const written = await graphOverlayRecordsOf(MICRO_SBOM_SPEC, loaded.owners, layouts)
  const { declarations, chunks, overlays } = MICRO_SBOM_SPEC
  const blocks = {
    e: written.declarations.map(record => graphKeyedRecord(declarations, record)),
    c: written.chunks.map(({ name, declaration, value }) => graphKeyedRecord(chunks, { name, declaration, value })),
    o: written.scoped.map(({ name, declaration, scope, subjects, form }) =>
      graphKeyedRecord(overlays, { name, declaration, scope, subjects, ...form }),
    ),
  }
  return { ...nodes, ...Object.fromEntries(Object.entries(blocks).filter(([, records]) => records.length)) }
}

describe('Loading overlays in their forms', () => {
  it.for([1, 2, 3, 4, 5, 6, 7, 8])(
    'answers as the overlays it was written from, seed %i',
    async seed => {
      const next = random(seed)
      for (let run = 0; run < 25; run++) {
        const built = await randomShared(next)
        const doc = await rescoped(
          JSON.parse(JSON.stringify(await built.document())),
          next,
        )
        const loaded = await MicroSBOMOverlays.load(doc, identity, HOST)
        expect(await readings(loaded)).toEqual(await readings(built))
        const numbering = await loaded.store.numbering()
        for (const name of OVERLAY_NAMES) {
          const { subject } = graphScopedSpec(HOST, name)
          const order: string[] = []
          await forEachGraphSubject(
            MICRO_SBOM_SPEC,
            storeSubjectGraph(loaded.store, numbering),
            subject,
            path => {
              const nodes = path.map(at => numbering.nodeAt(at) ?? -1)
              if (
                loaded.get(name, nodes) !== undefined ||
                loaded.all(name, nodes).length
              ) {
                order.push(nodes.join())
              }
            },
          )
          expect([...loaded.subjects(name)].map(path => path.join())).toEqual(
            order,
          )
        }
        const [first] = loaded.subjects('test.paths')
        const [chosen] = loaded.subjects('test.choices')
        const builtNumbering = await built.store.numbering()
        const builtPath = (path: readonly number[]) =>
          path.map(
            node => builtNumbering.nodeAt(numbering.position(node)) ?? -1,
          )
        for (const overlays of [loaded, built]) {
          const own = overlays === loaded ? (path: number[]) => path : builtPath
          if (first) {
            overlays.set('test.paths', own(first), { path: 'added' })
          }
          if (chosen) {
            overlays.set('test.choices', own(chosen), { pick: 'other' })
          }
        }
        expect(await readings(loaded)).toEqual(await readings(built))
        expect(JSON.stringify(await loaded.document())).toBe(
          JSON.stringify(await built.document()),
        )
      }
    },
  )

  it('refuses equal items a subject lists as a repeated value', async () => {
    const { store, guava } = reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('example.affects', [guava], advisory('EX-1'))
    const doc = await overlays.document()
    const o = (doc.o ?? []).map(record =>
      record.n === 'example.advisory'
        ? { ...record, u: 2, e: [advisory('EX-1'), advisory('EX-1')] }
        : record.n === 'example.affects'
          ? { ...record, e: [[0, 1]] }
          : record,
    )
    await expect(MicroSBOMOverlays.load({ ...doc, o }, identity, HOST)).rejects.toThrow(
      /O3: overlay example.affects of declaration 1 holds values out of order or repeated/,
    )
  })

  it('fails at the host budget for walking distinct trees, naming it', async () => {
    const { store, producer, workspace, a, aMain, usesGuava } =
      reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.paths', [producer, workspace, a, aMain, usesGuava], {
      path: 'x',
    })
    const doc: MicroSBOM = JSON.parse(JSON.stringify(await overlays.document()))
    const refused = MicroSBOMOverlays.load(doc, identity, HOST, {
      treeBudget: 1,
    })
    await expect(refused).rejects.toThrow(GraphBudgetError)
    await expect(refused).rejects.toMatchObject({
      budget: 'treeBudget',
      limit: 1,
    })
    const loaded = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(loaded.size('test.paths')).toBe(1)
  })

  it('charges the host’s meter, so one budget bounds both reads', async () => {
    const { store, producer, workspace, a, aMain, usesGuava } =
      reactor(newStore())
    const overlays = overlaysOf(store)
    overlays.set('test.paths', [producer, workspace, a, aMain, usesGuava], {
      path: 'x',
    })
    const doc: MicroSBOM = JSON.parse(JSON.stringify(await overlays.document()))
    const alone = new GraphTreeMeter()
    await MicroSBOMOverlays.load(doc, identity, HOST, { meter: alone })
    expect(alone.used).toBeGreaterThan(0)
    const shared = (limit: number) => {
      const meter = new GraphTreeMeter(limit)
      meter.charge(alone.used)
      return meter
    }
    await expect(
      MicroSBOMOverlays.load(doc, identity, HOST, {
        meter: shared(2 * alone.used - 1),
      }),
    ).rejects.toThrow(GraphBudgetError)
    const enough = shared(2 * alone.used)
    await MicroSBOMOverlays.load(doc, identity, HOST, { meter: enough })
    expect(enough.used).toBe(2 * alone.used)
  })
})

describe('composeMicroSBOMOverlays', () => {
  it("keeps each part's values, a shared subject's repeatable values together", async () => {
    const parts = [reactor(newStore()), guavaUser(newStore(), ['main'])].map(
      ({ store, producer, guava }, at) => {
        const overlays = overlaysOf(store)
        overlays.set('producer', [producer], { name: `part ${at}` })
        overlays.set('test.labels', [guava], { type: at, key: 'k' })
        return overlays
      },
    )
    const composed = await composeMicroSBOMOverlays(HOST, identity, parts)
    const numbering = await composed.store.numbering()
    const guava = await packageIn(composed.store, GUAVA)
    expect(composed.all('test.labels', [guava])).toEqual([
      { type: 0, key: 'k' },
      { type: 1, key: 'k' },
    ])
    expect(
      numbering.table('producer')
        .map(producer => composed.get('producer', [producer])?.name)
        .sort(),
    ).toEqual(['part 0', 'part 1'])
  })
})

function advisory(id: string): Advisory {
  return { id, summary: `About ${id}` }
}

function advisoriesOf(doc: MicroSBOM): unknown[] {
  return (doc.o ?? []).flatMap(record =>
    record.n === 'example.advisory' && 'e' in record && Array.isArray(record.e) ? record.e : [],
  )
}

describe('Shared types', () => {
  it("writes each value once, in its type's space, and overlays hold its number", async () => {
    const { store, a, b, c1 } = replaced(newStore())
    const numbering = await store.numbering()
    const overlays = overlaysOf(store)
    for (const subject of [a, b, c1]) {
      overlays.set('example.affects', [subject], advisory('EX-1'))
    }
    overlays.set('example.affects', [b], advisory('EX-2'))
    expect(await overlays.encode()).toEqual({
      declarations: [
        { n: 'example.advisory', h: true, v: { type: 'json' } },
        { n: 'example.affects', s: 'package', r: true, v: { ref: 'example.advisory' }, u: [0] },
      ],
      chunks: [],
      overlays: [
        { n: 'example.advisory', d: 0, s: [], u: 2, e: [advisory('EX-1'), advisory('EX-2')] },
        { n: 'example.affects', d: 1, s: [], u: 4, a: [0, 1, 1], e: [[0], [0, 1], [0]] },
      ],
    })
    const doc: MicroSBOM = JSON.parse(JSON.stringify(await overlays.document()))
    expect(await validateMicroSBOM(JSON.stringify(doc), HOST)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    const loaded = await read.store.numbering()
    expect(
      [0, 1, 2, 3].map(index =>
        read.all('example.affects', [loaded.table('package')[index] ?? -1]),
      ),
    ).toEqual([
      [advisory('EX-1')],
      [advisory('EX-1'), advisory('EX-2')],
      [advisory('EX-1')],
      [],
    ])
  })

  it("orders a subject's values by their canonical JSON, not their positions", async () => {
    const { store, a } = replaced(newStore())
    const overlays = overlaysOf(store)
    const ids = Array.from({ length: 12 }, (_, at) => `EX-${at}`)
    for (const id of ids) {
      overlays.set('example.affects', [a], advisory(id))
    }
    const doc = await overlays.document()
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(
      read.all('example.affects', [await packageIn(read.store, 'pkg:maven/x/a')]),
    ).toEqual(ids.toSorted().map(advisory))
    expect(await validateMicroSBOM(JSON.stringify(doc), HOST)).toEqual([])
  })

  it('composes documents that carry one value into a document with it once', async () => {
    const parts = await Promise.all(
      [reactor(newStore()), guavaUser(newStore(), ['main'])].map(
        async ({ store }, at) => {
          const overlays = overlaysOf(store)
          const numbering = await store.numbering()
          for (const subject of numbering.table('package')) {
            overlays.set('example.affects', [subject], advisory('EX-5'))
          }
          if (at === 1) {
            const [first = -1] = numbering.table('package')
            overlays.set('example.affects', [first], advisory('EX-0'))
          }
          return overlays
        },
      ),
    )
    const composed = await composeMicroSBOMOverlays(HOST, identity, parts)
    const doc = await composed.document()
    expect(advisoriesOf(doc)).toEqual([advisory('EX-0'), advisory('EX-5')])
    expect(await validateMicroSBOM(JSON.stringify(doc), HOST)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(
      read.all('example.affects', [await packageIn(read.store, GUAVA)]),
    ).toEqual([advisory('EX-0'), advisory('EX-5')])
  })

  it('keeps only the items of subjects a cut leaves', async () => {
    const before = await storeOf(sharedGroup)
    const values = overlaysOf(before)
    for (const path of await storeSubjects(before, 'use')) {
      const label = labelOfUse(before, path)
      values.set('example.fixedBy', path, advisory(label))
    }
    const target = overlaysOf(await storeOf(sharedGroupCut))
    await rebindMicroSBOMOverlays(values, target, await cutOf(before, ['a']))
    const doc = await target.document()
    expect(advisoriesOf(doc)).toEqual([
      advisory('member x main b -> a'),
      advisory('member y main b -> a'),
    ])
    expect(await validateMicroSBOM(JSON.stringify(doc), HOST)).toEqual([])
  })

  it("refuses a merged value its shared type's spec refuses", async () => {
    const { store } = reactor(newStore())
    const isNumber = (value: unknown): value is number =>
      typeof value === 'number'
    const levels: GraphOverlayRegistry<{
      'example.level': number
      'example.levelOf': number
    }> = {
      'example.level': {
        shared: true,
        value: { type: 'json' },
        isValue: (value: unknown): value is number =>
          isNumber(value) && value < 10,
      },
      'example.levelOf': {
        subject: 'use',
        repeatable: false,
        value: { type: 'shared', name: 'example.level', value: { type: 'json' } },
        isValue: isNumber,
        merge: values =>
          values.reduce<number>(
            (sum, value) => sum + (isNumber(value) ? value : 0),
            0,
          ),
      },
    }
    const overlays = new MicroSBOMOverlays(store, levels)
    const [use] = await storeSubjects(store, 'use')
    if (!use) {
      throw new Error('The reactor has uses')
    }
    overlays.set('example.levelOf', use, 4)
    expect(() => overlays.set('example.levelOf', use, 6)).toThrow(
      /merges to 10, which its spec refuses/,
    )
  })

  it("refuses a value for a shared type's name, and an item number past its space", async () => {
    const { store, a } = replaced(newStore())
    const overlays = overlaysOf(store)
    expect(() =>
      overlays.set('example.advisory', [a], advisory('EX-1')),
    ).toThrow(/is a shared type/)
    overlays.set('example.affects', [a], advisory('EX-1'))
    const doc = await overlays.document()
    const o = (doc.o ?? []).map(record => (record.n === 'example.affects' ? { ...record, e: [[1]] } : record))
    await expect(MicroSBOMOverlays.load({ ...doc, o }, identity, HOST)).rejects.toThrow(
      /O3: overlay example.affects of declaration 1 holds item 1 of example.advisory, which has 1/,
    )
  })

  it('reads a values form of more than ten items in their order as read', async () => {
    const store = newStore()
    app(store, Array.from({ length: 40 }, (_, at) => store.add(dep(store.add(pkg(`pkg:maven/x/p${at}`))))))
    const overlays = overlaysOf(store)
    const uses = await storeSubjects(store, 'use')
    for (const [at, use] of uses.entries()) {
      overlays.set('example.fixedBy', use, advisory(`EX-${at % 12}`))
    }
    const doc = await overlays.document()
    const fixedBy = doc.o?.find(record => record.n === 'example.fixedBy')
    expect(fixedBy && 'v' in fixedBy ? fixedBy.v : undefined).toHaveLength(12)
    expect(await validateMicroSBOM(JSON.stringify(doc), HOST)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect(await read.encode()).toEqual(await overlays.encode())
  })
})

describe('Lists of items', () => {
  const LINES = defineGraphOverlayRegistry({
    ...MICRO_SBOM_OVERLAYS,
    'test.lines': {
      subject: 'producerPackage',
      repeatable: false,
      value: { type: 'list', items: { type: 'string' } },
      isValue: (value: unknown): value is readonly string[] =>
        Array.isArray(value) && value.every(each => typeof each === 'string'),
    },
  })

  // Each producer's lines on guava, read back from the two composed.
  async function composed(
    lines: readonly (readonly string[] | undefined)[],
  ): Promise<(readonly string[] | undefined)[]> {
    const parts = [reactor(newStore()), guavaUser(newStore(), ['main'])].map(
      ({ store, producer, guava }, at) => {
        const overlays = new MicroSBOMOverlays(store, LINES)
        const value = lines[at]
        if (value) {
          overlays.set('test.lines', [producer, guava], value)
        }
        return overlays
      },
    )
    const doc = await (await composeMicroSBOMOverlays(LINES, identity, parts)).document()
    expect(await validateMicroSBOM(JSON.stringify(doc), LINES)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, LINES)
    const guava = await packageIn(read.store, GUAVA)
    return (await read.store.numbering())
      .table('producer')
      .map(producer => read.get('test.lines', [producer, guava]))
  }

  it("keeps each producer's equal lists its own, in order, with repeats", async () => {
    const lines = ['b', 'a', 'b']
    expect(await composed([lines, [...lines]])).toEqual([lines, lines])
  })

  it('keeps lists that differ only in order apart', async () => {
    const read = await composed([['a', 'b'], ['b', 'a']])
    expect(read.toSorted((x, y) => canonicalJson(x).localeCompare(canonicalJson(y)))).toEqual([
      ['a', 'b'],
      ['b', 'a'],
    ])
  })

  it('keeps an empty list apart from no list', async () => {
    const read = await composed([[], undefined])
    expect(read).toHaveLength(2)
    expect(read).toContainEqual([])
    expect(read).toContain(undefined)
  })
})

describe('defineGraphOverlayRegistry', () => {
  it('refuses a single-valued overlay whose value is a union, and writes a repeatable one', async () => {
    const either: GraphValueType = {
      type: 'union',
      alternatives: new Map<string, GraphValueType>([
        ['count', { type: 'natural' }],
        ['text', { type: 'string' }],
      ]),
    }
    const isEither = (value: unknown): value is number | string =>
      typeof value === 'number' || typeof value === 'string'
    const single: GraphOverlayRegistry<{ 'example.either': number | string }> = {
      'example.either': { subject: 'package', repeatable: false, value: either, isValue: isEither },
    }
    expect(() => defineGraphOverlayRegistry(single)).toThrow(
      'Overlay example.either has a union for its value, which no record of its own holds',
    )
    const repeatable = defineGraphOverlayRegistry({
      ...MICRO_SBOM_OVERLAYS,
      'example.either': { subject: 'package', repeatable: true, value: either, isValue: isEither },
    })
    const { store, guava } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, repeatable)
    for (const value of [7, 'seven']) {
      overlays.set('example.either', [guava], value)
    }
    const doc = await overlays.document()
    expect(
      (doc.o ?? []).map(record => record.n),
    ).toEqual(['example.either', 'example.either//count', 'example.either//text'])
    expect(await validateMicroSBOM(JSON.stringify(doc), repeatable)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, repeatable)
    expect(read.all('example.either', [await packageIn(read.store, GUAVA)])).toEqual(['seven', 7])
    expect(await read.document()).toEqual(doc)
    const misplaced = {
      ...doc,
      o: (doc.o ?? []).map(record => (record.n === 'example.either//count' ? { ...record, e: ['six'] } : record)),
    }
    expect(await validateMicroSBOM(JSON.stringify(misplaced), repeatable)).toMatchObject([
      { rule: 'O3', detail: expect.stringContaining('in an alternative not the first that accepts it') },
    ])
  })

  it('refuses an overlay that references no registered shared type', () => {
    const dangling: GraphOverlayRegistry<{ 'example.affects': Advisory }> = {
      'example.affects': {
        subject: 'package',
        repeatable: true,
        value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
        isValue: isAdvisory,
      },
    }
    expect(() => defineGraphOverlayRegistry(dangling)).toThrow(
      /references example.advisory, which is no shared type/,
    )
    const store = new MicroSBOMStore(identity)
    expect(() => new MicroSBOMOverlays(store, dangling)).toThrow(
      /is no shared type/,
    )
    expect(defineGraphOverlayRegistry(HOST)).toBe(HOST)
  })

  it('refuses a / in a name', () => {
    const slashed: GraphOverlayRegistry<{ 'example/flag': true }> = {
      'example/flag': {
        subject: 'package',
        repeatable: false,
        value: { type: 'true' },
        isValue: (value: unknown): value is true => value === true,
      },
    }
    expect(() => defineGraphOverlayRegistry(slashed)).toThrow('Overlay example/flag has a / in its name')
  })

  it('refuses a name that is not I-JSON', () => {
    const named: GraphOverlayRegistry<{ 'example.\ufdd0': true }> = {
      'example.\ufdd0': {
        subject: 'package',
        repeatable: false,
        value: { type: 'true' },
        isValue: (value: unknown): value is true => value === true,
      },
    }
    expect(() => defineGraphOverlayRegistry(named)).toThrow(
      new TypeError('A string that has noncharacter U+FDD0 is not I-JSON'),
    )
  })

  it('refuses a shared type its overlay gives another type', () => {
    const other: GraphOverlayRegistry<{ 'example.advisory': Advisory; 'example.affects': Advisory }> = {
      'example.advisory': { shared: true, value: { type: 'string' }, isValue: isAdvisory },
      'example.affects': {
        subject: 'package',
        repeatable: true,
        value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
        isValue: isAdvisory,
      },
    }
    expect(() => defineGraphOverlayRegistry(other)).toThrow('Overlay example.affects gives shared type example.advisory another type')
  })
})
