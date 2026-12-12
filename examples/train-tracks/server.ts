import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

import { GraphQueryEngine } from '@socketsecurity/micrograph/graph-query'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'
import { GraphRecordError, GraphTextError } from '@socketsecurity/micrograph/graph-errors'
import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GraphQueryFailure, GraphQueryNode, GraphQueryParams, GraphQueryStats, GraphQueryValue } from '@socketsecurity/micrograph/graph-query'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'
import type { GraphProblem } from '@socketsecurity/micrograph/graph-validate'

const HERE = new URL('./', import.meta.url)

export const SPEC_TEXT = await readFile(new URL('spec.json', HERE), 'utf8')
export const LAYOUT_TEXT = await readFile(new URL('layout.json', HERE), 'utf8')
const SPEC_JSON: unknown = JSON.parse(SPEC_TEXT)
export const SPEC: GraphSpec = compileGraphSpec(SPEC_JSON)
const BLOCKS: readonly { readonly kind: string; readonly key: string }[] = blocksOf(SPEC_JSON)
const TRAIN_BLOCK = blockOf('train')
const COLOUR_KEY = memberKey(SPEC_JSON, 'train', 'colour')

const TRAINS: GraphQueryNode = { op: 'nodes', kind: 'train' }
const PIECES: GraphQueryNode = { op: 'nodes', kind: 'piece' }
const RIDES: GraphQueryNode = { op: 'subjects', kind: 'ride' }
export const PATHS: GraphQueryNode = { op: 'paths', walk: 'ride', sources: TRAINS, targets: PIECES }
const COLOUR: GraphQueryNode = {
  op: 'nodes',
  kind: 'train',
  field: 'colour',
  match: { arg: 'param', name: 'colour' },
  exact: true,
}

type Query = { readonly name: string; readonly says: string; readonly node: GraphQueryNode }

const QUERIES: readonly Query[] = [
  { name: 'route', says: 'each train’s pieces, in walk order', node: RIDES },
  { name: 'reading', says: 'each train’s reading: the edges it follows', node: { op: 'graph', input: PATHS } },
  { name: 'meets', says: 'paths from each train to each piece', node: { op: 'count', input: PATHS } },
  {
    name: 'unused',
    says: 'pieces no train reads',
    node: { op: 'set', operation: 'except', left: PIECES, right: { op: 'ends', input: RIDES } },
  },
]

const ALONE: Query = {
  name: 'alone',
  says: 'pieces only this colour reads',
  node: {
    op: 'set',
    operation: 'except',
    left: { op: 'ends', input: { op: 'at', input: RIDES, nodes: COLOUR } },
    right: {
      op: 'ends',
      input: { op: 'at', input: RIDES, nodes: { op: 'set', operation: 'except', left: TRAINS, right: COLOUR } },
    },
  },
}

type Run = {
  readonly name: string
  readonly params?: GraphQueryParams
  readonly ok: boolean
  readonly value: unknown
  readonly stats: GraphQueryStats
}

export type Answer = {
  readonly ok: boolean
  readonly problems: readonly GraphProblem[]
  readonly blocks: Readonly<Record<string, number>>
  readonly runs: readonly Run[]
  readonly timings: { readonly parseMs: number; readonly validateMs: number; readonly buildMs: number; readonly compileMs: number; readonly totalMs: number }
  readonly engine: { readonly defaultMemoryLimit: number } | undefined
  readonly size: { readonly bytes: number; readonly minifiedBytes: number }
  readonly memory: { readonly rss: number; readonly heapUsed: number }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function blocksOf(spec: unknown): { kind: string; key: string }[] {
  const blocks = isRecord(spec) ? spec['blocks'] : undefined
  if (!Array.isArray(blocks)) {
    throw new Error('The spec lists no blocks')
  }
  return blocks.map(block => {
    if (!isRecord(block) || typeof block['kind'] !== 'string' || typeof block['key'] !== 'string') {
      throw new Error(`The spec's block ${JSON.stringify(block)} is no kind and key`)
    }
    return { kind: block['kind'], key: block['key'] }
  })
}

function blockOf(kind: string): string {
  const found = BLOCKS.find(block => block.kind === kind)
  if (!found) {
    throw new Error(`The spec has no ${kind} block`)
  }
  return found.key
}

function memberKey(spec: unknown, kind: string, member: string): string {
  const kinds = isRecord(spec) ? spec['kinds'] : undefined
  const found = Array.isArray(kinds) ? kinds.find(each => isRecord(each) && each['name'] === kind) : undefined
  const keys = isRecord(found) ? found['keys'] : undefined
  const key = isRecord(keys) ? keys[member] : undefined
  if (typeof key !== 'string') {
    throw new Error(`The spec's ${kind} has no key for ${member}`)
  }
  return key
}

// A node's position runs through the node blocks in spec order.
export function blockStarts(doc: unknown): Record<string, number> {
  const starts: Record<string, number> = {}
  let at = 0
  for (const { key } of BLOCKS) {
    starts[key] = at
    const records = isRecord(doc) ? doc[key] : undefined
    at += Array.isArray(records) ? records.length : 0
  }
  return starts
}

function colours(doc: unknown): string[] {
  const trains = isRecord(doc) ? doc[TRAIN_BLOCK] : undefined
  if (!Array.isArray(trains)) {
    return []
  }
  return [...new Set(trains.flatMap(train => (isRecord(train) && typeof train[COLOUR_KEY] === 'string' ? [train[COLOUR_KEY]] : [])))]
}

function since(start: number): number {
  return performance.now() - start
}

function memory(): Answer['memory'] {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

// What the document breaks; anything else is the example's own failure.
function refusal(error: unknown): GraphProblem {
  if (error instanceof GraphRecordError) {
    return { rule: error.rule, detail: error.message }
  }
  if (error instanceof GraphTextError || error instanceof SyntaxError) {
    return { rule: 'JSON', detail: error.message }
  }
  throw error
}

export async function answer(text: string, ran: Ran = () => undefined): Promise<Answer> {
  const started = performance.now()
  const bytes = new TextEncoder().encode(text)
  const timings = { parseMs: 0, validateMs: 0, buildMs: 0, compileMs: 0, totalMs: 0 }
  const refused = (problems: readonly GraphProblem[], minifiedBytes: number): Answer => ({
    ok: false,
    problems,
    blocks: {},
    runs: [],
    timings: { ...timings, totalMs: since(started) },
    engine: undefined,
    size: { bytes: bytes.length, minifiedBytes },
    memory: memory(),
  })
  let doc: unknown
  let at = performance.now()
  try {
    doc = JSON.parse(text)
  } catch (error) {
    timings.parseMs = since(at)
    return refused([refusal(error)], 0)
  }
  timings.parseMs = since(at)
  const minifiedBytes = new TextEncoder().encode(JSON.stringify(doc)).length
  at = performance.now()
  let problems: GraphProblem[]
  try {
    problems = await validateGraph(SPEC, bytes)
  } catch (error) {
    problems = [refusal(error)]
  }
  timings.validateMs = since(at)
  if (problems.length) {
    return refused(problems, minifiedBytes)
  }
  at = performance.now()
  let queries: GraphQueryEngine
  try {
    queries = new GraphQueryEngine(SPEC, bytes)
  } catch (error) {
    timings.buildMs = since(at)
    return refused([refusal(error)], minifiedBytes)
  }
  timings.buildMs = since(at)
  at = performance.now()
  const alone = queries.compile(ALONE.node)
  const planned = [
    ...QUERIES.map(query => ({ query, params: undefined, plan: queries.compile(query.node) })),
    ...colours(doc).map(colour => ({ query: ALONE, params: { colour }, plan: alone })),
  ]
  timings.compileMs = since(at)
  const runs: Run[] = []
  for (const { query, params, plan } of planned) {
    const result = await queries.run(plan, params === undefined ? {} : { params })
    const run: Listed = result.ok ? await listed(result.value, result.stats) : { ok: false, value: result.error, stats: result.stats }
    const { ok, value, stats } = run
    ran(run.ok ? { stats } : { stats, error: run.value })
    runs.push({ name: query.name, ...(params === undefined ? {} : { params }), ok, value, stats })
  }
  timings.totalMs = since(started)
  return {
    ok: true,
    problems: [],
    blocks: blockStarts(doc),
    runs,
    timings,
    engine: { defaultMemoryLimit: queries.defaultMemoryLimit },
    size: { bytes: bytes.length, minifiedBytes },
    memory: memory(),
  }
}

type Listed =
  | { readonly ok: true; readonly value: unknown; readonly stats: GraphQueryStats }
  | { readonly ok: false; readonly value: GraphQueryFailure; readonly stats: GraphQueryStats }

export type Ran = (run: { readonly stats: GraphQueryStats; readonly error?: GraphQueryFailure }) => void

// Subject sets and complemented node sets are listed by runs of their own.
async function listed(value: GraphQueryValue, stats: GraphQueryStats): Promise<Listed> {
  if (value.sort === 'subjects') {
    const listing = await value.set.paths()
    return listing.ok
      ? { ok: true, value: listing.value, stats: sum(stats, listing.stats) }
      : { ok: false, value: listing.error, stats: sum(stats, listing.stats) }
  }
  if (value.sort === 'nodes' && value.complemented) {
    if (!value.universe) {
      return { ok: false, value: { kind: 'unanswerable', message: 'a complemented node set without its universe' }, stats }
    }
    const listing = await value.universe.nodes()
    const left = new Set(value.nodes)
    return listing.ok
      ? { ok: true, value: { sort: 'nodes', nodes: listing.value.filter(node => !left.has(node)) }, stats: sum(stats, listing.stats) }
      : { ok: false, value: listing.error, stats: sum(stats, listing.stats) }
  }
  return { ok: true, value, stats }
}

function sum(run: GraphQueryStats, listing: GraphQueryStats): GraphQueryStats {
  return {
    ms: run.ms + listing.ms,
    steps: run.steps + listing.steps,
    held: Math.max(run.held, listing.held),
    built: run.built + listing.built,
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/track.js': ['track.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function json(response: ServerResponse, value: unknown): void {
  const text = JSON.stringify(value, (_, at: unknown) => (typeof at === 'bigint' ? at.toString() : at))
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(text)
}

// `path` is below where the page is mounted.
export async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  ran?: Ran,
): Promise<void> {
  if (request.method === 'GET' && path === '/api/start') {
    json(response, { spec: SPEC_TEXT, layout: LAYOUT_TEXT, queries: [...QUERIES, ALONE] })
    return
  }
  if (request.method === 'POST' && path === '/api/document') {
    json(response, await answer(await body(request), ran))
    return
  }
  const found = request.method === 'GET' ? STATIC[path] : undefined
  if (found === undefined) {
    response.writeHead(404).end()
    return
  }
  const [file, type] = found
  const content = await readFile(new URL(file, HERE))
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(content)
}

export async function startTrainTracks(port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    handle(request, response, new URL(request.url ?? '/', 'http://localhost').pathname).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(500, { 'content-type': 'text/plain' }).end(error instanceof Error ? error.message : String(error))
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
  const flag = process.argv.indexOf('--port')
  const port = flag < 0 ? 4950 : Number(process.argv[flag + 1])
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port takes a port number, not ${process.argv[flag + 1]}`)
  }
  const { url } = await startTrainTracks(port)
  console.log(`Train tracks on ${url}`)
}
