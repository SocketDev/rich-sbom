import { beforeAll, describe, expect, it } from 'vitest'

import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import { commute, cut, documentOf, metro, riders, runnerOf, rushHour, setClosed, startRushHour } from './server.ts'

import type { RushHour } from './server.ts'

let found: RushHour

beforeAll(async () => {
  found = await rushHour(7, 'small', 400)
})

function busiest(): number {
  return found.metro.stations.reduce((best, station, s) => (station.lines.length > (found.metro.stations[best]?.lines.length ?? 0) ? s : best), 0)
}

describe('rush hour', () => {
  it('generates the same metro and riders from one seed', () => {
    const again = metro(7, 'small')
    expect(documentOf(again, riders(7, again, 400), new Set())).toBe(documentOf(found.metro, found.riders, new Set()))
    expect(documentOf(metro(8, 'small'), riders(8, metro(8, 'small'), 400), new Set())).not.toBe(documentOf(found.metro, found.riders, new Set()))
    expect(found.metro.stations.some(station => station.lines.length > 2)).toBe(true)
    expect(found.riders.avoids.some(list => list.length > 0)).toBe(true)
  })

  it('writes a valid document when no rider detours', async () => {
    const shape = metro(7, 'small')
    const one = riders(7, shape, 1)
    const problems = await validateGraph(found.spec, JSON.parse(documentOf(shape, { ...one, avoids: [[]], detours: 0 }, new Set())))
    expect(problems).toEqual([])
  })

  it('routes every rider to work along the track, through their own detours', async () => {
    const answer = await commute(found)
    expect(answer.ok).toBe(true)
    expect(answer.routed).toBe(400)
    expect(answer.queries).toBe(new Set(found.riders.work).size)
    const { stops, twinOf } = found.metro
    for (const { rider, path } of answer.sample) {
      expect(path[0]).toBe(found.riders.home[rider])
      expect(path.at(-1)).toBe(found.riders.work[rider])
      const avoided = found.riders.avoids[rider] ?? []
      for (const stop of path.slice(1)) expect(avoided).not.toContain(stop)
      for (const platform of avoided) {
        const twin = twinOf.get(platform)
        const at = path.indexOf(twin ?? -1)
        if (at > 0) expect(stops[path[at + 1] ?? -1]?.line).toBe(stops[platform]?.line)
      }
    }
  })

  it('strands exactly whom dropped predicts, and reroutes the rest', async () => {
    const station = busiest()
    const name = found.metro.stations[station]?.name ?? ''
    await commute(found)
    const predicted = await cut(found, name)
    expect(predicted.ok).toBe(true)
    expect(predicted.strands).toBeGreaterThan(0)
    expect((await setClosed(found, [station])).closed).toEqual([station])
    const closed = await commute(found)
    expect(closed.stranded).toBe(predicted.strands)
    expect(closed.rerouted).toBeGreaterThan(0)
    for (const { path } of closed.sample) {
      for (const stop of path) expect(found.metro.stops[stop]?.station).not.toBe(station)
    }
    const second = found.metro.stations.findIndex((each, s) => s !== station && each.lines.length > 1)
    const again = await cut(found, found.metro.stations[second]?.name ?? '')
    await setClosed(found, [station, second])
    expect((await commute(found)).stranded).toBe(again.strands)
    expect((await setClosed(found, [])).closed).toEqual([])
    expect((await commute(found)).routed).toBe(400)
  })

  it('refuses honestly past its step budget', async () => {
    const refused = await commute(found, runnerOf(100_000))
    expect(refused.ok).toBe(false)
    expect(refused.refusal?.kind).toBe('steps')
    expect(refused.unanswered).toBeGreaterThan(0)
    expect(refused.refused.length).toBeGreaterThan(0)
    expect(refused.routed + refused.unanswered + refused.stranded).toBe(400)
    expect(() => runnerOf(12_345)).toThrow(RangeError)
  })

  it('serves the page, the metro and the queries', async () => {
    const server = await startRushHour(found)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ riders: 400, network: 'small' })
      expect((await fetch(new URL('api/commute', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/cut?station=S1', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/cut?station=nowhere', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/closed?stations=0,1', server.url), { method: 'POST' })).status).toBe(200)
      expect((await fetch(new URL('api/closed?stations=', server.url), { method: 'POST' })).status).toBe(200)
      expect((await fetch(new URL('api/closed?stations=', server.url), { method: 'POST', headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(403)
      expect((await fetch(new URL('api/scale?network=small&riders=7', server.url), { method: 'POST' })).status).toBe(400)
    } finally {
      await server.close()
    }
  })
})
