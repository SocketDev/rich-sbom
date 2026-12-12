import { access, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'

import { chargeOf, once } from '../demos/demo.ts'
import { galaxyFile, writeGalaxy } from './generate.ts'
import { fleets, place, plane, shape, systemName } from './shape.ts'

import type { GraphChain, GraphCount, GraphQueryFailure, GraphQueryPlan, GraphQueryStats, GraphQueryValue } from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'
import type { Charge, TileLimits } from '../demos/demo.ts'
import type { Fleet, Shape } from './shape.ts'

const HERE = new URL('./', import.meta.url)
export const DOCUMENTS = fileURLToPath(new URL('../../out/galaxy', import.meta.url))
export const SIZES = [50_000, 300_000, 1_000_000, 3_000_000] as const
export const SEED = 1

const MAX_CHUNK_BYTES = 16_384
const SAMPLE_MS = 25
const ROUTES = 4

export type Direction = 'down' | 'up'

const system = Q.named('system', 'name', Q.param('system'))
const portSystem = Q.named('system', 'name', Q.param('port'))
const destination = Q.named('system', 'name', Q.param('to'))
const fleetsAt = portSystem.listers('port', 'fleet')

const QUERIES = {
  down: { query: Q.steps('flight', system), text: 'steps(flight, named(system, name, $system))' },
  up: { query: Q.reverseSteps('flight', system), text: 'reverseSteps(flight, named(system, name, $system))' },
  count: {
    query: Q.paths('flight', fleetsAt, destination).count(),
    text: 'count(paths(flight, listers(named(system, name, $port), fleet, port), named(system, name, $to)))',
  },
  shortest: {
    query: Q.paths('flight', fleetsAt, destination).shortest(ROUTES),
    text: `shortest(k: ${ROUTES}, paths(flight, listers(named(system, name, $port), fleet, port), named(system, name, $to)))`,
  },
  open: {
    query: destination.intersect(Q.steps('flight', portSystem)),
    text: 'intersect(named(system, name, $to), steps(flight, named(system, name, $port)))',
  },
}

export const QUERY_TEXTS = Object.values(QUERIES).map(({ text }) => text)

type Plans = { readonly [name in keyof typeof QUERIES]: GraphQueryPlan }

export const galaxySpec = once(async (): Promise<GraphSpec> => compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', HERE), 'utf8'))))

export type Galaxy = {
  readonly target: number
  readonly shape: Shape
  readonly file: string
  readonly bytes: number
  readonly fleets: readonly Fleet[]
  // The fleet block's first position: systems, then rules, then fleets.
  readonly fleetStart: number
  // Two float32s per position: where each system sits in the plane.
  readonly plane: Float32Array
  readonly queries: GraphQueryEngine
  readonly plans: Plans
  readonly opening: { readonly generateMs?: number; readonly readMs: number; readonly engineMs: number; readonly rssBefore: number; readonly rssAfter: number }
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  )
}

export async function openGalaxy(target: number, dir = DOCUMENTS, seed = SEED): Promise<Galaxy> {
  const file = galaxyFile(dir, target, seed)
  let generateMs: number | undefined
  if (!(await exists(file))) {
    const started = performance.now()
    await writeGalaxy(file, target, seed)
    generateMs = performance.now() - started
  }
  const spec = await galaxySpec()
  globalThis.gc?.()
  const rssBefore = process.memoryUsage.rss()
  let started = performance.now()
  const document = await readFile(file)
  const readMs = performance.now() - started
  started = performance.now()
  const queries = new GraphQueryEngine(spec, document)
  const engineMs = performance.now() - started
  const bytes = document.length
  const galaxy = shape(target, seed)
  const { rules, fleets: listed } = fleets(galaxy)
  const plans: Plans = {
    down: queries.compile(QUERIES.down.query),
    up: queries.compile(QUERIES.up.query),
    count: queries.compile(QUERIES.count.query),
    shortest: queries.compile(QUERIES.shortest.query),
    open: queries.compile(QUERIES.open.query),
  }
  globalThis.gc?.()
  return {
    target,
    shape: galaxy,
    file,
    bytes,
    fleets: listed,
    fleetStart: galaxy.systems + rules.length,
    plane: plane(galaxy),
    queries,
    plans,
    opening: { ...(generateMs === undefined ? {} : { generateMs }), readMs, engineMs, rssBefore, rssAfter: process.memoryUsage.rss() },
  }
}

export function nameOf(galaxy: Galaxy, at: number): string {
  const { ring, slot } = place(galaxy.shape, at)
  return systemName(ring, slot)
}

export type Limits = TileLimits

export function paramsOf(galaxy: Galaxy, star: number): { readonly system: string } {
  return { system: nameOf(galaxy, star) }
}

export type Line =
  | { readonly type: 'chunk'; readonly nodes: readonly number[]; readonly at: number }
  | { readonly type: 'rss'; readonly rss: number; readonly at: number }
  | {
      readonly type: 'end'
      readonly ok: boolean
      readonly error?: GraphQueryFailure
      readonly stats: GraphQueryStats
      readonly totalMs: number
      readonly rssBefore: number
      readonly rss: number
      readonly peakRss: number
    }

export type Listed = { readonly ok: true; readonly nodes: readonly number[] } | { readonly ok: false; readonly error: GraphQueryFailure; readonly stats: GraphQueryStats }

// An all-but answer names its universe; listing it is a run of its own, under the same limits.
export async function listed(value: GraphQueryValue, limits: Limits, ran: (charge: Charge) => void): Promise<Listed> {
  if (value.sort !== 'nodes') {
    throw new Error(`Expected nodes, not ${value.sort}`)
  }
  if (!value.complemented) {
    return { ok: true, nodes: value.nodes }
  }
  if (value.universe === undefined) {
    throw new Error('An all-but answer names its universe')
  }
  const listing = await value.universe.nodes(limits)
  ran(chargeOf(listing))
  if (!listing.ok) {
    return { ok: false, error: listing.error, stats: listing.stats }
  }
  const left = new Set(value.nodes)
  return { ok: true, nodes: listing.value.filter(node => !left.has(node)) }
}

export async function* reach(
  galaxy: Galaxy,
  star: number,
  direction: Direction,
  limits: Limits,
  ran: (charge: Charge) => void = () => undefined,
  live: () => boolean = () => true,
): AsyncGenerator<Line> {
  const params = paramsOf(galaxy, star)
  const rssBefore = process.memoryUsage.rss()
  const started = performance.now()
  const samples: Line[] = []
  let peakRss = rssBefore
  const sampler = setInterval(() => {
    const rss = process.memoryUsage.rss()
    peakRss = Math.max(peakRss, rss)
    samples.push({ type: 'rss', rss, at: performance.now() - started })
  }, SAMPLE_MS)
  const end = (stats: GraphQueryStats, error?: GraphQueryFailure): Line => {
    const rss = process.memoryUsage.rss()
    const totalMs = performance.now() - started
    return { type: 'end', ok: error === undefined, ...(error === undefined ? {} : { error }), stats, totalMs, rssBefore, rss, peakRss: Math.max(peakRss, rss) }
  }
  try {
    for await (const chunk of galaxy.queries.stream(galaxy.plans[direction], { params, ...limits, maxChunkBytes: MAX_CHUNK_BYTES })) {
      yield* samples.splice(0)
      if (chunk.chunk === 'items') {
        const items = await listed(chunk.value, limits, ran)
        if (!items.ok) {
          yield end(items.stats, items.error)
          return
        }
        yield { type: 'chunk', nodes: items.nodes, at: performance.now() - started }
        if (!live()) {
          return
        }
        continue
      }
      ran(chunk.status === 'ok' ? { stats: chunk.stats } : { stats: chunk.stats, error: chunk.error })
      yield chunk.status === 'ok' ? end(chunk.stats) : end(chunk.stats, chunk.error)
    }
  } finally {
    clearInterval(sampler)
  }
}

// No route: `unreachable` when no lane leads there even without blockades, `blocked` when only this faction's do.
export type NoRoute = 'unreachable' | 'blocked'

export type FactionRoutes = { readonly faction: string; readonly count: string; readonly routes: readonly (readonly number[])[]; readonly none?: NoRoute }

export type Flight =
  | { readonly ok: true; readonly factions: readonly FactionRoutes[]; readonly stats: readonly GraphQueryStats[] }
  | { readonly ok: false; readonly error: GraphQueryFailure; readonly stats: readonly GraphQueryStats[] }

function chained(chains: readonly GraphChain[], id: number): number[] {
  const nodes: number[] = []
  let chain = chains[id]
  while (chain !== undefined) {
    nodes.push(chain[1])
    chain = chain.length === 3 ? chains[chain[2]] : undefined
  }
  return nodes
}

export async function flight(galaxy: Galaxy, port: number, to: number, limits: Limits, ran: (charge: Charge) => void = () => undefined): Promise<Flight> {
  const based = galaxy.fleets.flatMap((fleet, at) => (fleet.port === port ? [{ fleet: galaxy.fleetStart + at, faction: fleet.faction }] : []))
  if (!based.length) {
    throw new RangeError(`No fleet is based at ${port}`)
  }
  const params = { port: nameOf(galaxy, port), to: nameOf(galaxy, to) }
  const counted = await galaxy.queries.run(galaxy.plans.count, { params, ...limits })
  ran(counted)
  if (!counted.ok) {
    return { ok: false, error: counted.error, stats: [counted.stats] }
  }
  const shortest = await galaxy.queries.run(galaxy.plans.shortest, { params, ...limits })
  ran(shortest)
  if (!shortest.ok) {
    return { ok: false, error: shortest.error, stats: [counted.stats, shortest.stats] }
  }
  if (counted.value.sort !== 'count' || shortest.value.sort !== 'shortest') {
    throw new Error(`Flight answered ${counted.value.sort} and ${shortest.value.sort}`)
  }
  const counts = new Map<number, GraphCount>(counted.value.counts.map(({ source, count }) => [source, count]))
  const stats = [counted.stats, shortest.stats]
  let none: NoRoute | undefined
  if (based.some(({ fleet }) => !((counts.get(fleet) ?? 0) > 0))) {
    const open = await galaxy.queries.run(galaxy.plans.open, { params, ...limits })
    ran(open)
    stats.push(open.stats)
    if (!open.ok) {
      return { ok: false, error: open.error, stats }
    }
    const unblocked = await listed(open.value, limits, ran)
    if (!unblocked.ok) {
      return { ok: false, error: unblocked.error, stats: [...stats, unblocked.stats] }
    }
    none = unblocked.nodes.length ? 'blocked' : 'unreachable'
  }
  const chains = shortest.value.listings.flatMap(listing => listing.chains)
  const routes = new Map(shortest.value.listings.map(listing => [listing.source, listing.paths.map(path => chained(chains, path))]))
  return {
    ok: true,
    factions: based.map(({ fleet, faction }) => {
      const count = counts.get(fleet) ?? 0
      return { faction, count: String(count), routes: routes.get(fleet) ?? [], ...(!(count > 0) && none !== undefined ? { none } : {}) }
    }),
    stats,
  }
}

