import { chargeOf, once } from '../demos/demo.ts'
import { SHAPES, syntheticBom } from './bom.ts'
import { lit, route, standalone, TINTS, xray } from './server.ts'

import type { Demo, DemoTile } from '../demos/demo.ts'
import type { Region, Xray } from './server.ts'

const COLUMNS = 24
const ROWS = 36
const STRIDE = 37

const modules = once(() => {
  const [shape] = SHAPES
  if (shape === undefined) {
    throw new Error('No BOM shapes')
  }
  return xray(syntheticBom(shape))
})

function binned(regions: readonly Region[], bytes: number, perCell: number): number[] {
  const tints = new Array<number>(Math.ceil(bytes / perCell)).fill(0)
  for (const [start, end, tinted] of [...regions].sort((a, b) => b[1] - b[0] - (a[1] - a[0]))) {
    tints.fill(tinted, Math.floor(start / perCell), Math.floor((end - 1) / perCell) + 1)
  }
  return tints
}

function cells(regions: readonly Region[], perCell: number): [first: number, last: number][] {
  return regions.map(([start, end]) => [Math.floor(start / perCell), Math.floor((end - 1) / perCell)])
}

function setupOf(found: Xray, perCell: number) {
  return {
    columns: COLUMNS,
    tints: TINTS,
    micro: { bytes: found.micro.bytes.length, cells: binned(found.micro.regions, found.micro.bytes.length, perCell) },
    bom: { bytes: found.bom.bytes, cells: binned(found.bom.regions, found.bom.bytes, perCell) },
  }
}

export function tileOf(found: Xray): DemoTile {
  const perCell = Math.ceil(Math.max(found.micro.bytes.length, found.bom.bytes) / (COLUMNS * ROWS))
  let ticks = 0
  return {
    setup: setupOf(found, perCell),
    bytes: found.micro.bytes.length,
    async tick(ask) {
      const pkg = (ticks++ * STRIDE) % found.micro.packageIds.length
      const answer = await lit(found, pkg, (plan, params) => ask.run(found.queries, plan, params))
      return {
        ok: answer.ok,
        micro: cells(answer.micro, perCell),
        bom: cells(answer.bom, perCell),
        microBytes: answer.microBytes,
        bomBytes: answer.bomBytes,
      }
    },
  }
}

export const demo: Demo = {
  id: 'xray',
  title: 'Byte X-ray',
  everyMs: 2000,
  async tile() {
    return tileOf(await modules())
  },
  async view(ran) {
    const found = await modules()
    const run = standalone(found, result => ran(chargeOf(result)))
    return { route: (request, response, path) => route(found, request, response, path, run) }
  },
}
