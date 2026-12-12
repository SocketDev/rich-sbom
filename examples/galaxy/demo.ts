import { once } from '../demos/demo.ts'
import { listed, openGalaxy, paramsOf } from './galaxy.ts'
import { handle, viewer } from './server.ts'
import { position } from './shape.ts'

import type { Demo } from '../demos/demo.ts'

const TILE_SYSTEMS = 50_000
const GRID = 1000
const GOLDEN = 0.381966

const small = once(() => openGalaxy(TILE_SYSTEMS))

export const demo: Demo = {
  id: 'galaxy',
  title: 'Galaxy',
  everyMs: 2000,
  async tile() {
    const galaxy = await small()
    const { rings } = galaxy.shape
    const points = Array.from(galaxy.plane, value => Math.round(value * GRID))
    let ticks = 0
    return {
      setup: { grid: GRID, points },
      bytes: galaxy.bytes,
      async tick(ask) {
        const k = ticks++
        const ring = Math.floor(rings.length * (0.04 + 0.4 * ((k * GOLDEN) % 1)))
        const star = position(galaxy.shape, ring, (k * 7919) % (rings[ring] ?? 1))
        const result = await ask.run(galaxy.queries, galaxy.plans.down, paramsOf(galaxy, star))
        if (!result.ok) {
          return { star, refused: result.error.kind }
        }
        const items = await listed(result.value, ask.limits, ask.charge)
        return items.ok ? { star, nodes: items.nodes } : { star, refused: items.error.kind }
      },
    }
  },
  async view(ran) {
    const first = await small()
    const viewing = viewer(first, undefined, ran)
    return {
      route: (request, response, path) => handle(viewing, request, response, path),
      release() {
        viewing.galaxy = first
      },
    }
  },
}
