import { chargeOf, once } from '../demos/demo.ts'
import { layer, route, strataAt, strataSet, weekName } from './server.ts'

import type { Demo, DemoTile } from '../demos/demo.ts'
import type { Asker, Strata } from './server.ts'

const SEED = 11
const RATE = 1
const set = strataSet(SEED)
const year = once(() => strataAt(set, RATE))

function tileOf(found: Strata): DemoTile {
  let ticks = 0
  return {
    setup: { weeks: found.snapshots.map(({ bytes }) => bytes), composed: found.counts.bytes },
    bytes: found.counts.bytes,
    async tick(ask) {
      const week = ticks++ % found.snapshots.length
      const asker: Asker = {
        limits: ask.limits,
        run: (plan, params) => ask.run(found.queries, plan, params),
        charge(listing) {
          ask.charge(chargeOf(listing))
          return listing
        },
      }
      const { held, added, dropped } = await layer(found, week, asker)
      const count = (answer: typeof held) => (answer.ok ? answer.ids.length : null)
      return { week, name: weekName(week), held: count(held), added: count(added), dropped: count(dropped) }
    },
  }
}

export const demo: Demo = {
  id: 'strata',
  title: 'Strata',
  everyMs: 1500,
  async tile() {
    return tileOf(await year())
  },
  async view(ran) {
    await strataAt(set, RATE)
    return {
      route: (request, response, path) => route(set, request, response, path, result => ran(chargeOf(result))),
      release() {
        set.built.clear()
      },
    }
  },
}
