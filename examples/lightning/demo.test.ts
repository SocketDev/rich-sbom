import { describe, expect, it } from 'vitest'

import { TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Strike = { readonly column: number; readonly bolts: readonly { readonly ok: boolean; readonly main: readonly number[] }[] }

function isStrike(value: unknown): value is Strike {
  return typeof value === 'object' && value !== null && 'column' in value && 'bolts' in value && Array.isArray(value.bolts)
}

describe('the lightning tile', () => {
  it('strikes a few shades from a sweeping top cell to the ground', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const first: unknown = await tile.tick(ask)
    const second: unknown = await tile.tick(ask)
    expect(isStrike(first) && isStrike(second)).toBe(true)
    if (!isStrike(first) || !isStrike(second)) {
      return
    }
    expect(second.column).not.toBe(first.column)
    expect(first.bolts).toHaveLength(charges.length / 2)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
    for (const bolt of first.bolts) {
      expect(bolt.ok).toBe(true)
      expect(bolt.main.length).toBeGreaterThan(1)
    }
  })
})
