import { chargeOf, once } from '../demos/demo.ts'
import { HEROES, dungeon, explore, explorer, openView, opened, setupOf } from './server.ts'

import type { Runner } from './server.ts'
import type { Demo } from '../demos/demo.ts'

const TILE_SIZE = { levels: 8, width: 7 }

const view = once(openView)

export const demo: Demo = {
  id: 'dungeon',
  title: 'Dungeon keys',
  everyMs: 2000,
  async tile() {
    const found = await opened(dungeon(1, TILE_SIZE))
    let ticks = 0
    let route: readonly number[] = []
    return {
      setup: setupOf(found),
      bytes: found.bytes,
      async tick(ask) {
        const run: Runner = (plan, params) => ask.run(found.engine, plan, params)
        const hero = HEROES[Math.floor(ticks / 2) % HEROES.length]?.name ?? ''
        const collapse = ticks++ % 2 === 1 ? route[Math.floor(route.length / 2)] : undefined
        const explored = await explore(found, hero, collapse, run)
        route = explored.route
        return { hero, routes: explored.routes, route, reached: explored.reached, place: explored.place, dropped: explored.dropped }
      },
    }
  },
  async view(ran) {
    return explorer(await view(), result => ran(chargeOf(result)))
  },
}
