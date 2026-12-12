import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Rush = {
  readonly closed: number
  readonly queries: number
  readonly rerouted: number
  readonly stranded: number
  readonly riders: readonly (readonly number[])[]
  readonly refused?: string
}

function isRush(value: unknown): value is Rush {
  return typeof value === 'object' && value !== null && 'closed' in value && 'queries' in value && 'riders' in value && Array.isArray(value.riders)
}

describe('the rush hour tile', () => {
  it('closes a hub every other tick and reroutes within the tile limits', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThanOrEqual(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: unknown[] = []
    for (let k = 0; k < 3; k++) frames.push(await tile.tick(ask))
    const [open, closed, reopened] = frames.filter(isRush)
    if (open === undefined || closed === undefined || reopened === undefined) throw new Error('A tick answered no frame')
    expect(open.closed).toBe(-1)
    expect(closed.closed).toBeGreaterThanOrEqual(0)
    expect(reopened.closed).toBe(-1)
    expect(closed.rerouted).toBeGreaterThan(0)
    expect(reopened.stranded).toBe(open.stranded)
    expect(open.riders.length).toBeGreaterThan(0)
    expect(charges.length).toBe(open.queries + closed.queries + reopened.queries)
    for (const charge of charges) {
      expect(charge.error).toBeUndefined()
      expect(charge.stats.held).toBeLessThanOrEqual(TILE_LIMITS.memoryLimit)
    }
  })
})
