import { once } from '../demos/demo.ts'
import { countsOf, handle, place, rainDisc, streams, world } from './server.ts'
import { terrain } from './terrain.ts'

import type { Demo } from '../demos/demo.ts'
import type { World } from './server.ts'

const SEED = 7
const STORMS = 6
const WIDTH = 96
const HEIGHT = 60

const storms = once(async () => {
  const land = terrain(WIDTH, HEIGHT, SEED)
  const built: World[] = []
  for (let at = 0; at < STORMS; at++) {
    const angle = (2 * Math.PI * at) / STORMS
    const cx = WIDTH * (0.5 + 0.22 * Math.cos(angle))
    const cy = HEIGHT * (0.5 + 0.24 * Math.sin(angle))
    built.push(await world(land, rainDisc(land, cx, cy, WIDTH / 9)))
  }
  return built
})

export const demo: Demo = {
  id: 'rain',
  title: 'Rain → rivers',
  everyMs: 1500,
  async tile() {
    const built = await storms()
    const [first] = built
    if (first === undefined) {
      throw new Error('No storms')
    }
    const steps = await Promise.all(built.map(async found => (await streams(found)).value ?? []))
    let ticks = 0
    return {
      setup: {
        width: WIDTH,
        height: HEIGHT,
        heights: Array.from(first.terrain.heights, h => (h < 0 ? Math.floor(h * 1000) : Math.round(h * 1000)) / 1000),
        storms: built.map(found => Array.from(found.terrain.cells.filter(cell => found.rain[cell]))),
        steps,
      },
      bytes: built.reduce((total, found) => total + found.bytes, 0),
      async tick(ask) {
        const storm = ticks++ % built.length
        const found = built[storm]
        if (found === undefined) {
          throw new Error(`No storm ${storm}`)
        }
        const counted = await ask.run(found.engine, found.plans.flow)
        if (!counted.ok || counted.value.sort !== 'count') {
          return { storm, refused: true }
        }
        const { cells, counts, sea = 0 } = countsOf(found, counted.value.counts)
        return { storm, cells, counts, sea }
      },
    }
  },
  async view(ran) {
    const where = await place(SEED)
    return { route: (request, response, path) => handle(where, request, response, path, ran) }
  },
}

