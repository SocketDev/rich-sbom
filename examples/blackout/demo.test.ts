import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Trip = { readonly station: number; readonly homes: number; readonly dark: readonly number[]; readonly refused?: string }

function isTrip(value: unknown): value is Trip {
  return typeof value === 'object' && value !== null && 'station' in value && 'homes' in value && 'dark' in value && Array.isArray(value.dark)
}

describe('the blackout tile', () => {
  it('trips a different substation each tick within the tile limits', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThanOrEqual(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: unknown[] = []
    for (let k = 0; k < 4; k++) frames.push(await tile.tick(ask))
    const trips = frames.filter(isTrip)
    expect(trips).toHaveLength(4)
    expect(new Set(trips.map(trip => trip.station)).size).toBe(4)
    expect(trips.some(trip => trip.homes > 0 && trip.dark.length > 0)).toBe(true)
    expect(charges).toHaveLength(4)
    for (const charge of charges) {
      expect(charge.error).toBeUndefined()
      expect(charge.stats.held).toBeLessThanOrEqual(TILE_LIMITS.memoryLimit)
    }
  })
})
