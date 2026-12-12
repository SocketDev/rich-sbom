import { beforeAll, describe, expect, it } from 'vitest'

import { composed, drift, layer, shuffle, shuffled, startStrata, strata, strataSet, weekName } from './server.ts'

import type { Strata } from './server.ts'

const WEEKS = 8
let found: Strata

beforeAll(async () => {
  found = await strata(5, WEEKS, 0.05)
})

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
}

describe('strata', () => {
  it('drifts the same way from one seed', () => {
    expect(drift(5, WEEKS, 0.05)).toEqual(found.world)
    expect(drift(6, WEEKS, 0.05)).not.toEqual(found.world)
  })

  it('composes the weeks into one document smaller than all of them apart', () => {
    const apart = found.snapshots.reduce((sum, { bytes }) => sum + bytes, 0)
    expect(new Set(found.snapshots.map(({ sha256 }) => sha256)).size).toBe(WEEKS)
    expect(found.counts.bytes).toBeLessThan(apart)
    expect(found.counts.bytes).toBeGreaterThan(Math.max(...found.snapshots.map(({ bytes }) => bytes)))
    expect(found.counts.records).toBeLessThan(found.snapshots.reduce((sum, { records }) => sum + records, 0))
  })

  it('writes the same bytes whatever the order', async () => {
    for (const seed of [1, 2, 3]) {
      const again = await composed(found.stores, shuffled(WEEKS, random(seed)))
      expect(again.text).toBe(found.composed.text)
    }
    const reshuffled = await shuffle(found)
    expect(reshuffled.same).toBe(true)
    expect(reshuffled.sha256).toBe(found.composed.sha256)
  })

  it('answers what each week holds, added and dropped', async () => {
    let before: readonly string[] = []
    for (let week = 0; week < WEEKS; week++) {
      const answered = await layer(found, week)
      if (!answered.held.ok || !answered.added.ok || !answered.dropped.ok) {
        throw new Error(`week ${week} was refused`)
      }
      const held = new Set(answered.held.ids)
      expect(held.size).toBeGreaterThan(0)
      if (week > 0) {
        expect(answered.added.ids.toSorted()).toEqual(answered.held.ids.filter(id => !before.includes(id)).toSorted())
        expect(answered.dropped.ids.toSorted()).toEqual(before.filter(id => !held.has(id)).toSorted())
      }
      before = answered.held.ids
    }
    await expect(layer(found, WEEKS)).rejects.toThrow(RangeError)
  })

  it('serves the page, a start, a layer and a shuffle', async () => {
    const set = strataSet(5, 4)
    const server = await startStrata(set)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start?drift=2', server.url))).json()
      expect(start).toMatchObject({ weeks: [{ name: weekName(0) }, {}, {}, {}] })
      expect((await fetch(new URL('api/layer?drift=2&week=3', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/layer?drift=2&week=4', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/start?drift=9', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/shuffle?drift=2', server.url), { method: 'POST' })).status).toBe(200)
    } finally {
      await server.close()
    }
  })
})
