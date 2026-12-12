import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly bent: readonly unknown[]; readonly counts: readonly string[] }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'bent' in value && Array.isArray(value.bent) && 'counts' in value && Array.isArray(value.counts)
}

describe('the Galton board tile', () => {
  it('bends one more peg per tick and counts every path into the 61 bins', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThan(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: Frame[] = []
    for (let tick = 0; tick < 14; tick++) {
      const frame: unknown = await tile.tick(ask)
      if (!isFrame(frame)) {
        throw new Error('The tick answered no frame')
      }
      frames.push(frame)
    }
    expect(charges).toHaveLength(14)
    expect(charges.every(charge => charge.error === undefined)).toBe(true)
    expect(frames.map(frame => frame.bent.length)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 11, 12])
    for (const frame of frames) {
      expect(frame.counts).toHaveLength(61)
      expect(frame.counts.reduce((sum, count) => sum + BigInt(count), 0n)).toBe(2n ** 60n)
    }
  })
})
