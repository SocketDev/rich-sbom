import { describe, expect, it } from 'vitest'

import { TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Hover = {
  readonly pkg: number
  readonly dependents?: readonly number[]
  readonly bringsIn?: readonly number[]
  readonly dropped?: readonly number[]
}

function isHover(value: unknown): value is Hover {
  return typeof value === 'object' && value !== null && 'pkg' in value && typeof value.pkg === 'number'
}

describe('the explorer tile', () => {
  it('hovers a package per tick, and what drops out without it is among what it brings in', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const seen = new Set<number>()
    for (let tick = 0; tick < 5; tick++) {
      const hover: unknown = await tile.tick(ask)
      expect(isHover(hover)).toBe(true)
      if (!isHover(hover)) {
        return
      }
      seen.add(hover.pkg)
      const bringsIn = new Set(hover.bringsIn)
      expect(hover.dropped?.every(pkg => bringsIn.has(pkg))).toBe(true)
      expect(hover.dependents).not.toContain(hover.pkg)
    }
    expect(seen.size).toBe(5)
    expect(charges.length).toBeGreaterThanOrEqual(15)
    expect(charges.every(charge => charge.error === undefined)).toBe(true)
  })
})
