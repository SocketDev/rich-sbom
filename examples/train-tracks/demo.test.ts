import { describe, expect, it } from 'vitest'

import { TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly flipped: string; readonly routes: readonly { readonly pieces: readonly number[]; readonly loop: boolean }[] }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'flipped' in value && 'routes' in value && Array.isArray(value.routes)
}

describe('the train tracks tile', () => {
  it('turns one train at a switch per tick and reads each train its route', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: Frame[] = []
    for (let tick = 0; tick < 4; tick++) {
      const frame: unknown = await tile.tick(ask)
      expect(isFrame(frame)).toBe(true)
      if (isFrame(frame)) {
        frames.push(frame)
      }
    }
    expect(charges).toHaveLength(4)
    expect(charges.every(charge => charge.error === undefined)).toBe(true)
    for (const frame of frames) {
      expect(frame.flipped).not.toBe('')
      expect(frame.routes).toHaveLength(4)
      for (const route of frame.routes) {
        expect(new Set(route.pieces).size).toBe(route.pieces.length)
        expect(route.pieces.length).toBeGreaterThan(1)
      }
    }
    expect(new Set(frames.map(frame => JSON.stringify(frame.routes))).size).toBeGreaterThan(1)
  })
})
