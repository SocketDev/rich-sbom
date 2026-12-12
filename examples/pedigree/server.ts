import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { GraphOverlays } from '@socketsecurity/micrograph/overlay'

import { PEDIGREE, PEDIGREE_BUILT_INS, PEDIGREE_OVERLAYS, extract, pedigreeStore } from './extract.ts'
import { ERAS, HOUSES, lineage } from './realm.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GraphChain, GraphQueryParams, GraphQueryPlan, GraphQueryProblem, GraphQueryResult, GraphQueryStats } from '@socketsecurity/micrograph/graph-query'
import type { Role } from './realm.ts'
import type { ExtractReport } from './extract.ts'

const HERE = new URL('./', import.meta.url)

export const LINES_K = 6
export const RINGS = { min: 3, max: 11, shown: 7 }
const LIMITS = { budget: 50_000_000, timeLimitMs: 2_000, memoryLimit: 128 * 2 ** 20 }

const CENTRE = Q.named('person', 'id', Q.param('person'))
const ANCESTOR = Q.named('person', 'id', Q.param('ancestor'))
// A count is linear in the graph per target (query language §4.4), so it asks only for the ancestors the fan shows.
const SHOWN = (rings: number) => Q.paths('descent', CENTRE, Q.steps('descent', CENTRE, rings))
const LINES = Q.paths('descent', CENTRE, ANCESTOR).shortest(LINES_K)

// flag: 2 incomplete, 1 unresolved, 0 neither; house and era index HOUSES and ERAS.
export type Person = readonly [id: string, label: string | null, flag: 0 | 1 | 2, house: number | null, era: number, chronicle: string | null]

type Shown = { readonly graph: GraphQueryPlan; readonly count: GraphQueryPlan }

export type Pedigree = {
  readonly bytes: number
  readonly people: readonly Person[]
  readonly index: ReadonlyMap<string, number>
  readonly roles: ReadonlyMap<number, ReadonlyMap<number, readonly Role[]>>
  readonly report: ExtractReport
  readonly queries: GraphQueryEngine
  readonly lines: GraphQueryPlan
  readonly shown: Map<number, Shown>
  readonly timings: { readonly loadMs: number; readonly engineMs: number }
  turn: Promise<unknown>
}

function since(start: number): number {
  return performance.now() - start
}

export async function pedigree(text: string, report: ExtractReport): Promise<Pedigree> {
  let started = performance.now()
  const bytes = new TextEncoder().encode(text)
  const store = pedigreeStore()
  const numbering = await store.loadWritten(bytes)
  const overlays = await GraphOverlays.read(store, JSON.parse(text), PEDIGREE_OVERLAYS, PEDIGREE_BUILT_INS)
  const kind = PEDIGREE.kindIndex.get('person')
  if (kind === undefined) {
    throw new Error('The spec has no person kind')
  }
  const people: Person[] = []
  const roles = new Map<number, Map<number, Role[]>>()
  for (const node of numbering.tableOf(kind)) {
    const position = numbering.position(node)
    if (position !== people.length) {
      throw new Error('People are not the first node block')
    }
    const id = store.identity(node, 'id')
    if (id === undefined) {
      throw new Error(`Person ${position} has no id`)
    }
    const flags = store.flagsOf(node)
    const house = overlays.get('house', [node])
    people.push([
      id,
      overlays.get('label', [node]) ?? null,
      flags.includes('incomplete') ? 2 : flags.includes('unresolved') ? 1 : 0,
      house === undefined ? null : indexOf(HOUSES, house, 'house'),
      indexOf(ERAS, known(overlays.get('era', [node]), `the era of ${id}`), 'era'),
      overlays.get('chronicle', [node]) ?? null,
    ])
    const out = new Map<number, Role[]>()
    for (const parent of store.targetsOf(node, 0)) {
      out.set(numbering.position(parent), overlays.all('role', [node, parent]))
    }
    roles.set(position, out)
  }
  const loadMs = since(started)
  started = performance.now()
  const queries = new GraphQueryEngine(PEDIGREE, bytes)
  const engineMs = since(started)
  return {
    bytes: bytes.length,
    people,
    index: new Map(people.map(([id], position) => [id, position])),
    roles,
    report,
    queries,
    lines: queries.compile(LINES),
    shown: new Map(),
    timings: { loadMs, engineMs },
    turn: Promise.resolve(),
  }
}

function indexOf(table: readonly { readonly name: string }[], name: string, what: string): number {
  const index = table.findIndex(entry => entry.name === name)
  if (index < 0) {
    throw new Error(`No ${what} ${name}`)
  }
  return index
}

/** The houses' lineage from `seed`, built and loaded. */
export async function generated(seed?: number, generations?: number): Promise<Pedigree> {
  const { text, report } = await extract(lineage(seed, generations))
  return pedigree(text, report)
}

// One request at a time: the engine queues runs, and a queued run's ms counts its wait.
function inTurn<T>(found: Pedigree, run: () => Promise<T>): Promise<T> {
  const done = found.turn.then(run)
  found.turn = done.catch(() => undefined)
  return done
}

type Run = { readonly stats: GraphQueryStats; readonly error?: string }

export type Runner = (plan: GraphQueryPlan, params: GraphQueryParams) => Promise<GraphQueryResult>

export function standalone(found: Pedigree, ran: (result: GraphQueryResult) => void = () => undefined): Runner {
  return async (plan, params) => {
    const result = await found.queries.run(plan, { ...LIMITS, params })
    ran(result)
    return result
  }
}

function shownPlans(found: Pedigree, rings: number): Shown {
  if (!Number.isInteger(rings) || rings < RINGS.min || rings > RINGS.max) {
    throw new RangeError(`rings takes ${RINGS.min} to ${RINGS.max}, not ${rings}`)
  }
  let plans = found.shown.get(rings)
  if (plans === undefined) {
    plans = { graph: found.queries.compile(SHOWN(rings).graph()), count: found.queries.compile(SHOWN(rings).count()) }
    found.shown.set(rings, plans)
  }
  return plans
}

function runOf(result: GraphQueryResult): Run {
  return result.ok ? { stats: result.stats } : { stats: result.stats, error: result.error.message }
}

export function personAt(found: Pedigree, position: number): Person {
  const entry = found.people[position]
  if (entry === undefined) {
    throw new RangeError(`No person ${position}`)
  }
  return entry
}

function idAt(found: Pedigree, person: number): string {
  return personAt(found, person)[0]
}

function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`No ${what}`)
  }
  return value
}

function rolesOf(found: Pedigree, child: number, parent: number): readonly Role[] {
  return known(known(found.roles.get(child), `roles of person ${child}`).get(parent), `roles of ${child} to ${parent}`)
}

function caveat(problems: readonly GraphQueryProblem[]): { readonly unresolved: number; readonly incomplete: number } {
  const of = (kind: GraphQueryProblem['kind']) => problems.filter(problem => problem.kind === kind).reduce((sum, { nodes }) => sum + nodes.length, 0)
  return { unresolved: of('unresolved'), incomplete: of('incomplete') }
}

// The ancestors within `rings` generations, over every line to them, however long.
export function centre(found: Pedigree, person: number, rings: number, run: Runner = standalone(found)) {
  const id = idAt(found, person)
  const shown = shownPlans(found, rings)
  return inTurn(found, async () => {
    const graph = await run(shown.graph, { person: id })
    const count = await run(shown.count, { person: id })
    const links: [child: number, parent: number, roles: readonly Role[]][] = []
    if (graph.ok && graph.value.sort === 'graph') {
      for (const item of graph.value.graphs) {
        if (!('nodes' in item)) {
          continue
        }
        for (const [from, to] of item.edges) {
          const child = item.nodes[from]
          const parent = item.nodes[to]
          if (child === undefined || parent === undefined) {
            throw new Error('A graph edge names no node')
          }
          links.push([child, parent, rolesOf(found, child, parent)])
        }
      }
    }
    const sorted = count.ok && count.value.sort === 'count' ? [...count.value.counts].sort((a, b) => (b.count > a.count ? 1 : b.count < a.count ? -1 : a.target - b.target)) : []
    const counts: [ancestor: number, count: string][] = sorted.map(({ target, count: lines }) => [target, String(lines)])
    return {
      person,
      rings,
      own: [...known(found.roles.get(person), `roles of person ${person}`)],
      links,
      counts,
      runs: { graph: runOf(graph), count: runOf(count) },
      caveat: caveat(count.problems),
      memory: memory(),
    }
  })
}

export function lines(found: Pedigree, person: number, ancestor: number, run: Runner = standalone(found)) {
  const params = { person: idAt(found, person), ancestor: idAt(found, ancestor) }
  return inTurn(found, async () => {
    const result = await run(found.lines, params)
    const paths: number[][] = []
    if (result.ok && result.value.sort === 'shortest') {
      const { listings } = result.value
      const chains = listings.flatMap(listing => listing.chains)
      for (const { paths: firsts } of listings) {
        for (const first of firsts) {
          paths.push([person, ...chained(chains, first)])
        }
      }
    }
    return { person, ancestor, paths, run: runOf(result), memory: memory() }
  })
}

// Chain ids run across a value's listings (query language §6).
function chained(chains: readonly GraphChain[], id: number): number[] {
  const nodes: number[] = []
  for (let at: number | undefined = id; at !== undefined; ) {
    const chain: GraphChain | undefined = chains[at]
    if (chain === undefined) {
      throw new Error(`No chain ${at}`)
    }
    nodes.push(chain[1])
    at = chain.length === 3 ? chain[2] : undefined
  }
  return nodes
}

type Memory = { readonly rss: number; readonly heapUsed: number }

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

export function rootOf(found: Pedigree): number {
  return known(found.index.get(found.report.root), `the root ${found.report.root}`)
}

function start(found: Pedigree) {
  const { report } = found
  const root = rootOf(found)
  return {
    bytes: found.bytes,
    people: found.people,
    centre: root,
    report: {
      seed: report.seed,
      people: report.people,
      generations: report.generations,
      edges: report.edges,
      incomplete: report.incomplete.length,
      unknownParent: report.unknownParent.length,
      twoFathers: report.twoFathers.length,
      twoMothers: report.twoMothers.length,
      fatherAndMother: report.fatherAndMother.length,
      bothRoles: report.bothRoles.length,
    },
    houses: HOUSES.map(({ name, realm, colour, crest }) => ({ name, realm, colour, crest })),
    eras: ERAS.map(({ name }) => name),
    timings: found.timings,
    k: LINES_K,
    rings: RINGS,
    queries: { graph: SHOWN(RINGS.shown).graph().node, count: SHOWN(RINGS.shown).count().node, lines: LINES.node },
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/fan.js': ['fan.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function integer(value: string | null, name: string): number {
  if (value === null || !/^\d+$/.test(value)) {
    throw new RangeError(`${name} takes a whole number, not ${value}`)
  }
  return Number(value)
}

// `path` is below where the page is mounted.
export async function route(found: Pedigree, request: IncomingMessage, response: ServerResponse, path: string, run: Runner = standalone(found)): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const param = (name: string) => integer(url.searchParams.get(name), name)
  if (request.method === 'GET' && path === '/api/start') {
    json(response, start(found))
    return
  }
  if (request.method === 'GET' && path === '/api/centre') {
    json(response, await centre(found, param('person'), param('rings'), run))
    return
  }
  if (request.method === 'GET' && path === '/api/lines') {
    json(response, await lines(found, param('person'), param('ancestor'), run))
    return
  }
  const file = request.method === 'GET' ? STATIC[path] : undefined
  if (file === undefined) {
    response.writeHead(404).end()
    return
  }
  const [name, type] = file
  const body = await readFile(new URL(name, HERE))
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(body)
}

export async function startPedigree(found: Pedigree, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    route(found, request, response, new URL(request.url ?? '/', 'http://localhost').pathname).catch((error: unknown) => {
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4972' } } })
  const { url } = await startPedigree(await generated(), integer(values.port, '--port'))
  console.log(`Pedigree Collapse on ${url}`)
}
