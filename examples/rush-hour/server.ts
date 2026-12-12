import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GRAPH_QUERY_BUDGET, GraphQueryEngine } from '@socketsecurity/micrograph/graph-query'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'
import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  GraphChain,
  GraphQueryFailure,
  GraphQueryNode,
  GraphQueryPlan,
  GraphQueryResult,
  GraphQueryStats,
} from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'

const HERE = new URL('./', import.meta.url)

const COLOURS: readonly string[] = [
  '#ee352e',
  '#0062cf',
  '#ff6319',
  '#00933c',
  '#fccc0a',
  '#b933ad',
  '#a2662f',
  '#00add0',
  '#6cbe45',
  '#f37fb2',
  '#a7a9ac',
  '#1d2f6f',
]
const STATION_EVERY = 0.55
const DETOURED = 0.4
const SAMPLE = 3000
const TIME_LIMIT_MS = 10_000

export const NETWORKS: Readonly<Record<string, { readonly lines: number; readonly grid: number }>> = {
  small: { lines: 10, grid: 36 },
  large: { lines: 32, grid: 96 },
}
export const RIDERS: readonly number[] = [2_000, 20_000, 200_000, 1_000_000]
export const BUDGETS: readonly number[] = [GRAPH_QUERY_BUDGET, 10_000_000, 1_000_000, 100_000]

type Random = () => number
type Point = readonly [x: number, y: number]

export type Line = {
  readonly name: string
  readonly colour: string
  readonly points: readonly Point[]
  readonly stations: readonly number[]
  readonly at: readonly number[]
}

export type Station = { readonly name: string; readonly x: number; readonly y: number; readonly lines: readonly number[] }

/** A stop is a station's street (`line` -1), a line's platform there, or a platform's twin a detour passes through. */
export type Stop = { readonly name: string; readonly station: number; readonly line: number; readonly twin: boolean }

export type Metro = {
  readonly network: string
  readonly stations: readonly Station[]
  readonly lines: readonly Line[]
  readonly stops: readonly Stop[]
  readonly platforms: ReadonlyMap<string, number>
  readonly twinOf: ReadonlyMap<number, number>
  readonly segments: readonly (readonly [line: number, segment: number])[]
  readonly segmentOf: ReadonlyMap<number, number>
}

export type Riders = {
  readonly home: Int32Array
  readonly work: Int32Array
  readonly avoids: readonly (readonly number[])[]
  readonly detours: number
  readonly destinations: readonly number[]
}

export function randomOf(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function at<T>(list: ArrayLike<T>, index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new Error(`No entry ${index}`)
  }
  return found
}

function platformKey(line: number, station: number): string {
  return `${line}:${station}`
}

function route(from: Point, to: Point): Point[] {
  const out: Point[] = []
  let [x, y] = from
  while (x !== to[0] || y !== to[1]) {
    x += Math.sign(to[0] - x)
    y += Math.sign(to[1] - y)
    out.push([x, y])
  }
  return out
}

export function metro(seed: number, network: string): Metro {
  const shape = NETWORKS[network]
  if (shape === undefined) {
    throw new RangeError(`No network ${network}`)
  }
  const { lines: lineCount, grid } = shape
  const next = randomOf(seed)
  const centre = (grid - 1) / 2
  const snap = (value: number): number => Math.max(0, Math.min(grid - 1, Math.round(value)))
  const hubs: Point[] = Array.from({ length: Math.max(3, Math.round(lineCount / 2)) }, () => {
    const a = next() * Math.PI * 2
    const r = Math.sqrt(next()) * grid * 0.22
    return [snap(centre + Math.cos(a) * r), snap(centre + Math.sin(a) * r)]
  })
  const stationAt = new Map<string, number>()
  const stationPoints: Point[] = []
  const stationLines: number[][] = []
  const lineShapes: { points: Point[]; stations: number[]; at: number[] }[] = []
  for (let k = 0; k < lineCount; k++) {
    const a = (k / lineCount) * Math.PI + next() * 0.6
    const r = grid * (0.4 + next() * 0.08)
    const b = a + Math.PI + (next() - 0.5) * 1.2
    const start: Point = [snap(centre + Math.cos(a) * r), snap(centre + Math.sin(a) * r)]
    const end: Point = [snap(centre + Math.cos(b) * r), snap(centre + Math.sin(b) * r)]
    const first = at(hubs, Math.floor(next() * hubs.length))
    const second = at(hubs, Math.floor(next() * hubs.length))
    const waypoints = [start, first, ...(second === first ? [] : [second]), end]
    const points: Point[] = [start]
    for (let w = 1; w < waypoints.length; w++) {
      points.push(...route(at(points, points.length - 1), at(waypoints, w)))
    }
    const seen = new Set<string>()
    const stations: number[] = []
    const where: number[] = []
    points.forEach(([x, y], p) => {
      const key = `${x},${y}`
      const known = stationAt.get(key)
      const wanted = p === 0 || p === points.length - 1 || hubs.some(([hx, hy]) => hx === x && hy === y) || next() < STATION_EVERY
      if (seen.has(key) || (known === undefined && !wanted)) {
        return
      }
      seen.add(key)
      const station = known ?? stationPoints.push([x, y]) - 1
      if (known === undefined) {
        stationAt.set(key, station)
        stationLines.push([])
      }
      at(stationLines, station).push(k)
      stations.push(station)
      where.push(p)
    })
    lineShapes.push({ points, stations, at: where })
  }
  const toMap = ([x, y]: Point): Point => [(x + 0.5) / grid, (y + 0.5) / grid]
  const stations: Station[] = stationPoints.map((point, s) => {
    const [x, y] = toMap(point)
    return { name: `S${s + 1}`, x, y, lines: at(stationLines, s) }
  })
  const lines: Line[] = lineShapes.map(({ points, stations: list, at: where }, k) => ({
    name: `L${k + 1}`,
    colour: at(COLOURS, k % COLOURS.length),
    points: points.map(toMap),
    stations: list,
    at: where,
  }))

  const stops: Stop[] = stations.map((station, s) => ({ name: station.name, station: s, line: -1, twin: false }))
  const platforms = new Map<string, number>()
  lines.forEach((line, k) => {
    for (const s of line.stations) {
      platforms.set(platformKey(k, s), stops.push({ name: `${at(stations, s).name}/${line.name}`, station: s, line: k, twin: false }) - 1)
    }
  })
  const twinOf = new Map<number, number>()
  lines.forEach((line, k) => {
    for (const s of line.stations) {
      if (at(stations, s).lines.length > 1) {
        const platform = platformOf(platforms, k, s)
        twinOf.set(platform, stops.push({ name: `${at(stops, platform).name}~`, station: s, line: k, twin: true }) - 1)
      }
    }
  })
  const segments: (readonly [number, number])[] = []
  const segmentOf = new Map<number, number>()
  lines.forEach((line, k) => {
    for (let i = 1; i < line.stations.length; i++) {
      const a = platformOf(platforms, k, at(line.stations, i - 1))
      const b = platformOf(platforms, k, at(line.stations, i))
      const segment = segments.push([k, i - 1]) - 1
      for (const x of [a, twinOf.get(a)]) {
        for (const y of [b, twinOf.get(b)]) {
          if (x === undefined || y === undefined) continue
          segmentOf.set(x * stops.length + y, segment)
          segmentOf.set(y * stops.length + x, segment)
        }
      }
    }
  })
  return { network, stations, lines, stops, platforms, twinOf, segments, segmentOf }
}

function platformOf(platforms: ReadonlyMap<string, number>, line: number, station: number): number {
  const found = platforms.get(platformKey(line, station))
  if (found === undefined) {
    throw new Error(`Line ${line} does not stop at station ${station}`)
  }
  return found
}

export function riders(seed: number, found: Metro, count: number): Riders {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`Riders are a positive whole number, not ${count}`)
  }
  const next = randomOf(seed ^ 0x5bd1e995)
  const { stations } = found
  const pull = stations.map(({ x, y }) => Math.hypot(x - 0.5, y - 0.5))
  const homes = stations.map((_, s) => 0.2 + at(pull, s))
  const works = stations.map((station, s) => (1 - at(pull, s) * 1.6) ** 3 + 0.02 + (station.lines.length > 1 ? 0.3 : 0))
  const picker = (weights: readonly number[]): (() => number) => {
    const cumulative: number[] = []
    let total = 0
    for (const weight of weights) {
      total += Math.max(0, weight)
      cumulative.push(total)
    }
    return () => {
      const target = next() * total
      let lo = 0
      let hi = cumulative.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (at(cumulative, mid) < target) lo = mid + 1
        else hi = mid
      }
      return lo
    }
  }
  const homeOf = picker(homes)
  const workOf = picker(works)
  const interchanges = [...found.twinOf.keys()]
  const home = new Int32Array(count)
  const work = new Int32Array(count)
  const avoids: number[][] = []
  for (let r = 0; r < count; r++) {
    const h = homeOf()
    let w = workOf()
    while (w === h) w = workOf()
    home[r] = h
    work[r] = w
    const avoided = new Set<number>()
    if (next() < DETOURED && interchanges.length) {
      const many = 1 + Math.floor(next() * 2)
      for (let k = 0; k < many; k++) avoided.add(at(interchanges, Math.floor(next() * interchanges.length)))
    }
    avoids.push([...avoided].sort((a, b) => a - b))
  }
  return {
    home,
    work,
    avoids,
    detours: new Set(avoids.flat()).size,
    destinations: [...new Set(work)].sort((a, b) => a - b),
  }
}

// A closed station is out of the network, track and all.
export function documentOf(found: Metro, people: Riders, closed: ReadonlySet<number>): string {
  const nextOf: number[][] = found.stops.map(() => [])
  found.lines.forEach((line, k) => {
    line.stations.forEach((s, i) => {
      if (closed.has(s)) return
      const platform = platformOf(found.platforms, k, s)
      const list = at(nextOf, platform)
      for (const n of [line.stations[i - 1], line.stations[i + 1]]) {
        if (n !== undefined && !closed.has(n)) list.push(platformOf(found.platforms, k, n))
      }
      const twin = found.twinOf.get(platform)
      if (twin !== undefined) at(nextOf, twin).push(...list)
      list.push(s)
      at(nextOf, s).push(platform)
    })
  })
  const detourAt = new Map<number, number>()
  const detours: { f: number; t: number }[] = []
  for (const platform of [...new Set(people.avoids.flat())].sort((a, b) => a - b)) {
    const twin = found.twinOf.get(platform)
    if (twin === undefined) throw new Error(`Stop ${platform} has no twin`)
    detourAt.set(platform, detours.push({ f: platform, t: twin }) - 1)
  }
  const count = people.home.length
  const doc = {
    spec: 'rush-hour',
    version: 1,
    a: found.stations.map(station => ({ n: station.name })),
    s: found.stops.map((stop, p) => {
      const list = [...new Set(at(nextOf, p))].sort((a, b) => a - b)
      return { n: stop.name, ...(list.length ? { x: list } : {}), s: stop.station }
    }),
    ...(detours.length ? { d: detours } : {}),
    r: Array.from({ length: count }, (_, r) => {
      const d = at(people.avoids, r).map(platform => {
        const detour = detourAt.get(platform)
        if (detour === undefined) throw new Error(`Stop ${platform} has no detour`)
        return detour
      })
      return {
        n: `r${r}`,
        h: at(people.home, r),
        w: at(people.work, r),
        ...(d.length ? { d } : {}),
      }
    }),
    m: [{ n: 'Metro', s: found.stops.map((_, p) => p), ...(count ? { r: Array.from({ length: count }, (_, r) => r) } : {}) }],
  }
  return JSON.stringify(doc)
}

// Node positions run across blocks in documentOf's order: stations, stops, detours, riders.
function riderBase({ metro: network, riders: people }: { readonly metro: Metro; readonly riders: Riders }): number {
  return network.stations.length + network.stops.length + people.detours
}

const WORKPLACE: GraphQueryNode = { op: 'nodes', kind: 'stop', field: 'name', match: { arg: 'param', name: 'work' }, exact: true }

const COMMUTERS: GraphQueryNode = {
  op: 'listers',
  input: WORKPLACE,
  kind: 'rider',
  slot: 'work',
}

export const COMMUTE: GraphQueryNode = {
  op: 'shortest',
  k: 1,
  input: {
    op: 'paths',
    walk: 'ride',
    sources: COMMUTERS,
    targets: WORKPLACE,
  },
}

export const CUT: GraphQueryNode = {
  op: 'dropped',
  packages: { op: 'nodes', kind: 'station', field: 'name', match: { arg: 'param', name: 'station' }, exact: true },
  sources: { op: 'nodes', kind: 'rider' },
  bySource: true,
}

type Memory = { readonly rss: number; readonly heapUsed: number }

type Engine = {
  readonly bytes: number
  readonly queries: GraphQueryEngine
  readonly commute: GraphQueryPlan
  readonly cut: GraphQueryPlan
  readonly timings: { readonly documentMs: number; readonly validateMs?: number; readonly buildMs: number }
}

export type RushHour = {
  readonly seed: number
  readonly spec: GraphSpec
  metro: Metro
  riders: Riders
  closed: Set<number>
  engine: Engine
  // A hash of each rider's last route, to count who a change reroutes.
  routes: Int32Array
  // 1 for each rider whose last answer was that no route exists.
  stranded: Uint8Array
  turn: Promise<unknown>
}

type Refusal = { readonly kind: GraphQueryFailure['kind']; readonly message: string }

export type Commute = {
  readonly ok: boolean
  readonly refusal?: Refusal
  readonly queries: number
  readonly stats: GraphQueryStats
  readonly slowestMs: number
  readonly wallMs: number
  readonly riders: number
  readonly routed: number
  readonly stranded: number
  readonly unanswered: number
  readonly refused: readonly number[]
  readonly rerouted: number
  readonly detoured: number
  readonly loads: readonly (readonly [line: number, segment: number, riders: number])[]
  readonly sample: readonly { readonly rider: number; readonly path: readonly number[] }[]
  readonly memory: Memory
}

export type Cut = {
  readonly station: string
  readonly ok: boolean
  readonly refusal?: Refusal
  readonly stats: GraphQueryStats
  readonly riders: number
  readonly strands: number
  readonly stops: readonly number[]
}

function since(start: number): number {
  return performance.now() - start
}

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

async function engineOf(spec: GraphSpec, found: Metro, people: Riders, closed: ReadonlySet<number>, validate: boolean): Promise<Engine> {
  let started = performance.now()
  const text = documentOf(found, people, closed)
  const documentMs = since(started)
  started = performance.now()
  if (validate) {
    const problems = await validateGraph(spec, JSON.parse(text))
    if (problems.length) {
      throw new Error(`The generated metro breaks ${problems.map(problem => problem.rule).join(', ')}`)
    }
  }
  const validateMs = validate ? since(started) : undefined
  const bytes = new TextEncoder().encode(text)
  started = performance.now()
  const queries = new GraphQueryEngine(spec, bytes)
  const buildMs = since(started)
  return {
    bytes: bytes.length,
    queries,
    commute: queries.compile(COMMUTE),
    cut: queries.compile(CUT),
    timings: { documentMs, ...(validateMs === undefined ? {} : { validateMs }), buildMs },
  }
}

// Validating a generated document checks the generator; past this many riders it costs more than it tells.
const VALIDATE_UP_TO = 20_000

export async function rushHour(seed: number, network: string, count: number): Promise<RushHour> {
  const spec = compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', HERE), 'utf8')))
  const found = metro(seed, network)
  const people = riders(seed, found, count)
  return {
    seed,
    spec,
    metro: found,
    riders: people,
    closed: new Set(),
    engine: await engineOf(spec, found, people, new Set(), count <= VALIDATE_UP_TO),
    routes: new Int32Array(count),
    stranded: new Uint8Array(count),
    turn: Promise.resolve(),
  }
}

function inTurn<T>(found: RushHour, call: () => Promise<T>): Promise<T> {
  const next = found.turn.then(call)
  found.turn = next.catch(() => undefined)
  return next
}

function checkedBudget(budget: number): number {
  if (!BUDGETS.includes(budget)) {
    throw new RangeError(`The budget is one of ${BUDGETS.join(', ')}, not ${budget}`)
  }
  return budget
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

function hashOf(path: readonly number[]): number {
  let hash = 0x811c9dc5
  for (const node of path) hash = Math.imul(hash ^ node, 0x01000193)
  return hash | 1
}

export type Runner = (engine: GraphQueryEngine, plan: GraphQueryPlan, params: Readonly<Record<string, string>>) => Promise<GraphQueryResult>

export function runnerOf(budget: number, ran: (result: GraphQueryResult) => void = () => undefined): Runner {
  const steps = checkedBudget(budget)
  return async (engine, plan, params) => {
    const result = await engine.run(plan, { params, budget: steps, timeLimitMs: TIME_LIMIT_MS })
    ran(result)
    return result
  }
}

export async function commute(found: RushHour, run: Runner = runnerOf(GRAPH_QUERY_BUDGET)): Promise<Commute> {
  return inTurn(found, () => commuteNow(found, run))
}

async function commuteNow(found: RushHour, run: Runner): Promise<Commute> {
  const { metro: network, riders: people, engine } = found
  const count = people.home.length
  const stopBase = network.stations.length
  const base = riderBase(found)
  const load = new Int32Array(network.segments.length)
  const sample: { rider: number; path: number[] }[] = []
  const answered = new Uint8Array(count)
  const routedHash = new Int32Array(count)
  let ms = 0
  let stepsUsed = 0
  let held = 0
  let built = 0
  let slowestMs = 0
  let refusal: Refusal | undefined
  const refused = new Set<number>()
  const started = performance.now()
  for (const destination of people.destinations) {
    const work = at(network.stops, destination).name
    const result = await run(engine.queries, engine.commute, { work })
    ms += result.stats.ms
    stepsUsed += result.stats.steps
    held = Math.max(held, result.stats.held)
    built += result.stats.built
    slowestMs = Math.max(slowestMs, result.stats.ms)
    if (!result.ok || result.value.sort !== 'shortest') {
      refusal ??= result.ok ? { kind: 'unanswerable', message: `answered ${result.value.sort}` } : { kind: result.error.kind, message: result.error.message }
      refused.add(destination)
      continue
    }
    const { listings } = result.value
    const chains = listings.flatMap(listing => listing.chains)
    for (const listing of listings) {
      const rider = listing.source - base
      const first = listing.paths[0]
      if (first === undefined) continue
      const path = chained(chains, first).map(node => node - stopBase)
      answered[rider] = 1
      routedHash[rider] = hashOf(path)
      for (let i = 1; i < path.length; i++) {
        const segment = network.segmentOf.get(at(path, i - 1) * network.stops.length + at(path, i))
        if (segment !== undefined) load[segment] = at(load, segment) + 1
      }
      if (rider < SAMPLE) sample.push({ rider, path })
    }
  }
  const wallMs = since(started)
  let routed = 0
  let rerouted = 0
  let unanswered = 0
  const stranded = new Uint8Array(count)
  for (let r = 0; r < count; r++) {
    if (refused.has(at(people.work, r))) {
      unanswered++
      routedHash[r] = at(found.routes, r)
      stranded[r] = at(found.stranded, r)
    } else if (answered[r] === 0) {
      stranded[r] = 1
    }
    if (answered[r] === 1) {
      routed++
      if (found.routes[r] !== 0 && found.routes[r] !== routedHash[r]) rerouted++
    }
  }
  found.routes = routedHash
  found.stranded = stranded
  return {
    ok: refusal === undefined,
    ...(refusal ? { refusal } : {}),
    queries: people.destinations.length,
    stats: { ms, steps: stepsUsed, held, built },
    slowestMs,
    wallMs,
    riders: count,
    routed,
    stranded: count - routed - unanswered,
    unanswered,
    refused: [...refused].sort((a, b) => a - b),
    rerouted,
    detoured: people.avoids.filter(list => list.length).length,
    loads: network.segments.flatMap(([line, segment], k): (readonly [number, number, number])[] => {
      const riders = at(load, k)
      return riders ? [[line, segment, riders]] : []
    }),
    sample: sample.sort((a, b) => a.rider - b.rider),
    memory: memory(),
  }
}

/** Who would be stranded once a station closes: riders whose every way to work passes it, who live or work there, or who have no route already. */
export async function cut(found: RushHour, station: string, run: Runner = runnerOf(GRAPH_QUERY_BUDGET)): Promise<Cut> {
  return inTurn(found, async () => {
    const { engine, metro: network, riders: people } = found
    const index = network.stations.findIndex(each => each.name === station)
    if (index < 0) {
      throw new RangeError(`No station ${station}`)
    }
    const result = await run(engine.queries, engine.cut, { station })
    if (result.ok && result.value.sort !== 'dropped') {
      throw new Error(`The cut answered ${result.value.sort}`)
    }
    const listings = result.ok && result.value.sort === 'dropped' ? result.value.listings : []
    const stopBase = network.stations.length
    const base = riderBase(found)
    const cutOff = new Set<number>()
    const stranded = new Set<number>()
    for (const listing of listings) {
      if (listing.source === undefined) throw new Error('A cut by source answered an item with no source')
      const rider = listing.source - base
      const work = stopBase + at(people.work, rider)
      if (listing.nodes.includes(work)) stranded.add(rider)
      for (const node of listing.nodes) cutOff.add(node - stopBase)
    }
    if (result.ok) {
      for (let r = 0; r < people.home.length; r++) {
        if (at(people.home, r) === index || at(people.work, r) === index || found.stranded[r] === 1) stranded.add(r)
      }
    }
    return {
      station,
      ok: result.ok,
      ...(result.ok ? {} : { refusal: { kind: result.error.kind, message: result.error.message } }),
      stats: result.stats,
      riders: listings.length,
      strands: stranded.size,
      stops: [...cutOff].sort((a, b) => a - b),
    }
  })
}

export async function setClosed(found: RushHour, stations: readonly number[]): Promise<Engine['timings'] & { readonly closed: readonly number[]; readonly bytes: number }> {
  return inTurn(found, async () => {
    const unknown = stations.find(station => !Number.isInteger(station) || station < 0 || station >= found.metro.stations.length)
    if (unknown !== undefined) {
      throw new RangeError(`No station ${unknown}`)
    }
    const closed = new Set(stations)
    found.engine = await engineOf(found.spec, found.metro, found.riders, closed, false)
    found.closed = closed
    return { ...found.engine.timings, closed: [...closed].sort((a, b) => a - b), bytes: found.engine.bytes }
  })
}

export async function rescale(found: RushHour, network: string, count: number): Promise<Engine['timings'] & { readonly bytes: number }> {
  if (!RIDERS.includes(count)) {
    throw new RangeError(`Riders are one of ${RIDERS.join(', ')}, not ${count}`)
  }
  return inTurn(found, async () => {
    const shaped = network === found.metro.network ? found.metro : metro(found.seed, network)
    const people = riders(found.seed, shaped, count)
    const closed = shaped === found.metro ? found.closed : new Set<number>()
    found.engine = await engineOf(found.spec, shaped, people, closed, false)
    found.metro = shaped
    found.riders = people
    found.closed = closed
    found.routes = new Int32Array(count)
    found.stranded = new Uint8Array(count)
    return { ...found.engine.timings, bytes: found.engine.bytes }
  })
}

export function start(found: RushHour) {
  const { metro: network, riders: people, engine } = found
  return {
    network: network.network,
    networks: Object.keys(NETWORKS),
    riders: people.home.length,
    ridersChoices: RIDERS,
    budgets: BUDGETS,
    stations: network.stations,
    lines: network.lines,
    stops: network.stops,
    homes: Array.from(people.home.subarray(0, SAMPLE)),
    works: Array.from(people.work.subarray(0, SAMPLE)),
    avoids: people.avoids.slice(0, SAMPLE),
    closed: [...found.closed].sort((a, b) => a - b),
    bytes: engine.bytes,
    timings: engine.timings,
    defaultMemoryLimit: engine.queries.defaultMemoryLimit,
    queries: { commute: COMMUTE, cut: CUT },
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function integer(text: string | null, name: string): number {
  if (text === null || !/^-?\d+$/.test(text)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return Number(text)
}

function budgetOf(url: URL): number {
  const text = url.searchParams.get('budget')
  return text === null ? GRAPH_QUERY_BUDGET : integer(text, 'budget')
}

export async function handle(
  found: RushHour,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  ran: (result: GraphQueryResult) => void = () => undefined,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  switch (`${request.method} ${path}`) {
    case 'GET /api/start':
      return json(response, start(found))
    case 'GET /api/commute':
      return json(response, await commute(found, runnerOf(budgetOf(url), ran)))
    case 'GET /api/cut':
      return json(response, await cut(found, url.searchParams.get('station') ?? '', runnerOf(budgetOf(url), ran)))
    case 'POST /api/closed': {
      const text = url.searchParams.get('stations') ?? ''
      return json(response, await setClosed(found, text === '' ? [] : text.split(',').map(each => integer(each, 'stations'))))
    }
    case 'POST /api/scale':
      return json(response, await rescale(found, url.searchParams.get('network') ?? '', integer(url.searchParams.get('riders'), 'riders')))
  }
  const file = request.method === 'GET' ? STATIC[path] : undefined
  if (file === undefined) {
    response.writeHead(404).end()
    return
  }
  const [name, type] = file
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(await readFile(new URL(name, HERE)))
}

export async function startRushHour(found: RushHour, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const hosts = new Set<string>()
  const server = createServer((request, response) => {
    // The host check stops a rebound name; another page, even on another localhost port, can still send simple POSTs, and browsers mark those.
    const site = request.headers['sec-fetch-site']
    const crossSite = request.method !== 'GET' && site !== undefined && site !== 'same-origin' && site !== 'none'
    if (!hosts.has(request.headers.host ?? '') || crossSite) {
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
      return
    }
    handle(found, request, response, new URL(request.url ?? '/', 'http://localhost').pathname).catch((error: unknown) => {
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
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4956' },
      seed: { type: 'string', default: '7' },
      network: { type: 'string', default: 'small' },
      riders: { type: 'string', default: '2000' },
    },
  })
  const port = integer(values.port, '--port')
  if (port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const found = await rushHour(integer(values.seed, '--seed'), values.network, integer(values.riders, '--riders'))
  const { url } = await startRushHour(found, port)
  console.log(`Rush hour on ${url}`)
}
