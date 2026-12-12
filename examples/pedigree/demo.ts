import { chargeOf, once } from '../demos/demo.ts'
import { houseAt } from './realm.ts'
import { centre, generated, lines, personAt, rootOf, route, standalone } from './server.ts'

import type { Demo, DemoTile } from '../demos/demo.ts'
import type { Pedigree } from './server.ts'

const TILE_RINGS = 6
const REPEATED = 8

const found = once(() => generated())

async function tileOf(found: Pedigree): Promise<DemoTile> {
  const root = rootOf(found)
  const fan = await centre(found, root, TILE_RINGS)
  const refused = Object.values(fan.runs).find(run => run.error !== undefined)
  if (refused !== undefined) {
    throw new Error(`The tile's fan was refused: ${refused.error}`)
  }
  const repeated = fan.counts
    .filter(([, count]) => count !== '1')
    .slice(0, REPEATED)
    .map(([person, count]) => ({ person, label: personAt(found, person)[1], count }))
  const shown = new Set([root, ...fan.links.flatMap(([child, parent]) => [child, parent])])
  const colours: [person: number, colour: string][] = [...shown].flatMap(person => {
    const house = personAt(found, person)[3]
    return house === null ? [] : [[person, houseAt(house).colour]]
  })
  if (repeated.length === 0) {
    throw new Error(`No ancestor within ${TILE_RINGS} rings is repeated`)
  }
  let ticks = 0
  return {
    setup: { rings: TILE_RINGS, centre: root, own: fan.own, links: fan.links, counts: fan.counts, colours, repeated },
    bytes: found.bytes,
    async tick(ask) {
      const at = ticks++ % repeated.length
      const ancestor = repeated[at]
      if (ancestor === undefined) {
        throw new RangeError(`No repeated ancestor ${at}`)
      }
      const { paths, run } = await lines(found, root, ancestor.person, (plan, params) => ask.run(found.queries, plan, params))
      return { at, paths, error: run.error ?? null }
    },
  }
}

export const demo: Demo = {
  id: 'pedigree',
  title: 'Pedigree Collapse',
  everyMs: 2500,
  async tile() {
    return tileOf(await found())
  },
  async view(ran) {
    const shown = await found()
    return { route: (request, response, path) => route(shown, request, response, path, standalone(shown, result => ran(chargeOf(result)))) }
  },
}
