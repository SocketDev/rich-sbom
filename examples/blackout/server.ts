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
  GraphRunOptions,
} from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'

export const HOME = 0
export const STUB = 1
export const STREET = 2
export const DISTRIBUTION = 3
export const TRANSMISSION = 4

const MARGIN = 0.05
const DISTRICT = 12
const HOMES_PER_SEGMENT = 4
const TRANSMISSION_STATIONS = 7
const SECOND_TRANSMISSION = 0.6
const TIES = 14
const CORE = 0.33
const PLANT_SPOTS: readonly { readonly name: string; readonly x: number; readonly y: number }[] = [
  { name: 'North', x: 0.5, y: 0.015 },
  { name: 'East', x: 0.985, y: 0.5 },
  { name: 'South', x: 0.5, y: 0.985 },
  { name: 'West', x: 0.015, y: 0.5 },
]

type Random = () => number

export type Station = {
  readonly name: string
  readonly point: number
  readonly level: 'distribution' | 'transmission'
}

export type Plant = { readonly name: string; readonly out: readonly number[]; readonly x: number; readonly y: number }

export type Tie = { readonly from: number; readonly to: number; readonly backs: string }

export type City = {
  readonly size: number
  readonly names: readonly string[]
  readonly feeds: readonly (readonly number[])[]
  readonly stationOf: Int32Array
  readonly x: Float32Array
  readonly y: Float32Array
  readonly role: Uint8Array
  readonly stations: readonly Station[]
  readonly plants: readonly Plant[]
  readonly ties: readonly Tie[]
  readonly homes: number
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

function at<T>(list: readonly T[] | ArrayLike<T>, index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new Error(`No entry ${index}`)
  }
  return found
}

export function shuffled<T>(list: readonly T[], next: Random): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    const held = at(out, i)
    out[i] = at(out, j)
    out[j] = held
  }
  return out
}

class Heap {
  private readonly keys: number[] = []
  private readonly items: number[] = []

  get size(): number {
    return this.items.length
  }

  push(key: number, item: number): void {
    let i = this.items.length
    this.keys.push(key)
    this.items.push(item)
    while (i > 0) {
      const up = (i - 1) >> 1
      if (at(this.keys, up) <= key) {
        break
      }
      this.keys[i] = at(this.keys, up)
      this.items[i] = at(this.items, up)
      i = up
    }
    this.keys[i] = key
    this.items[i] = item
  }

  pop(): readonly [key: number, item: number] {
    const top: readonly [number, number] = [at(this.keys, 0), at(this.items, 0)]
    const key = this.keys.pop()
    const item = this.items.pop()
    if (key === undefined || item === undefined) {
      throw new Error('The heap is empty')
    }
    const n = this.items.length
    if (n > 0) {
      let i = 0
      for (;;) {
        const left = 2 * i + 1
        if (left >= n) {
          break
        }
        const right = left + 1
        const child = right < n && at(this.keys, right) < at(this.keys, left) ? right : left
        if (at(this.keys, child) >= key) {
          break
        }
        this.keys[i] = at(this.keys, child)
        this.items[i] = at(this.items, child)
        i = child
      }
      this.keys[i] = key
      this.items[i] = item
    }
    return top
  }
}

function meshAt(x: number, y: number): number {
  const r = Math.hypot(x - 0.5, y - 0.5)
  return Math.max(0, 1 - r / CORE) * 0.9
}

export function city(seed: number, size: number): City {
  if (!Number.isInteger(size) || size < 12) {
    throw new RangeError(`A city is at least 12 streets across, not ${size}`)
  }
  const next = randomOf(seed)
  const cells = size * size
  const cell = (1 - 2 * MARGIN) / size
  const gx = new Float32Array(cells)
  const gy = new Float32Array(cells)
  const present = new Uint8Array(cells)
  const phase = next() * Math.PI * 2
  const bridges = Math.max(3, Math.round(size / 9))
  const parks = Array.from({ length: 2 + Math.floor(next() * 3) }, () => ({
    x: 0.2 + next() * 0.6,
    y: 0.2 + next() * 0.6,
    r: (1.5 + next() * 2.5) * cell,
  }))
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const c = j * size + i
      const x = MARGIN + (i + 0.5 + (next() - 0.5) * 0.45) * cell
      const y = MARGIN + (j + 0.5 + (next() - 0.5) * 0.45) * cell
      gx[c] = x
      gy[c] = y
      const river = 0.62 + 0.1 * Math.sin(x * 7 + phase) + 0.04 * Math.sin(x * 19 + phase * 2)
      const wet = Math.abs(y - river) < cell * 0.9 && i % Math.round(size / bridges) !== 0
      const park = parks.some(p => Math.hypot(x - p.x, y - p.y) < p.r)
      present[c] = wet || park ? 0 : 1
    }
  }
  const neighbours = (c: number): number[] => {
    const i = c % size
    const j = (c - i) / size
    const out: number[] = []
    if (i + 1 < size) out.push(c + 1)
    if (j + 1 < size) out.push(c + size)
    if (i > 0) out.push(c - 1)
    if (j > 0) out.push(c - size)
    return out.filter(n => at(present, n) === 1)
  }

  const districts = Math.max(2, Math.round(size / DISTRICT))
  const roots: number[] = []
  const taken = new Set<number>()
  const nearestFree = (tx: number, ty: number): number => {
    for (let r = 0; r < size; r++) {
      let best = -1
      let bestDistance = Infinity
      for (let j = Math.max(0, ty - r); j <= Math.min(size - 1, ty + r); j++) {
        for (let i = Math.max(0, tx - r); i <= Math.min(size - 1, tx + r); i++) {
          const c = j * size + i
          const d = Math.hypot(i - tx, j - ty)
          if (at(present, c) === 1 && !taken.has(c) && d < bestDistance) {
            bestDistance = d
            best = c
          }
        }
      }
      if (best >= 0) return best
    }
    return -1
  }
  for (let b = 0; b < districts; b++) {
    for (let a = 0; a < districts; a++) {
      const tx = Math.floor(((a + 0.5 + (next() - 0.5) * 0.5) * size) / districts)
      const ty = Math.floor(((b + 0.5 + (next() - 0.5) * 0.5) * size) / districts)
      const best = nearestFree(tx, ty)
      if (best >= 0) {
        taken.add(best)
        roots.push(best)
      }
    }
  }

  const region = new Int32Array(cells).fill(-1)
  const distance = new Float64Array(cells).fill(Infinity)
  const parent = new Int32Array(cells).fill(-1)
  const heap = new Heap()
  roots.forEach((c, d) => {
    distance[c] = 0
    region[c] = d
    heap.push(0, c)
  })
  while (heap.size) {
    const [d, c] = heap.pop()
    if (d > at(distance, c)) continue
    for (const n of neighbours(c)) {
      const through = d + 1 + next() * 1.4
      if (through < at(distance, n)) {
        distance[n] = through
        region[n] = at(region, c)
        parent[n] = c
        heap.push(through, n)
      }
    }
  }

  const order = shuffled([...roots.keys()], next)
  const rank = new Int32Array(roots.length)
  order.forEach((d, r) => {
    rank[d] = r
  })
  const streets = [...Array(cells).keys()]
    .filter(c => at(region, c) >= 0)
    .sort((a, b) => at(rank, at(region, b)) - at(rank, at(region, a)) || at(distance, b) - at(distance, a) || a - b)
  const orderOf = new Int32Array(cells).fill(-1)
  streets.forEach((c, k) => {
    orderOf[c] = k
  })

  type Home = { x: number; y: number; by: number[] }
  const homeList: Home[] = []
  for (const c of streets) {
    const ends = neighbours(c).slice(0, 2)
    for (const n of ends) {
      const dx = at(gx, n) - at(gx, c)
      const dy = at(gy, n) - at(gy, c)
      const length = Math.hypot(dx, dy)
      const r = Math.hypot(at(gx, c) - 0.5, at(gy, c) - 0.5)
      const built = Math.min(HOMES_PER_SEGMENT, Math.floor(HOMES_PER_SEGMENT * (1.15 - r * 1.4) + next() * 2))
      for (let k = 0; k < built; k++) {
        const t = (k + 0.6 + (next() - 0.5) * 0.5) / (built + 0.4)
        const side = (k % 2 ? 1 : -1) * cell * (0.12 + next() * 0.1)
        const x = at(gx, c) + dx * t - (dy / length) * side
        const y = at(gy, c) + dy * t + (dx / length) * side
        const by = next() < meshAt(x, y) * 0.8 ? [c, n] : [c]
        homeList.push({ x, y, by })
      }
    }
  }

  type Candidate = { from: number; to: number }
  const tieCandidates = new Map<string, Candidate>()
  const mesh: [number, number][] = []
  for (const c of streets) {
    for (const n of neighbours(c)) {
      if (n < c || at(region, n) < 0) continue
      // Feeds point back in street order, so the grid has no cycle and every reference is to an earlier record.
      const [from, to] = at(orderOf, c) > at(orderOf, n) ? [c, n] : [n, c]
      if (at(parent, to) === from) continue
      const m = meshAt((at(gx, c) + at(gx, n)) / 2, (at(gy, c) + at(gy, n)) / 2)
      if (next() < m) {
        mesh.push([from, to])
      } else if (at(region, from) !== at(region, to) && m === 0) {
        const key = `${at(region, from)}:${at(region, to)}`
        if (!tieCandidates.has(key) || next() < 0.3) tieCandidates.set(key, { from, to })
      }
    }
  }
  const tieCells = shuffled([...tieCandidates.values()], next).slice(0, TIES)

  const homes = homeList.length
  const stubs = tieCells.length
  const streetStart = homes + stubs
  const distributionStart = streetStart + streets.length
  const transmissionStart = distributionStart + roots.length
  const points = transmissionStart + TRANSMISSION_STATIONS
  const pointOf = new Int32Array(cells).fill(-1)
  streets.forEach((c, k) => {
    pointOf[c] = streetStart + k
  })
  const streetPoint = (c: number): number => {
    const p = at(pointOf, c)
    if (p < 0) throw new Error(`No street at ${c}`)
    return p
  }

  const names: string[] = new Array<string>(points)
  const feeds: number[][] = Array.from({ length: points }, () => [])
  const stationOf = new Int32Array(points).fill(-1)
  const x = new Float32Array(points)
  const y = new Float32Array(points)
  const role = new Uint8Array(points)

  homeList.forEach((home, h) => {
    names[h] = `h${h}`
    x[h] = home.x
    y[h] = home.y
    role[h] = HOME
    for (const c of home.by) at(feeds, streetPoint(c)).push(h)
  })
  const ties: Tie[] = tieCells.map(({ from, to }, k) => {
    const p = homes + k
    names[p] = `x${k}`
    x[p] = (at(gx, from) * 2 + at(gx, to)) / 3
    y[p] = (at(gy, from) * 2 + at(gy, to)) / 3
    role[p] = STUB
    at(feeds, streetPoint(from)).push(p)
    return { from: p, to: streetPoint(to), backs: `D${at(region, to) + 1}` }
  })
  streets.forEach(c => {
    const p = streetPoint(c)
    names[p] = `s${c % size}.${Math.floor(c / size)}`
    x[p] = at(gx, c)
    y[p] = at(gy, c)
    role[p] = STREET
    const up = at(parent, c)
    if (up >= 0) at(feeds, streetPoint(up)).push(p)
  })
  for (const [from, to] of mesh) at(feeds, streetPoint(from)).push(streetPoint(to))

  const stations: Station[] = []
  roots.forEach((c, d) => {
    const p = distributionStart + d
    const name = `D${d + 1}`
    names[p] = name
    x[p] = at(gx, c) + cell * 0.35
    y[p] = at(gy, c) - cell * 0.35
    role[p] = DISTRIBUTION
    stationOf[p] = stations.length
    stations.push({ name, point: p, level: 'distribution' })
    at(feeds, p).push(streetPoint(c))
  })
  const angle = next() * Math.PI * 2
  for (let t = 0; t < TRANSMISSION_STATIONS; t++) {
    const p = transmissionStart + t
    const a = angle + (t / TRANSMISSION_STATIONS) * Math.PI * 2 + (next() - 0.5) * 0.4
    const r = 0.3 + (next() - 0.5) * 0.08
    const name = `T${t + 1}`
    names[p] = name
    x[p] = 0.5 + Math.cos(a) * r
    y[p] = 0.5 + Math.sin(a) * r
    role[p] = TRANSMISSION
    stationOf[p] = stations.length
    stations.push({ name, point: p, level: 'transmission' })
  }
  const nearest = (fromX: number, fromY: number, among: readonly number[]): number[] =>
    [...among].sort((a, b) => Math.hypot(at(x, a) - fromX, at(y, a) - fromY) - Math.hypot(at(x, b) - fromX, at(y, b) - fromY))
  const transmission = Array.from({ length: TRANSMISSION_STATIONS }, (_, t) => transmissionStart + t)
  roots.forEach((_, d) => {
    const p = distributionStart + d
    const [first, second] = nearest(at(x, p), at(y, p), transmission)
    if (first === undefined || second === undefined) throw new Error('Too few transmission stations')
    at(feeds, first).push(p)
    if (next() < SECOND_TRANSMISSION) at(feeds, second).push(p)
  })

  const outs: number[][] = PLANT_SPOTS.map(plant => nearest(plant.x, plant.y, transmission).slice(0, 2))
  for (const t of transmission) {
    if (!outs.some(out => out.includes(t))) {
      const distance = (k: number): number => Math.hypot(at(PLANT_SPOTS, k).x - at(x, t), at(PLANT_SPOTS, k).y - at(y, t))
      const closest = PLANT_SPOTS.map((_, k) => k).sort((a, b) => distance(a) - distance(b))
      at(outs, at(closest, 0)).push(t)
    }
  }
  const plants: Plant[] = PLANT_SPOTS.map(({ name, x: px, y: py }, k) => ({ name, out: [...at(outs, k)].sort((a, b) => a - b), x: px, y: py }))

  return {
    size,
    names,
    feeds: feeds.map(list => [...new Set(list)].sort((a, b) => a - b)),
    stationOf,
    x,
    y,
    role,
    stations,
    plants,
    ties,
    homes,
  }
}

export function documentOf(found: City, closed: ReadonlySet<number>): string {
  const tieList = [...closed].sort((a, b) => a - b)
  for (const tie of tieList) {
    if (!Number.isInteger(tie) || tie < 0 || tie >= found.ties.length) {
      throw new RangeError(`No tie ${tie}`)
    }
  }
  const doc = {
    spec: 'blackout',
    version: 1,
    s: found.stations.map(station => ({ n: station.name })),
    p: found.names.map((name, p) => {
      const f = at(found.feeds, p)
      const s = at(found.stationOf, p)
      return { n: name, ...(f.length ? { f } : {}), ...(s >= 0 ? { s } : {}) }
    }),
    t: found.ties.map(({ from, to }) => ({ f: from, t: to })),
    l: found.plants.map(plant => ({ n: plant.name, o: plant.out, ...(tieList.length ? { t: tieList } : {}) })),
    g: [{ n: 'City', l: found.plants.map((_, k) => k), ...(found.ties.length ? { t: found.ties.map((_, k) => k) } : {}) }],
  }
  return JSON.stringify(doc)
}

const HERE = new URL('./', import.meta.url)

export const BUDGETS: readonly number[] = [GRAPH_QUERY_BUDGET, 10_000_000, 1_000_000, 100_000, 10_000]
const TIME_LIMIT_MS = 2000

const PLANTS: GraphQueryNode = { op: 'nodes', kind: 'plant' }

export const TRIP: GraphQueryNode = {
  op: 'dropped',
  packages: { op: 'nodes', kind: 'station', field: 'name', match: { arg: 'param', name: 'stations' }, exact: true },
  sources: PLANTS,
  bySource: false,
}

const FEEDS: GraphQueryNode = {
  op: 'paths',
  walk: 'power',
  sources: PLANTS,
  targets: { op: 'nodes', kind: 'point', field: 'name', match: { arg: 'param', name: 'home' }, exact: true },
}

export const ROUTES: GraphQueryNode = { op: 'count', input: FEEDS }
export const SHORTEST: GraphQueryNode = { op: 'shortest', k: 1, input: FEEDS }

type Memory = { readonly rss: number; readonly heapUsed: number }

type Engine = {
  readonly closed: ReadonlySet<number>
  readonly bytes: number
  readonly queries: GraphQueryEngine
  readonly trip: GraphQueryPlan
  readonly routes: GraphQueryPlan
  readonly shortest: GraphQueryPlan
  readonly timings: { readonly documentMs: number; readonly validateMs?: number; readonly buildMs: number }
}

export type Ran = (result: GraphQueryResult) => void

export type Blackout = {
  readonly ran: Ran | undefined
  readonly city: City
  readonly spec: GraphSpec
  readonly stationOffset: number
  readonly plantOffset: number
  readonly generateMs: number
  engine: Engine
  turn: Promise<unknown>
}

type Refusal = { readonly kind: GraphQueryFailure['kind']; readonly message: string }

export type Trip = {
  readonly ok: boolean
  readonly refusal?: Refusal
  readonly stats: GraphQueryStats
  readonly wallMs: number
  readonly dark: readonly number[]
  readonly darkStations: readonly string[]
  readonly budget: number
  readonly memory: Memory
}

export type Feed = { readonly plant: number; readonly routes: string; readonly path: readonly number[] }

export type Home = {
  readonly home: number
  readonly ok: boolean
  readonly refusal?: Refusal
  readonly stats: GraphQueryStats
  readonly wallMs: number
  readonly routes: string
  readonly feeds: readonly Feed[]
  readonly budget: number
  readonly memory: Memory
}

function since(start: number): number {
  return performance.now() - start
}

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

// Validating checks the generator, so only the first build does; a tie toggle changes only the plants' tie lists.
async function engineOf(spec: GraphSpec, found: City, closed: ReadonlySet<number>, validate: boolean): Promise<Engine> {
  let at = performance.now()
  const text = documentOf(found, closed)
  const documentMs = since(at)
  at = performance.now()
  const problems = validate ? await validateGraph(spec, JSON.parse(text)) : []
  const validateMs = validate ? since(at) : undefined
  if (problems.length) {
    throw new Error(`The generated city breaks ${problems.map(problem => problem.rule).join(', ')}`)
  }
  const bytes = new TextEncoder().encode(text)
  at = performance.now()
  const queries = new GraphQueryEngine(spec, bytes)
  const buildMs = since(at)
  return {
    closed,
    bytes: bytes.length,
    queries,
    trip: queries.compile(TRIP),
    routes: queries.compile(ROUTES),
    shortest: queries.compile(SHORTEST),
    timings: { documentMs, ...(validateMs === undefined ? {} : { validateMs }), buildMs },
  }
}

export async function blackout(seed: number, size: number, ran?: Ran): Promise<Blackout> {
  const spec = compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', HERE), 'utf8')))
  const at = performance.now()
  const found = city(seed, size)
  const generateMs = since(at)
  return {
    ran,
    city: found,
    spec,
    stationOffset: found.stations.length,
    plantOffset: found.stations.length + found.names.length + found.ties.length,
    generateMs,
    engine: await engineOf(spec, found, new Set(), true),
    turn: Promise.resolve(),
  }
}

// One call at a time, across requests too: a queued run's ms would count its wait.
function inTurn<T>(found: Blackout, call: () => Promise<T>): Promise<T> {
  const next = found.turn.then(call)
  found.turn = next.catch(() => undefined)
  return next
}

function options(budget: number, params: Readonly<Record<string, string | readonly string[]>>): GraphRunOptions {
  return { params, budget, timeLimitMs: TIME_LIMIT_MS }
}

function checkedBudget(budget: number): number {
  if (!BUDGETS.includes(budget)) {
    throw new RangeError(`The budget is one of ${BUDGETS.join(', ')}, not ${budget}`)
  }
  return budget
}

async function metered(found: Blackout, plan: GraphQueryPlan, runOptions: GraphRunOptions): Promise<GraphQueryResult> {
  const result = await found.engine.queries.run(plan, runOptions)
  found.ran?.(result)
  return result
}

function refusalOf(result: GraphQueryResult): Refusal | undefined {
  return result.ok ? undefined : { kind: result.error.kind, message: result.error.message }
}

export function darkOf(found: Blackout, result: GraphQueryResult): { readonly dark: readonly number[]; readonly darkStations: readonly string[] } {
  if (!result.ok) return { dark: [], darkStations: [] }
  if (result.value.sort !== 'dropped') throw new Error(`The trip answered ${result.value.sort}`)
  const listing = result.value.listings[0]
  return {
    dark: (listing?.nodes ?? []).map(node => node - found.stationOffset),
    darkStations: (listing?.packages ?? []).map(station => at(found.city.stations, station).name),
  }
}

export async function trip(found: Blackout, stations: readonly string[], budget = GRAPH_QUERY_BUDGET): Promise<Trip> {
  const known = new Set(found.city.stations.map(station => station.name))
  const unknown = stations.find(name => !known.has(name))
  if (stations.length === 0 || unknown !== undefined) {
    throw new RangeError(`No station ${unknown ?? 'given'}`)
  }
  const steps = checkedBudget(budget)
  return inTurn(found, async () => {
    const { engine } = found
    const started = performance.now()
    const result = await metered(found, engine.trip, options(steps, { stations }))
    const wallMs = since(started)
    const refusal = refusalOf(result)
    return {
      ok: result.ok,
      ...(refusal ? { refusal } : {}),
      stats: result.stats,
      wallMs,
      ...darkOf(found, result),
      budget: steps,
      memory: memory(),
    }
  })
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

function summed(a: GraphQueryStats, b: GraphQueryStats): GraphQueryStats {
  return { ms: a.ms + b.ms, steps: a.steps + b.steps, held: Math.max(a.held, b.held), built: a.built + b.built }
}

export async function home(found: Blackout, index: number, budget = GRAPH_QUERY_BUDGET): Promise<Home> {
  if (!Number.isInteger(index) || index < 0 || index >= found.city.homes) {
    throw new RangeError(`No home ${index}`)
  }
  const steps = checkedBudget(budget)
  return inTurn(found, async () => {
    const { engine } = found
    const params = { home: `h${index}` }
    const started = performance.now()
    const counted = await metered(found, engine.routes, options(steps, params))
    const listed = counted.ok ? await metered(found, engine.shortest, options(steps, params)) : undefined
    const wallMs = since(started)
    const failed = listed && !listed.ok ? listed : counted
    const refusal = refusalOf(failed)
    if (counted.ok && counted.value.sort !== 'count') throw new Error(`The route count answered ${counted.value.sort}`)
    if (listed?.ok && listed.value.sort !== 'shortest') throw new Error(`The routes answered ${listed.value.sort}`)
    const answered = refusal === undefined
    const counts = answered && counted.ok && counted.value.sort === 'count' ? counted.value.counts : []
    const listings = answered && listed?.ok && listed.value.sort === 'shortest' ? listed.value.listings : []
    const chains = listings.flatMap(listing => listing.chains)
    const feeds = counts.map(({ source, count }) => {
      const listing = listings.find(each => each.source === source)
      const first = listing?.paths[0]
      return {
        plant: source - found.plantOffset,
        routes: String(count),
        path: first === undefined ? [] : chained(chains, first).map(node => node - found.stationOffset),
      }
    })
    return {
      home: index,
      ok: answered,
      ...(refusal ? { refusal } : {}),
      stats: listed ? summed(counted.stats, listed.stats) : counted.stats,
      wallMs,
      routes: String(counts.reduce((sum, { count }) => sum + BigInt(count), 0n)),
      feeds,
      budget: steps,
      memory: memory(),
    }
  })
}

export async function toggleTie(found: Blackout, tie: number): Promise<Engine['timings'] & { readonly closed: readonly number[]; readonly bytes: number }> {
  if (!Number.isInteger(tie) || tie < 0 || tie >= found.city.ties.length) {
    throw new RangeError(`No tie ${tie}`)
  }
  return inTurn(found, async () => {
    const closed = new Set(found.engine.closed)
    if (!closed.delete(tie)) {
      closed.add(tie)
    }
    found.engine = await engineOf(found.spec, found.city, closed, false)
    return { ...found.engine.timings, closed: [...closed].sort((a, b) => a - b), bytes: found.engine.bytes }
  })
}

export function start(found: Blackout) {
  const { city: c, engine } = found
  return {
    points: c.names.length,
    homes: c.homes,
    stations: c.stations,
    plants: c.plants,
    ties: c.ties,
    closed: [...engine.closed].sort((a, b) => a - b),
    bytes: engine.bytes,
    timings: { generateMs: found.generateMs, ...engine.timings },
    defaultMemoryLimit: engine.queries.defaultMemoryLimit,
    budgets: BUDGETS,
    queries: { trip: TRIP, routes: ROUTES, shortest: SHORTEST },
  }
}

/** Every point as x and y in 1/65535ths of the map, then its role: little-endian u16 pairs, then u8s. */
export function layout({ city: c }: Blackout): Uint8Array {
  const n = c.names.length
  const out = new Uint8Array(n * 5)
  const view = new DataView(out.buffer)
  for (let p = 0; p < n; p++) {
    view.setUint16(p * 4, Math.round((c.x[p] ?? 0) * 65535), true)
    view.setUint16(p * 4 + 2, Math.round((c.y[p] ?? 0) * 65535), true)
  }
  out.set(c.role, n * 4)
  return out
}

/** Every feed as a pair of little-endian u32 point indices, from then to. */
export function wires({ city: c }: Blackout): Uint8Array {
  const total = c.feeds.reduce((sum, list) => sum + list.length, 0)
  const out = new Uint8Array(total * 8)
  const view = new DataView(out.buffer)
  let at = 0
  c.feeds.forEach((list, from) => {
    for (const to of list) {
      view.setUint32(at, from, true)
      view.setUint32(at + 4, to, true)
      at += 8
    }
  })
  return out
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

function binary(response: ServerResponse, value: Uint8Array): void {
  response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' })
  response.end(value)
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

export async function handle(found: Blackout, request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const route = `${request.method} ${path}`
  switch (route) {
    case 'GET /api/start':
      return json(response, start(found))
    case 'GET /api/layout':
      return binary(response, layout(found))
    case 'GET /api/wires':
      return binary(response, wires(found))
    case 'GET /api/trip':
      return json(response, await trip(found, (url.searchParams.get('stations') ?? '').split(',').filter(Boolean), budgetOf(url)))
    case 'GET /api/home':
      return json(response, await home(found, integer(url.searchParams.get('home'), 'home'), budgetOf(url)))
    case 'POST /api/tie':
      return json(response, await toggleTie(found, integer(url.searchParams.get('tie'), 'tie')))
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

export async function startBlackout(found: Blackout, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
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
    options: { port: { type: 'string', default: '4952' }, seed: { type: 'string', default: '7' }, size: { type: 'string', default: '90' } },
  })
  const port = integer(values.port, '--port')
  if (port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const found = await blackout(integer(values.seed, '--seed'), integer(values.size, '--size'))
  const { url } = await startBlackout(found, port)
  console.log(`Blackout on ${url}`)
}
