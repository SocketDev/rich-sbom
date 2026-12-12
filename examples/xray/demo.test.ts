import { describe, expect, it } from 'vitest'

import { TILE_LIMITS, tileAsk } from '../demos/demo.ts'
import { SHAPES, syntheticBom } from './bom.ts'
import { tileOf } from './demo.ts'
import { xray } from './server.ts'

import type { Charge } from '../demos/demo.ts'

type Frame = { readonly ok: boolean; readonly micro: readonly (readonly number[])[]; readonly bom: readonly (readonly number[])[]; readonly microBytes: number }

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && 'ok' in value && 'micro' in value && 'bom' in value && Array.isArray(value.micro) && Array.isArray(value.bom)
}

describe('the x-ray tile', () => {
  it('lights the bytes of a different package each tick, within the tile limits', async () => {
    const [shape] = SHAPES
    if (shape === undefined) {
      throw new Error('No BOM shapes')
    }
    const tile = tileOf(await xray(syntheticBom(shape)))
    const charges: Charge[] = []
    const ask = tileAsk(TILE_LIMITS, charge => charges.push(charge))
    const frames: unknown[] = []
    for (let tick = 0; tick < 4; tick++) {
      frames.push(await tile.tick(ask))
    }
    expect(charges).toHaveLength(4)
    expect(charges.every(charge => charge.error === undefined && charge.stats.held <= TILE_LIMITS.memoryLimit)).toBe(true)
    const lit = frames.filter(isFrame).filter(frame => frame.ok && frame.micro.length > 0)
    expect(lit.length).toBeGreaterThan(0)
    expect(new Set(lit.map(frame => JSON.stringify(frame.micro))).size).toBeGreaterThan(1)
  })
})
