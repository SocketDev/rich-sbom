import { chargeOf, once } from '../demos/demo.ts'
import { commute, handle, rushHour, setClosed } from './server.ts'

import type { Demo } from '../demos/demo.ts'
import type { RushHour } from './server.ts'

const SEED = 7
const TILE_RIDERS = 500
const VIEW_RIDERS = 2000
const DRAWN = 80

const viewBuild = (): Promise<RushHour> => rushHour(SEED, 'small', VIEW_RIDERS)
let view = once(viewBuild)

const scaled = (value: number): number => Math.round(value * 1000)

export const demo: Demo = {
  id: 'rush-hour',
  title: 'Rush Hour',
  everyMs: 5000,
  async tile() {
    const found = await rushHour(SEED, 'small', TILE_RIDERS)
    const { metro } = found
    const hubs = metro.stations.flatMap((station, s) => (station.lines.length > 1 ? [s] : []))
    let ticks = 0
    let closed = -1
    return {
      setup: {
        lines: metro.lines.map(line => ({ colour: line.colour, points: line.points.flatMap(([x, y]) => [scaled(x), scaled(y)]) })),
        stations: metro.stations.map(station => [scaled(station.x), scaled(station.y), station.lines.length > 1 ? 1 : 0]),
        stops: metro.stops.map(stop => stop.station),
      },
      bytes: found.engine.bytes,
      async tick(ask) {
        if (closed >= 0) {
          await setClosed(found, [])
          closed = -1
        } else if (ticks > 0) {
          closed = hubs[(ticks * 7) % hubs.length] ?? -1
          if (closed >= 0) await setClosed(found, [closed])
        }
        ticks++
        const answer = await commute(found, (engine, plan, params) => ask.run(engine, plan, params))
        return {
          closed,
          refused: answer.refusal?.kind,
          queries: answer.queries,
          rerouted: answer.rerouted,
          stranded: answer.stranded,
          loads: answer.loads,
          riders: answer.sample.slice(0, DRAWN).map(({ path }) => path),
        }
      },
    }
  },
  async view(ran) {
    const found = await view()
    return {
      route: (request, response, path) => handle(found, request, response, path, result => ran(chargeOf(result))),
      release() {
        view = once(viewBuild)
      },
    }
  },
}
