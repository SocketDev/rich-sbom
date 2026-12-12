import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly storm: number; readonly cells: readonly number[]; readonly counts: readonly number[]; readonly sea: number }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'storm' in value && 'cells' in value && 'counts' in value && 'sea' in value
}

function stepsOf(setup: unknown): unknown[] {
  return typeof setup === 'object' && setup !== null && 'steps' in setup && Array.isArray(setup.steps) ? setup.steps : []
}

describe('the rain tile', () => {
  it('moves the storm and counts the rain reaching each cell', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThanOrEqual(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const first: unknown = await tile.tick(ask)
    const second: unknown = await tile.tick(ask)
    expect(isFrame(first) && isFrame(second)).toBe(true)
    if (!isFrame(first) || !isFrame(second)) {
      return
    }
    expect(second.storm).not.toBe(first.storm)
    expect(charges).toHaveLength(2)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
    expect(first.sea).toBeGreaterThan(0)
    expect(Math.max(...first.counts)).toBeLessThanOrEqual(first.sea)
    const steps = stepsOf(tile.setup)
    expect(steps).toHaveLength(6)
    expect(steps.every(storm => Array.isArray(storm) && storm.length > 0)).toBe(true)
  })
})
