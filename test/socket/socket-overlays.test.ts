import { describe, expect, it } from 'vitest'

import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import { MicroSBOMOverlays, storeSubjectGraph } from '../../src/overlay/overlay.js'
import { SOCKET_OVERLAYS } from '../../src/socket/socket-overlays.js'
import { isGraphDeclaredValue } from '../../src/overlay/overlay-registry.js'
import { forEachMicroSBOMSubject } from '../../src/overlay/subject-index.js'
import { identity, newStore, reactor } from '../helpers/test-utils.js'
import { validateMicroSBOM } from '../../src/format/validate.js'

import type { MicroSBOMOverlayValues } from '../../src/overlay/overlay-registry.js'
import type { SocketOverlayValues } from '../../src/socket/socket-overlays.js'
import { encodedOverlays } from '../helpers/test-encoded.js'

const REGISTRY = defineGraphOverlayRegistry<
  MicroSBOMOverlayValues & SocketOverlayValues
>({ ...MICRO_SBOM_OVERLAYS, ...SOCKET_OVERLAYS })

async function withUses() {
  const { store } = reactor(newStore())
  const numbering = await store.numbering()
  const uses: number[][] = []
  const graph = storeSubjectGraph(store, numbering)
  await forEachMicroSBOMSubject(graph, 'use', path => {
    uses.push(path.map(position => numbering.nodeAt(position) ?? -1))
  })
  return { overlays: new MicroSBOMOverlays(store, REGISTRY), uses }
}

describe('SOCKET_OVERLAYS', () => {
  it("registers beside MicroSBOM's own overlays, and reads back", async () => {
    const { overlays, uses } = await withUses()
    const [first = [], second = []] = uses
    overlays.set('maven.scope', first, 'compile')
    overlays.set('maven.scope', second, 'test')
    overlays.set('socket.dev', second, true)
    overlays.set('socket.tooling', first, true)
    const doc = await overlays.document()
    expect(await validateMicroSBOM(JSON.stringify(doc), REGISTRY)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, REGISTRY)
    expect(await encodedOverlays(read)).toEqual(await encodedOverlays(overlays))
  })

  it('writes its overlays declared, as no built-ins', async () => {
    const { overlays, uses } = await withUses()
    const [use = []] = uses
    overlays.set('socket.dev', use, true)
    const doc = await overlays.document()
    expect(doc.e).toEqual([{ n: 'socket.dev', s: 'use', v: { type: 'true' } }])
    expect(doc.o).toEqual([expect.objectContaining({ n: 'socket.dev', d: 0 })])
  })

  it('refuses a Maven scope outside the five, and a dev or tooling value other than true', async () => {
    const { overlays, uses } = await withUses()
    const [use = []] = uses
    for (const scope of ['compile', 'provided', 'runtime', 'test', 'system']) {
      expect(isGraphDeclaredValue(SOCKET_OVERLAYS['maven.scope'], scope)).toBe(true)
    }
    for (const value of ['import', 'Compile', '', 1, null]) {
      expect(isGraphDeclaredValue(SOCKET_OVERLAYS['maven.scope'], value)).toBe(false)
      expect(() => overlays.state('maven.scope', use, value)).toThrow(/refuses/)
    }
    const flags: (keyof SocketOverlayValues)[] = [
      'socket.dev',
      'socket.tooling',
    ]
    for (const name of flags) {
      expect(() => overlays.state(name, use, false)).toThrow(/refuses/)
    }
  })

  it('marks a package unknown on the package itself, never under a producer', async () => {
    const { store, producer, guava, failureaccess } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    overlays.set('socket.unknown', [guava], true)
    expect(() =>
      overlays.set('socket.unknown', [producer, guava], true),
    ).toThrow()
    expect(() =>
      overlays.state('socket.unknown', [failureaccess], false),
    ).toThrow(/refuses/)
    const doc = await overlays.document()
    expect(await validateMicroSBOM(JSON.stringify(doc), REGISTRY)).toEqual([])
    const read = await MicroSBOMOverlays.load(doc, identity, REGISTRY)
    expect(await encodedOverlays(read)).toEqual(await encodedOverlays(overlays))
  })

  it('takes one value per use: an equal one again, never another', async () => {
    const { overlays, uses } = await withUses()
    const [use = []] = uses
    overlays.set('maven.scope', use, 'runtime')
    overlays.set('maven.scope', use, 'runtime')
    expect(() => overlays.set('maven.scope', use, 'test')).toThrow(
      /two values/,
    )
  })

  it('reports a refused value in a document as O3', async () => {
    const { overlays, uses } = await withUses()
    const [use = []] = uses
    overlays.set('maven.scope', use, 'compile')
    const text = JSON.stringify(await overlays.document())
    const problems = await validateMicroSBOM(text.replace('"compile"', '"import"'), REGISTRY)
    expect(problems.map(({ rule }) => rule)).toEqual(['O3'])
  })

  it('reports a refused value once, however many subjects share it', async () => {
    const { overlays, uses } = await withUses()
    for (const use of uses) {
      overlays.set('maven.scope', use, 'compile')
    }
    const text = JSON.stringify(await overlays.document())
    const problems = await validateMicroSBOM(text.replace('"compile"', '"import"'), REGISTRY)
    expect(uses.length).toBeGreaterThan(1)
    expect(problems.map(({ rule }) => rule)).toEqual(['O3'])
  })
})
