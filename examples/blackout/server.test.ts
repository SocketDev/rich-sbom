import { beforeAll, describe, expect, it } from 'vitest'

import { blackout, city, documentOf, home, layout, startBlackout, toggleTie, trip, wires } from './server.ts'

import type { Blackout } from './server.ts'

const SIZE = 36

let found: Blackout

function unreachedAvoiding(avoided: number): number[] {
  const seen = new Set<number>([avoided])
  const queue = found.city.plants.flatMap(plant => plant.out).filter(p => p !== avoided)
  for (const p of queue) seen.add(p)
  for (let at = 0; at < queue.length; at++) {
    for (const to of found.city.feeds[queue[at] ?? -1] ?? []) {
      if (!seen.has(to)) {
        seen.add(to)
        queue.push(to)
      }
    }
  }
  return [...found.city.names.keys()].filter(p => !seen.has(p))
}

beforeAll(async () => {
  found = await blackout(7, SIZE)
})

describe('blackout', () => {
  it('generates the same city from one seed', () => {
    const again = city(7, SIZE)
    expect(documentOf(again, new Set())).toBe(documentOf(found.city, new Set()))
    expect(documentOf(city(8, SIZE), new Set())).not.toBe(documentOf(found.city, new Set()))
    expect(found.city.homes).toBeGreaterThan(1000)
    expect(found.city.ties.length).toBeGreaterThan(0)
    for (const [p, list] of found.city.feeds.entries()) {
      for (const to of list) expect(to).toBeLessThan(p)
    }
  })

  it('darkens exactly what only a tripped substation feeds', async () => {
    let dark = 0
    for (const station of found.city.stations) {
      const name = station.name
      const tripped = await trip(found, [name])
      expect(tripped.ok).toBe(true)
      expect(tripped.dark).toEqual(unreachedAvoiding(station.point))
      dark += tripped.dark.length
    }
    expect(dark).toBeGreaterThan(0)
  })

  it('takes stations dark with a transmission station, and more when two trip', async () => {
    const one = await trip(found, ['T1'])
    const two = await trip(found, ['T1', 'T2'])
    expect(one.ok && two.ok).toBe(true)
    expect(two.dark.length).toBeGreaterThanOrEqual(one.dark.length)
    expect(new Set(two.dark)).toEqual(new Set([...two.dark, ...one.dark]))
  })

  it('gives a refused home no feeds', async () => {
    const answer = await home(found, 0, 10_000)
    expect(answer.ok).toBe(false)
    expect(answer.feeds).toEqual([])
  })

  it('counts every route to a home and lists one per plant', async () => {
    const answer = await home(found, 0)
    expect(answer.ok).toBe(true)
    expect(BigInt(answer.routes)).toBeGreaterThan(0n)
    for (const feed of answer.feeds) {
      expect(feed.path.at(-1)).toBe(0)
      expect(BigInt(feed.routes)).toBeGreaterThan(0n)
      const plant = found.city.plants[feed.plant]
      expect(plant?.out).toContain(feed.path[0])
      for (let at = 1; at < feed.path.length; at++) {
        expect(found.city.feeds[feed.path[at - 1] ?? -1]).toContain(feed.path[at])
      }
    }
  })

  it('relights a district through a closed tie', async () => {
    const [tie] = found.city.ties
    if (tie === undefined) throw new Error('No tie')
    const before = await trip(found, [tie.backs])
    expect(before.dark).toContain(tie.to)
    const rebuilt = await toggleTie(found, 0)
    expect(rebuilt.closed).toEqual([0])
    const after = await trip(found, [tie.backs])
    expect(after.dark).not.toContain(tie.to)
    expect(after.dark.length).toBeLessThan(before.dark.length)
    expect((await toggleTie(found, 0)).closed).toEqual([])
  })

  it('refuses honestly past its step budget', async () => {
    const refused = await trip(found, ['D1'], 10_000)
    expect(refused.ok).toBe(false)
    expect(refused.refusal?.kind).toBe('steps')
    expect(refused.dark).toEqual([])
    await expect(trip(found, ['D1'], 12_345)).rejects.toThrow(RangeError)
  })

  it('serves the page, the map and the queries', async () => {
    const server = await startBlackout(found)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ homes: found.city.homes, points: found.city.names.length })
      expect((await (await fetch(new URL('api/layout', server.url))).arrayBuffer()).byteLength).toBe(layout(found).byteLength)
      expect((await (await fetch(new URL('api/wires', server.url))).arrayBuffer()).byteLength).toBe(wires(found).byteLength)
      expect((await fetch(new URL('api/trip?stations=D2,T1', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/trip?stations=Z9', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/home?home=-1', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/tie?tie=0', server.url), { method: 'POST' })).status).toBe(200)
      expect((await fetch(new URL('api/tie?tie=0', server.url), { method: 'POST' })).status).toBe(200)
    } finally {
      await server.close()
    }
  })
})
