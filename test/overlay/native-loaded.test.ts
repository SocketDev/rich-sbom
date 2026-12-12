import { describe, expect, it } from 'vitest'
import { engine } from '../../src/engine/engine.js'
import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { GraphBudgetError, engineCall } from '../../src/graph/graph-errors.js'
import { nativeOverlayRegistries } from '../../src/overlay/document-overlays.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { GraphQueryEngine, Q } from '../../src/query/graph-query.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { listedResult } from '../helpers/test-query.js'
import { CORPUS_REGISTRIES, compactDocument, corpusFiles, readCorpus } from '../helpers/test-corpus.js'
import { collected, identity, newStore } from '../helpers/test-utils.js'
import { isObject } from '../../src/format/document.js'

import type { GraphOverlayView } from '../../src/query/graph-query.js'
import type { NativeHeld, NativeLoadOptions, NativeLoaded } from '../../src/query/graph-query-native.js'

const registry = CORPUS_REGISTRIES['micro-sbom']
const documents = corpusFiles('documents', '.json')
  .map(file => file.replace(/\.json$/, ''))
  .filter(name => !name.startsWith('atlas'))

const registries = () => nativeOverlayRegistries(MICRO_SBOM_SPEC, registry, MICRO_SBOM_BUILT_INS)

function heldOn(store: MicroSBOMStore<string>): NativeHeld {
  return new (engine().NativeHeld)(store.native, ...registries())
}

function loadedOn(store: MicroSBOMStore<string>, text: string, options: NativeLoadOptions = {}): Promise<NativeLoaded> {
  return engine().loadOverlaysOf(
    store.native,
    store.size,
    new TextEncoder().encode(text),
    ...registries(),
    options,
  )
}

function textOf(name: string): string {
  return compactDocument(readCorpus(`documents/${name}.json`))
}

async function storeOf(text: string): Promise<MicroSBOMStore<string>> {
  const store = newStore()
  await store.loadWritten(text)
  return store
}

async function bothOf(name: string) {
  const text = textOf(name)
  const read = await MicroSBOMOverlays.load(text, identity, registry)
  const loaded = await loadedOn(read.store, text)
  return { read, loaded }
}

function split(paths: Int32Array, width: number): number[][] {
  const found: number[][] = []
  for (let at = 0; at < paths.length; at += width) {
    found.push([...paths.subarray(at, at + width)])
  }
  return found
}

function registered(loaded: NativeLoaded) {
  return loaded
    .overlays()
    .map((overlay, at) => ({ ...overlay, at }))
    .filter(({ registered }) => registered)
}

describe('NativeLoaded', () => {
  it.each(documents)('reads what the reader reads of %s', async name => {
    const { read, loaded } = await bothOf(name)
    for (const { key, subject, repeatable, at } of registered(loaded)) {
      expect(read.subjectOf(key), key).toBe(subject)
      const width = MICRO_SBOM_SPEC.subjects.get(subject)?.levels.length ?? 0
      const paths = split(await loaded.paths(at), width)
      expect(paths, key).toEqual(await collected(read.subjects(key)))
      expect(loaded.size(at), key).toBe(read.size(key))
      for (const path of paths) {
        const text = loaded.values(at, Int32Array.from(path))
        expect(text === null ? [] : JSON.parse(text), key).toEqual(read.valuesOf(key, path))
      }
      const prefixes = new Map(paths.map(path => [path.slice(0, -1).join(), path.slice(0, -1)]))
      for (const prefix of prefixes.values()) {
        const under = loaded.under(at, Int32Array.from(prefix))
        const values: unknown = JSON.parse(under.values)
        const found = [...under.nodes].map((node, k) => [node, Array.isArray(values) ? values[k] : undefined])
        expect(found, key).toEqual([...(await read.under(key, prefix))])
      }
      expect(repeatable, key).toBe(read.overlaySpec(key).repeatable === true)
    }
  })

  it('answers no values for a path it has no subject for', async () => {
    const { loaded } = await bothOf('spec-example')
    const at = registered(loaded).find(({ key }) => key === 'environment')?.at
    if (at === undefined) {
      throw new Error('spec-example has an environment overlay')
    }
    expect(loaded.values(at, Int32Array.of(-1, -1))).toBeNull()
    expect(loaded.values(at, Int32Array.of(0))).toBeNull()
    expect(loaded.under(at, Int32Array.of(-1)).nodes).toHaveLength(0)
  })

  it('refuses an overlay index it has no overlay at', async () => {
    const { loaded } = await bothOf('spec-example')
    const past = loaded.overlays().length
    expect(() => loaded.size(past)).toThrow(`No overlay at ${past}`)
    expect(() => loaded.values(past, Int32Array.of(0))).toThrow(`No overlay at ${past}`)
    expect(() => loaded.under(past, Int32Array.of())).toThrow(`No overlay at ${past}`)
    await expect(loaded.paths(past)).rejects.toThrow(`No overlay at ${past}`)
  })

  it('keeps each declaration record', async () => {
    const { loaded } = await bothOf('spec-example')
    for (const { at, known, unknown } of loaded.declarations()) {
      expect(at).toBeGreaterThanOrEqual(0)
      expect(typeof JSON.parse(known)).toBe('object')
      expect(typeof JSON.parse(unknown)).toBe('object')
    }
  })

  it('refuses text I-JSON refuses', async () => {
    const text = textOf('spec-example')
    await expect(loadedOn(await storeOf(text), `${text} x`)).rejects.toThrow(/^text:/)
  })

  it('refuses past the host\'s tree budget', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    const loaded = engineCall(() => loadedOn(store, text, { treeBudget: 1 }))
    await expect(loaded).rejects.toThrow(GraphBudgetError)
    await expect(loaded).rejects.toMatchObject({ budget: 'treeBudget', limit: 1 })
  })

  it('refuses a store changed since it loaded the document', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    store.add({ kind: 'package', id: 'added@1' })
    await expect(loadedOn(store, text)).rejects.toThrow('The store changed since it loaded the document')
  })

  it('refuses once the store drops the nodes it read for, but keeps what names none', async () => {
    const text = textOf('spec-example')
    const store = newStore()
    const empty = store.native.mark()
    await store.loadWritten(text)
    const loaded = await loadedOn(store, text)
    const overlays = loaded.overlays()
    store.native.rollBack(empty)
    expect(() => loaded.size(0)).toThrow('The store dropped nodes the overlays were read for')
    expect(loaded.overlays()).toEqual(overlays)
  })

  it('refuses a numbering that no longer numbers the store or misses nodes read', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    const loaded = await loadedOn(store, text)
    const at = registered(loaded).find(({ at }) => loaded.size(at) > 0)?.at
    if (at === undefined) {
      throw new Error('spec-example has an overlay with values')
    }
    const held = heldOn(store)
    const none = await store.native.numbering(0)
    await expect(loaded.overlayValues(at, none, held, null)).rejects.toThrow('The numbering misses nodes the overlays were read for')
    const key = loaded.overlays()[at]?.key
    const overlay = key === undefined ? null : held.overlay(key)
    if (overlay === null) {
      throw new Error('spec-example has a held overlay with values')
    }
    held.holdLoaded(loaded, at, overlay)
    await expect(loaded.overlayValues(at, none, held, overlay)).rejects.toThrow('The numbering misses nodes the overlays were read for')
    const loadedSize = store.size
    const mark = store.native.mark()
    store.add({ kind: 'package', id: 'added@1' })
    expect(store.size).toBeGreaterThan(loadedSize)
    const grown = await store.native.numbering(store.size)
    await expect(loaded.overlayValues(at, grown, held, null)).resolves.toBeDefined()
    store.native.rollBack(mark)
    await expect(loaded.overlayValues(at, grown, held, null)).rejects.toThrow('The store dropped nodes the numbering numbers')
  })

  it.each(documents)('gives the engine the values the reader gives it, of %s', async name => {
    const { read, loaded } = await bothOf(name)
    const numbering = await read.store.numbering()
    const held = heldOn(read.store)
    const at = new Map(registered(loaded).map(({ key, at }) => [key, at]))
    const native: GraphOverlayView = {
      revision: read.revision,
      subjectOf: key => read.subjectOf(key),
      forEachText: () => Promise.reject(new Error('Read by the engine')),
      engineValues: async key => {
        const overlay = at.get(key)
        return overlay === undefined ? undefined : loaded.overlayValues(overlay, numbering.native, held, null)
      },
    }
    for (const [key, overlay] of at) {
      const kind = read.subjectOf(key)
      if (kind === undefined || loaded.size(overlay) === 0) {
        continue
      }
      const query = Q.subjects(kind).where(Q.overlay(key).exists())
      const answer = async (overlays: GraphOverlayView) => {
        const queries = await GraphQueryEngine.ofStore(read.store, { overlays })
        return listedResult(await queries.run(queries.compile(query)))
      }
      expect(await answer(native), key).toEqual(await answer(read))
    }
  })

  it('lists what it read around, in order, and refuses to drop it', async () => {
    const text = textOf('spec-example')
    const doc: unknown = JSON.parse(text)
    if (!isObject(doc) || !Array.isArray(doc['o'])) {
      throw new Error('spec-example has overlay records')
    }
    const around = JSON.stringify({ ...doc, o: [...doc['o'], { e: [0], n: 'zz.unknown', s: [], u: 1, zz: 1 }] })
    const loaded = await loadedOn(await storeOf(text), around)
    expect(loaded.unknown()).toEqual([
      { part: 'member', block: 'overlay', key: 'zz' },
      { part: 'overlay', name: 'zz.unknown' },
    ])
    expect(() => loaded.refuseUnknown()).toThrow(/^record:E8\nE8: the document holds member zz of the overlay block and 1 more/)
    const plain = await loadedOn(await storeOf(text), text)
    expect(plain.unknown()).toEqual([])
    expect(() => plain.refuseUnknown()).not.toThrow()
  })

  it('counts the dependencies it read', async () => {
    const text = textOf('spec-example')
    const loaded = await loadedOn(await storeOf(text), text)
    expect(loaded.treeReads()).toBeGreaterThan(0)
  })

  it('gives every key it minted, in order', async () => {
    const { loaded } = await bothOf('spec-example')
    const owners = loaded.owners()
    for (const overlay of loaded.overlays()) {
      expect(owners.find(({ key }) => key === overlay.key)?.declaration, overlay.key).toBe(overlay.declaration)
    }
  })

  it('pulls loaded values into held ones once', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    const loaded = await loadedOn(store, text)
    const held = heldOn(store)
    for (const { key, subject, at } of registered(loaded)) {
      const overlay = held.overlay(key)
      if (overlay === null) {
        throw new Error(`No held overlay ${key}`)
      }
      const width = MICRO_SBOM_SPEC.subjects.get(subject)?.levels.length ?? 0
      const [first, ...rest] = split(await loaded.paths(at), width).map(path => Int32Array.from(path))
      if (first === undefined) {
        continue
      }
      expect(held.pull(loaded, at, overlay, first), key).toBe(true)
      expect(held.pull(loaded, at, overlay, first), key).toBe(false)
      expect(held.values(overlay, first), key).toEqual(loaded.values(at, first))
      expect(held.holdLoaded(loaded, at, overlay), key).toBe(rest.length)
      expect(held.holdLoaded(loaded, at, overlay), key).toBe(0)
      expect(held.size(overlay), key).toBe(loaded.size(at))
      for (const path of rest) {
        expect(held.values(overlay, path), key).toEqual(loaded.values(at, path))
      }
    }
  })

  it('copies loaded values of subjects the source does not hold', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    const loaded = await loadedOn(store, text)
    const from = heldOn(store)
    const target = await storeOf(text)
    const into = heldOn(target)
    const nodes = Int32Array.from({ length: store.size }, (_, node) => node)
    for (const { key, subject, at } of registered(loaded)) {
      const fromOverlay = from.overlay(key)
      const intoOverlay = into.overlay(key)
      if (fromOverlay === null || intoOverlay === null) {
        throw new Error(`No held overlay ${key}`)
      }
      const width = MICRO_SBOM_SPEC.subjects.get(subject)?.levels.length ?? 0
      const [first] = split(await loaded.paths(at), width).map(path => Int32Array.from(path))
      if (first === undefined) {
        continue
      }
      from.pull(loaded, at, fromOverlay, first)
      into.copyLoaded(from, loaded, at, fromOverlay, intoOverlay, nodes)
      expect(into.holds(intoOverlay, first), key).toBe(false)
      expect(into.size(intoOverlay), key).toBe(loaded.size(at) - 1)
    }
  })

  it('refuses values the engine did not read them for', async () => {
    const text = textOf('spec-example')
    const store = await storeOf(text)
    const loaded = await loadedOn(store, text)
    const held = heldOn(store)
    const [first, second] = registered(loaded).filter(({ at }) => loaded.size(at) > 0)
    if (first === undefined || second === undefined) {
      throw new Error('spec-example has two overlays with values')
    }
    const numbering = await store.native.numbering(store.size)
    const values = await loaded.overlayValues(first.at, numbering, held, null)
    const kinds = { [first.key]: first.subject, [second.key]: second.subject }
    const queries = await store.nativeEngine(true, [], kinds)
    expect(() => queries.overlayValuesOf(second.key, values)).toThrow(`The values are of ${first.key}, not ${second.key}`)
    expect(() => queries.overlayValuesOf(first.key, values)).not.toThrow()
    const other = await storeOf(text)
    const elsewhere = await other.nativeEngine(true, [], kinds)
    expect(() => elsewhere.overlayValuesOf(first.key, values)).toThrow('numbered apart from the engine')
    const fromText = new (engine().NativeEngine)(MICRO_SBOM_SPEC.native, new TextEncoder().encode(text), true, [], kinds)
    expect(() => fromText.overlayValuesOf(first.key, values)).not.toThrow()
    const empty = new (engine().NativeEngine)(
      MICRO_SBOM_SPEC.native,
      new TextEncoder().encode(JSON.stringify({ spec: 'micro-sbom', version: 1 })),
      true,
      [],
      kinds,
    )
    expect(() => empty.overlayValuesOf(first.key, values)).toThrow('numbered apart from the engine')
  })
})
