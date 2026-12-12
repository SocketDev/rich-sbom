import { describe, expect, it } from 'vitest'

import { isObject } from '../../src/format/document.js'
import { GraphRecordError } from '../../src/graph/graph-errors.js'
import { GraphOverlayError, GraphOverlays } from '../../src/overlay/overlay.js'
import { ATLAS, ATLAS_BUILT_INS, ATLAS_OVERLAYS, loadedAtlas } from '../helpers/test-atlas-docs.js'
import { laidOut } from '../helpers/test-record-list.js'
import { encodedOverlays } from '../helpers/test-encoded.js'

// One route from A to B, listed by regions north and south.
function atlas(): { [member: string]: unknown } {
  return laidOut(ATLAS, [
    { type: 'place', code: 'A' },
    { type: 'place', code: 'B' },
    { type: 'stop', place: 1 },
    { type: 'stop', place: 0, next: [2] },
    { type: 'route', label: 'main', starts: [3] },
    { type: 'region', name: 'north', routes: [4] },
    { type: 'region', name: 'south', routes: [4] },
    { type: 'map', title: 't', regions: [5, 6] },
  ])
}

async function overlaysOf(doc: unknown) {
  return GraphOverlays.read(
    await loadedAtlas(doc),
    JSON.stringify(doc),
    ATLAS_OVERLAYS,
    ATLAS_BUILT_INS,
  )
}

function names(block: unknown): unknown[] {
  return Array.isArray(block) ? block.map(record => isObject(record) && record['n']) : []
}

async function written(overlays: Awaited<ReturnType<typeof overlaysOf>>): Promise<{ [member: string]: unknown }> {
  const doc = await overlays.document()
  if (!isObject(doc)) {
    throw new Error('The document is no object')
  }
  return { ...doc }
}

describe('overlays on a document of another format', () => {
  it('writes and reads back values of every subject kind', async () => {
    const overlays = await overlaysOf(atlas())
    overlays.set('atlas.scenic', [7, 5, 4], true)
    overlays.set('atlas.toll', [7, 6, 4, 2], 2)
    overlays.set('atlas.open', [7, 5], 'winter')
    overlays.set('atlas.open', [7, 5], 'summer')
    overlays.set('atlas.closed', [1], true)
    const { l: declarations, n: notes, ...graph } = await written(overlays)
    expect(graph).toEqual(atlas())
    expect(names(declarations)).toEqual(['atlas.closed', 'atlas.scenic', 'atlas.toll', 'season', 'atlas.open'])
    expect(names(notes)).toEqual(['atlas.closed', 'atlas.scenic', 'atlas.toll', 'atlas.open', 'atlas.open/'])
    const read = await overlaysOf(await overlays.document())
    expect(read.get('atlas.scenic', [7, 5, 4])).toBe(true)
    expect(read.get('atlas.scenic', [7, 6, 4])).toBeUndefined()
    expect(read.get('atlas.toll', [7, 6, 4, 2])).toBe(2)
    expect(read.all('atlas.open', [7, 5])).toEqual(['summer', 'winter'])
    expect(read.get('atlas.closed', [1])).toBe(true)
    expect(await encodedOverlays(read)).toEqual(await encodedOverlays(overlays))
  })

  it('holds what it reads, by position', async () => {
    const overlays = await overlaysOf(atlas())
    overlays.set('atlas.toll', [7, 5, 4, 3], 1)
    overlays.set('atlas.toll', [7, 6, 4, 3], 3)
    const read = await overlaysOf(await overlays.document())
    const found: [number[], string][] = []
    await read.forEachText('atlas.toll', (positions, text) => {
      found.push([[...positions], text])
    })
    expect(found).toEqual([
      [[7, 5, 4, 3], '1'],
      [[7, 6, 4, 3], '3'],
    ])
    expect(read.subjectOf('atlas.toll')).toBe('leg')
    expect(read.subjectOf('atlas.fare')).toBeUndefined()
  })

  it('refuses a document that breaks its spec', async () => {
    const doc = { ...atlas(), r: [{ l: 'main', s: [2] }] }
    await expect(loadedAtlas(doc)).rejects.toThrow(GraphRecordError)
    await expect(loadedAtlas(doc)).rejects.toMatchObject({
      rule: 'A3',
    })
  })

  it('refuses a value its declaration refuses', async () => {
    const overlays = await overlaysOf(atlas())
    overlays.set('atlas.toll', [7, 5, 4, 3], 1)
    const doc = await written(overlays)
    const notes: unknown[] = Array.isArray(doc['n']) ? doc['n'] : []
    doc['n'] = notes.map(record =>
      isObject(record) && record['n'] === 'atlas.toll' ? { ...record, e: [-1] } : record,
    )
    await expect(overlaysOf(doc)).rejects.toThrow(GraphOverlayError)
    await expect(overlaysOf(doc)).rejects.toMatchObject({ rule: 'O3' })
  })

  it('refuses a chunk block after the overlay block by the spec’s block rule', async () => {
    const doc = {
      ...atlas(),
      n: [{ n: 'atlas.closed', s: [], u: 2, a: [1], e: [true] }],
      c: [{ n: 'atlas.body', v: 1 }],
    }
    await expect(overlaysOf(doc)).rejects.toMatchObject({ rule: 'A7' })
  })
})
