import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly week: number; readonly held: number | null; readonly added: number | null; readonly dropped: number | null }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'week' in value && 'held' in value && 'added' in value && 'dropped' in value
}

describe('the strata tile', () => {
  it('scrubs the weeks of one composed document within the tile limits', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThanOrEqual(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    const ask = tileAsk(TILE_LIMITS, charge => charges.push(charge))
    const frames: unknown[] = []
    for (let tick = 0; tick < 3; tick++) {
      frames.push(await tile.tick(ask))
    }
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
    const shown = frames.filter(isFrame)
    expect(shown.map(frame => frame.week)).toEqual([0, 1, 2])
    expect(shown.every(frame => frame.held !== null && frame.held > 0)).toBe(true)
    expect(shown[0]?.added).toBe(0)
  })
})
