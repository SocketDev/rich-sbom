import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { TILE_LIMITS, chargeOf, once } from '../demos/demo.ts'
import { BALLS, built } from '../galton/server.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GraphQueryNode, GraphQueryResult } from '@socketsecurity/micrograph/graph-query'
import type { Charge, TileLimits } from '../demos/demo.ts'
import type { Built } from '../galton/server.ts'

const HERE = new URL('./', import.meta.url)

export const QUERIES: ReadonlyMap<string, GraphQueryNode> = new Map([
  ['count', { op: 'count', input: BALLS }],
  ['all', { op: 'all', input: BALLS }],
  ['shortest 1000', { op: 'shortest', k: 1000, input: BALLS }],
])

export type Ask = { readonly query: string; readonly rows: number; readonly limits: TileLimits }
export type Preset = { readonly name: string; readonly query: string; readonly rows: number; readonly tighter: Partial<TileLimits> }
export type Ran = Charge & { readonly limits: TileLimits }

const MiB = 2 ** 20

export const PRESETS: readonly Preset[] = [
  { name: 'count, 60 rows', query: 'count', rows: 60, tighter: {} },
  { name: 'count, 120 rows', query: 'count', rows: 120, tighter: {} },
  { name: 'shortest 1000, 120 rows', query: 'shortest 1000', rows: 120, tighter: {} },
  { name: 'count, 240 rows, 500k steps', query: 'count', rows: 240, tighter: { budget: 500_000 } },
  { name: 'count, 240 rows, 1 MiB', query: 'count', rows: 240, tighter: { memoryLimit: MiB } },
  { name: 'shortest 1000, 60 rows, 2M steps', query: 'shortest 1000', rows: 60, tighter: { budget: 2_000_000 } },
]

// The page's presets are not timed by the tile's 20 ms, so each is refused by the limit it names.
const PAGE_LIMITS: TileLimits = { ...TILE_LIMITS, timeLimitMs: 1000 }

export function tightened(limits: TileLimits, tighter: Partial<TileLimits>): TileLimits {
  return {
    budget: Math.min(limits.budget, tighter.budget ?? Infinity),
    timeLimitMs: Math.min(limits.timeLimitMs, tighter.timeLimitMs ?? Infinity),
    memoryLimit: Math.min(limits.memoryLimit, tighter.memoryLimit ?? Infinity),
  }
}

export const ROWS = [...new Set(PRESETS.map(preset => preset.rows))]

export type Boards = (rows: number) => Promise<Built>

export function boards(): Boards {
  const found = new Map(ROWS.map(rows => [rows, once(() => built(rows, []))]))
  return rows => found.get(rows)?.() ?? Promise.reject(new RangeError(`Boards have ${ROWS.join(', ')} rows, not ${rows}`))
}

export async function asked(boardOf: Boards, { query, rows, limits }: Ask, ran: (result: GraphQueryResult) => void = () => undefined): Promise<Ran> {
  const node = QUERIES.get(query)
  if (node === undefined) {
    throw new RangeError(`No query ${query}`)
  }
  const { engine } = await boardOf(rows)
  const result = await engine.run(engine.compile(node), limits)
  ran(result)
  return { ...chargeOf(result), limits }
}

function number(text: string | null, name: string, min: number, max: number): number {
  const value = Number(text)
  if (text === null || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} takes a number from ${min} to ${max}, not ${text}`)
  }
  return value
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/gauges.js': ['gauges.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

export type Gauges = { route(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> }

export function gauges(boardOf: Boards, ran: (result: GraphQueryResult) => void = () => undefined): Gauges {
  // One run at a time: a run's time limit counts from when it was asked, so a queued run would be charged its wait.
  let last: Promise<unknown> = Promise.resolve()
  return {
    async route(request, response, path) {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (request.method === 'GET' && path === '/api/start') {
        const presets = PRESETS.map(({ tighter, ...preset }) => ({ ...preset, limits: tightened(PAGE_LIMITS, tighter) }))
        json(response, { presets, queries: [...QUERIES.keys()], rows: ROWS })
        return
      }
      if (request.method === 'GET' && path === '/api/run') {
        const query = url.searchParams.get('query') ?? ''
        const rows = number(url.searchParams.get('rows'), 'rows', 0, Infinity)
        const limits = {
          budget: number(url.searchParams.get('budget'), 'budget', 1, 1e10),
          timeLimitMs: number(url.searchParams.get('time'), 'time', 1, 10_000),
          memoryLimit: number(url.searchParams.get('memory'), 'memory', 2 ** 10, 2 ** 31),
        }
        const answer = last.then(() => asked(boardOf, { query, rows, limits }, ran))
        last = answer.catch(() => undefined)
        json(response, await answer)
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

export async function startGauges(port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { route } = gauges(boards())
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4963' } } })
  const port = number(values.port ?? null, '--port', 0, 65535)
  if (!Number.isInteger(port)) {
    throw new RangeError(`--port takes a port number, not ${port}`)
  }
  const { url } = await startGauges(port)
  console.log(`Gauges on ${url}`)
}
