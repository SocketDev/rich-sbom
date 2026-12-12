import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GRAPH_QUERY_BUDGET, GraphQueryEngine } from '@socketsecurity/micrograph/graph-query'
import { graphCoreProblems, graphExtensionProblems } from '@socketsecurity/micrograph/graph-validate'

import { once } from '../demos/demo.ts'
import { SCOPES, SPEC, bitOf, siteOf } from './site.ts'
import { CAMPUS, NORTHGATE, campus } from './sites.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  GraphChain,
  GraphCrossingEntry,
  GraphListOptions,
  GraphQueryFailure,
  GraphQueryNode,
  GraphQueryPlan,
  GraphQueryResult,
  GraphQueryStats,
} from '@socketsecurity/micrograph/graph-query'
import type { Scope, Site, SiteDef } from './site.ts'

const HERE = new URL('./', import.meta.url)

export const CROSSINGS: readonly GraphCrossingEntry[] = ['matching', 'all']

const PEOPLE: GraphQueryNode = { op: 'follow', input: { op: 'nodes', kind: 'site' }, slot: 'people' }

const PEOPLE_GRANTS: GraphQueryNode = { op: 'follow', input: PEOPLE, slot: 'grants' }

/** Every access that names a place, so a source's graph holds every place it reaches. */
const PLACE_ACCESSES: GraphQueryNode = { op: 'listers', input: { op: 'nodes', kind: 'place' }, kind: 'access', slot: 'target' }

const ROOM: GraphQueryNode = { op: 'nodes', kind: 'place', field: 'name', match: { arg: 'param', name: 'room' }, exact: true }

function cardPaths(cross: GraphCrossingEntry, sources: GraphQueryNode, targets: GraphQueryNode): GraphQueryNode {
  return { op: 'graph', input: { op: 'paths', walk: 'card', cross, sources, targets } }
}

/** A holder source stands for its grants, so the engine joins a person to theirs. */
export function personQuery(cross: GraphCrossingEntry): GraphQueryNode {
  return cardPaths(cross, { op: 'nodes', kind: 'holder', field: 'name', match: { arg: 'param', name: 'who' }, exact: true }, PLACE_ACCESSES)
}

export function reachQuery(cross: GraphCrossingEntry): GraphQueryNode {
  return cardPaths(cross, PEOPLE_GRANTS, { op: 'listers', input: ROOM, kind: 'access', slot: 'target' })
}

export function roomQuery(cross: GraphCrossingEntry): GraphQueryNode {
  return { op: 'why', packages: ROOM, k: ROUTES, sources: PEOPLE_GRANTS, cross, total: true, bySource: true }
}

export function relationQuery(cross: GraphCrossingEntry): GraphQueryNode {
  return cardPaths(cross, PEOPLE, PLACE_ACCESSES)
}

function queries(cross: GraphCrossingEntry) {
  return { person: personQuery(cross), reach: reachQuery(cross), room: roomQuery(cross), relation: relationQuery(cross) }
}

const ROUTES = 2
const NAMES_SHOWN = 12

export const VIEW_LIMITS: GraphListOptions = { budget: GRAPH_QUERY_BUDGET, timeLimitMs: 2000 }

export type Ran = (result: GraphQueryResult) => void

type Plans = { readonly [query in keyof ReturnType<typeof queries>]: GraphQueryPlan }

export type Relation = {
  readonly run: Run
  readonly pairs: number
  readonly triples: number
  readonly jsonBytes: number
}

export type Keycards = {
  readonly name: string
  readonly bytes: number
  readonly engine: GraphQueryEngine
  readonly site: Omit<Site, 'text'>
  readonly plans: ReadonlyMap<GraphCrossingEntry, Plans>
  readonly relation: Map<GraphCrossingEntry, Promise<Relation>>
  readonly timings: { readonly writeMs: number; readonly validateMs: number; readonly engineMs: number }
}

function since(start: number): number {
  return performance.now() - start
}

export async function keycards(def: SiteDef): Promise<Keycards> {
  let at = performance.now()
  const { text, ...site } = await siteOf(def)
  const writeMs = since(at)
  const bytes = new TextEncoder().encode(text)
  at = performance.now()
  const core = await graphCoreProblems(SPEC, bytes)
  const problems = core.length ? core : (await graphExtensionProblems(SPEC, bytes)).problems
  const validateMs = since(at)
  if (problems.length) {
    throw new Error(`The site breaks ${problems.map(problem => problem.rule).join(', ')}`)
  }
  at = performance.now()
  const engine = new GraphQueryEngine(SPEC, bytes)
  const engineMs = since(at)
  const plans = new Map(
    CROSSINGS.map(cross => {
      const { person, reach, room, relation } = queries(cross)
      return [cross, { person: engine.compile(person), reach: engine.compile(reach), room: engine.compile(room), relation: engine.compile(relation) }]
    }),
  )
  return { name: def.name, bytes: bytes.length, engine, site, plans, relation: new Map(), timings: { writeMs, validateMs, engineMs } }
}

function plansOf(found: Keycards, cross: GraphCrossingEntry): Plans {
  const plans = found.plans.get(cross)
  if (plans === undefined) {
    throw new RangeError(`No crossing ${cross}`)
  }
  return plans
}

/**
 * Each source's places, each with the scopes of the reads whose blocks hold it: the grant that
 * opens a place gives its scope, and the crossing rule decides which grants a route reads.
 */
function* masksBySource(found: Keycards, result: GraphQueryResult): Generator<readonly [source: number, masks: Map<number, number>]> {
  if (!result.ok || result.value.sort !== 'graph') {
    return
  }
  const blocks = new Map<number, readonly number[]>()
  for (const item of result.value.graphs) {
    if ('read' in item) {
      blocks.set(item.read, item.nodes)
      continue
    }
    const masks = new Map<number, number>()
    for (const read of item.reads) {
      const bit = bitOf(scopeOf(found, read))
      for (const node of blocks.get(read) ?? []) {
        const placed = found.site.placeOfAccess.get(node)
        if (placed !== undefined) {
          masks.set(placed, (masks.get(placed) ?? 0) | bit)
        }
      }
    }
    yield [item.source, masks]
  }
}

function scopeOf(found: Keycards, grant: number): Scope {
  const scope = found.site.scopeOfGrant.get(grant)
  if (scope === undefined) {
    throw new Error(`No grant at ${grant}`)
  }
  return scope
}

function scopesIn(mask: number): Scope[] {
  return SCOPES.filter(scope => mask & bitOf(scope))
}

export type Run = GraphQueryStats & { readonly error?: GraphQueryFailure }

function runOf(result: GraphQueryResult): Run {
  return { ...result.stats, ...(result.ok ? {} : { error: result.error }) }
}

export type RunPlan = (plan: GraphQueryPlan, params: Readonly<Record<string, string>>) => Promise<GraphQueryResult>

export type PersonAnswer = { readonly who: string; readonly masks: readonly (readonly [place: number, mask: number])[]; readonly run: Run }

export async function person(found: Keycards, who: string, cross: GraphCrossingEntry, run: RunPlan): Promise<PersonAnswer> {
  const result = await run(plansOf(found, cross).person, { who })
  const [, masks] = masksBySource(found, result).next().value ?? [-1, new Map<number, number>()]
  return { who, masks: [...masks].sort(([a], [b]) => a - b), run: runOf(result) }
}

function viewRun(found: Keycards, ran: Ran): RunPlan {
  return async (plan, params) => {
    const result = await found.engine.run(plan, { ...VIEW_LIMITS, params })
    ran(result)
    return result
  }
}

/** A route's places and holders, and the scope of the grant that opens its last place. */
export type Route = { readonly scope: Scope; readonly names: readonly string[] }

export type RoomGrant = {
  readonly scope: Scope
  readonly mask: number
  readonly people: readonly string[]
  readonly more: number
  readonly total: string
  readonly routes: readonly Route[]
}

export type RoomAnswer = {
  readonly room: string
  readonly grants: readonly RoomGrant[]
  readonly people: number
  readonly runs: readonly Run[]
}

function nameOf(found: Keycards, node: number): string {
  const placed = found.site.placeOfAccess.get(node)
  const name = placed === undefined ? found.site.holderOfAccess.get(node) : found.site.places[placed]
  if (name === undefined) {
    throw new Error(`No access at ${node}`)
  }
  return name
}

function routeOf(found: Keycards, chains: readonly GraphChain[], id: number): Route {
  const names: string[] = []
  let read = -1
  let chain = chains[id]
  while (chain !== undefined) {
    names.push(nameOf(found, chain[1]))
    read = chain[0]
    chain = chain.length === 3 ? chains[chain[2]] : undefined
  }
  return { scope: scopeOf(found, read), names }
}

/**
 * Who holds which scopes on a room, by which grants, and the first routes of each. Sources are
 * people's own grants rather than people, so people who share a grant share its routes.
 */
export async function room(found: Keycards, name: string, cross: GraphCrossingEntry, run: RunPlan): Promise<RoomAnswer> {
  const plans = plansOf(found, cross)
  const reach = await run(plans.reach, { room: name })
  const why = await run(plans.room, { room: name })
  const at = found.site.places.indexOf(name)
  const routes = new Map<number, { readonly total: string; readonly routes: readonly Route[] }>()
  if (why.ok && why.value.sort === 'why') {
    const chains = why.value.listings.flatMap(listing => listing.chains)
    for (const listing of why.value.listings) {
      if (listing.source !== undefined) {
        routes.set(listing.source, { total: String(listing.total ?? 0), routes: listing.paths.map(id => routeOf(found, chains, id)) })
      }
    }
  }
  const grants: RoomGrant[] = []
  const people = new Set<string>()
  for (const [source, masks] of masksBySource(found, reach)) {
    const mask = masks.get(at) ?? 0
    if (!mask) {
      continue
    }
    const holders = found.site.peopleOfGrant.get(source) ?? []
    for (const holder of holders) {
      people.add(holder)
    }
    const listed = routes.get(source)
    grants.push({
      scope: scopeOf(found, source),
      mask,
      people: holders.slice(0, NAMES_SHOWN),
      more: Math.max(0, holders.length - NAMES_SHOWN),
      total: listed?.total ?? '0',
      routes: listed?.routes ?? [],
    })
  }
  return { room: name, grants, people: people.size, runs: [runOf(reach), runOf(why)] }
}

/** The relation person × room → scopes: its size, and the bytes of it written as JSON rows. */
export function relation(found: Keycards, cross: GraphCrossingEntry, run: RunPlan): Promise<Relation> {
  const known = found.relation.get(cross)
  if (known !== undefined) {
    return known
  }
  const sized = sizeRelation(found, cross, run)
  found.relation.set(cross, sized)
  void sized.then(
    answered => answered.run.error === undefined || found.relation.delete(cross),
    () => found.relation.delete(cross),
  )
  return sized
}

const utf8 = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

const ROW = '{"person":,"room":,"scopes":},'.length

async function sizeRelation(found: Keycards, cross: GraphCrossingEntry, run: RunPlan): Promise<Relation> {
  const result = await run(plansOf(found, cross).relation, {})
  const { places, parents, people, personAt } = found.site
  const zones = new Set(parents)
  const placeBytes = places.map(utf8)
  const masks = Array.from({ length: 1 << SCOPES.length }, (_, mask) => scopesIn(mask))
  const scopeBytes = masks.map(utf8)
  let pairs = 0
  let triples = 0
  let jsonBytes = 2
  for (const [source, reached] of masksBySource(found, result)) {
    const nameBytes = utf8(people[personAt.get(source) ?? -1]?.[0])
    let rooms = 0
    for (const [place, mask] of reached) {
      if (zones.has(place)) {
        continue
      }
      rooms++
      triples += masks[mask]?.length ?? 0
      jsonBytes += ROW + nameBytes + (placeBytes[place] ?? 0) + (scopeBytes[mask] ?? 0)
    }
    pairs += rooms
  }
  return { run: runOf(result), pairs, triples, jsonBytes: pairs ? jsonBytes - 1 : 2 }
}

function start(found: Keycards) {
  const { places, parents, order, people } = found.site
  return {
    name: found.name,
    places,
    parents,
    order,
    people,
    scopes: SCOPES,
    bytes: found.bytes,
    timings: found.timings,
    defaultMemoryLimit: found.engine.defaultMemoryLimit,
    limits: VIEW_LIMITS,
    queries: Object.fromEntries(CROSSINGS.map(cross => [cross, queries(cross)])),
  }
}

export type Sites = {
  readonly building: () => Promise<Keycards>
  campus(): Promise<Keycards>
  release(): void
}

export function sites(building: () => Promise<Keycards>): Sites {
  const fresh = () => once(() => keycards(campus(1, CAMPUS)))
  let held = fresh()
  return {
    building,
    campus: () => held(),
    release() {
      held = fresh()
    },
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/plan.js': ['plan.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function crossOf(text: string | null): GraphCrossingEntry {
  const cross = CROSSINGS.find(each => each === (text ?? 'matching'))
  if (cross === undefined) {
    throw new RangeError(`No crossing ${text}`)
  }
  return cross
}

function memory() {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

/** Serves the page and its API, `path` being the request's path below where the page is mounted. */
export async function handle(found: Sites, request: IncomingMessage, response: ServerResponse, path: string, ran: Ran = () => undefined): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const which = url.searchParams.get('site') ?? 'building'
  if (request.method === 'GET' && path.startsWith('/api/')) {
    if (which !== 'building' && which !== 'campus') {
      throw new RangeError(`No site ${which}`)
    }
    const cross = crossOf(url.searchParams.get('cross'))
    const site = await (which === 'campus' ? found.campus() : found.building())
    const run = viewRun(site, ran)
    if (path === '/api/start') {
      json(response, start(site))
      return
    }
    if (path === '/api/relation') {
      json(response, { ...(await relation(site, cross, run)), memory: memory() })
      return
    }
    if (path === '/api/person') {
      json(response, { ...(await person(site, url.searchParams.get('who') ?? '', cross, run)), memory: memory() })
      return
    }
    if (path === '/api/room') {
      json(response, { ...(await room(site, url.searchParams.get('name') ?? '', cross, run)), memory: memory() })
      return
    }
  }
  const file = request.method === 'GET' ? STATIC[path] : undefined
  if (file === undefined) {
    response.writeHead(404).end()
    return
  }
  const [name, type] = file
  const content = await readFile(new URL(name, HERE))
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(content)
}

export async function startKeycards(found: Sites, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  // Only this server's own names, so a page whose name rebinds to 127.0.0.1 cannot read its answers.
  const hosts = new Set<string>()
  const server = createServer((request, response) => {
    if (!hosts.has(request.headers.host ?? '')) {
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

export function building(): Promise<Keycards> {
  return keycards(NORTHGATE)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4970' } } })
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${values.port}`)
  }
  const built = await building()
  const { url } = await startKeycards(sites(() => Promise.resolve(built)), port)
  console.log(`Keycards on ${url}`)
}
