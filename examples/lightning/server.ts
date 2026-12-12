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

const HERE = new URL('./', import.meta.url)

const COLUMNS = 64
const LAYERS = 40
const SHADES = 40
const TOWERS = 4
const REPLACED = 0.06
const STRAIGHT = 0.8
const ASIDE = 0.22

const COLUMN_LIST = [...Array(COLUMNS).keys()]

type Random = () => number
type Point = readonly [x: number, y: number]

type Sky = {
  readonly text: string
  readonly points: readonly Point[]
  readonly links: readonly number[]
  readonly ground: readonly number[]
  readonly tops: readonly number[]
  readonly shades: readonly string[]
  readonly blocks: { readonly cells: number; readonly replacements: number; readonly bolts: number }
}

function randomOf(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(list: readonly T[], next: Random): T[] {
  const out = [...list]
  for (let at = out.length - 1; at > 0; at--) {
    const other = Math.floor(next() * (at + 1))
    const held = out[at]
    const swapped = out[other]
    if (held === undefined || swapped === undefined) {
      throw new Error('shuffled out of range')
    }
    out[at] = swapped
    out[other] = held
  }
  return out
}

function hex(hue: number, saturation: number, lightness: number): string {
  const a = saturation * Math.min(lightness, 1 - lightness)
  const channel = (n: number): string => {
    const k = (n + hue / 30) % 12
    const value = lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(value * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`
}

function shadesOf(count: number): string[] {
  const shades = Array.from({ length: count }, (_, k) => {
    const t = k / (count - 1)
    return hex(44 + 10 * t, Math.min(1, 3 * t), 1 - 0.45 * t)
  })
  return shades
}

function groundLayers(next: Random): number[] {
  const broad = next() * 6
  const fine = next() * 6
  const layers = Array.from({ length: COLUMNS }, (_, column) => {
    const hill = 3 + 2 * Math.sin(column * 0.13 + broad) + 1.2 * Math.sin(column * 0.37 + fine)
    return LAYERS - 1 - Math.round(hill)
  })
  const towers = new Set(shuffled([...layers.keys()], next).slice(0, TOWERS))
  return layers.map((layer, column) => (towers.has(column) ? layer - 5 - Math.floor(next() * 7) : layer))
}

export function sky(seed: number): Sky {
  const next = randomOf(seed)
  const groundAt = groundLayers(next)
  const groundOf = (column: number): number => {
    const layer = groundAt[column]
    if (layer === undefined) {
      throw new Error(`No column ${column}`)
    }
    return layer
  }
  const exists = (layer: number, column: number): boolean => column >= 0 && column < COLUMNS && layer <= groundOf(column)
  const id = (layer: number, column: number): number => layer * COLUMNS + column

  const order: number[] = []
  for (let layer = LAYERS - 1; layer >= 0; layer--) {
    const row = COLUMN_LIST.filter(column => exists(layer, column)).map(column => id(layer, column))
    order.push(...shuffled(row, next))
  }
  const position = new Map(order.map((cell, at) => [cell, at]))
  const at = (layer: number, column: number): number => {
    const found = position.get(id(layer, column))
    if (found === undefined) {
      throw new Error(`No cell at layer ${layer}, column ${column}`)
    }
    return found
  }

  const links: number[] = []
  const points: Point[] = []
  const cells = order.map(cell => {
    const layer = Math.floor(cell / COLUMNS)
    const column = cell % COLUMNS
    const ground = layer === groundOf(column)
    const x = (column + 0.5 + (next() - 0.5) * 0.8) / COLUMNS
    const y = (layer + 0.5 + (ground ? 0 : (next() - 0.5) * 0.7)) / LAYERS
    points.push([x, y])
    const name = `${layer}.${column}`
    if (ground) {
      return { n: name }
    }
    const down = [column - 1, column, column + 1].filter(
      to => exists(layer + 1, to) && next() < (to === column ? STRAIGHT : ASIDE),
    )
    const listed = (down.length ? down : [column]).map(to => at(layer + 1, to)).sort((a, b) => a - b)
    links.push(...listed.flatMap(to => [at(layer, column), to]))
    return { d: listed, n: name }
  })

  const shades = shadesOf(SHADES)
  const replacements: { f: number; t: number }[] = []
  const replacementAt = new Map<string, number>()
  const airBelowTop = order.filter(cell => {
    const layer = Math.floor(cell / COLUMNS)
    return layer > 0 && layer !== groundOf(cell % COLUMNS)
  })
  const bolts: { h: string; r?: number[]; s: number }[] = []
  for (const shade of shades) {
    const froms = new Set(airBelowTop.filter(() => next() < REPLACED))
    const listed: number[] = []
    for (const cell of froms) {
      const layer = Math.floor(cell / COLUMNS)
      const column = cell % COLUMNS
      const aside = [column - 2, column - 1, column + 1, column + 2].filter(to => exists(layer, to) && !froms.has(id(layer, to)))
      const to = aside[Math.floor(next() * aside.length)]
      if (to === undefined) {
        continue
      }
      const pair = { f: at(layer, column), t: at(layer, to) }
      const key = `${pair.f}:${pair.t}`
      const known = replacementAt.get(key) ?? replacements.push(pair) - 1
      replacementAt.set(key, known)
      listed.push(known)
    }
    listed.sort((a, b) => a - b)
    for (let column = 0; column < COLUMNS; column++) {
      bolts.push({ h: shade, ...(listed.length ? { r: listed } : {}), s: at(0, column) })
    }
  }

  const ground = groundAt.map((layer, column) => at(layer, column))
  const doc = {
    spec: 'lightning',
    version: 1,
    a: cells,
    r: replacements,
    b: bolts,
    s: [{ a: [...cells.keys()], b: [...bolts.keys()], g: [...ground].sort((a, b) => a - b), n: 'Storm' }],
  }
  return {
    text: JSON.stringify(doc),
    points,
    links,
    ground,
    tops: COLUMN_LIST.map(column => at(0, column)),
    shades,
    blocks: { cells: cells.length, replacements: replacements.length, bolts: bolts.length },
  }
}

const BRANCHES = 3
const BRANCH_CELLS = 7

const QUERY: GraphQueryNode = {
  op: 'shortest',
  k: 1,
  input: {
    op: 'paths',
    walk: 'strike',
    sources: {
      op: 'set',
      operation: 'intersect',
      left: { op: 'nodes', kind: 'bolt', field: 'shade', match: { arg: 'param', name: 'shade' }, exact: true },
      right: {
        op: 'listers',
        input: { op: 'nodes', kind: 'cell', field: 'name', match: { arg: 'param', name: 'top' }, exact: true },
        kind: 'bolt',
        slot: 'start',
      },
    },
    targets: { op: 'follow', input: { op: 'nodes', kind: 'sky' }, slot: 'ground' },
  },
}

type Memory = { readonly rss: number; readonly heapUsed: number }

export type Storm = {
  readonly sky: Sky
  readonly bytes: number
  readonly queries: GraphQueryEngine
  readonly plan: GraphQueryPlan
  readonly timings: { readonly validateMs: number; readonly buildMs: number }
  turn: Promise<unknown>
}

export type Runner = (plan: GraphQueryPlan, params: GraphQueryParams) => Promise<GraphQueryResult>

type Bolt = {
  readonly shade: string
  readonly ok: boolean
  readonly error?: string
  readonly stats: GraphQueryStats
  readonly paths: number
  readonly nodes: number
  readonly edges: number
  readonly main: readonly number[]
  readonly branches: readonly (readonly number[])[]
}

type Strike = {
  readonly column: number
  readonly top: string
  readonly wallMs: number
  readonly bolts: readonly Bolt[]
  readonly nodes: number
  readonly edges: number
  readonly memory: Memory
}

function since(start: number): number {
  return performance.now() - start
}

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

export async function storm(seed: number): Promise<Storm> {
  const spec = compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', HERE), 'utf8')))
  const generated = sky(seed)
  let at = performance.now()
  const problems = await validateGraph(spec, JSON.parse(generated.text))
  const validateMs = since(at)
  if (problems.length) {
    throw new Error(`The generated sky breaks ${problems.map(problem => problem.rule).join(', ')}`)
  }
  const bytes = new TextEncoder().encode(generated.text)
  at = performance.now()
  const queries = new GraphQueryEngine(spec, bytes)
  const buildMs = since(at)
  return {
    sky: generated,
    bytes: bytes.length,
    queries,
    plan: queries.compile(QUERY),
    timings: { validateMs, buildMs },
    turn: Promise.resolve(),
  }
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

// A listing is in path order per target only; the bolt's paths to all targets need one order.
function inPathOrder(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    return a.length - b.length
  }
  for (const [at, node] of a.entries()) {
    const other = b[at]
    if (other === undefined) {
      throw new Error('Two paths of one length differ in length')
    }
    if (node !== other) {
      return node - other
    }
  }
  return 0
}

function edgeCount(paths: readonly (readonly number[])[]): number {
  const edges = new Set<string>()
  for (const path of paths) {
    for (let at = 1; at < path.length; at++) {
      edges.add(`${path[at - 1]}>${path[at]}`)
    }
  }
  return edges.size
}

function branchesOf(main: readonly number[], others: readonly (readonly number[])[]): number[][] {
  const forks = new Set<string>()
  const branches: number[][] = []
  for (const path of others) {
    const leaves = path.findIndex((node, at) => node !== main[at])
    const fork = path.slice(leaves - 1, leaves + 1).join('>')
    if (leaves > 0 && !forks.has(fork)) {
      forks.add(fork)
      branches.push(path.slice(leaves - 1, leaves - 1 + BRANCH_CELLS))
    }
    if (branches.length === BRANCHES) {
      break
    }
  }
  return branches
}

function boltOf(shade: string, result: GraphQueryResult): { bolt: Bolt; paths: number[][] } {
  if (!result.ok || result.value.sort !== 'shortest') {
    const error = result.ok ? `answered ${result.value.sort}` : result.error.message
    return { bolt: { shade, ok: false, error, stats: result.stats, paths: 0, nodes: 0, edges: 0, main: [], branches: [] }, paths: [] }
  }
  const { listings } = result.value
  const chains = listings.flatMap(listing => listing.chains)
  const paths = listings.flatMap(listing => listing.paths.map(id => chained(chains, id))).sort(inPathOrder)
  const [main = [], ...others] = paths
  return {
    bolt: {
      shade,
      ok: true,
      stats: result.stats,
      paths: paths.length,
      nodes: new Set(paths.flat()).size,
      edges: edgeCount(paths),
      main,
      branches: branchesOf(main, others),
    },
    paths,
  }
}

// One strike at a time, across requests too: the engine queues runs, and a queued run's ms counts its wait.
export function strike(
  found: Storm,
  column: number,
  count: number,
  run: Runner = (plan, params) => found.queries.run(plan, { params }),
): Promise<Strike> {
  if (!Number.isInteger(column) || column < 0 || column >= COLUMNS || !Number.isInteger(count) || count < 1 || count > found.sky.shades.length) {
    return Promise.reject(new RangeError(`No strike at column ${column} with ${count} shades`))
  }
  const struck = found.turn.then(() => struckNow(found, column, count, run))
  found.turn = struck.catch(() => undefined)
  return struck
}

async function struckNow({ sky: { shades }, plan }: Storm, column: number, count: number, run: Runner): Promise<Strike> {
  const top = `0.${column}`
  const started = performance.now()
  const runs: { shade: string; result: GraphQueryResult }[] = []
  for (const shade of shades.slice(0, count)) {
    runs.push({ shade, result: await run(plan, { shade, top }) })
  }
  const wallMs = since(started)
  const answered = runs.map(({ shade, result }) => boltOf(shade, result))
  const every = answered.flatMap(({ paths }) => paths)
  return {
    column,
    top,
    wallMs,
    bolts: answered.map(({ bolt }) => bolt),
    nodes: new Set(every.flat()).size,
    edges: edgeCount(every),
    memory: memory(),
  }
}

function start({ sky: { points, links, ground, tops, shades, blocks }, bytes, queries, timings }: Storm) {
  return {
    points,
    links,
    ground,
    tops,
    shades: shades.length,
    blocks,
    bytes,
    timings,
    defaultMemoryLimit: queries.defaultMemoryLimit,
    query: QUERY,
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  const text = JSON.stringify(value)
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(text)
}

function integer(text: string | null, name: string): number {
  if (text === null || !/^-?\d+$/.test(text)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return Number(text)
}

// `path` is below where the page is mounted.
export async function handle(
  found: Storm,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  ran: (result: GraphQueryResult) => void = () => undefined,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  if (request.method === 'GET' && path === '/api/start') {
    json(response, start(found))
    return
  }
  if (request.method === 'GET' && path === '/api/strike') {
    const column = integer(url.searchParams.get('column'), 'column')
    const shades = integer(url.searchParams.get('shades'), 'shades')
    const run: Runner = async (plan, params) => {
      const result = await found.queries.run(plan, { params })
      ran(result)
      return result
    }
    json(response, await strike(found, column, shades, run))
    return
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

export async function startLightning(found: Storm, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4951' }, seed: { type: 'string', default: '7' } } })
  const port = integer(values.port, '--port')
  if (port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const { url } = await startLightning(await storm(integer(values.seed, '--seed')), port)
  console.log(`Lightning on ${url}`)
}
