import { describe, expect, it } from 'vitest'

import { bendable, bentOf, board, built, cellAt, counted, pegOf, startGalton } from './server.ts'

import type { Runner } from './server.ts'

type Paths = { readonly paths: readonly (readonly (readonly number[])[])[] }

function isPaths(value: unknown): value is Paths {
  return (
    typeof value === 'object' &&
    value !== null &&
    'paths' in value &&
    Array.isArray(value.paths) &&
    value.paths.every((path: unknown) => Array.isArray(path) && path.every((peg: unknown) => Array.isArray(peg) && peg.every(item => typeof item === 'number')))
  )
}

const run: Runner = (engine, plan, params) => engine.run(plan, params === undefined ? {} : { params })

function binomial(n: number, k: number): bigint {
  let value = 1n
  for (let at = 1; at <= k; at++) {
    value = (value * BigInt(n - at + 1)) / BigInt(at)
  }
  return value
}

describe('the Galton board', () => {
  it('numbers cells bins first, so every peg names earlier cells', () => {
    for (const rows of [12, 30]) {
      const seen = new Set<string>()
      for (let row = rows; row >= 0; row--) {
        for (let at = 0; at <= row; at++) {
          const cell = cellAt(rows, row, at)
          expect(pegOf(rows, cell)).toEqual([row, at])
          seen.add(String(cell))
        }
      }
      expect(seen.size).toBe(((rows + 1) * (rows + 2)) / 2)
    }
  })

  it('counts the binomial coefficients into the bins of a straight board', async () => {
    const { counts } = await counted(30, await built(30, []), run)
    expect(counts).toEqual(Array.from({ length: 31 }, (_, k) => String(binomial(30, k))))
  })

  it('moves paths but keeps their total when pegs bend', async () => {
    const bent = bentOf('5.2R,9.4L,20.0R')
    const { counts } = await counted(60, await built(60, bent), run)
    const total = counts.reduce((sum, count) => sum + BigInt(count), 0n)
    expect(total).toBe(2n ** 60n)
    expect(counts[30]).not.toBe(String(binomial(60, 30)))
  })

  it('refuses a bend the lightning spec forbids', async () => {
    await expect(built(12, [[3, 1, 1], [3, 2, 1]])).rejects.toThrow(/L10/)
    expect(bendable(12, [], 0, 0, 1)).toBe(false)
    expect(bendable(12, [], 3, 3, 1)).toBe(false)
    expect(bendable(12, [[3, 1, 1]], 3, 2, -1)).toBe(false)
    expect(bendable(12, [[3, 1, 1]], 3, 0, 1)).toBe(false)
    expect(bendable(12, [[3, 1, 1]], 3, 3, -1)).toBe(true)
    expect(() => board(13, [])).toThrow(RangeError)
    expect(() => board(12, [[3, 3, 1]])).toThrow(RangeError)
    expect(() => bentOf('3.1X')).toThrow(RangeError)
  })

  it('serves the page, counts and paths', async () => {
    const server = await startGalton()
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('board.js', server.url))).status).toBe(200)
      const counted: unknown = await (await fetch(new URL('api/count?rows=12&bent=3.1R', server.url))).json()
      expect(counted).toMatchObject({ counts: expect.any(Array) })
      const paths: unknown = await (await fetch(new URL('api/paths?rows=12&bent=3.1R&bin=6', server.url))).json()
      if (!isPaths(paths)) {
        throw new Error('api/paths answered no paths')
      }
      expect(paths.paths).toHaveLength(3)
      for (const path of paths.paths) {
        expect(path[0]).toEqual([0, 0])
        expect(path.at(-1)).toEqual([12, 6])
      }
      expect((await fetch(new URL('api/count?rows=13', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/paths?rows=12&bin=13', server.url))).status).toBe(400)
    } finally {
      await server.close()
    }
  })
})
