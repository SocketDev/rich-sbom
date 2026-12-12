import { describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { demo } from './demo.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly name: string; readonly error?: { readonly kind: string } }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string' && 'stats' in value && 'limits' in value
}

describe('the gauges tile', () => {
  it('runs each preset in turn within the tile limits, refusals included', async () => {
    const tile = await demo.tile()
    if ('missing' in tile) {
      throw new Error(tile.missing)
    }
    expect(tile.bytes).toBeLessThan(TILE_DOCUMENT_BYTES)
    const charges: Charge[] = []
    // The tile's step and memory limits; its 20 ms wall-clock limit is not deterministic on a loaded runner.
    const ask = tileAsk({ ...TILE_LIMITS, timeLimitMs: 60_000 }, charge => charges.push(charge))
    const frames: Frame[] = []
    for (let tick = 0; tick < 6; tick++) {
      const frame: unknown = await tile.tick(ask)
      if (!isFrame(frame)) {
        throw new Error('The tick answered no frame')
      }
      frames.push(frame)
    }
    expect(charges).toHaveLength(6)
    expect(frames.map(frame => frame.error?.kind)).toEqual([undefined, undefined, 'steps', 'steps', 'memory', 'steps'])
    expect(charges.slice(3).map(charge => charge.error?.kind)).toEqual(['steps', 'memory', 'steps'])
  })
})
