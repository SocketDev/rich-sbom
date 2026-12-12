import { request } from 'node:http'

import { beforeAll, describe, expect, it } from 'vitest'

import { SEA_OUTLET, terrain } from './terrain.ts'
import { dammed, documentOf, flow, hover, island, lake, landlocked, place, rainedOn, skyOf, startRain, streams } from './server.ts'

import type { Terrain } from './terrain.ts'
import type { World } from './server.ts'

let small: World

beforeAll(async () => {
  small = await island('small', 7)
})

// Independent of the engine: per land rank, the rained cells whose water passes it, highest first.
function arriving(land: Terrain, rain: Uint8Array, blocked: Uint8Array): { counts: number[]; sea: number } {
  const { cells, rank, outlet } = land
  const counts = Array.from(cells, cell => rain[cell] ?? 0)
  let sea = 0
  cells.forEach((cell, at) => {
    if (blocked[cell]) {
      return
    }
    const to = outlet[at] ?? SEA_OUTLET
    if (to === SEA_OUTLET) {
      sea += counts[at] ?? 0
    } else {
      const into = rank[to] ?? 0
      counts[into] = (counts[into] ?? 0) + (counts[at] ?? 0)
    }
  })
  return { counts, sea }
}

function above(land: Terrain, cell: number): number[] {
  const { cells, rank, outlet } = land
  const found = new Set([cell])
  for (let at = (rank[cell] ?? 0) - 1; at >= 0; at--) {
    if (found.has(outlet[at] ?? SEA_OUTLET)) {
      found.add(cells[at] ?? 0)
    }
  }
  return sorted(found)
}

function below(land: Terrain, cell: number): number[] {
  const { rank, outlet } = land
  const route: number[] = []
  for (let at = outlet[rank[cell] ?? 0] ?? SEA_OUTLET; at !== SEA_OUTLET; at = outlet[rank[at] ?? 0] ?? SEA_OUTLET) {
    route.push(at)
  }
  return route
}

function sorted(cells: Iterable<number>): number[] {
  return [...cells].sort((a, b) => a - b)
}

async function counted(found: World): Promise<{ counts: Map<number, number>; sea: number }> {
  const counts = new Map<number, number>()
  for await (const part of flow(found)) {
    if ('end' in part) {
      expect(part.end.ok).toBe(true)
      return { counts, sea: part.end.sea }
    }
    part.cells.forEach((cell, k) => counts.set(cell, part.counts[k] ?? 0))
  }
  throw new Error('The flow ended without an end')
}

function expectCounts(found: World, answered: Map<number, number>): void {
  const { counts } = arriving(found.terrain, found.rain, found.blocked)
  const want = new Map<number, number>()
  found.terrain.cells.forEach((cell, at) => {
    if (counts[at]) {
      want.set(cell, counts[at] ?? 0)
    }
  })
  expect(answered).toEqual(want)
}

describe('rain', () => {
  it('generates the same valid terrain from one seed, each cell draining to one lower cell', () => {
    const land = terrain(48, 30, 7)
    const none = new Uint8Array(48 * 30)
    expect(documentOf(land, none, none)).toEqual(documentOf(terrain(48, 30, 7), none, none))
    expect(documentOf(terrain(48, 30, 8), none, none)).not.toEqual(documentOf(land, none, none))
    const { cells, outlet, heights } = small.terrain
    cells.forEach((cell, at) => {
      const to = outlet[at] ?? SEA_OUTLET
      if (to !== SEA_OUTLET) {
        expect(heights[to] ?? 0).toBeLessThan(heights[cell] ?? 0)
      }
    })
  })

  it('counts, per cell, the rained cells whose water passes it, as an independent count does', async () => {
    const answered = await counted(small)
    expectCounts(small, answered.counts)
    expect(answered.sea).toBe(arriving(small.terrain, small.rain, small.blocked).sea)
    expect(answered.sea).toBeGreaterThan(0)
  })

  it('with rain everywhere, counts every cell upstream of a cell and the cell itself', async () => {
    const everywhere = await skyOf(small, 'everywhere')
    const answered = await counted(everywhere)
    expectCounts(everywhere, answered.counts)
    expect(answered.sea).toBe(everywhere.terrain.cells.length)
    const ranked = [...answered.counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])
    for (const [cell] of [...ranked.slice(0, 4), ranked[300] ?? [0], ranked[3000] ?? [0], ranked.at(-1) ?? [0]]) {
      const shown = await hover(everywhere, cell)
      const upstream = above(everywhere.terrain, cell)
      expect(sorted(shown.catchment.value ?? [])).toEqual(upstream)
      expect(shown.arriving.value).toBe(upstream.length)
      expect(answered.counts.get(cell)).toBe(upstream.length)
      expect(shown.route.value).toEqual(below(everywhere.terrain, cell))
    }
  })

  it('lists the downhill steps the rain takes to the sea', async () => {
    const answered = await streams(small)
    expect(answered.ran.error).toBeUndefined()
    const steps = new Set<string>()
    const values = answered.value ?? []
    for (let at = 0; at < values.length; at += 2) {
      steps.add(`${values[at]}>${values[at + 1]}`)
    }
    const want = new Set<string>()
    const { cells, rank, outlet } = small.terrain
    for (const cell of cells) {
      if (!small.rain[cell]) {
        continue
      }
      for (let at = cell; at !== SEA_OUTLET; at = outlet[rank[at] ?? 0] ?? SEA_OUTLET) {
        want.add(`${at}>${outlet[rank[at] ?? 0] ?? SEA_OUTLET}`)
      }
    }
    expect(steps).toEqual(want)
  })

  it('swells the rivers below new rain', async () => {
    const outside = Array.from(small.terrain.cells.filter(cell => !small.rain[cell]).slice(0, 600))
    const wetter = await rainedOn(small, outside)
    const before = await counted(small)
    const after = await counted(wetter)
    expectCounts(wetter, after.counts)
    expect(after.sea).toBe(before.sea + outside.length)
  })

  it('cuts off exactly the cells whose way to the sea passes a dam, then rebuilds without them', async () => {
    const { counts } = arriving(small.terrain, small.rain, small.blocked)
    const most = counts.reduce((top, count) => Math.max(top, count), 0)
    const mouth = small.terrain.cells[counts.indexOf(most)] ?? 0
    const { width } = small.terrain
    const middle = below(small.terrain, above(small.terrain, mouth).sort((a, b) => (small.terrain.heights[b] ?? 0) - (small.terrain.heights[a] ?? 0))[0] ?? mouth)[4] ?? mouth
    const wall = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => middle + dy * width + dx)).filter(cell => (small.terrain.rank[cell] ?? -1) >= 0)
    const walled = new Set(wall)
    const cut = small.terrain.cells.filter(cell => !walled.has(cell) && [cell, ...below(small.terrain, cell)].some(at => walled.has(at)))
    expect(cut.length).toBeGreaterThan(0)
    const behind = await lake(small, wall)
    expect(behind.ran.error).toBeUndefined()
    expect(sorted(behind.value ?? [])).toEqual(sorted(cut))
    const after = await dammed(small, wall)
    expect(sorted((await landlocked(after)).value ?? [])).toEqual(sorted([...cut, ...wall]))
    expectCounts(after, (await counted(after)).counts)
  })

  it('serves the page, the terrain, the rivers, hovers, rain and dams', async () => {
    const where = await place(7, 'small', ['small'])
    const server = await startRain(where)
    const post = (path: string, value?: unknown) =>
      fetch(new URL(path, server.url), { method: 'POST', ...(value === undefined ? {} : { body: JSON.stringify(value) }) })
    try {
      expect((await fetch(server.url)).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ size: 'small', width: 192, height: 120, land: small.terrain.cells.length })
      const heights = await (await fetch(new URL('api/heights', server.url))).arrayBuffer()
      expect(heights.byteLength).toBe(192 * 120 * 4)
      const lines = (await (await fetch(new URL('api/flow', server.url))).text()).trim().split('\n')
      expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({ end: { ok: true } })
      expect((await fetch(new URL('api/streams', server.url))).status).toBe(200)
      const wet: unknown = await (await fetch(new URL('api/rain', server.url))).json()
      expect(wet).toMatchObject({ value: Array.from(where.current.terrain.cells.filter(cell => where.current.rain[cell])) })
      const land = small.terrain.cells[100] ?? 0
      expect((await fetch(new URL(`api/hover?cell=${land}`, server.url))).status).toBe(200)
      expect((await fetch(new URL('api/hover?cell=0', server.url))).status).toBe(400)
      expect((await post('api/size?size=vast')).status).toBe(400)
      const odd = await new Promise<number | undefined>((resolve, reject) => {
        request(server.url, { path: '//' }, answer => {
          answer.resume()
          resolve(answer.statusCode)
        })
          .on('error', reject)
          .end()
      })
      expect(odd).toBe(400)
      expect((await post('api/rain', { cells: [land] })).status).toBe(200)
      expect(where.current.rain[land]).toBe(1)
      expect((await post('api/sky?sky=clear')).status).toBe(200)
      expect(where.current.rain.some(Boolean)).toBe(false)
      expect((await post('api/sky?sky=rainbow')).status).toBe(400)
      expect((await post('api/dam', { cells: [land] })).status).toBe(200)
      expect(where.current.blocked[land]).toBe(1)
      expect((await post('api/dam', { cells: [0] })).status).toBe(400)
      expect((await post('api/clear')).status).toBe(200)
      expect(where.current.blocked.some(Boolean)).toBe(false)
    } finally {
      await server.close()
    }
  })
})
