import { TILE_LIMITS, chargeOf, once } from '../demos/demo.ts'
import { HOME, STREET, blackout, darkOf, handle, randomOf, shuffled } from './server.ts'

import type { Charge, Demo } from '../demos/demo.ts'
import type { Blackout } from './server.ts'

const SEED = 7
const SIZE = 90
// A smaller city keeps each tick well inside the tile's time limit on slow machines.
const TILE_SIZE = 40

let viewRan: (charge: Charge) => void = () => undefined

const tileCity: () => Promise<Blackout> = once(() => blackout(SEED, TILE_SIZE))
const viewCity: () => Promise<Blackout> = once(() => blackout(SEED, SIZE, result => viewRan(chargeOf(result))))

export const demo: Demo = {
  id: 'blackout',
  title: 'Blackout',
  everyMs: 3000,
  async tile() {
    const found = await tileCity()
    const { city: c } = found
    const streets: number[] = []
    const ordinal = new Map<number, number>()
    for (let p = 0; p < c.names.length; p++) {
      if (c.role[p] === STREET) {
        ordinal.set(p, streets.length / 2)
        streets.push(Math.round((c.x[p] ?? 0) * 1000), Math.round((c.y[p] ?? 0) * 1000))
      }
    }
    const order = shuffled([...c.stations.keys()], randomOf(SEED))
    // A first run builds the engine's cache (query language §8, B6); doing it here keeps it out of a tick's time limit.
    const first = c.stations[order[0] ?? 0]?.name
    if (first === undefined) throw new Error('The city has no station')
    await found.engine.queries.run(found.engine.trip, { ...TILE_LIMITS, params: { stations: [first] } })
    let ticks = 0
    return {
      setup: {
        streets,
        stations: c.stations.map(({ point, level }) => [Math.round((c.x[point] ?? 0) * 1000), Math.round((c.y[point] ?? 0) * 1000), level === 'transmission' ? 1 : 0]),
      },
      bytes: found.engine.bytes,
      async tick(ask) {
        const station = order[ticks++ % order.length] ?? 0
        const name = c.stations[station]?.name
        if (name === undefined) throw new Error('The city has no station')
        const { engine } = found
        const result = await ask.run(engine.queries, engine.trip, { stations: [name] })
        const { dark } = darkOf(found, result)
        return {
          station,
          refused: result.ok ? undefined : result.error.kind,
          homes: dark.filter(p => c.role[p] === HOME).length,
          dark: dark.flatMap(p => ordinal.get(p) ?? []),
        }
      },
    }
  },
  async view(ran) {
    viewRan = ran
    const found = await viewCity()
    return { route: (request, response, path) => handle(found, request, response, path) }
  },
}
