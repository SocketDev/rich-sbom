import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { GRAPH_QUERY_BUDGET } from '@socketsecurity/micrograph/graph-query'

import { DOCUMENTS, QUERY_TEXTS, SIZES, flight, nameOf, openGalaxy, reach } from './galaxy.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Charge } from '../demos/demo.ts'
import type { Direction, Galaxy, Limits } from './galaxy.ts'

const HERE = new URL('./', import.meta.url)
const TIME_LIMIT_MS = 30_000
const STAR_FLOATS = 1 << 17

function overview(galaxy: Galaxy) {
  const ports = [...new Set(galaxy.fleets.map(fleet => fleet.port))]
  return {
    target: galaxy.target,
    systems: galaxy.shape.systems,
    ringSizes: galaxy.shape.rings,
    bytes: galaxy.bytes,
    sizes: SIZES,
    ports: ports.map(port => ({
      position: port,
      factions: galaxy.fleets.filter(fleet => fleet.port === port).map(fleet => fleet.faction),
    })),
    opening: galaxy.opening,
    defaults: { budget: GRAPH_QUERY_BUDGET, memoryLimit: galaxy.queries.defaultMemoryLimit },
    queries: QUERY_TEXTS,
  }
}

// A response whose client hung up before the write fires neither event again.
export function drained(response: ServerResponse): Promise<boolean> {
  if (response.destroyed || !response.writable) {
    return Promise.resolve(false)
  }
  return new Promise(resolve => {
    const done = (open: boolean) => () => {
      response.off('drain', onDrain)
      response.off('close', onClose)
      resolve(open)
    }
    const onDrain = done(true)
    const onClose = done(false)
    response.once('drain', onDrain)
    response.once('close', onClose)
  })
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function number(text: string | null, name: string): number {
  const value = Number(text)
  if (text === null || !/^\d+$/.test(text) || !Number.isSafeInteger(value)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return value
}

function starOf(galaxy: Galaxy, text: string | null, name: string): number {
  const at = number(text, name)
  nameOf(galaxy, at)
  return at
}

function limitsOf(url: URL, galaxy: Galaxy): Limits {
  const budget = url.searchParams.get('budget')
  const memoryLimit = url.searchParams.get('memory')
  return {
    budget: budget === null ? GRAPH_QUERY_BUDGET : number(budget, 'budget'),
    memoryLimit: memoryLimit === null ? galaxy.queries.defaultMemoryLimit : number(memoryLimit, 'memory'),
    timeLimitMs: TIME_LIMIT_MS,
  }
}

function directionOf(text: string | null): Direction {
  if (text === 'down' || text === 'up') {
    return text
  }
  throw new RangeError(`direction takes down or up, not ${text}`)
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sky.js': ['sky.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

export type Viewer = {
  galaxy: Galaxy
  // The galaxy the view opened on, which a switch falls back to before loading another.
  readonly home: Galaxy
  readonly dir: string
  readonly ran: (charge: Charge) => void
  turn: Promise<unknown>
}

export function viewer(galaxy: Galaxy, dir = DOCUMENTS, ran: (charge: Charge) => void = () => undefined): Viewer {
  return { galaxy, home: galaxy, dir, ran, turn: Promise.resolve() }
}

// A request whose asker hung up while it waited, overtaken by a newer click, is not run.
function liveness(response: ServerResponse): () => boolean {
  let live = true
  response.once('close', () => {
    live = false
  })
  return () => live
}

function inTurn<T>(viewing: Viewer, call: () => Promise<T>): Promise<T> {
  const next = viewing.turn.then(call)
  viewing.turn = next.catch(() => undefined)
  return next
}

class Conflict extends Error {}

// Stars are positions in one galaxy: a request naming another galaxy's size is refused, not answered from this one.
function openOn(url: URL, galaxy: Galaxy): void {
  const size = number(url.searchParams.get('size'), 'size')
  if (size !== galaxy.target) {
    throw new Conflict(`The open galaxy has ${galaxy.target} systems, not ${size}`)
  }
}

export function handle(viewing: Viewer, request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
  return answer(viewing, request, response, path).catch((error: unknown) => {
    if (response.headersSent) {
      response.destroy()
      return
    }
    const status = error instanceof Conflict ? 409 : error instanceof RangeError ? 400 : 500
    response.writeHead(status, { 'content-type': 'text/plain' }).end(error instanceof Error ? error.message : String(error))
  })
}

async function answer(viewing: Viewer, request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const { galaxy } = viewing
  if (request.method === 'GET' && path === '/api/start') {
    json(response, overview(galaxy))
    return
  }
  if (request.method === 'GET' && path === '/api/stars') {
    openOn(url, galaxy)
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' })
    const { plane } = galaxy
    for (let at = 0; at < plane.length; at += STAR_FLOATS) {
      if (!response.write(new Uint8Array(plane.buffer, at * 4, Math.min(STAR_FLOATS, plane.length - at) * 4)) && !(await drained(response))) {
        return
      }
    }
    response.end()
    return
  }
  if (request.method === 'POST' && path === '/api/open') {
    const target = number(url.searchParams.get('size'), 'size')
    if (!SIZES.some(size => size === target)) {
      throw new RangeError(`No galaxy of ${target} systems on offer`)
    }
    await inTurn(viewing, async () => {
      if (viewing.galaxy.target === target) {
        return
      }
      viewing.galaxy = viewing.home
      if (target !== viewing.home.target) {
        viewing.galaxy = await openGalaxy(target, viewing.dir)
      }
    })
    json(response, overview(viewing.galaxy))
    return
  }
  if (request.method === 'GET' && path === '/api/reach') {
    openOn(url, galaxy)
    const from = starOf(galaxy, url.searchParams.get('star'), 'star')
    const direction = directionOf(url.searchParams.get('direction'))
    const limits = limitsOf(url, galaxy)
    const live = liveness(response)
    response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
    await inTurn(viewing, async () => {
      if (live()) {
        for await (const line of reach(galaxy, from, direction, limits, viewing.ran, live)) {
          if (!live() || (!response.write(`${JSON.stringify(line)}\n`) && !(await drained(response)))) {
            return
          }
        }
      }
      response.end()
    })
    return
  }
  if (request.method === 'GET' && path === '/api/flight') {
    openOn(url, galaxy)
    const port = starOf(galaxy, url.searchParams.get('port'), 'port')
    const to = starOf(galaxy, url.searchParams.get('to'), 'to')
    const limits = limitsOf(url, galaxy)
    const live = liveness(response)
    const flown = await inTurn(viewing, async () => (live() ? flight(galaxy, port, to, limits, viewing.ran) : undefined))
    if (flown !== undefined) {
      json(response, flown)
    }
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
}

export type Server = { readonly url: string; close(): Promise<void> }

export async function startGalaxy(first: Galaxy, port = 0, dir = DOCUMENTS): Promise<Server> {
  const viewing = viewer(first, dir)
  const hosts = new Set<string>()
  const server = createServer((request, response) => {
    // Binding to 127.0.0.1 stops neither a rebound name nor another site's simple POST.
    const site = request.headers['sec-fetch-site']
    const crossSite = request.method !== 'GET' && site !== undefined && site !== 'same-origin' && site !== 'none'
    if (!hosts.has(request.headers.host ?? '') || crossSite) {
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
      return
    }
    void handle(viewing, request, response, new URL(request.url ?? '/', 'http://localhost').pathname)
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4953' }, systems: { type: 'string', default: '1000000' } } })
  const { url } = await startGalaxy(await openGalaxy(number(values.systems, '--systems')), number(values.port, '--port'))
  console.log(`Galaxy on ${url}`)
}
