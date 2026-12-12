import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GraphQueryEngine } from '@socketsecurity/micrograph/graph-query'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'
import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GraphChain, GraphQueryNode, GraphQueryParams, GraphQueryPlan, GraphQueryResult, GraphQueryStats } from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'

const HERE = new URL('./', import.meta.url)

const SPEC: GraphSpec = compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', HERE), 'utf8')))

const KEYS = ['red', 'blue', 'gold'] as const
export type Key = (typeof KEYS)[number]

const DOOR = 0.18
const ASIDE = 0.45

export type Room = { readonly level: number; readonly column: number; readonly door?: Key }
export type Hero = { readonly name: string; readonly keys: readonly Key[] }
export type Size = { readonly levels: number; readonly width: number }

export const HEROES: readonly Hero[] = [
  { name: 'Wren', keys: [] },
  { name: 'Ash', keys: ['red'] },
  { name: 'Moss', keys: ['red', 'blue'] },
  { name: 'Quill', keys: ['red', 'blue', 'gold'] },
]

type Spot = { n: string; p?: number; l?: number[] }

export type Dungeon = {
  readonly size: Size
  readonly rooms: readonly Room[]
  readonly corridors: readonly (readonly [from: number, to: number])[]
  readonly entrance: number
  readonly treasure: number
  readonly text: string
  readonly roomOf: ReadonlyMap<number, number>
}

function randomOf(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

export function dungeon(seed: number, size: Size): Dungeon {
  const { levels, width } = size
  const next = randomOf(seed)
  const roomAt = (level: number, column: number): number => level * width + column
  const entrance = roomAt(0, width >> 1)
  const treasure = roomAt(levels - 1, width >> 1)
  const rooms: Room[] = []
  for (let level = 0; level < levels; level++) {
    for (let column = 0; column < width; column++) {
      const room = roomAt(level, column)
      const door = room !== entrance && room !== treasure && next() < DOOR ? KEYS[Math.floor(next() * KEYS.length)] : undefined
      rooms.push(door === undefined ? { level, column } : { level, column, door })
    }
  }
  const corridors: [number, number][] = []
  for (let level = 0; level + 1 < levels; level++) {
    for (let column = 0; column < width; column++) {
      const aside = [column - 1, column + 1].filter(to => to >= 0 && to < width && next() < ASIDE)
      for (const to of [column, ...aside]) {
        corridors.push([roomAt(level, column), roomAt(level + 1, to)])
      }
    }
  }

  // Spots are listed deepest level first, so every `leads` names an earlier spot; a door's locked spot is in no room and leads nowhere.
  const spots: Spot[] = []
  const entry = new Map<number, number>()
  const onward = new Map<number, number>()
  for (let level = levels - 1; level >= 0; level--) {
    for (let column = 0; column < width; column++) {
      const room = roomAt(level, column)
      const leads = corridors.filter(([from]) => from === room).map(([, to]) => entry.get(to) ?? -1)
      const name = `${level}.${column}`
      const open: Spot = leads.length ? { n: name, p: room, l: leads.sort((a, b) => a - b) } : { n: name, p: room }
      onward.set(room, spots.push(open) - 1)
      if (rooms[room]?.door === undefined) {
        entry.set(room, spots.length - 1)
      } else {
        entry.set(room, spots.push({ n: `${name} locked` }) - 1)
      }
    }
  }
  const replacements: { f: number; t: number }[] = []
  const doorsOf = new Map<Key, number[]>(KEYS.map(key => [key, []]))
  rooms.forEach((room, at) => {
    if (room.door !== undefined) {
      doorsOf.get(room.door)?.push(replacements.push({ f: entry.get(at) ?? -1, t: onward.get(at) ?? -1 }) - 1)
    }
  })
  const heroes = HEROES.map(hero => {
    const own = hero.keys.flatMap(key => doorsOf.get(key) ?? []).sort((a, b) => a - b)
    return { n: hero.name, s: entry.get(entrance) ?? -1, ...(own.length ? { r: own } : {}) }
  })
  const doc = {
    spec: 'dungeon',
    version: 1,
    p: rooms.map(room => ({ n: `${room.level}.${room.column}` })),
    a: spots,
    ...(replacements.length ? { r: replacements } : {}),
    h: heroes,
    d: [{ n: 'Dungeon', p: [...rooms.keys()], a: [...spots.keys()], h: [...heroes.keys()], t: entry.get(treasure) ?? -1 }],
  }
  const roomOf = new Map(spots.flatMap((spot, at): [number, number][] => (spot.p === undefined ? [] : [[rooms.length + at, spot.p]])))
  return { size, rooms, corridors, entrance, treasure, text: JSON.stringify(doc), roomOf }
}

const HERO: GraphQueryNode = { op: 'nodes', kind: 'hero', field: 'name', match: { arg: 'param', name: 'hero' }, exact: true }
const TREASURE: GraphQueryNode = { op: 'follow', input: { op: 'nodes', kind: 'dungeon' }, slot: 'treasure' }
const TO_TREASURE: GraphQueryNode = { op: 'paths', walk: 'explore', sources: HERO, targets: TREASURE }

const QUERIES = {
  routes: { op: 'count', input: TO_TREASURE },
  route: { op: 'shortest', k: 1, input: TO_TREASURE },
  reached: { op: 'graph', input: { op: 'paths', walk: 'explore', sources: HERO, targets: { op: 'nodes', kind: 'spot' } } },
  dropped: {
    op: 'dropped',
    packages: { op: 'nodes', kind: 'place', field: 'name', match: { arg: 'param', name: 'place' }, exact: true },
    sources: HERO,
    bySource: false,
  },
} satisfies Record<string, GraphQueryNode>

export type Runner = (plan: GraphQueryPlan, params: GraphQueryParams) => Promise<GraphQueryResult>

type Plans = { readonly [name in keyof typeof QUERIES]: GraphQueryPlan }

export type Opened = { readonly dungeon: Dungeon; readonly engine: GraphQueryEngine; readonly plans: Plans; readonly bytes: number }

export async function opened(found: Dungeon): Promise<Opened> {
  const problems = await validateGraph(SPEC, JSON.parse(found.text))
  if (problems.length) {
    throw new Error(`The dungeon breaks ${problems.map(problem => `${problem.rule} (${problem.detail})`).join(', ')}`)
  }
  const bytes = new TextEncoder().encode(found.text)
  const engine = new GraphQueryEngine(SPEC, bytes)
  const plans: Plans = {
    routes: engine.compile(QUERIES.routes),
    route: engine.compile(QUERIES.route),
    reached: engine.compile(QUERIES.reached),
    dropped: engine.compile(QUERIES.dropped),
  }
  return { dungeon: found, engine, plans, bytes: bytes.length }
}

function chained(chains: readonly GraphChain[], id: number): number[] {
  const nodes: number[] = []
  let chain = chains[id]
  while (chain !== undefined) {
    nodes.push(chain[1])
    chain = chain.length === 3 ? chains[chain[2]] : undefined
  }
  return nodes
}

export type Explored = {
  readonly hero: string
  readonly routes: string
  readonly route: readonly number[]
  readonly reached: readonly number[]
  readonly place?: number
  readonly dropped: readonly number[]
  readonly stats: readonly GraphQueryStats[]
  readonly refused: readonly string[]
}

export async function explore({ dungeon: found, plans }: Opened, hero: string, place: number | undefined, run: Runner): Promise<Explored> {
  if (!HEROES.some(each => each.name === hero)) {
    throw new RangeError(`No hero ${hero}`)
  }
  if (place !== undefined && found.rooms[place] === undefined) {
    throw new RangeError(`No room ${place}`)
  }
  const roomsAlong = (nodes: readonly number[]) => nodes.flatMap(node => found.roomOf.get(node) ?? [])
  const stats: GraphQueryStats[] = []
  const refused: string[] = []
  const asked = async (plan: GraphQueryPlan, params: GraphQueryParams) => {
    const result = await run(plan, params)
    stats.push(result.stats)
    if (!result.ok) {
      refused.push(result.error.kind)
    }
    return result.ok ? result.value : undefined
  }
  const routes = await asked(plans.routes, { hero })
  const route = await asked(plans.route, { hero })
  const reached = await asked(plans.reached, { hero })
  const room = place === undefined ? undefined : found.rooms[place]
  const dropped = room === undefined ? undefined : await asked(plans.dropped, { hero, place: `${room.level}.${room.column}` })
  return {
    hero,
    routes: routes?.sort === 'count' ? String(routes.counts[0]?.count ?? 0) : '?',
    route: route?.sort === 'shortest' ? roomsAlong(route.listings.flatMap(({ chains, paths }) => paths.map(id => chained(chains, id)))[0] ?? []) : [],
    reached: reached?.sort === 'graph' ? [...new Set(roomsAlong(reached.graphs.flatMap(graph => ('nodes' in graph ? graph.nodes : []))))].sort((a, b) => a - b) : [],
    ...(place === undefined ? {} : { place }),
    dropped: dropped?.sort === 'dropped' ? dropped.listings.flatMap(listing => listing.packages) : [],
    stats,
    refused,
  }
}

function integer(text: string | null, name: string): number {
  if (text === null || !/^\d+$/.test(text)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return Number(text)
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/map.js': ['map.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

export function setupOf({ dungeon: found, bytes }: Opened) {
  const { size, rooms, corridors, treasure } = found
  return { size, rooms, corridors, treasure, heroes: HEROES, bytes }
}

export type Explorer = { route(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> }

export function explorer(found: Opened, ran: (result: GraphQueryResult) => void = () => undefined): Explorer {
  const run: Runner = async (plan, params) => {
    const result = await found.engine.run(plan, { params })
    ran(result)
    return result
  }
  return {
    async route(request, response, path) {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (request.method === 'GET' && path === '/api/start') {
        json(response, setupOf(found))
        return
      }
      if (request.method === 'GET' && path === '/api/explore') {
        const place = url.searchParams.get('place')
        json(response, await explore(found, url.searchParams.get('hero') ?? '', place === null ? undefined : integer(place, 'place'), run))
        return
      }
      const file = request.method === 'GET' ? STATIC[path] : undefined
      if (file === undefined) {
        response.writeHead(404).end()
        return
      }
      const [name, type] = file
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      response.end(await readFile(new URL(name, HERE)))
    },
  }
}

const VIEW_SIZE: Size = { levels: 18, width: 12 }

export const openView = (): Promise<Opened> => opened(dungeon(2, VIEW_SIZE))

export async function startDungeon(port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { route } = explorer(await openView())
  // Only this server's own names, so a page whose name rebinds to 127.0.0.1 cannot drive it.
  const hosts = new Set<string>()
  const server = createServer((request, response) => {
    if (!hosts.has(request.headers.host ?? '')) {
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
      return
    }
    route(request, response, new URL(request.url ?? '/', 'http://localhost').pathname).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      const status = error instanceof RangeError ? 400 : 500
      response.writeHead(status, { 'content-type': 'text/plain' }).end(error instanceof Error ? error.message : String(error))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port: bound }: AddressInfo = addressOf(server.address())
  hosts.add(`127.0.0.1:${bound}`).add(`localhost:${bound}`)
  return {
    url: `http://127.0.0.1:${bound}/`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

function addressOf(address: string | AddressInfo | null): AddressInfo {
  if (address === null || typeof address === 'string') {
    throw new Error('The server has no port')
  }
  return address
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4964' } } })
  const port = integer(values.port ?? null, '--port')
  if (port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const { url } = await startDungeon(port)
  console.log(`Dungeon keys on ${url}`)
}
