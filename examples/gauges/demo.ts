import { chargeOf } from '../demos/demo.ts'
import { PRESETS, ROWS, asked, boards, gauges, tightened } from './server.ts'

import type { Demo } from '../demos/demo.ts'

const boardOf = boards()

export const demo: Demo = {
  id: 'gauges',
  title: 'Gauges',
  everyMs: 2000,
  async tile() {
    const built = await Promise.all(ROWS.map(boardOf))
    let runs = 0
    return {
      setup: {},
      bytes: built.reduce((sum, board) => sum + board.bytes, 0),
      async tick(ask) {
        const preset = PRESETS[runs++ % PRESETS.length]
        if (preset === undefined) {
          throw new Error('No presets')
        }
        const limits = tightened(ask.limits, preset.tighter)
        const run = await asked(boardOf, { query: preset.query, rows: preset.rows, limits }, result => ask.charge(chargeOf(result)))
        return { name: preset.name, ...run }
      },
    }
  },
  async view(ran) {
    return gauges(boardOf, result => ran(chargeOf(result)))
  },
}
