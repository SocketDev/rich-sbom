import { describe, expect, it } from 'vitest'

import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import { MICRO_SBOM_KINDS, MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { GraphBuilder, graphBuilderSpec } from '../../src/graph/graph-builder.js'
import { compileGraphSpec } from '../../src/graph/graph-spec.js'
import { validateGraph } from '../../src/graph/graph-validate.js'
import { GraphRecordError, GraphTextError } from '../../src/graph/graph-errors.js'
import { engine } from '../../src/engine/engine.js'
import { microSBOMNodeInputOf } from '../../src/format/micro-sbom.generated.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { ATLAS_KIND_NAMES, atlasNodeInputOf } from '../helpers/test-atlas.generated.js'
import { laidOut } from '../helpers/test-record-list.js'
import { example } from '../helpers/test-domain.js'
import { identity, rejection } from '../helpers/test-utils.js'

import type { MicroSBOMKind } from '../../src/format/document.js'
import type { GraphBuilderInput, GraphBuilderSpec } from '../../src/graph/graph-builder.js'
import type { MicroSBOMNodeInput } from '../../src/format/micro-sbom.generated.js'
import type { AtlasKind, AtlasNodeInput } from '../helpers/test-atlas.generated.js'

const ATLAS = compileGraphSpec(atlasJson)

const ATLAS_BUILDER: GraphBuilderSpec<AtlasKind, AtlasNodeInput<string>> = {
  spec: ATLAS,
  kinds: ATLAS_KIND_NAMES,
  inputOf: atlasNodeInputOf,
  refuse: (rule, message) => new GraphRecordError(rule, message),
}

type AtlasBuilder = GraphBuilder<
  AtlasKind,
  AtlasNodeInput<string>,
  AtlasNodeInput<string>
>

// A write starts once the writes queued before it settle, a microtask on.
function started(): Promise<void> {
  return Promise.resolve()
}

function builder(): AtlasBuilder {
  return new GraphBuilder(ATLAS_BUILDER, node => node)
}

async function textOf(store: AtlasBuilder): Promise<string[]> {
  const texts: string[] = []
  for await (const { block, text } of store.records()) {
    texts.push(`${block} ${text}`)
  }
  return texts
}

type Doc = { [member: string]: unknown }

async function documentOf(store: AtlasBuilder): Promise<Doc> {
  let text = ''
  for await (const chunk of store.chunks()) {
    text += chunk
  }
  return JSON.parse(text)
}

// `doc` with a block's record at `at` written again at the block's end.
function repeated(doc: Doc, key: string, at: number): Doc {
  const block = doc[key]
  if (!Array.isArray(block)) {
    throw new Error(`No block ${key}`)
  }
  return { ...doc, [key]: [...block, block.at(at)] }
}

// A map whose regions share one route, the route's stops a cycle.
async function addMap(
  store: AtlasBuilder,
  title: string,
  places: string[],
): Promise<number> {
  const ats = places.map(code => store.add({ of: 'place', code }))
  const batch = store.batch()
  const stops = ats.map(() => batch.reserve())
  for (const [at, stop] of stops.entries()) {
    batch.define(stop, {
      of: 'stop',
      place: ats[at] ?? 0,
      next: [stops[(at + 1) % stops.length] ?? 0],
    })
  }
  const resolve = await batch.commit()
  const route = store.add({
    of: 'route',
    label: 'loop',
    starts: [resolve(stops[0] ?? 0)],
  })
  const north = store.add({ of: 'region', name: 'north', routes: [route] })
  const south = store.add({ of: 'region', name: 'south', routes: [route] })
  return store.add({ of: 'map', title, regions: [north, south] })
}

describe('a builder over another spec', () => {
  it('writes a document its spec accepts, and reads it back', async () => {
    const store = builder()
    await addMap(store, 't', ['A', 'B', 'C'])
    const doc = await documentOf(store)
    expect(Object.keys(doc)).toEqual(['spec', 'version', 'p', 's', 'r', 'e', 'm'])
    expect(doc['p']).toEqual([{ c: 'A' }, { c: 'B' }, { c: 'C' }])
    expect(await validateGraph(ATLAS, doc)).toEqual([])
    const loaded = builder()
    const numbering = await loaded.loadWritten(doc)
    expect(numbering.table('map')).toHaveLength(1)
    expect(await textOf(loaded)).toEqual(await textOf(store))
  })

  it('merges alike nodes and alike cycles', async () => {
    const store = builder()
    expect(store.add({ of: 'place', code: 'A' })).toBe(
      store.add({ of: 'place', code: 'A' }),
    )
    const first = await addMap(store, 't', ['A', 'B'])
    const size = store.size
    expect(await addMap(store, 't', ['A', 'B'])).toBe(first)
    expect(store.size).toBe(size)
  })

  it('composes by union, in any order', async () => {
    const left = builder()
    await addMap(left, 'one', ['A', 'B'])
    const right = builder()
    await addMap(right, 'two', ['B', 'C', 'D'])
    const leftFirst = builder()
    await leftFirst.addStore(left)
    await leftFirst.addStore(right)
    const rightFirst = builder()
    await rightFirst.addStore(right)
    await rightFirst.addStore(left)
    expect(await textOf(leftFirst)).toEqual(await textOf(rightFirst))
    const doubled = builder()
    await doubled.addStore(left)
    await doubled.addStore(left)
    expect(await textOf(doubled)).toEqual(await textOf(left))
  })

  it("refuses by the spec's own rule names", async () => {
    await expect(
      builder().loadWritten({ spec: 'micro-sbom', version: 1 }),
    ).rejects.toMatchObject({ rule: 'A0' })
    const store = builder()
    await addMap(store, 't', ['A'])
    const doc = await documentOf(store)
    await expect(builder().loadWritten(repeated(doc, 'p', 0))).rejects.toThrow(
      GraphRecordError,
    )
  })

  it('takes the form its members choose, refusing an input no form fits', async () => {
    const store = new GraphBuilder(graphBuilderSpec(ATLAS), (node: GraphBuilderInput) => node)
    const place = store.add({ of: 'place', code: 'P' })
    const region = store.add({ of: 'region', name: 'R' })
    for (const stop of [{ of: 'stop', region }, { of: 'stop', place, unmapped: true }]) {
      expect(store.readStored(store.add(stop))).toEqual(stop)
    }
    const noForm = `${ATLAS.rules.form}: stop names exactly one of place and region`
    expect(() => store.add({ of: 'stop', place, region })).toThrow(GraphRecordError)
    expect(() => store.add({ of: 'stop', place, region })).toThrow(noForm)
    for (const unmapped of ['yes', 1, [place]]) {
      expect(() => store.add({ of: 'stop', place, unmapped })).toThrow(
        `${ATLAS.rules.form}: stop has unmapped other than true`,
      )
    }
    const refusals: readonly [GraphBuilderInput, string][] = [
      [{ of: 'stop', place: 'P' }, 'stop has no place'],
      [{ of: 'stop', place: true }, 'stop has no place'],
      [{ of: 'stop', place: [place, 0.5] }, 'stop has no place'],
      [{ of: 'place', code: 5 }, 'place has no code'],
    ]
    for (const [input, refused] of refusals) {
      expect(() => store.add(input)).toThrow(GraphRecordError)
      expect(() => store.add(input)).toThrow(`${ATLAS.rules.member}: ${refused}`)
    }
    const size = store.size
    const batch = store.batch()
    batch.add({ of: 'stop', place })
    batch.add({ of: 'stop', place, region })
    await expect(batch.commit()).rejects.toMatchObject({
      rule: ATLAS.rules.form,
      message: `${ATLAS.rules.form}: stop input 1 names exactly one of place and region`,
    })
    expect(store.size).toBe(size)
  })

  it('leaves the store as it was when a load fails', async () => {
    const source = builder()
    await addMap(source, 't', ['A', 'B'])
    const doc = await documentOf(source)
    const store = builder()
    await expect(store.loadWritten(repeated(doc, 'm', -1))).rejects.toThrow(
      /repeats/,
    )
    expect(store.size).toBe(0)
    await store.loadWritten(doc)
    expect(await textOf(store)).toEqual(await textOf(source))
  })

  it('takes no other write while it loads', async () => {
    const source = builder()
    await addMap(source, 't', ['A'])
    const doc = await documentOf(source)
    const store = builder()
    const loading = store.loadWritten(doc)
    await started()
    expect(() => store.add({ of: 'place', code: 'Z' })).toThrow(
      'A store loading a document takes no other writes',
    )
    await loading
    expect(await textOf(store)).toEqual(await textOf(source))
  })

  it('numbers a store a refused commit left as it was', async () => {
    const store = builder()
    store.add({ of: 'place', code: 'P' })
    const before = await textOf(store)
    const batch = store.batch()
    const region = batch.add({ of: 'region', name: 'R' })
    batch.add({ of: 'map', title: 'M', regions: [region] })
    batch.add({ of: 'map', title: 'N', regions: [] })
    const committing = batch.commit()
    await started()
    const numbered = textOf(store)
    await expect(committing).rejects.toMatchObject({ rule: 'A10' })
    expect(await numbered).toEqual(before)
  })

  it('takes no other write while it commits, but runs one queued after', async () => {
    const store = builder()
    const batch = store.batch()
    batch.add({ of: 'place', code: 'A' })
    let queued: Promise<number> | undefined
    await batch.commit(() => {
      expect(() => store.add({ of: 'place', code: 'Z' })).toThrow(
        'A store committing a batch takes no other writes',
      )
      queued = store.serially(() => Promise.resolve(store.add({ of: 'place', code: 'Z' })))
    })
    expect(await queued).toBe(1)
  })

  it('drops what a commit added when the write within it throws', async () => {
    const store = builder()
    store.add({ of: 'place', code: 'A' })
    const batch = store.batch()
    batch.add({ of: 'place', code: 'B' })
    await expect(
      batch.commit(() => {
        throw new Error('refused within')
      }),
    ).rejects.toThrow('refused within')
    expect(store.size).toBe(1)
    expect(store.add({ of: 'place', code: 'C' })).toBe(1)
    expect(store.identity(1, 'code')).toBe('C')
  })

  it('passes on what the write within a commit throws as it is', async () => {
    class HostError extends Error {}
    const thrown = new HostError('record:W1\nfrom the host')
    const batch = builder().batch()
    batch.add({ of: 'place', code: 'B' })
    await expect(
      batch.commit(() => {
        throw thrown
      }),
    ).rejects.toBe(thrown)
  })

  it('checks rules on later records once they are loaded', async () => {
    const named = compileGraphSpec({
      ...atlasJson,
      kinds: atlasJson.kinds.map(kind =>
        kind.name === 'stop'
          ? {
              ...kind,
              identity: [
                ...kind.identity,
                { name: 'name', type: 'string', optional: true },
              ],
              keys: { ...kind.keys, name: 'a' },
            }
          : kind,
      ),
      nodeRules: [
        ...atlasJson.nodeRules,
        {
          rule: 'A14',
          check: 'distinctBy',
          kind: 'stop',
          slot: 'next',
          field: 'name',
          detail: 'two next stops share a name',
        },
      ],
    })
    // Stop 0 runs to the later stops 1 and 2, which run back to it.
    const doc = (second: string) =>
      laidOut(named, [
        { type: 'place', code: 'A' },
        { type: 'place', code: 'B' },
        { type: 'place', code: 'C' },
        { type: 'stop', place: 0, name: 'a', next: [4, 5] },
        { type: 'stop', place: 1, name: 'b', next: [3] },
        { type: 'stop', place: 2, name: second, next: [3] },
        { type: 'route', label: 'main', starts: [3] },
        { type: 'region', name: 'north', routes: [6] },
        { type: 'map', title: 't', regions: [7] },
      ])
    const store = new GraphBuilder(
      { ...ATLAS_BUILDER, spec: named },
      (node: AtlasNodeInput<string>) => node,
    )

    await expect(store.loadWritten(doc('b'))).rejects.toMatchObject({
      rule: 'A14',
    })
    await expect(store.loadWritten(doc('c'))).resolves.toBeDefined()
  })

  it('takes no store of another spec', async () => {
    const foreign = new GraphBuilder<
      MicroSBOMKind,
      never,
      MicroSBOMNodeInput<string>
    >(
      {
        spec: ATLAS,
        kinds: MICRO_SBOM_KINDS,
        inputOf: microSBOMNodeInputOf,
        refuse: (rule, message) => new GraphRecordError(rule, message),
      },
      node => node,
    )
    const microSBOM = new MicroSBOMStore((id: string) => id)
    expect(microSBOM.spec).toBe(MICRO_SBOM_SPEC)
    await expect(microSBOM.addStore(foreign)).rejects.toThrow(
      'A store of atlas adds to no store of micro-sbom',
    )
  })
})

describe('a store read from a value', () => {
  const doc: Doc = JSON.parse(example('micro-sbom.md'))
  const cannot = 'Document text: has a value JSON cannot hold'

  it.each([
    ['undefined in an array', [undefined]],
    ['a hole in an array', Array<number>(1)],
    ['undefined as a member', { a: undefined }],
    ['a function', () => 1],
    ['a BigInt', 1n],
    ['NaN', NaN],
    ['a Date', new Date(0)],
    ['a Map', new Map([[1, 1]])],
  ])('refuses %s as no JSON text', async (_, value) => {
    const read = { ...doc, n: value }
    for (const reading of [
      MicroSBOMStore.load(read, identity),
      new MicroSBOMStore(identity).addDocument(read),
      validateGraph(MICRO_SBOM_SPEC, read),
    ]) {
      const error = await rejection(reading)
      expect(error).toBeInstanceOf(GraphTextError)
      expect(error).toHaveProperty('message', cannot)
    }
  })
})

describe('a store\'s records', () => {
  it('are written by a numbering of that store alone', async () => {
    const native = engine()
    const spec = MICRO_SBOM_SPEC.native
    const [own, other] = [new native.NativeStore(spec), new native.NativeStore(spec)]
    const numbering = await own.numbering(0)
    expect(() => other.records(numbering)).toThrow("The numbering numbers another store's nodes")
    expect((await own.records(numbering).next(1)).block).toBeUndefined()
  })
})
