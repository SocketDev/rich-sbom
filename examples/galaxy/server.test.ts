import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import { galaxyFile, writeGalaxy } from './generate.ts'
import { flight, galaxySpec, openGalaxy, reach } from './galaxy.ts'
import { drained, startGalaxy } from './server.ts'
import { fleets, lanes, place, position } from './shape.ts'

import type { FactionRoutes, Galaxy, Limits, Line } from './galaxy.ts'
import type { AddressInfo } from 'node:net'
import type { Fleet } from './shape.ts'

const SYSTEMS = 3000
const LIMITS: Limits = { budget: 10_000_000, memoryLimit: 64 * 2 ** 20, timeLimitMs: 10_000 }

let dir: string
let galaxy: Galaxy

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'galaxy-'))
  galaxy = await openGalaxy(SYSTEMS, dir)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function lines(star: number, direction: 'down' | 'up'): Promise<Line[]> {
  const out: Line[] = []
  for await (const line of reach(galaxy, star, direction, LIMITS)) {
    out.push(line)
  }
  return out
}

async function reached(star: number): Promise<Set<number>> {
  return new Set((await lines(star, 'down')).flatMap(line => (line.type === 'chunk' ? line.nodes : [])))
}

function laneReach(from: number, diverted: ReadonlyMap<number, number>): Set<number> {
  const seen = new Set([from])
  const todo = [from]
  for (let at = todo.pop(); at !== undefined; at = todo.pop()) {
    const { ring, slot } = place(galaxy.shape, at)
    for (const lane of lanes(galaxy.shape, ring, slot)) {
      const next = diverted.get(lane) ?? lane
      if (!seen.has(next)) {
        seen.add(next)
        todo.push(next)
      }
    }
  }
  return seen
}

function divertedBy(on: Galaxy, fleet: Fleet): Map<number, number> {
  const { rules } = fleets(on.shape)
  const diverted = new Map<number, number>()
  for (const index of fleet.rules) {
    const rule = rules[index]
    if (rule !== undefined) {
      diverted.set(rule.from, rule.to)
    }
  }
  return diverted
}

type Routes = { readonly lanes: bigint; readonly systems: bigint }

// Lanes run outward and the rim comes first, so descending positions visit a system after all its feeders.
// `lanes` keeps diverted lanes onto one system apart; `systems` merges them.
function routeCounts(on: Galaxy, port: number, to: number, diverted: ReadonlyMap<number, number>): Routes {
  const lanesTo = new Map<number, bigint>([[port, 1n]])
  const systemsTo = new Map<number, bigint>([[port, 1n]])
  for (let at = port; at > to; at--) {
    const byLane = lanesTo.get(at)
    const bySystem = systemsTo.get(at)
    if (byLane === undefined || bySystem === undefined) {
      continue
    }
    const { ring, slot } = place(on.shape, at)
    const next = lanes(on.shape, ring, slot).map(lane => diverted.get(lane) ?? lane)
    for (const system of next) {
      lanesTo.set(system, (lanesTo.get(system) ?? 0n) + byLane)
    }
    for (const system of new Set(next)) {
      systemsTo.set(system, (systemsTo.get(system) ?? 0n) + bySystem)
    }
  }
  return { lanes: lanesTo.get(to) ?? 0n, systems: systemsTo.get(to) ?? 0n }
}

function destinations(on: Galaxy, port: number, count: number): number[] {
  const { rings } = on.shape
  const from = place(on.shape, port).ring + 2
  return Array.from({ length: count }, (_, k) => {
    const ring = from + Math.floor(((k * 0.618) % 1) * (rings.length - from))
    return position(on.shape, ring, (k * 7919 + port) % (rings[ring] ?? 1))
  })
}

function addressOf(address: string | AddressInfo | null): AddressInfo {
  if (address === null || typeof address === 'string') {
    throw new Error('The server has no port')
  }
  return address
}

async function flown(port: number, to: number): Promise<readonly FactionRoutes[]> {
  const found = await flight(galaxy, port, to, LIMITS)
  if (!found.ok) {
    throw new Error(found.error.message)
  }
  return found.factions
}

describe('the galaxy generator', () => {
  it('writes the same valid galaxy from one seed', async () => {
    const bytes = await readFile(galaxy.file)
    expect(await validateGraph(await galaxySpec(), JSON.parse(bytes.toString()))).toEqual([])
    const again = join(dir, 'again.json')
    await writeGalaxy(again, SYSTEMS, 1)
    expect((await readFile(again)).equals(bytes)).toBe(true)
    await writeGalaxy(galaxyFile(dir, SYSTEMS, 2), SYSTEMS, 2)
    expect((await readFile(galaxyFile(dir, SYSTEMS, 2))).equals(bytes)).toBe(false)
  })
})

describe('reach', () => {
  it('streams every system the lanes lead to, then its stats', async () => {
    const core = position(galaxy.shape, 1, 0)
    const streamed = await lines(core, 'down')
    const end = streamed.at(-1)
    expect(end?.type === 'end' && end.ok).toBe(true)
    const lanesLead = laneReach(core, new Map())
    lanesLead.delete(core)
    expect(await reached(core)).toEqual(lanesLead)
  })
})

describe('flights', () => {
  const port = () => galaxy.fleets[0]?.port ?? -1

  it('draws routes from the port to a reachable star, with their count', async () => {
    const reaches = galaxy.fleets.filter(fleet => fleet.port === port()).map(fleet => laneReach(port(), divertedBy(galaxy, fleet)))
    const open = [...laneReach(port(), new Map())].filter(star => star !== port() && reaches.every(reached => reached.has(star)))
    const to = open[open.length >> 1] ?? -1
    for (const { count, routes, none } of await flown(port(), to)) {
      expect(none).toBeUndefined()
      expect(BigInt(count)).toBeGreaterThan(0n)
      expect(routes.length).toBeGreaterThan(0)
      for (const route of routes) {
        expect(route[0]).toBe(port())
        expect(route.at(-1)).toBe(to)
      }
    }
  })

  it('says no lane leads to a star inward of the port', async () => {
    const inward = position(galaxy.shape, 0, 0)
    expect(laneReach(port(), new Map()).has(inward)).toBe(false)
    for (const faction of await flown(port(), inward)) {
      expect(faction).toMatchObject({ count: '0', routes: [], none: 'unreachable' })
    }
  })

  it("says a faction's own blockade stops it where other routes stay open", async () => {
    const { rules } = fleets(galaxy.shape)
    const based = galaxy.fleets.filter(fleet => fleet.port === port())
    const reaches = based.map(fleet => laneReach(port(), divertedBy(galaxy, fleet)))
    const others = reaches.slice(1)
    const rule = based[0]?.rules.map(at => rules[at]).find(found => found !== undefined && others.some(reached => reached.has(found.from)))
    if (rule === undefined) {
      throw new Error("The test galaxy has no blockade of its first port's first fleet that another fleet there flies through")
    }
    const factions = await flown(port(), rule.from)
    expect(factions[0]).toMatchObject({ count: '0', routes: [], none: 'blocked' })
    expect(factions.some(faction => faction.count !== '0')).toBe(true)
    reaches.forEach((reached, at) => {
      expect(factions[at]?.count !== '0').toBe(reached.has(rule.from))
    })
  })

  it('refuses with the budget it hit', async () => {
    const found = await flight(galaxy, port(), position(galaxy.shape, galaxy.shape.rings.length - 1, 0), { ...LIMITS, budget: 10 })
    expect(found).toMatchObject({ ok: false, error: { kind: 'steps' } })
  })
})

describe('route counts', () => {
  async function compare(on: Galaxy, perPort: number): Promise<Routes[]> {
    const seen: Routes[] = []
    for (const port of new Set(on.fleets.map(fleet => fleet.port))) {
      const based = on.fleets.filter(fleet => fleet.port === port)
      for (const to of destinations(on, port, perPort)) {
        const found = await flight(on, port, to, LIMITS)
        if (!found.ok) {
          throw new Error(found.error.message)
        }
        based.forEach((fleet, at) => {
          const routes = routeCounts(on, port, to, divertedBy(on, fleet))
          expect(BigInt(found.factions[at]?.count ?? -1)).toBe(routes.lanes)
          seen.push(routes)
        })
      }
    }
    return seen
  }

  it('equal the lane sequences a walk over the lanes counts, blockades applied', async () => {
    const seen = await compare(galaxy, 40)
    expect(seen.filter(({ lanes }) => lanes > 0n).length).toBeGreaterThan(100)
    expect(seen.some(({ lanes, systems }) => lanes > systems)).toBe(true)
  })

  it('agree on a larger galaxy', async () => {
    const seen = await compare(await openGalaxy(50_000, dir), 6)
    expect(seen.some(({ lanes }) => lanes > 2n ** 32n)).toBe(true)
  })
})

describe('the page server', () => {
  it('serves the page, the stars, reach and flights', async () => {
    const server = await startGalaxy(galaxy, 0, dir)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ systems: galaxy.shape.systems })
      const stars = await (await fetch(new URL(`api/stars?size=${galaxy.target}`, server.url))).arrayBuffer()
      expect(stars.byteLength).toBe(galaxy.shape.systems * 8)
      expect((await fetch(new URL('api/stars?size=50000', server.url))).status).toBe(409)
      expect((await fetch(new URL('api/reach?size=50000&star=1&direction=down', server.url))).status).toBe(409)
      expect((await fetch(new URL('api/flight?size=50000&port=1&to=2', server.url))).status).toBe(409)
      const streamed = await (await fetch(new URL(`api/reach?size=${galaxy.target}&star=${position(galaxy.shape, 1, 0)}&direction=down`, server.url))).text()
      expect(JSON.parse(streamed.trim().split('\n').at(-1) ?? '')).toMatchObject({ type: 'end', ok: true })
      const to = position(galaxy.shape, 0, 0)
      const flew: unknown = await (await fetch(new URL(`api/flight?size=${galaxy.target}&port=${galaxy.fleets[0]?.port}&to=${to}`, server.url))).json()
      expect(flew).toMatchObject({ ok: true })
      expect((await fetch(new URL(`api/reach?size=${galaxy.target}&star=${galaxy.shape.systems}&direction=down`, server.url))).status).toBe(400)
      expect((await fetch(new URL('api/open?size=7', server.url), { method: 'POST' })).status).toBe(400)
      expect((await fetch(new URL(`api/reach?size=${galaxy.target}&star=1&direction=down&budget=99999999999999999999`, server.url))).status).toBe(400)
    } finally {
      await server.close()
    }
  })

  it('stops waiting to write once the client has hung up', async () => {
    const waited = new Promise<boolean>((resolve, reject) => {
      const server = createServer((request, response) => {
        response.writeHead(200)
        response.once('close', () => {
          response.write('after the hang-up')
          drained(response).then(resolve, reject).finally(() => server.close())
        })
        request.socket.end()
        request.destroy()
      })
      server.listen(0, '127.0.0.1', () => {
        const { port } = addressOf(server.address())
        get({ host: '127.0.0.1', port, path: '/' }, response => response.destroy()).on('error', () => undefined)
      })
    })
    expect(await waited).toBe(false)
  })

  it('answers after clients hang up mid-stream', async () => {
    const server = await startGalaxy(galaxy, 0, dir)
    try {
      for (let k = 0; k < 6; k++) {
        const hangUp = new AbortController()
        const response = await fetch(new URL(`api/reach?size=${galaxy.target}&star=${position(galaxy.shape, 1, k)}&direction=down`, server.url), { signal: hangUp.signal })
        if (k % 2 && response.body) {
          await response.body.getReader().read()
        }
        hangUp.abort()
      }
      const flew: unknown = await (await fetch(new URL(`api/flight?size=${galaxy.target}&port=${galaxy.fleets[0]?.port}&to=${position(galaxy.shape, 0, 0)}`, server.url))).json()
      expect(flew).toMatchObject({ ok: true })
    } finally {
      await server.close()
    }
  })

  it('refuses other hosts', async () => {
    const server = await startGalaxy(galaxy, 0, dir)
    try {
      const { port } = new URL(server.url)
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get({ host: '127.0.0.1', port, path: '/api/start', headers: { host: `rebound.example:${port}` } }, response => {
          response.resume()
          resolve(response.statusCode)
        }).on('error', reject)
      })
      expect(status).toBe(403)
      const sameSite = await fetch(new URL('api/open?size=50000', server.url), { method: 'POST', headers: { 'sec-fetch-site': 'same-site' } })
      expect(sameSite.status).toBe(403)
    } finally {
      await server.close()
    }
  })
})
