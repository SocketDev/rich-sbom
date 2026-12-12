import { chargeOf, once } from '../demos/demo.ts'
import { handle, storm, strike } from './server.ts'

import type { Demo } from '../demos/demo.ts'

const SEED = 7
const SHADES = 8
const SWEEP = 11

const sky = once(() => storm(SEED))

export const demo: Demo = {
  id: 'lightning',
  title: 'Lightning',
  everyMs: 2500,
  async tile() {
    const found = await sky()
    const { points, ground, tops, shades } = found.sky
    let strikes = 0
    return {
      setup: { points, ground, shades: shades.slice(0, SHADES) },
      bytes: found.bytes,
      async tick(ask) {
        const column = (strikes++ * SWEEP) % tops.length
        const struck = await strike(found, column, SHADES, (plan, params) => ask.run(found.queries, plan, params))
        return { column, bolts: struck.bolts.map(({ shade, ok, main, branches }) => ({ shade, ok, main, branches })) }
      },
    }
  },
  async view(ran) {
    const found = await sky()
    return { route: (request, response, path) => handle(found, request, response, path, result => ran(chargeOf(result))) }
  },
}
