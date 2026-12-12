import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'
import { graphCoreProblems } from '@socketsecurity/micrograph/graph-validate'

import { chargeOf } from '../demos/demo.ts'
import { SEA_OUTLET, terrain } from './terrain.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  GraphCount,
  GraphQueryChunk,
  GraphQueryFailure,
  GraphQueryParams,
  GraphQueryPlan,
  GraphQueryResult,
  GraphQueryStats,
} from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'
import type { Charge } from '../demos/demo.ts'
import type { Terrain } from './terrain.ts'

const HERE = new URL('./', import.meta.url)

const SIZES = {
  small: { width: 192, height: 120 },
  medium: { width: 384, height: 240 },
  large: { width: 768, height: 480 },
  huge: { width: 1536, height: 960 },
  vast: { width: 3072, height: 1920 },
} as const

type Size = keyof typeof SIZES

function isSize(name: string): name is Size {
  return Object.hasOwn(SIZES, name)
}

const CLOUD = 'cloud'
const SEA = 'sea'
const FLOW_CHUNK_BYTES = 1 << 18

const cloud = Q.named('site', 'name', CLOUD).listers('site', 'cell')
const sea = Q.named('site', 'name', SEA).listers('site', 'cell')
const here = Q.named('site', 'name', Q.param('cell')).listers('site', 'cell')
const rained = cloud.listers('up', 'cell')

const QUERIES = {
  flow: Q.paths('rain', Q.nodes('cell'), cloud).count(),
  streams: Q.paths('rain', sea, rained).graph(),
  catchment: Q.steps('rain', here).except(cloud).union(here),
  route: Q.reverseSteps('rain', here).except(sea),
  arriving: Q.paths('rain', here, cloud).count(),
  lake: Q.dropped(Q.named('site', 'name', Q.param('cells')), { sources: sea }),
  landlocked: Q.nodes('cell').except(Q.steps('rain', sea)).except(sea).except(cloud),
  wet: rained,
}

type Plans = { readonly [name in keyof typeof QUERIES]: GraphQueryPlan }

type Run = (plan: GraphQueryPlan, params?: GraphQueryParams) => Promise<GraphQueryResult>

export type World = {
  readonly terrain: Terrain
  readonly rain: Uint8Array
  // Per grid cell, 1 where a dam or landslide stops water leaving it.
  readonly blocked: Uint8Array
  readonly bytes: number
  readonly engine: GraphQueryEngine
  readonly plans: Plans
  // Cell positions start after the sites; the cloud is the first cell and the sea the last.
  readonly offset: number
  readonly timings: { readonly documentMs: number; readonly validateMs: number; readonly buildMs: number }
}

let compiled: Promise<GraphSpec> | undefined

function rainSpec(): Promise<GraphSpec> {
  compiled ??= readFile(new URL('spec.json', HERE), 'utf8').then(text => compileGraphSpec(JSON.parse(text)))
  return compiled
}

// Highest first: the spec allows no forward `up` references.
export function documentOf(land: Terrain, rain: Uint8Array, blocked: Uint8Array): Uint8Array {
  const { cells, rank, outlet } = land
  const count = cells.length
  const sea = count + 1
  const firsts = new Int32Array(count + 3)
  const into = (at: number): number => {
    const to = outlet[at] ?? SEA_OUTLET
    return to === SEA_OUTLET ? sea : (rank[to] ?? 0) + 1
  }
  for (let at = 0; at < count; at++) {
    if (!blocked[cells[at] ?? 0]) {
      const to = into(at)
      firsts[to + 1] = (firsts[to + 1] ?? 0) + 1
    }
  }
  for (let at = 0; at < count + 2; at++) {
    firsts[at + 1] = (firsts[at + 1] ?? 0) + (firsts[at] ?? 0)
  }
  const listed = new Int32Array(firsts[count + 2] ?? 0)
  const filled = firsts.slice()
  for (let at = 0; at < count; at++) {
    if (!blocked[cells[at] ?? 0]) {
      const to = into(at)
      const next = filled[to] ?? 0
      listed[next] = at + 1
      filled[to] = next + 1
    }
  }
  const records = ['{"s":0}']
  for (let at = 1; at <= sea; at++) {
    const up: (string | number)[] = at !== sea && rain[cells[at - 1] ?? 0] === 1 ? ['0'] : []
    for (let k = firsts[at] ?? 0; k < (firsts[at + 1] ?? 0); k++) {
      up.push(listed[k] ?? 0)
    }
    records.push(up.length ? `{"s":${at},"u":[${up.join(',')}]}` : `{"s":${at}}`)
  }
  return new TextEncoder().encode(`{"spec":"rain","version":1,"s":[${sitesOf(land)}],"c":[${records.join(',')}]}`)
}

const sited = new WeakMap<Terrain, string>()

function sitesOf(land: Terrain): string {
  let sites = sited.get(land)
  if (sites === undefined) {
    sites = [`{"n":"${CLOUD}"}`, ...Array.from(land.cells, cell => `{"n":"${cell}"}`), `{"n":"${SEA}"}`].join(',')
    sited.set(land, sites)
  }
  return sites
}

function since(start: number): number {
  return performance.now() - start
}

export async function world(land: Terrain, rain: Uint8Array, blocked: Uint8Array = new Uint8Array(land.width * land.height)): Promise<World> {
  const spec = await rainSpec()
  let at = performance.now()
  const bytes = documentOf(land, rain, blocked)
  const documentMs = since(at)
  at = performance.now()
  const problems = await graphCoreProblems(spec, bytes)
  const validateMs = since(at)
  if (problems.length) {
    throw new Error(`The generated terrain breaks ${problems.map(problem => `${problem.rule} ${problem.detail}`).join(', ')}`)
  }
  at = performance.now()
  const engine = new GraphQueryEngine(spec, bytes)
  const buildMs = since(at)
  const plans: Plans = {
    flow: engine.compile(QUERIES.flow),
    streams: engine.compile(QUERIES.streams),
    catchment: engine.compile(QUERIES.catchment),
    route: engine.compile(QUERIES.route),
    arriving: engine.compile(QUERIES.arriving),
    lake: engine.compile(QUERIES.lake),
    landlocked: engine.compile(QUERIES.landlocked),
    wet: engine.compile(QUERIES.wet),
  }
  return {
    terrain: land,
    rain,
    blocked,
    bytes: bytes.length,
    engine,
    plans,
    offset: land.cells.length + 2,
    timings: { documentMs, validateMs, buildMs },
  }
}

export function rainDisc(land: Terrain, cx: number, cy: number, reach: number): Uint8Array {
  const { width, height, cells } = land
  const rain = new Uint8Array(width * height)
  for (const cell of cells) {
    const x = cell % width
    if (Math.hypot(x - cx, (cell - x) / width - cy) <= reach) {
      rain[cell] = 1
    }
  }
  return rain
}

function storm(land: Terrain): Uint8Array {
  const summit = land.cells[0] ?? 0
  const sx = summit % land.width
  return rainDisc(land, sx, (summit - sx) / land.width, land.width / 5)
}

export async function island(size: Size, seed: number): Promise<World> {
  const { width, height } = SIZES[size]
  const land = terrain(width, height, seed)
  return world(land, storm(land))
}

/** The grid cell of a cell position, or -1 for the cloud and the sea. */
function gridOf({ terrain: { cells }, offset }: World, position: number): number {
  return cells[position - offset - 1] ?? -1
}

function isSea({ terrain: { cells }, offset }: World, position: number): boolean {
  return position === offset + cells.length + 1
}

function runner(found: World, ran: (charge: Charge) => void = () => undefined): Run {
  return async (plan, params) => {
    const result = await found.engine.run(plan, params === undefined ? {} : { params })
    ran(chargeOf(result))
    return result
  }
}

// On a forest a count is at most the land cells, so it is exact as a number.
function cellsOf(count: GraphCount): number {
  return Number(count)
}

type Counted = { readonly cells: number[]; readonly counts: number[]; readonly sea?: number }

export function countsOf(found: World, counts: readonly { readonly source: number; readonly count: GraphCount }[]): Counted {
  const cells: number[] = []
  const numbers: number[] = []
  let sea: number | undefined
  for (const { source, count } of counts) {
    if (isSea(found, source)) {
      sea = cellsOf(count)
    } else {
      cells.push(gridOf(found, source))
      numbers.push(cellsOf(count))
    }
  }
  return sea === undefined ? { cells, counts: numbers } : { cells, counts: numbers, sea }
}

type FlowPart = { readonly cells: number[]; readonly counts: number[] } | { readonly end: FlowEnd }

type FlowEnd = {
  readonly ok: boolean
  readonly error?: GraphQueryFailure
  readonly stats: GraphQueryStats
  readonly items: number
  readonly sea: number
  readonly most: number
}

export async function* flow(found: World): AsyncGenerator<FlowPart, void, undefined> {
  let items = 0
  let seaCount = 0
  let most = 0
  let end: GraphQueryChunk | undefined
  for await (const chunk of found.engine.stream(found.plans.flow, { maxChunkBytes: FLOW_CHUNK_BYTES })) {
    if (chunk.chunk === 'end') {
      end = chunk
      break
    }
    if (chunk.value.sort !== 'count') {
      throw new Error(`The flow answered ${chunk.value.sort}`)
    }
    items += chunk.value.counts.length
    const { cells, counts, sea: seaHere } = countsOf(found, chunk.value.counts)
    seaCount = seaHere ?? seaCount
    most = counts.reduce((top, count) => Math.max(top, count), most)
    yield { cells, counts }
  }
  if (end === undefined || end.chunk !== 'end') {
    throw new Error('The flow stream ended without an end')
  }
  yield {
    end: {
      ok: end.status === 'ok',
      ...(end.status === 'error' ? { error: end.error } : {}),
      stats: end.stats,
      items,
      sea: seaCount,
      most,
    },
  }
}

type Answered<T> = { readonly value?: T; readonly ran: Charge }

// Each downhill step the rain takes to the sea, as [from, to] grid cells; to is -1 for the sea.
export async function streams(found: World, run: Run = runner(found)): Promise<Answered<number[]>> {
  const result = await run(found.plans.streams)
  if (!result.ok) {
    return { ran: chargeOf(result) }
  }
  if (result.value.sort !== 'graph') {
    throw new Error(`Expected a graph, the engine answered ${result.value.sort}`)
  }
  const steps: number[] = []
  for (const item of result.value.graphs) {
    if (!('nodes' in item)) {
      continue
    }
    const cells = item.nodes.map(position => gridOf(found, position))
    const stepped = new Uint8Array(cells.length)
    for (const [lower, higher] of item.edges) {
      steps.push(cells[higher] ?? -1, cells[lower] ?? -1)
      stepped[higher] = 1
    }
    // A cell no edge reaches is one of the sea's roots: it drains into the sea.
    cells.forEach((cell, at) => {
      if (!stepped[at]) {
        steps.push(cell, -1)
      }
    })
  }
  return { value: steps, ran: chargeOf(result) }
}

function nodesOf(found: World, result: GraphQueryResult): Answered<number[]> {
  if (!result.ok) {
    return { ran: chargeOf(result) }
  }
  if (result.value.sort !== 'nodes' || result.value.complemented) {
    throw new Error(`Expected listed nodes, the engine answered ${result.value.sort}${result.value.sort === 'nodes' ? ' as all but some' : ''}`)
  }
  return { value: result.value.nodes.map(position => gridOf(found, position)).filter(cell => cell >= 0), ran: chargeOf(result) }
}

function countOf(result: GraphQueryResult): Answered<number> {
  if (!result.ok) {
    return { ran: chargeOf(result) }
  }
  if (result.value.sort !== 'count') {
    throw new Error(`Expected counts, the engine answered ${result.value.sort}`)
  }
  const [only] = result.value.counts
  return { value: only === undefined ? 0 : cellsOf(only.count), ran: chargeOf(result) }
}

function siteName(found: World, cell: number): string {
  const { width, height, rank } = found.terrain
  if (!Number.isInteger(cell) || cell < 0 || cell >= width * height || (rank[cell] ?? -1) < 0) {
    throw new RangeError(`${cell} is no land cell`)
  }
  return String(cell)
}

type Hover = {
  readonly cell: number
  readonly catchment: Answered<number[]>
  readonly route: Answered<number[]>
  readonly arriving: Answered<number>
}

export async function hover(found: World, cell: number, run: Run = runner(found)): Promise<Hover> {
  const params = { cell: siteName(found, cell) }
  const { plans } = found
  const catchment = nodesOf(found, await run(plans.catchment, params))
  const route = nodesOf(found, await run(plans.route, params))
  const arriving = countOf(await run(plans.arriving, params))
  return { cell, catchment, route, arriving }
}

export async function lake(found: World, cells: readonly number[], run: Run = runner(found)): Promise<Answered<number[]>> {
  const result = await run(found.plans.lake, { cells: cells.map(cell => siteName(found, cell)) })
  if (!result.ok) {
    return { ran: chargeOf(result) }
  }
  if (result.value.sort !== 'dropped') {
    throw new Error(`Expected dropped, the engine answered ${result.value.sort}`)
  }
  const nodes = result.value.listings.flatMap(listing => listing.nodes)
  return { value: nodes.map(position => gridOf(found, position)).filter(cell => cell >= 0), ran: chargeOf(result) }
}

export async function landlocked(found: World, run: Run = runner(found)): Promise<Answered<number[]>> {
  return nodesOf(found, await run(found.plans.landlocked))
}

function marked(found: World, cells: readonly number[], onto: Uint8Array): Uint8Array {
  const out = onto.slice()
  for (const cell of cells) {
    siteName(found, cell)
    out[cell] = 1
  }
  return out
}

export function dammed(found: World, cells: readonly number[]): Promise<World> {
  return world(found.terrain, found.rain, marked(found, cells, found.blocked))
}

export function rainedOn(found: World, cells: readonly number[]): Promise<World> {
  return world(found.terrain, marked(found, cells, found.rain), found.blocked)
}

type Sky = 'clear' | 'everywhere' | 'storm'

export function skyOf(found: World, sky: Sky): Promise<World> {
  const { terrain: land } = found
  const rain = sky === 'storm' ? storm(land) : new Uint8Array(land.width * land.height)
  if (sky === 'everywhere') {
    for (const cell of land.cells) {
      rain[cell] = 1
    }
  }
  return world(land, rain, found.blocked)
}

function undammed(found: World): Promise<World> {
  return world(found.terrain, found.rain)
}

type Memory = { readonly rss: number; readonly heapUsed: number }

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

type Place = {
  current: World
  readonly seed: number
  readonly sizes: readonly Size[]
  size: Size
  turn: Promise<unknown>
}

export async function place(seed: number, size: Size = 'medium', sizes: readonly Size[] = ['small', 'medium', 'large', 'huge', 'vast']): Promise<Place> {
  return { current: await island(size, seed), seed, sizes, size, turn: Promise.resolve() }
}

// One request at a time: an edit replaces the world the next request reads.
function inTurn<T>(where: Place, call: () => Promise<T>): Promise<T> {
  const done = where.turn.then(call)
  where.turn = done.then(
    () => undefined,
    () => undefined,
  )
  return done
}

function describe(found: World, size: Size) {
  const { width, height, cells, seed } = found.terrain
  return {
    size,
    width,
    height,
    seed,
    land: cells.length,
    bytes: found.bytes,
    timings: found.timings,
    defaultMemoryLimit: found.engine.defaultMemoryLimit,
    memory: memory(),
  }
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

const MAX_BODY = 1 << 22
// A grid cell index and its comma, with room to spare.
const BODY_PER_CELL = 16
const MAX_DAM = 4096

async function body(request: IncomingMessage, most = MAX_BODY): Promise<unknown> {
  const parts: Buffer[] = []
  let length = 0
  for await (const part of request) {
    const buffer = Buffer.isBuffer(part) ? part : Buffer.from(String(part))
    length += buffer.length
    if (length > most) {
      throw new RangeError('The request body is too large')
    }
    parts.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new RangeError('The request body is not JSON')
  }
}

function cellsIn(value: unknown, most: number): number[] {
  if (typeof value !== 'object' || value === null || !('cells' in value) || !Array.isArray(value.cells)) {
    throw new RangeError('Expected {"cells": [grid cells]}')
  }
  const cells: unknown[] = value.cells
  if (!cells.length || cells.length > most) {
    throw new RangeError(`Takes 1 to ${most} cells, not ${cells.length}`)
  }
  return cells.map(cell => {
    if (typeof cell !== 'number') {
      throw new RangeError(`${String(cell)} is no grid cell`)
    }
    return cell
  })
}

function isSky(text: string): text is Sky {
  return text === 'clear' || text === 'everywhere' || text === 'storm'
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/land.js': ['land.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function heightsOf(found: World): Buffer {
  return Buffer.from(Float32Array.from(found.terrain.heights).buffer)
}

async function streamFlow(found: World, response: ServerResponse, ran: (charge: Charge) => void): Promise<void> {
  response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
  for await (const part of flow(found)) {
    if ('end' in part) {
      const { end } = part
      ran(end.error === undefined ? { stats: end.stats } : { stats: end.stats, error: end.error })
      response.end(`${JSON.stringify({ end: { ...end, memory: memory() } })}\n`)
      return
    }
    if (!response.write(`${JSON.stringify(part)}\n`)) {
      await new Promise(resolve => {
        response.once('drain', resolve)
        response.once('close', resolve)
      })
    }
    if (response.destroyed) {
      return
    }
  }
}

async function edited(where: Place, edit: (found: World) => Promise<World>) {
  const started = performance.now()
  where.current = await edit(where.current)
  return { rebuildMs: since(started), terrain: describe(where.current, where.size) }
}

function urlOf(request: IncomingMessage): URL {
  const url = URL.parse(request.url ?? '/', 'http://localhost')
  if (url === null) {
    throw new RangeError(`No URL ${request.url}`)
  }
  return url
}

// `path` is below where the page is mounted.
export async function handle(
  where: Place,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  ran: (charge: Charge) => void = () => undefined,
): Promise<void> {
  const url = urlOf(request)
  const run = (found: World): Run => runner(found, ran)
  if (request.method === 'GET' && path === '/api/start') {
    json(response, {
      ...describe(where.current, where.size),
      sizes: where.sizes.map(name => ({ name, ...SIZES[name] })),
      queries: Object.fromEntries(Object.entries(QUERIES).map(([name, query]) => [name, query.node])),
    })
    return
  }
  if (request.method === 'POST' && path === '/api/size') {
    const name = url.searchParams.get('size') ?? ''
    if (!isSize(name) || !where.sizes.includes(name)) {
      throw new RangeError(`No size ${name}`)
    }
    await inTurn(where, async () => {
      where.current = await island(name, where.seed)
      where.size = name
    })
    json(response, describe(where.current, where.size))
    return
  }
  if (request.method === 'GET' && path === '/api/heights') {
    const content = await inTurn(where, async () => heightsOf(where.current))
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' })
    response.end(content)
    return
  }
  if (request.method === 'GET' && path === '/api/rain') {
    json(response, await inTurn(where, async () => nodesOf(where.current, await run(where.current)(where.current.plans.wet))))
    return
  }
  if (request.method === 'GET' && path === '/api/flow') {
    await inTurn(where, () => streamFlow(where.current, response, ran))
    return
  }
  if (request.method === 'GET' && path === '/api/streams') {
    json(response, await inTurn(where, () => streams(where.current, run(where.current))))
    return
  }
  if (request.method === 'GET' && path === '/api/hover') {
    const cell = integer(url.searchParams.get('cell'), 'cell')
    json(response, await inTurn(where, () => hover(where.current, cell, run(where.current))))
    return
  }
  if (request.method === 'POST' && path === '/api/rain') {
    const land = where.current.terrain.cells.length
    const cells = cellsIn(await body(request, Math.max(MAX_BODY, BODY_PER_CELL * land)), land)
    json(response, await inTurn(where, () => edited(where, found => rainedOn(found, cells))))
    return
  }
  if (request.method === 'POST' && path === '/api/sky') {
    const sky = url.searchParams.get('sky') ?? ''
    if (!isSky(sky)) {
      throw new RangeError(`No sky ${sky}`)
    }
    json(response, await inTurn(where, () => edited(where, found => skyOf(found, sky))))
    return
  }
  if (request.method === 'POST' && path === '/api/dam') {
    const cells = cellsIn(await body(request), MAX_DAM)
    json(
      response,
      await inTurn(where, async () => {
        const behind = await lake(where.current, cells, run(where.current))
        const rebuilt = await edited(where, found => dammed(found, cells))
        const locked = await landlocked(where.current, run(where.current))
        return { lake: behind, landlocked: locked, ...rebuilt }
      }),
    )
    return
  }
  if (request.method === 'POST' && path === '/api/clear') {
    json(response, await inTurn(where, () => edited(where, undammed)))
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

export async function startRain(where: Place, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer(async (request, response) => {
    try {
      await handle(where, request, response, urlOf(request).pathname)
    } catch (error) {
      if (response.headersSent) {
        response.destroy()
        return
      }
      const status = error instanceof RangeError ? 400 : 500
      response.writeHead(status, { 'content-type': 'text/plain' }).end(error instanceof Error ? error.message : String(error))
    }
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
    options: { port: { type: 'string', default: '4990' }, seed: { type: 'string', default: '7' }, size: { type: 'string', default: 'medium' } },
  })
  const port = integer(values.port, '--port')
  if (port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  if (!isSize(values.size)) {
    throw new RangeError(`--size takes one of ${Object.keys(SIZES).join(', ')}, not ${values.size}`)
  }
  const { url } = await startRain(await place(integer(values.seed, '--seed'), values.size), port)
  console.log(`Rain on ${url}`)
}
