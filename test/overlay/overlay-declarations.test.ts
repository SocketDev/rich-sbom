import { describe, expect, it } from 'vitest'

import { microSBOMMacrograph, macrographText } from '../../src/format/macrograph.js'
import { importMicroSBOM } from '../../src/format/micro-sbom-import.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { graphDeclarationOf, graphKeyedRecord, placeGraphDeclarations } from '../../src/overlay/overlay-declarations.js'
import { GraphOverlayError } from '../../src/overlay/overlay-forms.js'
import {
  MICRO_SBOM_OVERLAYS,
  MICRO_SBOM_OVERLAY_DECLARATIONS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import { MicroSBOMOverlays, composeMicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { collected, GUAVA, identity, newStore, reactor } from '../helpers/test-utils.js'

import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'

import type { MicroSBOM } from '../../src/format/document.js'
import type { MicroSBOMStore } from '../../src/store/store.js'
import type { GraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'

const AS_TEXT = defineGraphOverlayRegistry({
  ...MICRO_SBOM_OVERLAY_DECLARATIONS,
  'example.x': { subject: 'package', repeatable: false, value: { type: 'string' } },
})

const AS_NUMBER = defineGraphOverlayRegistry({
  ...MICRO_SBOM_OVERLAY_DECLARATIONS,
  'example.x': { subject: 'package', repeatable: false, value: { type: 'natural' } },
})

const ON_MEMBERS = defineGraphOverlayRegistry({
  ...MICRO_SBOM_OVERLAY_DECLARATIONS,
  'example.x': { subject: 'member', repeatable: false, value: { type: 'string' } },
})

type Reactor = ReturnType<typeof reactor>

async function documentOf<Values>(
  registry: GraphOverlayRegistry<Values>,
  set: (overlays: MicroSBOMOverlays<string, Values>, nodes: Reactor) => void,
): Promise<MicroSBOM> {
  const nodes = reactor(newStore())
  const overlays = new MicroSBOMOverlays(nodes.store, registry)
  set(overlays, nodes)
  return overlays.document()
}

async function packageIn(store: MicroSBOMStore<string>, id: string): Promise<number> {
  const doc = await store.document()
  const at = (doc.k ?? []).findIndex(record => record.i === id)
  return (await store.numbering()).nodeAt(at) ?? -1
}

function declarations(doc: MicroSBOM): string[] {
  return (doc.e ?? []).map(record => record.n)
}

type Scoped = NonNullable<MicroSBOM['o']>[number]
type Chunk = NonNullable<MicroSBOM['c']>[number]

function withDeclaration<D extends Pick<MicroSBOM, 'c' | 'o'>>(
  doc: D,
  declaration: (at: number | undefined) => number | undefined,
): D {
  const each = <R extends Scoped | Chunk>(record: R): R => {
    const at = declaration(record.d)
    return at === undefined ? record : { ...record, d: at }
  }
  return {
    ...doc,
    ...(doc.c ? { c: doc.c.map(each) } : {}),
    ...(doc.o ? { o: doc.o.map(each) } : {}),
  }
}

function asText(): Promise<MicroSBOM> {
  return documentOf(AS_TEXT, (overlays, { guava }) => overlays.set('example.x', [guava], 'one'))
}

function asNumber(): Promise<MicroSBOM> {
  return documentOf(AS_NUMBER, (overlays, { guava }) => overlays.set('example.x', [guava], 7))
}

async function clashing(): Promise<MicroSBOM> {
  const text = await asText()
  const number = await asNumber()
  const composed = await composeMicroSBOMOverlays(
    AS_TEXT,
    identity,
    [
      await MicroSBOMOverlays.load(JSON.stringify(text), identity, AS_TEXT),
      await MicroSBOMOverlays.load(JSON.stringify(number), identity, AS_TEXT),
    ],
  )
  return composed.document()
}

describe('Declared overlays', () => {
  it('compose one name registered two ways, and each host reads its own', async () => {
    const doc = await clashing()
    expect(declarations(doc)).toEqual(['example.x', 'example.x'])
    const byNumbers = await composeMicroSBOMOverlays(
      AS_NUMBER,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(await asNumber()), identity, AS_NUMBER),
        await MicroSBOMOverlays.load(JSON.stringify(await asText()), identity, AS_NUMBER),
      ],
    )
    expect(await byNumbers.document()).toEqual(doc)
    expect(await validateMicroSBOM(JSON.stringify(doc), AS_TEXT)).toEqual([])
    expect(await validateMicroSBOM(JSON.stringify(doc), AS_NUMBER)).toEqual([])
    const text = await MicroSBOMOverlays.load(JSON.stringify(doc), identity, AS_TEXT)
    expect(text.get('example.x', [await packageIn(text.store, GUAVA)])).toBe('one')
    const number = await MicroSBOMOverlays.load(JSON.stringify(doc), identity, AS_NUMBER)
    expect(number.get('example.x', [await packageIn(number.store, GUAVA)])).toBe(7)
  })

  it('compose one name on another subject kind', async () => {
    const members = await documentOf(ON_MEMBERS, (overlays, { producer, workspace, a }) =>
      overlays.set('example.x', [producer, workspace, a], 'a'),
    )
    const composed = await composeMicroSBOMOverlays(
      AS_TEXT,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(await asText()), identity, AS_TEXT),
        await MicroSBOMOverlays.load(JSON.stringify(members), identity, AS_TEXT),
      ],
    )
    const doc = await composed.document()
    expect(declarations(doc)).toEqual(['example.x', 'example.x'])
    const read = await MicroSBOMOverlays.load(JSON.stringify(doc), identity, ON_MEMBERS)
    expect(await collected(read.subjects('example.x'))).toHaveLength(1)
    expect(await validateMicroSBOM(JSON.stringify(doc), ON_MEMBERS)).toEqual([])
  })

  it('survive a host that lacks them, for a host that has them', async () => {
    const doc = await asText()
    const carried = await composeMicroSBOMOverlays(
      MICRO_SBOM_OVERLAYS,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, MICRO_SBOM_OVERLAYS),
        await MicroSBOMOverlays.load(JSON.stringify(await documentOf(MICRO_SBOM_OVERLAYS, () => undefined)), identity, MICRO_SBOM_OVERLAYS),
      ],
    )
    expect(await carried.document()).toEqual(doc)
    const read = await MicroSBOMOverlays.load(JSON.stringify(await carried.document()), identity, AS_TEXT)
    expect(read.get('example.x', [await packageIn(read.store, GUAVA)])).toBe('one')
  })

  it('are written once however many inputs declare them', async () => {
    const doc = await asText()
    const known = await composeMicroSBOMOverlays(
      AS_TEXT,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, AS_TEXT),
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, AS_TEXT),
      ],
    )
    expect(declarations(await known.document())).toEqual(['example.x'])
    const unknown = await composeMicroSBOMOverlays(
      MICRO_SBOM_OVERLAYS,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, MICRO_SBOM_OVERLAYS),
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, MICRO_SBOM_OVERLAYS),
      ],
    )
    expect(declarations(await unknown.document())).toEqual(['example.x'])
    const e = doc.e ?? []
    const at = e.findIndex(record => record.n === 'example.x')
    const twice = withDeclaration({ ...doc, e: [...e.slice(0, at + 1), ...e.slice(at)] }, d =>
      d === undefined ? undefined : at + 1,
    )
    expect((await validateMicroSBOM(JSON.stringify(twice), AS_TEXT)).map(({ rule }) => rule)).toEqual(['W8'])
  })

  it('refuse a record naming no declaration, a type that does not compile, and a name with #', async () => {
    const doc = await asText()
    const e = doc.e ?? []
    const named = (name: string) => <R extends { n: string }>(record: R): R => ({ ...record, n: name })
    const broken = [
      withDeclaration(doc, () => e.length),
      { ...doc, e: e.map(record => ({ ...record, v: { type: 'list' } })) },
      { ...doc, e: e.map(record => ({ ...record, v: { type: 'string', description: 'x' } })) },
      { ...doc, e: e.map(named('example#x')), o: (doc.o ?? []).map(named('example#x')) },
    ]
    for (const each of broken) {
      expect((await validateMicroSBOM(JSON.stringify(each), AS_TEXT)).map(({ rule }) => rule)).toEqual(['O1'])
      await expect(MicroSBOMOverlays.load(JSON.stringify(each), identity, AS_TEXT)).rejects.toThrow(GraphOverlayError)
      await expect(MicroSBOMOverlays.load(JSON.stringify(each), identity, AS_TEXT)).rejects.toMatchObject({ rule: 'O1' })
    }
    expect(() =>
      defineGraphOverlayRegistry({
        'example#x': { subject: 'package', repeatable: false, value: { type: 'string' } },
      }),
    ).toThrow(/#/)
  })

  it('refuse, as O1, a declaration of a built-in as it is built in', async () => {
    const doc = await asText()
    const producer = MICRO_SBOM_BUILT_INS.get('producer')
    if (!producer) {
      throw new Error('producer is no built-in')
    }
    const block = MICRO_SBOM_SPEC.declarations
    const { records } = placeGraphDeclarations([graphDeclarationOf('producer', producer)], block)
    const declared = withDeclaration(
      { ...doc, e: [...records.map(record => graphKeyedRecord(block, record)), ...(doc.e ?? [])] },
      d => (d === undefined ? undefined : d + records.length),
    )
    const detail = 'is declared, though it is a built-in'
    expect(await validateMicroSBOM(JSON.stringify(declared), AS_TEXT)).toMatchObject([{ rule: 'O1', detail: `O1: overlay producer ${detail}` }])
    await expect(MicroSBOMOverlays.load(JSON.stringify(declared), identity, AS_TEXT)).rejects.toMatchObject({ rule: 'O1', overlay: 'producer', detail })
  })

  it('refuse, as O3, two values of one single-valued overlay on a subject, registered or not', async () => {
    const two = await documentOf(AS_TEXT, (overlays, { guava }) => overlays.set('example.x', [guava], 'two'))
    const compose = async <Values>(registry: GraphOverlayRegistry<Values>) =>
      composeMicroSBOMOverlays(
        registry,
        identity,
        [
          await MicroSBOMOverlays.load(JSON.stringify(await asText()), identity, registry),
          await MicroSBOMOverlays.load(JSON.stringify(two), identity, registry),
        ],
      )
    await expect(compose(AS_TEXT)).rejects.toMatchObject({ rule: 'O3', overlay: 'example.x' })
    await expect(compose(MICRO_SBOM_OVERLAYS)).rejects.toMatchObject({ rule: 'O3', overlay: 'example.x' })
  })

  it('refuse, as W11, a chunk block after the scoped records, and, as O2, a scoped record with no subject count', async () => {
    const doc = await asText()
    const late = { ...doc, c: [{ n: 'other.y', v: 'a' }] }
    const uncounted = { ...doc, o: (doc.o ?? []).map(({ u: _, ...record }) => record) }
    expect((await validateMicroSBOM(JSON.stringify(late), AS_TEXT)).map(({ rule }) => rule)).toEqual(['W11'])
    await expect(MicroSBOMOverlays.load(JSON.stringify(late), identity, AS_TEXT)).rejects.toThrow(/W11/)
    expect((await validateMicroSBOM(JSON.stringify(uncounted), AS_TEXT)).map(({ rule }) => rule)).toEqual(['O2'])
    await expect(MicroSBOMOverlays.load(JSON.stringify(uncounted), identity, AS_TEXT)).rejects.toMatchObject({ rule: 'O2', detail: 'has no subject count' })
  })

  it('ignore a member a chunk does not have', async () => {
    const doc = await asText()
    const { o, ...rest } = doc
    const counted = { ...rest, c: [{ n: 'other.y', v: 'a', u: 1 }], o }
    expect(await validateMicroSBOM(JSON.stringify(counted), AS_TEXT)).toEqual([])
    await expect(MicroSBOMOverlays.load(JSON.stringify(counted), identity, AS_TEXT)).resolves.toBeDefined()
  })

  it('name a clashing overlay in messages as written, with its declaration', async () => {
    const doc = await clashing()
    const at = (doc.e ?? []).length - 1
    const broken = {
      ...doc,
      o: (doc.o ?? []).map(record => (record.d === at ? { ...record, a: [1, 1], e: [7, 7] } : record)),
    }
    const written = new RegExp(`^O3: overlay example\\.x of declaration ${at} [^#]*$`)
    const problems = await validateMicroSBOM(JSON.stringify(broken), AS_TEXT)
    expect(problems.length).toBeGreaterThan(0)
    for (const { rule, detail } of problems) {
      expect(rule).toBe('O3')
      expect(detail).toMatch(written)
    }
    await expect(MicroSBOMOverlays.load(JSON.stringify(broken), identity, AS_TEXT)).rejects.toThrow(written)
    const eight = await documentOf(AS_NUMBER, (overlays, { guava }) => overlays.set('example.x', [guava], 8))
    const composing = composeMicroSBOMOverlays(
      AS_TEXT,
      identity,
      [
        await MicroSBOMOverlays.load(JSON.stringify(doc), identity, AS_TEXT),
        await MicroSBOMOverlays.load(JSON.stringify(eight), identity, AS_TEXT),
      ],
    )
    await expect(composing).rejects.toThrow(/^O3: overlay example\.x has two values for one package$/)
  })

  it('differ only in members a reader does not know, and are merged once rewritten dropping them', async () => {
    const doc = await asText()
    const e = doc.e ?? []
    const at = e.findIndex(record => record.n === 'example.x')
    const noted = withDeclaration(
      { ...doc, e: e.flatMap((record, position) => (position === at ? [record, { ...record, note: 'x' }] : [record])) },
      d => (d === at ? at + 1 : d),
    )
    expect(await validateMicroSBOM(JSON.stringify(noted), AS_TEXT)).toEqual([])
    const rewritten = async <Values>(registry: GraphOverlayRegistry<Values>) => {
      const read = await MicroSBOMOverlays.load(JSON.stringify(noted), identity, registry)
      expect(read.unknown).toEqual([{ part: 'member', block: 'declaration', key: 'note' }])
      await expect(read.document()).rejects.toMatchObject({ rule: 'E8' })
      return (await composeMicroSBOMOverlays(registry, identity, [read], { dropUnknown: true })).document()
    }
    expect(await rewritten(AS_TEXT)).toEqual(doc)
    expect(await rewritten(MICRO_SBOM_OVERLAYS)).toEqual(doc)
  })

  it('key a macrograph by name and declaration where names clash, and read back', async () => {
    const read = await MicroSBOMOverlays.load(JSON.stringify(await clashing()), identity, AS_TEXT)
    const macrograph = await microSBOMMacrograph(read)
    expect(macrograph.declarations?.map(({ name }) => name)).toEqual(['example.x', 'example.x'])
    const [values] = macrograph.packages ?? []
    const example = isObject(values?.overlays) ? values.overlays['example'] : undefined
    expect(isObject(example) && Object.keys(example).sort()).toEqual(['x#0', 'x#1'])
    const text = macrographText(macrograph)
    const back = await importMicroSBOM(text, identity, AS_TEXT)
    expect(await back.document()).toEqual(await read.document())
  })
})
