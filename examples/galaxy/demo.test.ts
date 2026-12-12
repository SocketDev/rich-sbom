import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Reach = { readonly star: number; readonly nodes: readonly number[] }

function isReach(value: unknown): value is Reach {
  return typeof value === 'object' && value !== null && 'star' in value && 'nodes' in value && Array.isArray(value.nodes)
}

describe('the galaxy tile', () => {
  it('lights what a different star reaches each tick, within the tile limits', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThanOrEqual(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const first: unknown = await tile.tick(ask)
    const second: unknown = await tile.tick(ask)
    expect(isReach(first) && isReach(second)).toBe(true)
    if (!isReach(first) || !isReach(second)) {
      return
    }
    expect(second.star).not.toBe(first.star)
    expect(first.nodes.length).toBeGreaterThan(0)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
  })
})
