import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

import { MICRO_SBOM_SPEC } from '@socketsecurity/micrograph/document'
import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { LockfileWorkspace, lockfileGraph } from '@socketsecurity/micrograph/lockfile'
import { MicroSBOMStore, composeMicroSBOMs } from '@socketsecurity/micrograph/store'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { GraphListing, GraphListOptions, GraphQueryParams, GraphQueryPlan, GraphQueryResult, GraphQueryStats } from '@socketsecurity/micrograph/graph-query'
import type { LockfileSubject } from '@socketsecurity/micrograph/lockfile'

const HERE = new URL('./', import.meta.url)

export const WEEKS = 52
const NAMES = 900
const TOP = 160
const MEMBERS = ['.', 'web', 'api', 'cli', 'docs'] as const
const BUMP = 0.012
const REWIRE = 0.3
const ADD = 0.08
const DROP = 0.05
const MAX_DEPS = 5

export const LIMITS = { budget: 5_000_000, timeLimitMs: 250, memoryLimit: 64 * 2 ** 20 }

type Random = () => number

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

function below(next: Random, count: number): number {
  return Math.floor(next() * count)
}

function at<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new Error(`No entry ${index}`)
  }
  return found
}

function got<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const found = map.get(key)
  if (found === undefined) {
    throw new Error(`No entry ${String(key)}`)
  }
  return found
}

const WORDS = ['ash', 'bay', 'cog', 'dune', 'elm', 'fern', 'gale', 'haze', 'iris', 'jade', 'kiln', 'loam', 'moss', 'nook', 'opal', 'peat', 'quay', 'reef', 'silt', 'tarn', 'umber', 'vale', 'wold', 'yew', 'zinc']

function nameOf(index: number): string {
  const word = at(WORDS, index % WORDS.length)
  return index < WORDS.length ? word : `${word}-${Math.floor(index / WORDS.length)}`
}

type Release = { readonly name: number; readonly version: number; readonly deps: readonly number[] }

/** A registry whose names release new versions over the weeks, and a workspace whose direct dependencies drift. */
export type Drift = {
  readonly releases: Release[][]
  readonly current: number[][]
  readonly direct: (readonly [main: number[], dev: number[]])[][]
}

function depsOf(next: Random, name: number, from?: readonly number[]): number[] {
  const later = NAMES - name - 1
  if (later <= 0) {
    return []
  }
  const deps = new Set(from ?? Array.from({ length: below(next, MAX_DEPS + 1) }, () => name + 1 + below(next, Math.min(later, 120))))
  if (from && next() < REWIRE) {
    const listed = [...deps]
    if (listed.length && next() < 0.5) {
      deps.delete(at(listed, below(next, listed.length)))
    } else if (deps.size < MAX_DEPS) {
      deps.add(name + 1 + below(next, Math.min(later, 120)))
    }
  }
  return [...deps].sort((a, b) => a - b)
}

export function drift(seed: number, weeks = WEEKS, bump = BUMP): Drift {
  const next = randomOf(seed)
  const releases: Release[][] = Array.from({ length: NAMES }, (_, name) => [{ name, version: 0, deps: depsOf(next, name) }])
  const pickTop = () => below(next, TOP)
  let members = MEMBERS.map(member => {
    const main = new Set(Array.from({ length: member === '.' ? 3 : 4 + below(next, 8) }, pickTop))
    const dev = new Set(Array.from({ length: 1 + below(next, 4) }, pickTop))
    return [main, dev] as const
  })
  let versions = releases.map(() => 0)
  const current: number[][] = []
  const direct: (readonly [number[], number[]])[][] = []
  for (let week = 0; week < weeks; week++) {
    if (week > 0) {
      versions = versions.map((version, name) => {
        if (next() >= bump) {
          return version
        }
        const found = at(releases, name)
        found.push({ name, version: found.length, deps: depsOf(next, name, at(found, version).deps) })
        return found.length - 1
      })
      members = members.map(([main, dev]) => {
        const grown = new Set(main)
        if (next() < ADD) {
          grown.add(pickTop())
        }
        if (grown.size > 1 && next() < DROP) {
          grown.delete(at([...grown], below(next, grown.size)))
        }
        return [grown, dev] as const
      })
    }
    current.push(versions)
    direct.push(members.map(([main, dev]) => [[...main].sort((a, b) => a - b), [...dev].sort((a, b) => a - b)] as const))
  }
  return { releases, current, direct }
}

export function packageId(release: Release): string {
  return `pkg:npm/${nameOf(release.name)}@1.${release.version}.0`
}

/** One week's lockfile, recorded as a producer of its own. */
export async function snapshot(world: Drift, week: number): Promise<MicroSBOMStore<string>> {
  const versions = at(world.current, week)
  const release = (name: number) => at(at(world.releases, name), at(versions, name))
  const store = new MicroSBOMStore((id: string) => id)
  const graphs = at(world.direct, week).map(([main, dev]) => {
    const positions = new Map<number, number>()
    const order: number[] = []
    const visit = (name: number): number => {
      const known = positions.get(name)
      if (known !== undefined) {
        return known
      }
      const position = order.push(name) - 1
      positions.set(name, position)
      for (const dep of release(name).deps) {
        visit(dep)
      }
      return position
    }
    const groups = [
      { name: 'main', direct: main.map(visit) },
      { name: 'dev', direct: dev.map(visit) },
    ].filter(group => group.direct.length > 0)
    const children = order.map(name => release(name).deps.map(dep => got(positions, dep)))
    return { order, groups, children }
  })
  const names = [...new Set(graphs.flatMap(graph => graph.order))].sort((a, b) => a - b)
  const batch = store.batch()
  const refs = new Map(names.map(name => [name, batch.add({ kind: 'package', id: packageId(release(name)) })]))
  const node = await batch.commit()
  const encoder = new LockfileWorkspace(store)
  for (const [member, graph] of graphs.entries()) {
    const subjects = graph.order.map((name): LockfileSubject => ({ package: node(got(refs, name)) }))
    await encoder.addMember({ key: at(MEMBERS, member), groups: graph.groups }, lockfileGraph(subjects, graph.children))
  }
  const { workspace } = await encoder.commit('.')
  const producer = store.batch()
  producer.add({ kind: 'producer', tool: 'strata-example', run: weekName(week), workspaces: [workspace] })
  await producer.commit()
  return store
}

export function weekName(week: number): string {
  return `week ${String(week + 1).padStart(2, '0')}`
}

async function text(store: MicroSBOMStore<string>): Promise<string> {
  const parts: string[] = []
  for await (const chunk of store.chunks()) {
    parts.push(chunk)
  }
  return parts.join('')
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export type Composed = { readonly order: readonly number[]; readonly text: string; readonly sha256: string; readonly ms: number }

/** The snapshots composed in `order` (§6). */
export async function composed(stores: readonly MicroSBOMStore<string>[], order: readonly number[]): Promise<Composed & { readonly store: MicroSBOMStore<string> }> {
  const started = performance.now()
  const store = await composeMicroSBOMs((id: string) => id, order.map(week => at(stores, week)))
  const written = await text(store)
  return { order, text: written, sha256: sha256(written), ms: performance.now() - started, store }
}

const WEEK_PACKAGES = (run: string) => Q.subjects('producerPackage').at(Q.named('producer', 'run', Q.param(run))).ends()
const ADDED = WEEK_PACKAGES('week').except(WEEK_PACKAGES('before'))
const DROPPED = WEEK_PACKAGES('before').except(WEEK_PACKAGES('week'))

type Counts = { readonly records: number; readonly bytes: number }

export type Strata = {
  readonly world: Drift
  readonly snapshots: readonly { readonly bytes: number; readonly records: number; readonly sha256: string; readonly text: string }[]
  readonly stores: readonly MicroSBOMStore<string>[]
  readonly composed: Composed
  readonly counts: Counts
  readonly packageIds: readonly string[]
  readonly queries: GraphQueryEngine
  readonly plans: { readonly week: GraphQueryPlan; readonly added: GraphQueryPlan; readonly dropped: GraphQueryPlan }
  readonly timings: { readonly snapshotsMs: number; readonly composeMs: number; readonly engineMs: number }
  brotli?: Promise<Packed>
  shuffles: number
  shuffling?: Promise<Shuffled>
  turn: Promise<unknown>
}

function since(start: number): number {
  return performance.now() - start
}

export async function strata(seed: number, weeks = WEEKS, bump = BUMP): Promise<Strata> {
  const world = drift(seed, weeks, bump)
  let started = performance.now()
  const stores: MicroSBOMStore<string>[] = []
  const snapshots = []
  for (let week = 0; week < weeks; week++) {
    const store = await snapshot(world, week)
    const written = await text(store)
    stores.push(store)
    snapshots.push({ bytes: Buffer.byteLength(written), records: store.size, sha256: sha256(written), text: written })
  }
  const snapshotsMs = since(started)
  const { store: union, ...first } = await composed(stores, [...stores.keys()])
  const numbering = await union.numbering()
  started = performance.now()
  const bytes = new TextEncoder().encode(first.text)
  const queries = new GraphQueryEngine(MICRO_SBOM_SPEC, bytes)
  const engineMs = since(started)
  return {
    world,
    snapshots,
    stores,
    composed: first,
    counts: { records: union.size, bytes: bytes.length },
    packageIds: numbering.table('package').map(node => {
      const id = union.identity(node, 'id')
      if (id === undefined) {
        throw new Error(`Package ${node} has no id`)
      }
      return id
    }),
    queries,
    plans: { week: queries.compile(WEEK_PACKAGES('week')), added: queries.compile(ADDED), dropped: queries.compile(DROPPED) },
    timings: { snapshotsMs, composeMs: first.ms, engineMs },
    shuffles: 0,
    turn: Promise.resolve(),
  }
}

export function shuffled(count: number, next: Random): number[] {
  const order = [...Array(count).keys()]
  for (let index = order.length - 1; index > 0; index--) {
    const other = below(next, index + 1)
    const held = at(order, index)
    order[index] = at(order, other)
    order[other] = held
  }
  return order
}

type Memory = { readonly rss: number; readonly heapUsed: number }

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

// One request at a time: the engine queues runs, and a queued run's ms counts its wait.
function inTurn<T>(found: Strata, run: () => Promise<T>): Promise<T> {
  const done = found.turn.then(run)
  found.turn = done.catch(() => undefined)
  return done
}

type Shuffled = Omit<Composed, 'text'> & { readonly same: boolean }

// Shuffles asked while one composes share it, so a burst composes once.
export function shuffle(found: Strata): Promise<Shuffled> {
  found.shuffling ??= (async () => {
    found.shuffles++
    const again = await composed(found.stores, shuffled(found.stores.length, randomOf(found.shuffles)))
    return { order: again.order, sha256: again.sha256, ms: again.ms, same: again.text === found.composed.text }
  })().finally(() => {
    delete found.shuffling
  })
  return found.shuffling
}

export type Asker = {
  readonly limits: GraphListOptions
  run(plan: GraphQueryPlan, params: GraphQueryParams): Promise<GraphQueryResult>
  charge<T>(listing: GraphListing<T>): GraphListing<T>
}

export function standalone(found: Strata, ran: (charged: GraphQueryResult | GraphListing<unknown>) => void = () => undefined): Asker {
  return {
    limits: LIMITS,
    async run(plan, params) {
      const result = await found.queries.run(plan, { ...LIMITS, params })
      ran(result)
      return result
    },
    charge(listing) {
      ran(listing)
      return listing
    },
  }
}

type Answer = { readonly ok: true; readonly ids: string[]; readonly stats: GraphQueryStats } | { readonly ok: false; readonly error: string; readonly stats: GraphQueryStats }

function idOf(found: Strata, position: number): string {
  const id = found.packageIds[position]
  if (id === undefined) {
    throw new Error(`Node ${position} is no package`)
  }
  return id
}

// A complemented answer is every node of its universe but those listed; listing the universe is charged too.
async function answerOf(found: Strata, result: GraphQueryResult, ask: Asker): Promise<Answer> {
  if (!result.ok) {
    return { ok: false, error: result.error.message, stats: result.stats }
  }
  if (result.value.sort !== 'nodes') {
    return { ok: false, error: `answered ${result.value.sort}`, stats: result.stats }
  }
  const { nodes, complemented, universe } = result.value
  if (!complemented) {
    return { ok: true, ids: nodes.map(position => idOf(found, position)), stats: result.stats }
  }
  if (universe === undefined) {
    throw new Error('A complemented answer names no universe')
  }
  const listed = ask.charge(await universe.nodes(ask.limits))
  const stats = {
    ms: result.stats.ms + listed.stats.ms,
    steps: result.stats.steps + listed.stats.steps,
    held: Math.max(result.stats.held, listed.stats.held),
    built: result.stats.built + listed.stats.built,
  }
  if (!listed.ok) {
    return { ok: false, error: listed.error.message, stats }
  }
  const left = new Set(nodes)
  return { ok: true, ids: listed.value.filter(position => !left.has(position)).map(position => idOf(found, position)), stats }
}

/** What a week holds, and what it added and dropped against the week before. */
export function layer(found: Strata, week: number, ask: Asker = standalone(found)) {
  if (!Number.isInteger(week) || week < 0 || week >= found.snapshots.length) {
    return Promise.reject(new RangeError(`No week ${week}`))
  }
  return inTurn(found, async () => {
    const params = { week: weekName(week), before: weekName(Math.max(0, week - 1)) }
    const held = await answerOf(found, await ask.run(found.plans.week, params), ask)
    const added = await answerOf(found, await ask.run(found.plans.added, params), ask)
    const dropped = await answerOf(found, await ask.run(found.plans.dropped, params), ask)
    return { week, name: weekName(week), held, added, dropped, memory: memory() }
  })
}

type Packed = { readonly composed: number; readonly last: number; readonly sum: number }

function brotliSize(text: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(text)
    brotliCompress(
      bytes,
      { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } },
      (error, out) => (error ? reject(error) : resolve(out.length)),
    )
  })
}

/** Brotli quality 11 sizes of the composed document, the last snapshot and all snapshots apart, computed once. */
export function brotliSizes(found: Strata): Promise<Packed> {
  found.brotli ??= (async () => {
    const each = await Promise.all(found.snapshots.map(({ text: written }) => brotliSize(written)))
    return { composed: await brotliSize(found.composed.text), last: at(each, each.length - 1), sum: each.reduce((sum, size) => sum + size, 0) }
  })().catch((error: unknown) => {
    delete found.brotli
    throw error
  })
  return found.brotli
}

function start(found: Strata) {
  return {
    weeks: found.snapshots.map(({ bytes }, week) => ({ name: weekName(week), bytes })),
    composed: { ...found.counts, sha256: found.composed.sha256 },
    packages: found.packageIds.length,
    timings: found.timings,
    queries: { week: WEEK_PACKAGES('week').node, added: ADDED.node, dropped: DROPPED.node },
  }
}

/** The weekly chance each name releases a new version, one document per rate. */
export const BUMPS = [0, 0.002, 0.012, 0.05] as const

export type StrataSet = { readonly seed: number; readonly weeks: number; readonly built: Map<number, Promise<Strata>> }

export function strataSet(seed: number, weeks = WEEKS): StrataSet {
  return { seed, weeks, built: new Map() }
}

export function strataAt(set: StrataSet, rate: number): Promise<Strata> {
  const bump = BUMPS[rate]
  if (bump === undefined) {
    return Promise.reject(new RangeError(`No drift ${rate}`))
  }
  let found = set.built.get(rate)
  if (found === undefined) {
    found = strata(set.seed, set.weeks, bump).catch((error: unknown) => {
      set.built.delete(rate)
      throw error
    })
    set.built.set(rate, found)
  }
  return found
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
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
export async function route(
  set: StrataSet,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  ran?: (charged: GraphQueryResult | GraphListing<unknown>) => void,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const found = () => strataAt(set, integer(url.searchParams.get('drift'), 'drift'))
  if (request.method === 'GET' && path === '/api/start') {
    json(response, { ...start(await found()), bumps: BUMPS })
    return
  }
  if (request.method === 'GET' && path === '/api/brotli') {
    json(response, await brotliSizes(await found()))
    return
  }
  if (request.method === 'GET' && path === '/api/layer') {
    const at = await found()
    const { held, ...rest } = await layer(at, integer(url.searchParams.get('week'), 'week'), standalone(at, ran))
    json(response, { ...rest, held: held.ok ? { ok: true, stats: held.stats, count: held.ids.length } : held })
    return
  }
  if (request.method === 'POST' && path === '/api/shuffle') {
    json(response, await shuffle(await found()))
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

export async function startStrata(found: StrataSet, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4973' }, seed: { type: 'string', default: '11' } } })
  const set = strataSet(integer(values.seed, '--seed'))
  await strataAt(set, 1)
  const { url } = await startStrata(set, integer(values.port, '--port'))
  console.log(`Strata on ${url}`)
}
