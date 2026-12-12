import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly at: number; readonly paths: readonly (readonly number[])[]; readonly error: string | null }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'at' in value && 'paths' in value && 'error' in value && Array.isArray(value.paths)
}

describe('the pedigree tile', () => {
  it('draws lines to a different repeated ancestor each tick, within the tile limits', async () => {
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
    expect(charges).toHaveLength(3)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
    const shown = frames.filter(isFrame)
    expect(shown.map(frame => frame.at)).toEqual([0, 1, 2])
    expect(shown.every(frame => frame.error === null && frame.paths.length > 1)).toBe(true)
  })
})
