import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly hero: string; readonly place?: number; readonly route: readonly number[] }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'hero' in value && 'route' in value && Array.isArray(value.route)
}

describe('the dungeon tile', () => {
  it('explores with each hero in turn, caving in a room on their route every other tick', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThan(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: Frame[] = []
    for (let tick = 0; tick < 8; tick++) {
      const frame: unknown = await tile.tick(ask)
      if (!isFrame(frame)) {
        throw new Error('The tick answered no frame')
      }
      frames.push(frame)
    }
    expect(frames.map(frame => frame.hero)).toEqual(['Wren', 'Wren', 'Ash', 'Ash', 'Moss', 'Moss', 'Quill', 'Quill'])
    expect(frames.map(frame => frame.place === undefined)).toEqual([true, false, true, false, true, false, true, false])
    expect(charges.every(charge => charge.error === undefined)).toBe(true)
    // Three queries a tick, and a fourth when a room caves in.
    expect(charges).toHaveLength(4 * 3 + 4 * 4)
  })
})
