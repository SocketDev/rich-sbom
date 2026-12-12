import { once } from '../demos/demo.ts'
import { explorer, syntheticDocument } from './server.ts'

import type { Charge, Demo } from '../demos/demo.ts'

const SEED = 1
const SCALE = 3
const STRIDE = 7919

let viewRan: (charge: Charge) => void = () => undefined

// The explorer meters its own runs from its build on; only the full view's reach `ran`, tiles pass their own.
const opened = once(async () => {
  const document = new TextEncoder().encode(await syntheticDocument(SEED, SCALE))
  const source = `synthetic monorepo (seed ${SEED}, scale ${SCALE})`
  return { found: await explorer({ document, source, ran: charge => viewRan(charge) }), bytes: document.length }
})

export const demo: Demo = {
  id: 'interactive',
  title: 'Interactive explorer',
  everyMs: 1000,
  async tile() {
    const { found, bytes } = await opened()
    let hovers = 0
    return {
      setup: { band: found.band, rank: found.rank },
      bytes,
      async tick(ask) {
        const pkg = (hovers++ * STRIDE) % found.packages
        const hovered = await found.hover(pkg, () => true, { limits: ask.limits, ran: ask.charge })
        if (hovered === undefined) {
          return undefined
        }
        const { timings, server, ...answers } = hovered
        return answers
      },
    }
  },
  async view(ran) {
    const { found } = await opened()
    viewRan = ran
    return { route: found.route }
  },
}
