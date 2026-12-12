import { chargeOf } from '../demos/demo.ts'
import { bendable, board, built, counted, galton } from './server.ts'

import type { Bend, Bent } from './server.ts'
import type { Demo } from '../demos/demo.ts'

const ROWS = 60
const MOST_BENT = 12

function randomOf(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

export function nextBent(bent: Bent, next: () => number): Bent {
  if (bent.length >= MOST_BENT) {
    return bent.slice(1)
  }
  for (;;) {
    const row = 1 + Math.floor(next() * (ROWS - 1))
    const at = Math.floor(next() * (row + 1))
    const bend: Bend = next() < 0.5 ? -1 : 1
    if (bendable(ROWS, bent, row, at, bend)) {
      return [...bent, [row, at, bend]]
    }
  }
}

export const demo: Demo = {
  id: 'galton',
  title: 'Galton board',
  everyMs: 1500,
  async tile() {
    const next = randomOf(60)
    let bent: Bent = []
    return {
      setup: { rows: ROWS },
      bytes: JSON.stringify(board(ROWS, bent)).length,
      async tick(ask) {
        bent = nextBent(bent, next)
        const board = await built(ROWS, bent)
        const { counts, error } = await counted(ROWS, board, ask.run)
        return { bent, counts, ...(error === undefined ? {} : { error }) }
      },
    }
  },
  async view(ran) {
    return galton(result => ran(chargeOf(result)))
  },
}
