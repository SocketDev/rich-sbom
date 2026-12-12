import { describe, expect, it } from 'vitest'
import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { compactDocument, readCorpus } from '../helpers/test-corpus.js'
import { engine } from '../../src/engine/engine.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { identity } from '../helpers/test-utils.js'
import { graphDocumentOverlays, nativeOverlayRegistries } from '../../src/overlay/document-overlays.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'

import type { GraphValueType } from '../../src/graph/graph-spec.js'
import type { NativeHeld } from '../../src/query/graph-query-native.js'
import type { MicroSBOMNumbering } from '../../src/store/store.js'
import type { GraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'

const DOCUMENT = new TextEncoder().encode(compactDocument(readCorpus('documents/spec-example.json')))

function registryOf(value: GraphValueType, repeatable: boolean): GraphOverlayRegistry<{ 'example.label': unknown }> {
  return { 'example.label': { subject: 'package', repeatable, value } }
}

describe('graphDocumentOverlays', () => {
  it('reads a registry using two named types of one name', async () => {
    const t = (value: GraphValueType): GraphValueType => ({ type: 'ref', name: 'T', value })
    const registry = registryOf(
      {
        type: 'object',
        properties: new Map([
          ['a', t({ type: 'natural' })],
          ['b', { type: 'ref', name: 'A', value: t({ type: 'string' }) }],
        ]),
        required: [],
      },
      false,
    )
    const listed = await graphDocumentOverlays(MICRO_SBOM_SPEC, DOCUMENT, registry, MICRO_SBOM_BUILT_INS)
    expect(listed.overlays.map(({ name }) => name)).toEqual(['declarations', 'definedAt', 'environment', 'producer'])
  })

  it('refuses a registry whose single-valued overlay holds a union', async () => {
    const registry = registryOf(
      { type: 'union', alternatives: new Map<string, GraphValueType>([['a', { type: 'string' }], ['b', { type: 'natural' }]]) },
      false,
    )
    await expect(graphDocumentOverlays(MICRO_SBOM_SPEC, DOCUMENT, registry, MICRO_SBOM_BUILT_INS)).rejects.toThrow(
      'example.label is declared single-valued with a union for its value',
    )
  })
})

describe('NativeHeld', () => {
  const held = async () => {
    const native = engine()
    const store = new MicroSBOMStore(identity)
    const before = store.native.mark()
    const values = new native.NativeHeld(store.native, ...nativeOverlayRegistries(MICRO_SBOM_SPEC, MICRO_SBOM_OVERLAYS, MICRO_SBOM_BUILT_INS))
    const numbering = await store.loadWritten(JSON.parse(new TextDecoder().decode(DOCUMENT)))
    return { store, before, values, workspace: lastWorkspace(numbering) }
  }

  const setIn = (values: NativeHeld, key: string, path: Int32Array, value: string) => {
    const overlay = values.overlay(key)
    if (overlay === null) {
      throw new Error(`No overlay ${key}`)
    }
    values.set(overlay, path, value)
  }

  const documentOf = async (values: NativeHeld) => {
    const text = await values.write()
    let written = ''
    for (let piece = await text.next(1 << 20); piece !== null; piece = await text.next(1 << 20)) {
      written += piece
    }
    return written
  }

  const lastWorkspace = (numbering: MicroSBOMNumbering) => {
    const last = (kind: string) => Math.max(...numbering.tableOf(MICRO_SBOM_SPEC.kindIndex.get(kind) ?? -1))
    return Int32Array.of(last('producer'), last('workspace'))
  }

  it('writes the values set', async () => {
    const { values, workspace } = await held()
    setIn(values, 'environment', workspace, '{"node":"24"}')
    expect(await documentOf(values)).toContain('{"e":[[0]],"n":"environment","s":[0],"u":1},{"e":["node"],"n":"environment//key","s":[],"u":1}')
  })

  it('refuses a second value of a single-valued overlay', async () => {
    const { values, workspace } = await held()
    setIn(values, 'environment', workspace, '{"node":"24"}')
    expect(() => setIn(values, 'environment', workspace, '{"node":"22"}')).toThrow('has two values for one workspace')
  })

  it('keeps values a roll-back leaves alone, set before and after it', async () => {
    const { store, values, workspace } = await held()
    setIn(values, 'environment', workspace, '{"node":"24"}')
    const other: unknown = JSON.parse(readCorpus('documents/flagged-example.json'))
    const mark = store.native.mark()
    await store.addDocument(other)
    store.native.rollBack(mark)
    await store.addDocument(other)
    setIn(values, 'environment', lastWorkspace(await store.documentNumbering()), '{"node":"22"}')
    const entries = /\{"e":\[([^\]]*)\],"n":"environment\/\/value"/.exec(await documentOf(values))?.[1]
    expect(entries?.split(',')).toEqual(['"22"', '"24"'])
  })

  it('refuses once the store rolls back nodes a value names', async () => {
    const { store, before, values, workspace } = await held()
    setIn(values, 'environment', workspace, '{"node":"24"}')
    store.native.rollBack(before)
    await expect(documentOf(values)).rejects.toThrow('The store rolled back nodes overlay values name')
  })
})
