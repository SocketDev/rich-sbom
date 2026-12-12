import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS, once, tileAsk } from './demo.ts'
import { demo as blackout } from '../blackout/demo.ts'
import { demo as dungeon } from '../dungeon/demo.ts'
import { demo as galaxy } from '../galaxy/demo.ts'
import { demo as galton } from '../galton/demo.ts'
import { demo as gauges } from '../gauges/demo.ts'
import { demo as interactive } from '../interactive/demo.ts'
import { demo as keycards } from '../keycards/demo.ts'
import { demo as lightning } from '../lightning/demo.ts'
import { demo as pedigree } from '../pedigree/demo.ts'
import { demo as rain } from '../rain/demo.ts'
import { demo as rushHour } from '../rush-hour/demo.ts'
import { demo as strata } from '../strata/demo.ts'
import { demo as trainTracks } from '../train-tracks/demo.ts'
import { demo as xray } from '../xray/demo.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Charge, Demo, DemoMissing, DemoTile, DemoView } from './demo.ts'

const HERE = new URL('./', import.meta.url)

export const DEMOS: readonly Demo[] = [interactive, trainTracks, lightning, blackout, rushHour, keycards, galton, gauges, dungeon, strata, galaxy, rain, xray, pedigree]

/** Milliseconds per second the tiles' turns may take together; an open full view is not capped. */
export const TILE_SHARE_MS = 100
const WINDOW_MS = 5000
/** A turn that cannot start this soon is answered as deferred, so tiles never queue up behind a busy engine. */
export const TILE_DEFER_MS = 2000

type Timed = { readonly at: number }

function trim(list: Timed[], windowMs: number): void {
  const since = performance.now() - windowMs
  const old = list.findIndex(item => item.at >= since)
  list.splice(0, old < 0 ? list.length : old)
}

export class Meter {
  private readonly samples: (Timed & Charge)[] = []

  add(charge: Charge): void {
    this.samples.push({ at: performance.now(), ...charge })
    trim(this.samples, WINDOW_MS)
  }

  report() {
    trim(this.samples, WINDOW_MS)
    const seconds = WINDOW_MS / 1000
    return {
      msPerSecond: this.samples.reduce((sum, { stats }) => sum + stats.ms, 0) / seconds,
      queriesPerSecond: this.samples.length / seconds,
      held: this.samples.reduce((most, { stats }) => Math.max(most, stats.held), 0),
    }
  }
}

type Job = { start(): void }

/** Runs tile work one turn at a time, within the tiles' share of wall time; no turn starts while a full view's request runs. */
export class Scheduler {
  viewsBusy = 0
  private readonly queue: Job[] = []
  private readonly spent: (Timed & { readonly ms: number })[] = []
  private running = false
  private timer: NodeJS.Timeout | undefined

  /**
   * Runs `work` in turn, or answers undefined when its turn did not come within `TILE_DEFER_MS`.
   * An uncharged turn, such as a tile's one-time setup, does not count against the share.
   */
  turn<T>(work: () => Promise<T>, charged = true): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      const job: Job = {
        start: () => {
          clearTimeout(deferred)
          this.running = true
          const started = performance.now()
          Promise.resolve()
            .then(work)
            .finally(() => {
              const at = performance.now()
              if (charged) {
                this.spent.push({ at, ms: at - started })
              }
              this.running = false
              this.drain()
            })
            .then(resolve, reject)
        },
      }
      const deferred = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(job), 1)
        resolve(undefined)
      }, TILE_DEFER_MS)
      this.queue.push(job)
      this.drain()
    })
  }

  /** Wall ms the tiles' turns took in the last second. */
  spentMs(): number {
    trim(this.spent, 1000)
    return this.spent.reduce((sum, turn) => sum + turn.ms, 0)
  }

  private drain(): void {
    if (this.running || this.timer !== undefined || this.queue.length === 0) {
      return
    }
    if (this.viewsBusy > 0 || this.spentMs() >= TILE_SHARE_MS) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.drain()
      }, 20)
      return
    }
    this.queue.shift()?.start()
  }
}

type Entry = {
  readonly demo: Demo
  readonly tile: () => Promise<DemoTile | DemoMissing>
  view: Promise<DemoView> | undefined
  // A view is released once closed and idle; `closed` holds until it is opened again, so a late request's rebuilt view is released too.
  busy: number
  closed: boolean
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  const text = JSON.stringify(value, (_, item: unknown) => (typeof item === 'bigint' ? item.toString() : item))
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(text)
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

const TYPES: Readonly<Record<string, string>> = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }
const FILE = /^[\w-]+\.(js|css)$/
const OWN: Readonly<Record<string, string | undefined>> = { 'gallery.js': TYPES['js'], 'gallery.css': TYPES['css'] }

async function sendFile(response: ServerResponse, url: URL, type: string): Promise<void> {
  let content: Buffer
  try {
    content = await readFile(url)
  } catch {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  response.end(content)
}

// Each tile module is imported by name, so the page lists exactly the registered demos.
async function page(demos: readonly Demo[]): Promise<string> {
  const template = await readFile(new URL('index.html', HERE), 'utf8')
  const imports = demos.map((demo, at) => `import tile${at} from '/files/${demo.id}/tile.js'`).join('\n')
  const listed = demos.map((demo, at) => `{ id: ${JSON.stringify(demo.id)}, title: ${JSON.stringify(demo.title)}, everyMs: ${demo.everyMs}, tile: tile${at} }`)
  const script = `<script type="module">\nimport { start } from '/gallery.js'\n${imports}\nstart([\n${listed.join(',\n')}\n], ${JSON.stringify({ limits: TILE_LIMITS })})\n</script>`
  return template.replace('<!-- demos -->', () => script).replace('<!-- count -->', () => String(demos.length))
}

export type Gallery = { readonly url: string; close(): Promise<void> }

export async function startGallery(demos: readonly Demo[] = DEMOS, port = 0): Promise<Gallery> {
  const meters = { tiles: new Meter(), view: new Meter() }
  const scheduler = new Scheduler()
  const html = await page(demos)
  let open: string | undefined

  const loaded = (demo: Demo) =>
    once(async () => {
      const tile = await demo.tile()
      if ('bytes' in tile && tile.bytes > TILE_DOCUMENT_BYTES) {
        throw new RangeError(`${demo.id}'s tile holds ${tile.bytes} bytes, more than ${TILE_DOCUMENT_BYTES}`)
      }
      return tile
    })
  const entries = new Map<string, Entry>(
    demos.map(demo => [demo.id, { demo, tile: loaded(demo), view: undefined, busy: 0, closed: false }]),
  )

  const releaseIfIdle = (entry: Entry): void => {
    const { view } = entry
    if (!entry.closed || entry.busy > 0 || view === undefined) {
      return
    }
    entry.view = undefined
    view.then(
      built => built.release?.(),
      () => undefined,
    )
  }

  const viewOf = (entry: Entry): Promise<DemoView> => {
    if (entry.view === undefined) {
      const view = entry.demo.view(charge => meters.view.add(charge))
      entry.view = view
      view.catch(() => {
        if (entry.view === view) {
          entry.view = undefined
        }
      })
    }
    return entry.view
  }

  const tick = (entry: Entry) =>
    scheduler.turn(async () => {
      const tile = await entry.tile()
      if ('missing' in tile) {
        return { missing: tile.missing }
      }
      let ms = 0
      let queries = 0
      const refused: string[] = []
      const frame = await tile.tick(
        tileAsk(TILE_LIMITS, charge => {
          ms += charge.stats.ms
          queries++
          if (charge.error) {
            refused.push(charge.error.kind)
          }
          meters.tiles.add(charge)
        }),
      )
      return { frame, ms, queries, refused }
    })

  const report = () => ({
    tiles: meters.tiles.report(),
    view: meters.view.report(),
    share: { ms: TILE_SHARE_MS, spent: scheduler.spentMs() },
    open: open ?? null,
    rss: process.memoryUsage.rss(),
  })

  const hosts = new Set<string>()

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // The host check stops a rebound name; another page, even on another localhost port, can still send simple POSTs, and browsers mark those.
    const site = request.headers['sec-fetch-site']
    const crossSite = request.method !== 'GET' && site !== undefined && site !== 'same-origin' && site !== 'none'
    if (!hosts.has(request.headers.host ?? '') || crossSite) {
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden')
      return
    }
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    const parts = path.split('/').slice(1)
    const [top = '', id = '', ...rest] = parts
    const entry = entries.get(id)
    if (request.method === 'GET' && (path === '/' || path === '/demos' || path === '/demos/' || (top === 'demos' && entry !== undefined && rest.length === 0))) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(html)
      return
    }
    const own = request.method === 'GET' && parts.length === 1 ? OWN[top] : undefined
    if (own !== undefined) {
      await sendFile(response, new URL(top, HERE), own)
      return
    }
    if (request.method === 'GET' && top === 'files' && entry !== undefined && rest.length === 1) {
      const [name = ''] = rest
      const extension = FILE.exec(name)?.[1]
      const type = extension === undefined ? undefined : TYPES[extension]
      if (type === undefined) {
        response.writeHead(404).end()
        return
      }
      await sendFile(response, new URL(`../${id}/${name}`, HERE), type)
      return
    }
    if (top === 'd' && entry !== undefined) {
      if (rest.length === 0) {
        response.writeHead(308, { location: `/d/${id}/` }).end()
        return
      }
      scheduler.viewsBusy++
      entry.busy++
      try {
        const view = await viewOf(entry)
        await view.route(request, response, `/${rest.join('/')}`)
      } finally {
        scheduler.viewsBusy--
        entry.busy--
        releaseIfIdle(entry)
      }
      return
    }
    if (top === 'gallery' && id === 'api') {
      const [what = '', of = ''] = rest
      const asked = entries.get(of)
      if (request.method === 'GET' && what === 'meter') {
        json(response, report())
        return
      }
      if (request.method === 'POST' && what === 'view') {
        const next = (await body(request)).trim()
        if (next !== '' && !entries.has(next)) {
          throw new RangeError(`No demo ${next}`)
        }
        const closing = open === undefined ? undefined : entries.get(open)
        const opening = entries.get(next)
        open = opening?.demo.id
        if (opening !== undefined) {
          opening.closed = false
        }
        if (closing !== undefined && closing !== opening) {
          closing.closed = true
          releaseIfIdle(closing)
        }
        json(response, { open: open ?? null })
        return
      }
      if (request.method === 'GET' && what === 'setup' && asked !== undefined) {
        const tile = await scheduler.turn(asked.tile, false)
        json(response, tile === undefined ? { deferred: true } : 'missing' in tile ? { missing: tile.missing } : { setup: tile.setup })
        return
      }
      if (request.method === 'GET' && what === 'tick' && asked !== undefined) {
        const ticked = await tick(asked)
        json(response, ticked ?? { deferred: true })
        return
      }
    }
    response.writeHead(404).end()
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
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
  const address: AddressInfo | string | null = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('The server has no port')
  }
  hosts.add(`127.0.0.1:${address.port}`).add(`localhost:${address.port}`)
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4960' } } })
  const port = Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`--port takes a port number, not ${values.port}`)
  }
  const { url } = await startGallery(DEMOS, port)
  console.log(`μgraph demos on ${url}demos`)
}
