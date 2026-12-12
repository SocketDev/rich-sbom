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

const SPEC: GraphSpec = compileGraphSpec(JSON.parse(await readFile(new URL('../lightning/spec.json', HERE), 'utf8')))

const ROWS = [12, 30, 60, 120, 240]
const PATHS_SHOWN = 3

export type Bend = -1 | 1
export type Peg = readonly [row: number, at: number]
export type Bent = readonly (readonly [row: number, at: number, bend: Bend])[]

export const BALLS: GraphQueryNode = {
  op: 'paths',
  walk: 'strike',
  sources: { op: 'nodes', kind: 'bolt' },
  targets: { op: 'follow', input: { op: 'nodes', kind: 'sky' }, slot: 'ground' },
}
const COUNT: GraphQueryNode = { op: 'count', input: BALLS }
const SHORTEST: GraphQueryNode = {
  op: 'shortest',
  k: PATHS_SHOWN,
  input: { ...BALLS, targets: { op: 'nodes', kind: 'cell', field: 'name', match: { arg: 'param', name: 'bin' }, exact: true } },
}

export type Runner = (engine: GraphQueryEngine, plan: GraphQueryPlan, params?: GraphQueryParams) => Promise<GraphQueryResult>

const triangle = (n: number): number => (n * (n + 1)) / 2

// Cells are listed bins first, then each row above, so every `down` names an earlier cell.
export function cellAt(rows: number, row: number, at: number): number {
  return triangle(rows + 1) - triangle(row + 1) + at
}

export function pegOf(rows: number, cell: number): Peg {
  let row = rows
  while (cell >= row + 1) {
    cell -= row + 1
    row--
  }
  return [row, cell]
}

// L10: two replacements never share a `from`, and no `to` is a `from`.
export function bendable(rows: number, bent: Bent, row: number, at: number, bend: Bend): boolean {
  const to = at + bend
  if (row < 1 || row >= rows || at < 0 || at > row || to < 0 || to > row) {
    return false
  }
  return bent.every(([r, a, b]) => r !== row || (a !== at && a !== to && a + b !== at))
}

// Only where each peg and bend lands; validateGraph checks the rest.
function checked(rows: number, bent: Bent): void {
  if (!ROWS.includes(rows)) {
    throw new RangeError(`A board has ${ROWS.join(', ')} rows, not ${rows}`)
  }
  for (const [row, at, bend] of bent) {
    if (row < 1 || row >= rows || at < 0 || at > row || at + bend < 0 || at + bend > row) {
      throw new RangeError(`No peg at ${row}.${at} bends ${bend < 0 ? 'left' : 'right'}`)
    }
  }
}

export type Board = {
  readonly spec: 'lightning'
  readonly version: 1
  readonly a: readonly { readonly d?: readonly number[]; readonly n: string }[]
  readonly r?: readonly { readonly f: number; readonly t: number }[]
  readonly b: readonly { readonly h: string; readonly s: number; readonly r?: readonly number[] }[]
  readonly s: readonly { readonly n: string; readonly a: readonly number[]; readonly b: readonly number[]; readonly g: readonly number[] }[]
}

export function board(rows: number, bent: Bent): Board {
  checked(rows, bent)
  const cells: { d?: number[]; n: string }[] = []
  for (let row = rows; row >= 0; row--) {
    for (let at = 0; at <= row; at++) {
      cells.push({ ...(row < rows ? { d: [cellAt(rows, row + 1, at), cellAt(rows, row + 1, at + 1)] } : {}), n: `${row}.${at}` })
    }
  }
  const replacements = bent.map(([row, at, bend]) => ({ f: cellAt(rows, row, at), t: cellAt(rows, row, at + bend) }))
  return {
    spec: 'lightning',
    version: 1,
    a: cells,
    ...(replacements.length ? { r: replacements } : {}),
    b: [{ h: 'ball', s: cellAt(rows, 0, 0), ...(replacements.length ? { r: [...replacements.keys()] } : {}) }],
    s: [{ n: 'Board', a: [...cells.keys()], b: [0], g: [...Array(rows + 1).keys()] }],
  }
}

export type Built = { readonly engine: GraphQueryEngine; readonly bytes: number; readonly validateMs: number; readonly buildMs: number }

export async function built(rows: number, bent: Bent): Promise<Built> {
  const doc = board(rows, bent)
  let at = performance.now()
  const problems = await validateGraph(SPEC, doc)
  const validateMs = performance.now() - at
  if (problems.length) {
    throw new RangeError(`The board breaks ${problems.map(problem => `${problem.rule} (${problem.detail})`).join(', ')}`)
  }
  const bytes = new TextEncoder().encode(JSON.stringify(doc))
  at = performance.now()
  const engine = new GraphQueryEngine(SPEC, bytes)
  return { engine, bytes: bytes.length, validateMs, buildMs: performance.now() - at }
}

export type Counted = { readonly counts: readonly string[]; readonly stats: GraphQueryStats; readonly error?: string }

export async function counted(rows: number, { engine }: Built, run: Runner): Promise<Counted> {
  const result = await run(engine, engine.compile(COUNT))
  if (!result.ok) {
    return { counts: [], stats: result.stats, error: result.error.kind }
  }
  if (result.value.sort !== 'count') {
    throw new Error(`count answered ${result.value.sort}`)
  }
  const counts = Array.from({ length: rows + 1 }, () => '0')
  for (const { target, count } of result.value.counts) {
    counts[target] = String(count)
  }
  return { counts, stats: result.stats }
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

async function pathsTo(rows: number, { engine }: Built, bin: number, run: Runner) {
  const result = await run(engine, engine.compile(SHORTEST), { bin: `${rows}.${bin}` })
  if (!result.ok) {
    return { paths: [], stats: result.stats, error: result.error.kind }
  }
  if (result.value.sort !== 'shortest') {
    throw new Error(`shortest answered ${result.value.sort}`)
  }
  const paths = result.value.listings.flatMap(({ chains, paths }) => paths.map(id => chained(chains, id).map(cell => pegOf(rows, cell))))
  return { paths, stats: result.stats }
}

function integer(text: string | null, name: string): number {
  if (text === null || !/^-?\d+$/.test(text)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return Number(text)
}

export function bentOf(text: string | null): Bent {
  if (!text) {
    return []
  }
  return text.split(',').map(item => {
    const match = /^(\d+)\.(\d+)([LR])$/.exec(item)
    if (!match) {
      throw new RangeError(`A bend is <row>.<peg>L or R, not ${item}`)
    }
    return [Number(match[1]), Number(match[2]), match[3] === 'L' ? -1 : 1]
  })
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/board.js': ['board.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

export type Galton = { route(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> }

// Keeps the last board's engine, so asking for its paths does not build it again.
export function galton(ran: (result: GraphQueryResult) => void = () => undefined): Galton {
  let last: { key: string; found: Promise<Built> } | undefined
  const run: Runner = async (engine, plan, params) => {
    const result = await engine.run(plan, params === undefined ? {} : { params })
    ran(result)
    return result
  }
  const boardOf = (url: URL) => {
    const rows = integer(url.searchParams.get('rows'), 'rows')
    const text = url.searchParams.get('bent')
    const bent = bentOf(text)
    checked(rows, bent)
    const key = `${rows}:${text ?? ''}`
    if (last?.key !== key) {
      const found = built(rows, bent)
      last = { key, found }
      found.catch(() => {
        if (last?.found === found) {
          last = undefined
        }
      })
    }
    return { rows, found: last.found }
  }
  return {
    async route(request, response, path) {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (request.method === 'GET' && path === '/api/start') {
        json(response, { rows: ROWS })
        return
      }
      if (request.method === 'GET' && path === '/api/count') {
        const { rows, found } = boardOf(url)
        const ready = await found
        const answer = await counted(rows, ready, run)
        json(response, { ...answer, bytes: ready.bytes, validateMs: ready.validateMs, buildMs: ready.buildMs, rss: process.memoryUsage().rss })
        return
      }
      if (request.method === 'GET' && path === '/api/paths') {
        const { rows, found } = boardOf(url)
        const bin = integer(url.searchParams.get('bin'), 'bin')
        if (bin < 0 || bin > rows) {
          throw new RangeError(`No bin ${bin} under ${rows} rows`)
        }
        json(response, await pathsTo(rows, await found, bin, run))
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

export async function startGalton(port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { route } = galton()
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4962' } } })
  const port = integer(values.port, '--port')
  if (port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const { url } = await startGalton(port)
  console.log(`Galton board on ${url}`)
}
