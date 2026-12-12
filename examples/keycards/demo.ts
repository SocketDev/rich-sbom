import { chargeOf, once } from '../demos/demo.ts'
import { building, handle, person, sites } from './server.ts'

import type { Demo } from '../demos/demo.ts'

// The tile and the full view read one building.
const site = once(building)
const views = sites(site)

export const demo: Demo = {
  id: 'keycards',
  title: 'Keycards',
  everyMs: 1500,
  async tile() {
    const found = await site()
    const people = found.site.people.map(([name]) => name)
    let turn = 0
    return {
      setup: { parents: found.site.parents, order: found.site.order },
      bytes: found.bytes,
      async tick(ask) {
        const who = people[turn++ % people.length] ?? ''
        const answer = await person(found, who, 'matching', (plan, params) => ask.run(found.engine, plan, params))
        return { who, masks: answer.masks, ...(answer.run.error ? { refused: answer.run.error.kind } : {}) }
      },
    }
  },
  async view(ran) {
    await site()
    return { route: (request, response, path) => handle(views, request, response, path, result => ran(chargeOf(result))), release: () => views.release() }
  },
}
