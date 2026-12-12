import { describe, expect, it } from 'vitest'

import {
  MICRO_SBOM_KINDS,
  MICRO_SBOM_SPEC,
  isObject,
} from '../../src/format/document.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import {
  MicroSBOMRecordError,
  MicroSBOMStore,
  composeMicroSBOMs,
} from '../../src/store/store.js'
import {
  FAILUREACCESS,
  GUAVA,
  MODULE_A,
  app,
  dep,
  guavaUser,
  identity,
  moduleDep,
  mutualModules,
  mutualWorkspace,
  newStore,
  pkg,
  reactor,
  unresolvedDep,
  microSBOMOf,
  reactorRecords,
  replaced,
  replacedRecords,
} from '../helpers/test-utils.js'
import { graphBlockKeys } from '../../src/graph/graph-layout.js'
import { GraphTextError } from '../../src/graph/graph-errors.js'
import { laidOut, nodeListOf, writtenText } from '../helpers/test-record-list.js'
import { validateMicroSBOM } from '../../src/format/validate.js'

import type { MicroSBOMNumbering } from '../../src/store/store.js'
import type { MicroSBOMNodeInput } from '../../src/format/micro-sbom.generated.js'

type Fixture = (store: MicroSBOMStore<string>) => unknown

async function storeOf(...fixtures: Fixture[]): Promise<MicroSBOMStore<string>> {
  const store = newStore()
  for (const fixture of fixtures) {
    await fixture(store)
  }
  return store
}

async function text(...fixtures: Fixture[]): Promise<string> {
  return textOf(await storeOf(...fixtures))
}

async function textOfDocs(...docs: unknown[]): Promise<string> {
  const store = newStore()
  for (const doc of docs) {
    await store.addDocument(microSBOMOf(doc))
  }
  return textOf(store)
}

async function textOf<P>(store: MicroSBOMStore<P>): Promise<string> {
  let out = ''
  for await (const chunk of store.chunks()) {
    out += chunk
  }
  return out
}

async function writtenDoc(...fixtures: Fixture[]): Promise<unknown> {
  const parsed: unknown = JSON.parse(await text(...fixtures))
  return parsed
}

function documentText(doc: unknown): string {
  return writtenText(MICRO_SBOM_SPEC, doc)
}

function nodesOf(doc: unknown): Record<string, unknown>[] {
  return Array.isArray(doc) ? doc.filter(isObject) : nodeListOf(MICRO_SBOM_SPEC, doc)
}

function count(doc: unknown, type: string): number {
  return nodesOf(doc).filter(record => record['type'] === type).length
}

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'number') : []
}

function withRecord(
  doc: readonly unknown[],
  at: number,
  record: unknown,
): unknown {
  const changed = [...doc]
  changed[at] = record
  return microSBOMOf(changed)
}

function check(doc: unknown) {
  return validateMicroSBOM(JSON.stringify(microSBOMOf(doc)), MICRO_SBOM_OVERLAYS)
}

function mutualA(store: MicroSBOMStore<string>) {
  return mutualModules(store, 'a')
}

// The reactor, each kind's nodes added in reverse.
async function reactorBackwards(store: MicroSBOMStore<string>) {
  const batch = store.batch()
  const aPackage = batch.add(pkg(MODULE_A))
  const guava = batch.add(pkg(GUAVA))
  const failureaccess = batch.add(pkg(FAILUREACCESS))
  const a = batch.reserve()
  const usesA = batch.add(moduleDep(a))
  const usesFailureaccess = batch.reserve()
  const usesGuava = batch.add(dep(guava, usesFailureaccess))
  batch.define(usesFailureaccess, dep(failureaccess))
  const bMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesGuava, usesA],
  })
  const aTest = batch.add({
    kind: 'dependencyGroup',
    name: 'test',
    direct: [usesGuava],
  })
  const aMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesGuava],
  })
  const b = batch.add({
    kind: 'member',
    key: 'org.example:b',
    dependencyGroups: [bMain],
  })
  batch.define(a, {
    kind: 'member',
    key: 'org.example:a',
    package: aPackage,
    dependencyGroups: [aMain, aTest],
  })
  const parent = batch.add({ kind: 'member', key: 'org.example:parent' })
  const workspace = batch.add({
    kind: 'workspace',
    root: parent,
    members: [parent, a, b],
  })
  batch.add({
    kind: 'producer',
    tool: 'maven',
    source: 'pom.xml',
    workspaces: [workspace],
  })
  await batch.commit()
}

// replaced(), each kind's nodes added in reverse.
async function replacedBackwards(store: MicroSBOMStore<string>) {
  const batch = store.batch()
  const c2 = batch.add(pkg('pkg:maven/x/c@2'))
  const c1 = batch.add(pkg('pkg:maven/x/c@1'))
  const b = batch.add(pkg('pkg:maven/x/b'))
  const a = batch.add(pkg('pkg:maven/x/a'))
  const bOnC2 = batch.reserve()
  const usesC2 = batch.reserve()
  const usesA = batch.reserve()
  const bOnC1 = batch.reserve()
  const usesC1 = batch.reserve()
  batch.define(bOnC2, dep(b, usesC2))
  batch.define(usesC2, dep(c2))
  batch.define(usesA, dep(a, bOnC1))
  batch.define(bOnC1, dep(b, usesC1))
  batch.define(usesC1, dep(c1))
  const replacement = batch.add({
    kind: 'replacement',
    from: bOnC1,
    to: bOnC2,
  })
  const libMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
    replacements: [replacement],
  })
  const appMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
  })
  const lib = batch.add({
    kind: 'member',
    key: 'lib',
    dependencyGroups: [libMain],
  })
  const appMember = batch.add({
    kind: 'member',
    key: 'app',
    dependencyGroups: [appMain],
  })
  const workspace = batch.add({
    kind: 'workspace',
    root: appMember,
    members: [appMember, lib],
  })
  batch.add({
    kind: 'producer',
    tool: 'maven',
    source: '.',
    workspaces: [workspace],
  })
  await batch.commit()
}

// mutualModules(store, 'a'), each kind's nodes added in reverse.
async function mutualBackwards(store: MicroSBOMStore<string>) {
  const batch = store.batch()
  const b = batch.reserve()
  const a = batch.reserve()
  const usesA = batch.add(moduleDep(a))
  const usesB = batch.add(moduleDep(b))
  const bMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesA],
  })
  const aMain = batch.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesB],
  })
  batch.define(b, { kind: 'member', key: 'b', dependencyGroups: [bMain] })
  batch.define(a, { kind: 'member', key: 'a', dependencyGroups: [aMain] })
  const workspace = batch.add({ kind: 'workspace', root: a, members: [a, b] })
  batch.add({
    kind: 'producer',
    tool: 'maven',
    source: 'a',
    workspaces: [workspace],
  })
  await batch.commit()
}

// a and b depend on each other; app uses a in its main and test groups.
async function pair(store: MicroSBOMStore<string>) {
  const a = store.add(pkg('pkg:maven/x/a'))
  const b = store.add(pkg('pkg:maven/x/b'))
  const batch = store.batch()
  const onA = batch.reserve()
  const onB = batch.reserve()
  batch.define(onA, dep(a, onB))
  batch.define(onB, dep(b, onA))
  app(batch, [onA], { test: [onA] })
  await batch.commit()
}

// a depends on itself; app uses it.
async function selfLoop(store: MicroSBOMStore<string>): Promise<number> {
  const a = store.add(pkg('pkg:maven/x/a'))
  const batch = store.batch()
  const loop = batch.reserve()
  batch.define(loop, dep(a, loop))
  app(batch, [loop])
  return (await batch.commit())(loop)
}

// app uses a loop of a on itself and on a loop alike it.
async function loopOnLoop(store: MicroSBOMStore<string>, source = '.') {
  const a = store.add(pkg('pkg:maven/x/a'))
  const batch = store.batch()
  const loop = batch.reserve()
  const outer = batch.reserve()
  batch.define(loop, dep(a, loop))
  batch.define(outer, dep(a, loop, outer))
  app(batch, [outer], { source })
  await batch.commit()
}

describe('MicroSBOMStore', () => {
  it('writes a well-formed document as canonical JSON', async () => {
    const out = await text(reactor)
    const doc: unknown = JSON.parse(out)
    expect(out).toBe(documentText(doc))
    expect(await check(doc)).toEqual([])
    for (const kind of MICRO_SBOM_KINDS) {
      expect(count(doc, kind)).toBe(count(reactorRecords(), kind))
    }
  })

  it('writes the spec and version, then each kind in its block', async () => {
    const doc = await writtenDoc(reactor, replaced)
    const keys = isObject(doc) ? Object.keys(doc) : []
    expect(keys).toEqual(['spec', 'version', ...graphBlockKeys(MICRO_SBOM_SPEC).filter(key => keys.includes(key))])
    expect(doc).toMatchObject({ spec: 'micro-sbom', version: 1 })
  })

  it('writes replacements, numbering their to with the group', async () => {
    expect(nodesOf(await writtenDoc(replaced))).toEqual(replacedRecords())
    expect(nodesOf(await writtenDoc(replacedBackwards))).toEqual(replacedRecords())
    expect(await check(replacedRecords())).toEqual([])
  })

  it('writes the same text again from what it wrote', async () => {
    const out = await text(reactor)
    expect(await textOfDocs(JSON.parse(out))).toBe(out)
  })

  it('cuts the text into pieces of one size', async () => {
    const store = await storeOf(reactor)
    const pieces: string[] = []
    for await (const piece of store.chunks(7)) {
      pieces.push(piece)
    }
    expect(pieces.slice(0, -1).every(piece => piece.length === 7)).toBe(true)
    expect(pieces.join('')).toBe(await text(reactor))
  })

  it.for([1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses pieces of %s code units',
    async size => {
      const store = await storeOf(reactor)
      await expect(store.chunks(size).next()).rejects.toThrow(RangeError)
    },
  )

  it('refuses a string that is not I-JSON as it is added', () => {
    const store = newStore()
    expect(() => store.add({ kind: 'package', id: 'pkg:generic/\ud800@1' })).toThrow(
      new TypeError('A string that has a lone surrogate is not I-JSON'),
    )
    expect(() => store.add({ kind: 'package', id: 'pkg:generic/\ud800@1' })).toThrow(TypeError)
    expect(store.size).toBe(0)
  })

  it('never cuts a piece inside a surrogate pair', async () => {
    const { store, workspace } = reactor(newStore())
    store.add({
      kind: 'producer',
      tool: 'maven',
      source: '\u{1F600}\u{1F600}/pom.xml',
      workspaces: [workspace],
    })
    const whole = await textOf(store)
    for (let size = 2; size <= 8; size++) {
      const pieces: Buffer[] = []
      for await (const piece of store.chunks(size)) {
        expect(piece.length).toBeGreaterThan(0)
        expect(piece.length).toBeLessThanOrEqual(size)
        pieces.push(Buffer.from(piece))
      }
      expect(Buffer.concat(pieces).toString()).toBe(whole)
    }
  })

  it('writes each record of the document on its own, in order', async () => {
    const store = await storeOf(reactor)
    const doc: unknown = JSON.parse(await textOf(store))
    const records: { [key: string]: unknown[] } = {}
    for await (const { block, text } of store.records()) {
      records[block] = [...(records[block] ?? []), JSON.parse(text)]
    }
    expect({ spec: 'micro-sbom', version: 1, ...records }).toEqual(doc)
  })

  it('orders by content, not by the order nodes are added', async () => {
    expect(await text(reactorBackwards)).toBe(await text(reactor))
    expect(await text(mutualBackwards)).toBe(await text(mutualA))
  })

  it('writes the same text whatever order a producer lists things in', async () => {
    const stated =
      (order: (a: number, b: number, c: number) => number[]): Fixture =>
      store => {
        const a = store.add(dep(store.add(pkg('pkg:npm/a'))))
        const b = store.add(dep(store.add(pkg('pkg:npm/b'))))
        const c = store.add(dep(store.add(pkg('pkg:npm/c'))))
        const member = store.add({ kind: 'member', key: 'm' })
        const workspace = store.add({
          kind: 'workspace',
          root: member,
          members: [member],
          unreached: order(a, b, c),
        })
        store.add({
          kind: 'producer',
          tool: 'maven',
          source: 'f',
          workspaces: [workspace],
        })
      }
    expect(await text(stated((a, b, c) => [c, a, b]))).toBe(
      await text(stated((a, b, c) => [a, b, c])),
    )
  })

  it('puts tables in rank order', async () => {
    const doc = await writtenDoc(reactor)
    expect(
      nodesOf(doc).flatMap(record => (record['type'] === 'member' ? [record['key']] : [])),
    ).toEqual(['org.example:a', 'org.example:b', 'org.example:parent'])
    // W10: a dependency's dependsOn point at earlier dependencies.
    expect(
      nodesOf(doc).every(
        (record, at) =>
          record['type'] !== 'dependency' ||
          numbers(record['dependsOn']).every(target => target < at),
      ),
    ).toBe(true)
  })

  it('orders packages by their strings in code-unit order', async () => {
    const doc = await writtenDoc(store => {
      const unreached = ['b', 'B', 'a'].map(id =>
        store.add(dep(store.add(pkg(id)))),
      )
      const member = store.add({ kind: 'member', key: 'm' })
      const workspace = store.add({
        kind: 'workspace',
        root: member,
        members: [member],
        unreached,
      })
      store.add({ kind: 'producer', tool: 'npm', workspaces: [workspace] })
    })
    expect(
      nodesOf(doc).flatMap(record => (record['type'] === 'package' ? [record['id']] : [])),
    ).toEqual(['B', 'a', 'b'])
  })

  it('shares alike nodes', async () => {
    const { store, a, aMain, aTest, aPackage, usesGuava } = reactor(newStore())
    const again = store.add({
      kind: 'dependencyGroup',
      name: 'test',
      direct: [usesGuava],
    })
    expect(again).toBe(aTest)
    expect(
      store.add({
        kind: 'member',
        key: 'org.example:a',
        package: aPackage,
        dependencyGroups: [aMain, again],
      }),
    ).toBe(a)
    expect(await textOf(store)).toBe(await text(reactor))
  })

  it('leaves out nodes no start reaches', async () => {
    const store = await storeOf(reactor)
    store.add({ kind: 'member', key: 'org.example:c' })
    expect(await textOf(store)).toBe(await text(reactor))
  })

  it('shares a cycle with its unrolling', async () => {
    const unrolled: Fixture = async store => {
      const a = store.add(pkg('pkg:maven/x/a'))
      const b = store.add(pkg('pkg:maven/x/b'))
      const batch = store.batch()
      const onA = batch.reserve()
      const onB = batch.reserve()
      const onAAgain = batch.reserve()
      const onBAgain = batch.reserve()
      batch.define(onA, dep(a, onB))
      batch.define(onB, dep(b, onAAgain))
      batch.define(onAAgain, dep(a, onBAgain))
      batch.define(onBAgain, dep(b, onA))
      app(batch, [onA], { test: [onAAgain] })
      await batch.commit()
    }
    const doc = await writtenDoc(unrolled)
    expect(count(doc, 'dependency')).toBe(2)
    const directs = nodesOf(doc).flatMap(record =>
      record['type'] === 'dependencyGroup' ? [record['direct']] : [],
    )
    expect(directs).toEqual([directs[0], directs[0]])
    expect(await text(unrolled)).toBe(await text(pair))
    expect(await text(pair, unrolled)).toBe(await text(pair))
    expect(await check(doc)).toEqual([])
  })

  it('keeps cycles apart that differ further along', async () => {
    const doc = await writtenDoc(async store => {
      const a = store.add(pkg('pkg:maven/x/a'))
      const b = store.add(pkg('pkg:maven/x/b'))
      const c = store.add(pkg('pkg:maven/x/c'))
      const batch = store.batch()
      const onA = batch.reserve()
      const onB = batch.reserve()
      const onAOverC = batch.reserve()
      const onBOverC = batch.reserve()
      batch.define(onA, dep(a, onB))
      batch.define(onB, dep(b, onA))
      batch.define(onAOverC, dep(a, onBOverC))
      batch.define(onBOverC, dep(b, onAOverC, batch.add(dep(c))))
      app(batch, [onA, onAOverC])
      await batch.commit()
    })
    expect(count(doc, 'dependency')).toBe(5)
    expect(await check(doc)).toEqual([])
  })

  it('shares a cycle with an alike cycle it reaches', async () => {
    const doc = await writtenDoc(loopOnLoop)
    expect(nodesOf(doc).filter(record => record['type'] === 'dependency')).toEqual([
      { type: 'dependency', package: 0, dependsOn: [1] },
    ])
    expect(await check(doc)).toEqual([])
  })

  it('shares a cycle with an alike cycle the store holds', async () => {
    const store = newStore()
    const loop = await selfLoop(store)
    const node = store.read(loop, identity)
    if (node.kind !== 'dependency' || node.unresolved) {
      throw new Error('The store holds a resolved dependency')
    }
    const batch = store.batch()
    const ref = batch.reserve()
    batch.define(ref, { ...node, dependsOn: [loop, ref] })
    expect((await batch.commit())(ref)).toBe(loop)
  })

  it('shares alike cycles of composed stores', async () => {
    const doc: unknown = JSON.parse(
      await textOf(
        await composeMicroSBOMs(
          identity,
          [await storeOf(selfLoop), await storeOf(store => loopOnLoop(store, 'b'))],
        ),
      ),
    )
    expect(nodesOf(doc).filter(record => record['type'] === 'dependency')).toEqual([
      { type: 'dependency', package: 0, dependsOn: [1] },
    ])
    expect(await check(doc)).toEqual([])
  })

  it('shares a cycle through members with an alike cycle it reaches', async () => {
    const doc = await writtenDoc(async store => {
      const batch = store.batch()
      const inner = batch.reserve()
      const outer = batch.reserve()
      const onInner = batch.reserve()
      const onOuter = batch.reserve()
      batch.define(onInner, moduleDep(inner, onInner))
      batch.define(onOuter, moduleDep(outer, onInner, onOuter))
      const defineA = (member: number, direct: number) =>
        batch.define(member, {
          kind: 'member',
          key: 'a',
          dependencyGroups: [
            batch.add({ kind: 'dependencyGroup', name: 'main', direct: [direct] }),
          ],
        })
      defineA(inner, onInner)
      defineA(outer, onOuter)
      batch.add({
        kind: 'producer',
        tool: 'maven',
        source: '.',
        workspaces: [
          batch.add({ kind: 'workspace', root: inner, members: [inner] }),
          batch.add({ kind: 'workspace', root: outer, members: [outer] }),
        ],
      })
      await batch.commit()
    })
    expect(
      ['workspace', 'member', 'dependency'].map(type => count(doc, type)),
    ).toEqual([1, 1, 1])
  })

  it('shares alike cycles committed at once', async () => {
    const store = newStore()
    const a = store.add(pkg('pkg:maven/x/a'))
    const batches = ['.', 'b'].map(source => {
      const batch = store.batch()
      const onA = batch.reserve()
      const back = batch.reserve()
      batch.define(onA, dep(a, back))
      batch.define(back, dep(a, onA))
      app(batch, [onA], { source })
      return batch
    })
    await Promise.all(batches.map(batch => batch.commit()))
    const doc: unknown = JSON.parse(await textOf(store))
    expect(count(doc, 'dependency')).toBe(1)
    expect(await check(doc)).toEqual([])
  })

  it('refuses a batch changed after its commit began', async () => {
    const batch = newStore().batch()
    const pending = batch.commit()
    expect(() => batch.reserve()).toThrow(/committed/)
    await pending
  })

  it('shares alike workspaces whose members depend on each other', async () => {
    const twice: Fixture = async store => {
      const batch = store.batch()
      batch.add({
        kind: 'producer',
        tool: 'maven',
        source: 'a',
        workspaces: [
          mutualWorkspace(batch).workspace,
          mutualWorkspace(batch).workspace,
        ],
      })
      await batch.commit()
    }
    expect(await text(twice)).toBe(await text(mutualA))
  })

  it('composes in any order, and with itself to no change', async () => {
    const graphs: Fixture[] = [
      reactor,
      mutualA,
      store => mutualModules(store, 'b'),
      store => guavaUser(store, ['x', 'y']),
    ]
    const forward = await text(...graphs)
    expect(await text(...graphs.toReversed())).toBe(forward)
    expect(await text(...graphs, ...graphs)).toBe(forward)
    const doc: unknown = JSON.parse(forward)
    expect(count(doc, 'producer')).toBe(4)
    expect(count(doc, 'member')).toBe(6)
    expect(await check(doc)).toEqual([])
  })

  it('composes stores as one store of all their documents', async () => {
    const graphs: Fixture[] = [
      reactor,
      mutualA,
      store => guavaUser(store, ['x']),
    ]
    const [a, b, c] = await Promise.all(graphs.map(graph => storeOf(graph)))
    if (!a || !b || !c) {
      throw new Error('Three stores')
    }
    const expected = await text(...graphs)
    expect(await textOf(await composeMicroSBOMs(identity, [a, b, c]))).toBe(
      expected,
    )
    expect(await textOf(await composeMicroSBOMs(identity, [c, b, a]))).toBe(
      expected,
    )
    expect(
      await textOf(
        await composeMicroSBOMs(
          identity,
          [await composeMicroSBOMs(identity, [a, b]), c],
        ),
      ),
    ).toBe(expected)
    expect(
      await textOf(await composeMicroSBOMs(identity, [a, b, c, b, a])),
    ).toBe(expected)
    expect(await textOf(a)).toBe(await text(reactor))
  })

  it('composes only what its producers reach', async () => {
    const store = await storeOf(reactor)
    store.add({ kind: 'member', key: 'unreached' })
    const composed = await composeMicroSBOMs(identity, [store])
    expect(composed.size).toBe(store.size - 1)
    expect(await textOf(composed)).toBe(await textOf(store))
  })

  it('composes cycles', async () => {
    const graphs: Fixture[] = [
      async store => {
        const a = store.add(pkg('pkg:maven/x/a'))
        const b = store.add(pkg('pkg:maven/x/b'))
        const batch = store.batch()
        const onA = batch.reserve()
        const onB = batch.reserve()
        batch.define(onA, dep(a, onB))
        batch.define(onB, dep(b, onA))
        app(batch, [onA])
        await batch.commit()
      },
      reactor,
    ]
    const stores = await Promise.all(graphs.map(graph => storeOf(graph)))
    expect(await textOf(await composeMicroSBOMs(identity, stores))).toBe(
      await text(...graphs),
    )
  })

  it('shares one package among producers naming it', async () => {
    const doc = await writtenDoc(
      reactor,
      store => guavaUser(store, ['main']),
      store => guavaUser(store, ['main']),
      store => guavaUser(store, ['dev']),
    )
    expect(count(doc, 'package')).toBe(3)
    expect(count(doc, 'producer')).toBe(3)
    expect(await check(doc)).toEqual([])
  })

  it('stores a package by the string the host gives, and reads it back by parse', async () => {
    type Coordinate = { name: string; version: string }
    const store = new MicroSBOMStore(
      ({ name, version }: Coordinate) => `pkg:npm/${name}@${version}`,
    )
    const pkg = store.add({ kind: 'package', id: { name: 'p', version: '1' } })
    expect(
      store.add({ kind: 'package', id: { name: 'p', version: '1' } }),
    ).toBe(pkg)
    expect(store.readStored(pkg)).toEqual({
      kind: 'package',
      id: 'pkg:npm/p@1',
    })
    expect(
      store.read(pkg, id => {
        const [name = '', version = ''] = id.slice('pkg:npm/'.length).split('@')
        return { name, version }
      }),
    ).toEqual({ kind: 'package', id: { name: 'p', version: '1' } })
  })

  it('numbers the producers it had when asked, whatever is added meanwhile', async () => {
    const { store, workspace } = reactor(newStore())
    const pending = store.numbering()
    store.add({ kind: 'producer', tool: 'npm', workspaces: [workspace] })
    const before = await pending
    const first = before.end - 1
    const producers = (numbering: MicroSBOMNumbering) =>
      numbering.table('producer').map(producer => numbering.position(producer))
    expect(producers(before)).toEqual([first])
    const after = await store.numbering()
    expect(after).not.toBe(before)
    expect(producers(after)).toEqual([first, first + 1])
  })

  it('composes the producers a store had when composing began', async () => {
    const { store: other, workspace } = reactor(newStore())
    const store = newStore()
    const pending = store.addStore(other)
    other.add({ kind: 'producer', tool: 'npm', workspaces: [workspace] })
    await pending
    expect(await textOf(store)).toBe(await text(reactor))
  })

  it('refuses a producer with no workspace', () => {
    expect(() =>
      newStore().add({
        kind: 'producer',
        tool: 'npm',
        workspaces: [],
      }),
    ).toThrow('W14')
  })

  it('refuses a workspace whose root is no member, or two members of one key', () => {
    const store = newStore()
    const a = store.add({ kind: 'member', key: 'a' })
    const b = store.add({ kind: 'member', key: 'b' })
    expect(() =>
      store.add({ kind: 'workspace', root: a, members: [b] }),
    ).toThrow('W3:')
    const pkg = store.add({ kind: 'package', id: 'pkg:npm/a@1' })
    const alsoA = store.add({ kind: 'member', key: 'a', package: pkg })
    expect(() =>
      store.add({ kind: 'workspace', root: a, members: [a, alsoA] }),
    ).toThrow('W3c:')
    expect(store.add({ kind: 'workspace', root: a, members: [a, b] })).toBe(
      store.size - 1,
    )
  })

  it('refuses a replacement but of two dependencies of one package or member', () => {
    const store = newStore()
    const one = store.add(pkg('pkg:npm/x@1'))
    const two = store.add(pkg('pkg:npm/y@1'))
    const leaf = store.add(dep(one))
    const other = store.add(dep(two))
    const deep = store.add(dep(one, other))
    expect(() =>
      store.add({ kind: 'replacement', from: leaf, to: leaf }),
    ).toThrow('W12:')
    expect(() =>
      store.add({ kind: 'replacement', from: leaf, to: other }),
    ).toThrow('W12:')
    const forward = store.add({ kind: 'replacement', from: leaf, to: deep })
    const back = store.add({ kind: 'replacement', from: deep, to: leaf })
    expect(() =>
      store.add({
        kind: 'dependencyGroup',
        name: 'main',
        replacements: [forward, back],
      }),
    ).toThrow('W12:')
  })

  it('reads a target listed twice once, on and off cycles', async () => {
    const store = newStore()
    const a = store.add({ kind: 'member', key: 'a' })
    expect(store.add({ kind: 'workspace', root: a, members: [a, a] })).toBe(
      store.add({ kind: 'workspace', root: a, members: [a] }),
    )
    const one = store.add(pkg('pkg:npm/x@1'))
    const two = store.add(pkg('pkg:npm/y@1'))
    const leaf = store.add(dep(one))
    const deep = store.add(dep(one, store.add(dep(two))))
    const group = async (onCycle: boolean, twice: boolean) => {
      const batch = store.batch()
      const member = batch.reserve()
      const replacement = batch.add({ kind: 'replacement', from: leaf, to: deep })
      const self = batch.add(moduleDep(member))
      const main = batch.add({
        kind: 'dependencyGroup',
        name: 'main',
        direct: onCycle ? [self, leaf] : [leaf],
        replacements: twice ? [replacement, replacement] : [replacement],
      })
      batch.define(member, { kind: 'member', key: 'm', dependencyGroups: [main] })
      return (await batch.commit())(member)
    }
    for (const onCycle of [false, true]) {
      expect(await group(onCycle, true)).toBe(await group(onCycle, false))
    }
  })

  it('refuses in a batch, and on load, what it refuses node by node', async () => {
    const batch = newStore().batch()
    const member = batch.add({ kind: 'member', key: 'a' })
    const other = batch.add({ kind: 'member', key: 'b' })
    batch.add({ kind: 'workspace', root: member, members: [other] })
    await expect(batch.commit()).rejects.toThrow('W3:')
    const rootless = withRecord(reactorRecords(), 12, {
      type: 'workspace',
      root: 9,
      members: [10, 11],
    })
    await expect(MicroSBOMStore.load(rootless, identity)).rejects.toThrow('W3:')
  })

  it('reads back each node as it is added', async () => {
    const store = await storeOf(reactor)
    for (let node = 0; node < store.size; node++) {
      expect(store.add(store.read(node, identity))).toBe(node)
    }
  })

  it('loads a document it wrote numbered as it would number it', async () => {
    const doc = await writtenDoc(
      reactor,
      store => guavaUser(store, ['a', 'b']),
      mutualA,
    )
    const { store, numbering } = await MicroSBOMStore.load(doc, identity)
    expect(await store.numbering()).toBe(numbering)
    expect(await textOf(store)).toBe(documentText(doc))
    expect(await textOf(await composeMicroSBOMs(identity, [store]))).toBe(
      documentText(doc),
    )
  })

  it('merges what is added to a loaded store with what it holds', async () => {
    const doc = await writtenDoc(reactor)
    const { store } = await MicroSBOMStore.load(doc, identity)
    const size = store.size
    await store.addDocument(doc)
    expect(store.size).toBe(size)
    const consumer: Fixture = to => guavaUser(to, ['z'])
    await store.addDocument(await writtenDoc(consumer))
    expect(await textOf(store)).toBe(
      documentText(await writtenDoc(reactor, consumer)),
    )
  })

  it('refuses a cycle added to a loaded store', async () => {
    const { store } = await MicroSBOMStore.load(await writtenDoc(pair), identity)
    await expect(store.addDocument(await writtenDoc(pair))).rejects.toThrow(
      /takes no cycles/,
    )
  })

  it('refuses to load a document that states one node twice', async () => {
    const doc = withRecord(reactorRecords(), 1, {
      type: 'package',
      id: FAILUREACCESS,
    })
    await expect(MicroSBOMStore.load(doc, identity)).rejects.toThrow(/repeats/)
  })

  it('refuses to load a document with a reference to no record of its type', async () => {
    const doc = withRecord(reactorRecords(), 3, {
      type: 'dependency',
      package: 99,
    })
    await expect(MicroSBOMStore.load(doc, identity)).rejects.toThrow(/W1/)
  })

  it('refuses to load a document whose sets are out of order', async () => {
    const doc = withRecord(reactorRecords(), 12, {
      type: 'workspace',
      root: 9,
      members: [9, 10, 11],
      unreached: [4, 3],
    })
    await expect(MicroSBOMStore.load(doc, identity)).rejects.toThrow(/W4/)
  })

  it('refuses to load a document whose blocks are out of order', async () => {
    const { k, ...rest } = laidOut(MICRO_SBOM_SPEC, reactorRecords())
    await expect(MicroSBOMStore.load({ ...rest, k }, identity)).rejects.toThrow(/W11/)
  })

  it('refuses an edge to a node of the wrong kind', () => {
    const store = newStore()
    const member = store.add({ kind: 'member', key: 'm' })
    expect(() => store.add({ kind: 'dependency', package: member })).toThrow()
  })

  it('adds a document as its records say, whatever else they claim', async () => {
    const hostile = (change: (doc: Record<string, unknown>[]) => void) => {
      const doc: Record<string, unknown>[] = JSON.parse(
        JSON.stringify(reactorRecords()),
      )
      change(doc)
      return microSBOMOf(doc)
    }
    const headed = (header: Record<string, unknown>) => ({
      ...laidOut(MICRO_SBOM_SPEC, reactorRecords()),
      ...header,
    })
    const stray = hostile(doc => {
      doc.push({
        type: 'package',
        kind: 'producer',
        tool: 'stray',
        id: 'pkg:npm/stray',
      })
    })
    await expect(newStore().addDocument(stray)).rejects.toMatchObject({ rule: 'E8' })
    const store = newStore()
    expect(await store.addDocument(stray, { dropUnknown: true })).toEqual([
      { part: 'member', block: 'package', key: 'kind' },
      { part: 'member', block: 'package', key: 'tool' },
    ])
    expect(count(await store.document(), 'producer')).toBe(1)
    await expect(
      newStore().addDocument(
        hostile(doc => {
          const at = doc.findIndex(({ type }) => type === 'workspace')
          doc[at] = { type: 'workspace', root: 'length', members: [] }
        }),
      ),
    ).rejects.toThrow(/no root/)
    await expect(
      newStore().addDocument(headed({ spec: ['micro-sbom'] })),
    ).rejects.toThrow(/W0/)
    await expect(
      newStore().addDocument(headed({ version: [1] })),
    ).rejects.toThrow(/E5/)
  })

  it('keeps an unresolved dependency apart from a resolved one that brings in nothing', async () => {
    const store = newStore()
    const k = store.add(pkg('pkg:npm/k@1'))
    const unresolved = store.add(unresolvedDep(k))
    const resolved = store.add(dep(k))
    expect(unresolved).not.toBe(resolved)
    expect(store.add(unresolvedDep(k))).toBe(unresolved)
    const app = store.add({ kind: 'member', key: 'app' })
    const workspace = store.add({
      kind: 'workspace',
      root: app,
      members: [app],
      unreached: [unresolved, resolved],
    })
    store.add({ kind: 'producer', tool: 'npm', workspaces: [workspace] })
    const text = await textOf(store)
    expect(text).toContain(
      '"d":[{"p":0},{"p":0,"u":true}]',
    )
    const doc: unknown = JSON.parse(text)
    expect(await validateMicroSBOM(text, MICRO_SBOM_OVERLAYS)).toEqual([])
    const { store: loaded } = await MicroSBOMStore.load(doc, identity)
    expect(await textOf(loaded)).toBe(text)
  })

  it('refuses unresolved on a module dependency, or incomplete without unresolved, as W2', async () => {
    const records = (dependency: unknown): unknown => microSBOMOf([
      { type: 'package', id: 'pkg:npm/k@1' },
      { type: 'dependency', package: 0 },
      dependency,
      { type: 'member', key: 'app' },
      { type: 'workspace', root: 3, members: [3], unreached: [1, 2] },
      { type: 'producer', tool: 'npm', workspaces: [4] },
    ])
    for (const dependency of [
      { type: 'dependency', package: 0, incomplete: true, dependsOn: [1] },
      { type: 'dependency', member: 3, unresolved: true },
      { type: 'dependency', member: 3, unresolved: true, incomplete: true },
      { type: 'dependency', package: 0, unresolved: false },
    ]) {
      const doc = records(dependency)
      await expect(MicroSBOMStore.load(doc, identity)).rejects.toMatchObject({
        rule: 'W2',
      })
      await expect(newStore().addDocument(doc)).rejects.toMatchObject({
        rule: 'W2',
      })
      expect(await validateMicroSBOM(JSON.stringify(doc), MICRO_SBOM_OVERLAYS)).toContainEqual(
        expect.objectContaining({ rule: 'W2', block: 'dependency', at: 1 }),
      )
    }
  })

  it('refuses, as W2, a dependency it is given that no form fits', async () => {
    const store = newStore()
    const pkg = store.add({ kind: 'package', id: 'pkg:npm/k@1' })
    // As an untyped host gives it.
    const dependency: MicroSBOMNodeInput<string> = JSON.parse(`{"kind":"dependency","package":${pkg},"unresolved":false}`)
    expect(() => store.add(dependency)).toThrow(MicroSBOMRecordError)
    expect(() => store.add(dependency)).toThrow('W2: dependency has unresolved other than true')
    const batch = store.batch()
    batch.add(dependency)
    await expect(batch.commit()).rejects.toMatchObject({
      rule: 'W2',
      message: 'W2: dependency input 0 has unresolved other than true',
    })
  })

  it('refuses a version of a null-prototype object as E5, and of a symbol as no JSON text', async () => {
    const bare: object = Object.create(null)
    for (const [version, refused, matched] of [
      [bare, MicroSBOMRecordError, { rule: 'E5' }],
      [Symbol('1'), GraphTextError, { message: 'Document text: has a value JSON cannot hold' }],
    ] as const) {
      const doc = { ...laidOut(MICRO_SBOM_SPEC, reactorRecords()), version }
      for (const read of [
        () => MicroSBOMStore.load(doc, identity),
        () => newStore().addDocument(doc),
      ]) {
        await expect(read()).rejects.toThrow(refused)
        await expect(read()).rejects.toMatchObject(matched)
      }
    }
  })

  it('refuses to number a dependency no workspace walk reaches', async () => {
    const store = newStore()
    const p = store.add(pkg('pkg:npm/p@1'))
    const q = store.add(pkg('pkg:npm/q@1'))
    const usesP = store.add(dep(p))
    const replacement = store.add({
      kind: 'replacement',
      from: store.add(dep(q)),
      to: store.add(dep(q, usesP)),
    })
    const member = store.add({
      kind: 'member',
      key: 'a',
      dependencyGroups: [
        store.add({
          kind: 'dependencyGroup',
          name: 'main',
          direct: [usesP],
          replacements: [replacement],
        }),
      ],
    })
    const workspace = store.add({
      kind: 'workspace',
      root: member,
      members: [member],
    })
    store.add({
      kind: 'producer',
      tool: 'maven',
      source: 'pom.xml',
      workspaces: [workspace],
    })
    await expect(store.numbering()).rejects.toThrow(
      /W13: dependency \d+ is reached from none of the numbering's roots/,
    )
  })
})
