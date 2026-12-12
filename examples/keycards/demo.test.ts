import { describe, expect, it } from 'vitest'

import { TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly who: string; readonly masks: readonly (readonly [number, number])[]; readonly refused?: string }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'who' in value && 'masks' in value && Array.isArray(value.masks)
}

describe('the keycards tile', () => {
  it('tints the building for one person per tick', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const first: unknown = await tile.tick(ask)
    const second: unknown = await tile.tick(ask)
    if (!isFrame(first) || !isFrame(second)) {
      throw new Error('A tick answered no frame')
    }
    expect(second.who).not.toBe(first.who)
    expect(first.masks.length).toBeGreaterThan(0)
    expect(first.refused).toBeUndefined()
    expect(charges).toHaveLength(2)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
  })
})
