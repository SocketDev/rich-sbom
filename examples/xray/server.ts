import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

import { isJsonObject } from '@socketsecurity/micrograph/canonical-json'
import { exportCycloneDX } from '@socketsecurity/micrograph/cyclonedx-export'
import { MICRO_SBOM_SPEC, isObject } from '@socketsecurity/micrograph/document'
import { graphLayout } from '@socketsecurity/micrograph/graph-layout'
import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { graphKindAt } from '@socketsecurity/micrograph/graph-spec'
import { microSBOMNodesOf } from '@socketsecurity/micrograph/store'

import { sizesBuilt, sizesMicrograph } from '../../scripts/sizes/sizes.ts'
import { SEED, SHAPES, syntheticBom } from './bom.ts'

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { JsonValue } from '@socketsecurity/micrograph/canonical-json'
import type { GraphQueryParams, GraphQueryPlan, GraphQueryResult, GraphQueryStats } from '@socketsecurity/micrograph/graph-query'

const HERE = new URL('./', import.meta.url)

const WHY_K = 6
const LIMITS = { budget: 2_000_000, timeLimitMs: 250, memoryLimit: 64 * 2 ** 20 }

// UTF-8 byte offsets, end exclusive.
export type Region = readonly [start: number, end: number, tint: number]

type Path = readonly (string | number)[]

// `member` is where an object member's key starts, else `start`.
export function spannedJson(value: JsonValue, mark: (path: Path, start: number, end: number, node: JsonValue, member: number) => void): string {
  const parts: string[] = []
  let at = 0
  const put = (text: string) => {
    parts.push(text)
    at += Buffer.byteLength(text)
  }
  const walk = (node: JsonValue, path: (string | number)[], member = at) => {
    const start = at
    if (Array.isArray(node)) {
      put('[')
      for (const [index, item] of node.entries()) {
        if (index) {
          put(',')
        }
        path.push(index)
        walk(item, path)
        path.pop()
      }
      put(']')
    } else if (isJsonObject(node)) {
      put('{')
      let first = true
      for (const [key, item] of Object.entries(node)) {
        if (!first) {
          put(',')
        }
        first = false
        const member = at
        put(`${JSON.stringify(key)}:`)
        path.push(key)
        walk(item, path, member)
        path.pop()
      }
      put('}')
    } else {
      put(JSON.stringify(node))
    }
    mark(path, start, at, node, member)
  }
  walk(value, [])
  return parts.join('')
}

export const TINTS = [
  'structure',
  'package',
  'dependency',
  'replacement',
  'dependencyGroup',
  'member',
  'workspace',
  'producer',
  'declaration',
  'chunk',
  'overlay',
  'metadata',
  'component',
  'bom-ref',
  'dependencies',
] as const

type Tint = (typeof TINTS)[number]

function tint(name: Tint): number {
  return TINTS.indexOf(name)
}

function isTint(name: string): name is Tint {
  return TINTS.some(known => known === name)
}

type Block = { readonly tint: number; readonly kind?: number }

function block(name: string, kind?: number): Block {
  if (!isTint(name)) {
    throw new Error(`No tint for the ${name} block`)
  }
  return { tint: tint(name), ...(kind === undefined ? {} : { kind }) }
}

const BLOCKS = new Map<string, Block>([
  ...MICRO_SBOM_SPEC.blocks.map((index): [string, Block] => {
    const kind = graphKindAt(MICRO_SBOM_SPEC, index)
    return [kind.blockKey, block(kind.name, index)]
  }),
  [MICRO_SBOM_SPEC.declarations.key, block('declaration')],
  [MICRO_SBOM_SPEC.chunks.key, block('chunk')],
  [MICRO_SBOM_SPEC.overlays.key, block('overlay')],
])

function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`No ${what}`)
  }
  return value
}

function asJson(text: string): JsonValue {
  const parsed: JsonValue = JSON.parse(text)
  return parsed
}

function string(value: JsonValue | undefined, what: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${what} is no string`)
  }
  return value
}

type Micro = {
  readonly bytes: Uint8Array
  // By position (query language §1): its record, and the package it is or names.
  readonly nodes: Region[]
  readonly named: (number | undefined)[]
  readonly regions: Region[]
  readonly packageIds: string[]
  readonly packagePositions: number[]
  readonly packageIndex: ReadonlyMap<string, number>
}

async function micro(text: string): Promise<Micro> {
  const doc = asJson(text)
  const layout = graphLayout(MICRO_SBOM_SPEC, doc)
  if ('rule' in layout) {
    throw new Error(`The micrograph breaks ${layout.rule}: ${layout.detail}`)
  }
  const regions: Region[] = []
  const nodes: Region[] = []
  const written = spannedJson(doc, (path, start, end) => {
    const [key, index] = path
    const at = path.length === 2 && typeof key === 'string' ? BLOCKS.get(key) : undefined
    if (at === undefined || typeof index !== 'number') {
      return
    }
    const region: Region = [start, end, at.tint]
    regions.push(region)
    if (at.kind !== undefined) {
      nodes[known(layout.starts[at.kind], `the start of block ${String(key)}`) + index] = region
    }
  })
  if (written !== text) {
    throw new Error('The micrograph is not written as JSON.stringify writes its value')
  }
  const inputs = await microSBOMNodesOf(text)
  const packageIds: string[] = []
  const packagePositions: number[] = []
  const indexAt = new Map<number, number>()
  for (const [position, input] of inputs.entries()) {
    if (input.kind === 'package') {
      indexAt.set(position, packageIds.length)
      packageIds.push(input.id)
      packagePositions.push(position)
    }
  }
  return {
    bytes: new TextEncoder().encode(text),
    nodes,
    named: inputs.map((input, position) =>
      input.kind === 'package' ? indexAt.get(position) : input.kind === 'dependency' && input.package !== undefined ? indexAt.get(input.package) : undefined,
    ),
    regions,
    packageIds,
    packagePositions,
    packageIndex: new Map(packageIds.map((id, index) => [id, index])),
  }
}

type Bom = {
  readonly bytes: number
  readonly regions: Region[]
  readonly refs: Map<string, { readonly component?: Region; readonly ref?: Region; readonly entry?: Region }>
  readonly root?: string
}

function bom(value: JsonValue): { readonly text: string; readonly bom: Bom } {
  const regions: Region[] = []
  const refs = new Map<string, { component?: Region; ref?: Region; entry?: Region }>()
  const of = (ref: string) => {
    const found = refs.get(ref) ?? {}
    refs.set(ref, found)
    return found
  }
  const isComponent = (path: Path): boolean =>
    path.length === 2
      ? (path[0] === 'metadata' && path[1] === 'component') || (path[0] === 'components' && typeof path[1] === 'number')
      : typeof path.at(-1) === 'number' && path.at(-2) === 'components' && isComponent(path.slice(0, -2))
  let root: string | undefined
  const text = spannedJson(value, (path, start, end, node, member) => {
    const last = path.at(-1)
    if (path.length === 1 && last === 'metadata') {
      regions.push([start, end, tint('metadata')])
    } else if (path.length === 2 && path[0] === 'dependencies') {
      const region: Region = [start, end, tint('dependencies')]
      regions.push(region)
      if (isJsonObject(node)) {
        of(string(node['ref'], 'A dependency ref')).entry = region
      }
    } else if (last === 'bom-ref') {
      const region: Region = [member, end, tint('bom-ref')]
      regions.push(region)
      if (isComponent(path.slice(0, -1))) {
        of(string(node, 'A bom-ref')).ref = region
      }
    } else if (isComponent(path) && isJsonObject(node)) {
      const region: Region = [start, end, tint('component')]
      regions.push(region)
      const ref = string(node['bom-ref'], 'A bom-ref')
      of(ref).component = region
      if (path[0] === 'metadata') {
        root = ref
      }
    }
  })
  return { text, bom: { bytes: Buffer.byteLength(text), regions, refs, ...(root === undefined ? {} : { root }) } }
}

export type Xray = {
  readonly name: string
  readonly micro: Micro
  readonly microText: string
  readonly bomText: string
  readonly bom: Bom
  readonly queries: GraphQueryEngine
  readonly plan: GraphQueryPlan
  readonly timings: { readonly buildMs: number; readonly engineMs: number }
  brotli?: Promise<{ readonly micro: number; readonly bom: number }>
}

function since(start: number): number {
  return performance.now() - start
}

function member(value: unknown, name: string): unknown {
  return isObject(value) ? value[name] : undefined
}

function nameOf(json: unknown): string {
  const component = member(member(json, 'metadata'), 'component')
  const name = member(component, 'name')
  const version = member(component, 'version')
  if (typeof name !== 'string') {
    return 'a BOM naming no root component'
  }
  return typeof version === 'string' ? `${name} ${version}` : name
}

const WHY = Q.why(Q.named('package', 'id', Q.param('id')), WHY_K, { total: true, cross: 'all' })

export async function xray(json: unknown): Promise<Xray> {
  let started = performance.now()
  const { overlays, producer } = await sizesBuilt(['cyclonedx', json])
  const microText = await sizesMicrograph(overlays)
  const refused = (what: string) => () => {
    throw new Error(`A BOM read from CycloneDX is written back as read, with no ${what} of the host's`)
  }
  const boms = await exportCycloneDX(overlays, producer, { package: refused('package'), member: refused('member') })
  const [exported] = boms
  if (boms.length !== 1 || exported === undefined) {
    throw new Error(`The BOM is written back as ${boms.length} BOMs, not one`)
  }
  const written = bom(exported)
  const buildMs = since(started)
  const read = await micro(microText)
  started = performance.now()
  const queries = new GraphQueryEngine(MICRO_SBOM_SPEC, read.bytes)
  const engineMs = since(started)
  return {
    name: nameOf(json),
    micro: read,
    microText,
    bomText: written.text,
    bom: written.bom,
    queries,
    plan: queries.compile(WHY),
    timings: { buildMs, engineMs },
  }
}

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

// Quality 11, as docs/sizes.md counts.
export function brotliSizes(found: Xray): Promise<{ readonly micro: number; readonly bom: number }> {
  found.brotli ??= Promise.all([brotliSize(found.microText), brotliSize(found.bomText)]).then(
    ([micro, bomSize]) => ({ micro, bom: bomSize }),
    (error: unknown) => {
      delete found.brotli
      throw error
    },
  )
  return found.brotli
}

export type Runner = (plan: GraphQueryPlan, params: GraphQueryParams) => Promise<GraphQueryResult>

export function standalone(found: Xray, ran: (result: GraphQueryResult) => void = () => undefined): Runner {
  return async (plan, params) => {
    const result = await found.queries.run(plan, { ...LIMITS, params })
    ran(result)
    return result
  }
}

export type Lit = {
  readonly package: number
  readonly id: string
  readonly ok: boolean
  readonly error?: string
  readonly stats: GraphQueryStats
  readonly paths: number
  readonly total?: string
  // The package ids along the first listed path, from the direct dependency.
  readonly along: string[]
  readonly micro: Region[]
  readonly bom: Region[]
  readonly microBytes: number
  readonly bomBytes: number
}

function merged(regions: readonly Region[]): Region[] {
  const sorted = [...regions].sort((a, b) => a[0] - b[0])
  const out: [number, number, number][] = []
  for (const [start, end, tinted] of sorted) {
    const last = out.at(-1)
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end)
    } else {
      out.push([start, end, tinted])
    }
  }
  return out
}

function covered(regions: readonly Region[]): number {
  return regions.reduce((sum, [start, end]) => sum + end - start, 0)
}

// In the BOM, the packages a path names stand for its states: their bom-refs and dependencies entries.
export async function lit(found: Xray, pkg: number, run: Runner = standalone(found)): Promise<Lit> {
  const id = found.micro.packageIds[pkg]
  if (id === undefined) {
    throw new RangeError(`No package ${pkg}`)
  }
  const result = await run(found.plan, { id })
  if (!result.ok || result.value.sort !== 'why') {
    return {
      package: pkg,
      id,
      ok: false,
      error: result.ok ? `answered ${result.value.sort}` : result.error.message,
      stats: result.stats,
      paths: 0,
      along: [],
      micro: [],
      bom: [],
      microBytes: 0,
      bomBytes: 0,
    }
  }
  const { micro: read, bom: written } = found
  const microRegions: Region[] = []
  const packages = new Set<number>([pkg])
  let paths = 0
  let total = 0n
  for (const listing of result.value.listings) {
    paths += listing.paths.length
    total += BigInt(known(listing.total, 'the total a why with total: true counts'))
    for (const [source, node] of listing.chains) {
      for (const position of [source, node]) {
        const region = read.nodes[position]
        if (region !== undefined) {
          microRegions.push(region)
        }
        const named = read.named[position]
        if (named !== undefined) {
          packages.add(named)
        }
      }
    }
  }
  const along: string[] = []
  const chains = result.value.listings[0]?.chains ?? []
  let chain = chains[result.value.listings[0]?.paths[0] ?? -1]
  while (chain !== undefined) {
    const named = read.named[chain[1]]
    if (named !== undefined) {
      along.push(known(read.packageIds[named], `package ${named}`))
    }
    chain = chain.length === 3 ? chains[chain[2]] : undefined
  }
  const bomRegions: Region[] = []
  for (const named of packages) {
    const region = read.nodes[known(read.packagePositions[named], `package ${named}`)]
    if (region !== undefined) {
      microRegions.push(region)
    }
    const ref = written.refs.get(known(read.packageIds[named], `package ${named}`))
    bomRegions.push(...[ref?.ref, ref?.entry].filter(region => region !== undefined))
  }
  const rootRef = paths === 0 || written.root === undefined ? undefined : written.refs.get(written.root)
  bomRegions.push(...[rootRef?.ref, rootRef?.entry].filter(region => region !== undefined))
  const micro = merged(microRegions)
  const bomLit = merged(bomRegions)
  return {
    package: pkg,
    id,
    ok: true,
    stats: result.stats,
    paths,
    total: String(total),
    along,
    micro,
    bom: bomLit,
    microBytes: covered(micro),
    bomBytes: covered(bomLit),
  }
}

function overlap(region: Region | undefined, from: number, to: number): number {
  return region === undefined ? 0 : Math.min(region[1], to) - Math.max(region[0], from)
}

export function packageAt(found: Xray, side: 'micro' | 'bom', from: number, to: number): number | undefined {
  let best: number | undefined
  let most = 0
  let narrowest = Infinity
  const consider = (pkg: number | undefined, region: Region | undefined) => {
    const shared = overlap(region, from, to)
    const width = region === undefined ? Infinity : region[1] - region[0]
    if (pkg !== undefined && (shared > most || (shared === most && shared > 0 && width < narrowest))) {
      best = pkg
      most = shared
      narrowest = width
    }
  }
  const { micro: read, bom: written } = found
  if (side === 'micro') {
    read.nodes.forEach((region, position) => consider(read.named[position], region))
    return best
  }
  for (const [ref, { component, ref: named, entry }] of written.refs) {
    for (const region of [component, named, entry]) {
      consider(read.packageIndex.get(ref), region)
    }
  }
  return best
}

type Memory = { readonly rss: number; readonly heapUsed: number }

function memory(): Memory {
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}

function start(found: Xray) {
  return {
    name: found.name,
    tints: TINTS,
    micro: { bytes: found.micro.bytes.length, regions: found.micro.regions },
    bom: { bytes: found.bom.bytes, regions: found.bom.regions },
    packages: found.micro.packageIds,
    timings: found.timings,
    k: WHY_K,
    query: WHY.node,
  }
}

const STATIC: Readonly<Record<string, readonly [file: string, type: string]>> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/palette.js': ['palette.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function integer(text: string | null, name: string): number {
  if (text === null || !/^\d+$/.test(text)) {
    throw new RangeError(`${name} takes a whole number, not ${text}`)
  }
  return Number(text)
}

// `path` is below where the page is mounted.
export async function route(found: Xray, request: IncomingMessage, response: ServerResponse, path: string, run: Runner = standalone(found)): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')
  if (request.method === 'GET' && path === '/api/start') {
    json(response, start(found))
    return
  }
  if (request.method === 'GET' && path === '/api/brotli') {
    json(response, await brotliSizes(found))
    return
  }
  if (request.method === 'GET' && path === '/api/why') {
    const side = url.searchParams.get('side')
    let pkg: number | undefined
    if (side === 'micro' || side === 'bom') {
      const from = integer(url.searchParams.get('from'), 'from')
      pkg = packageAt(found, side, from, Math.max(from + 1, integer(url.searchParams.get('to'), 'to')))
    } else {
      pkg = integer(url.searchParams.get('package'), 'package')
    }
    json(response, pkg === undefined ? null : { ...(await lit(found, pkg, run)), memory: memory() })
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

export async function startXray(found: Xray, port = 0): Promise<{ readonly url: string; close(): Promise<void> }> {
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
  const { values } = parseArgs({ options: { port: { type: 'string', default: '4971' }, input: { type: 'string', default: '0' }, seed: { type: 'string', default: String(SEED) } } })
  const port = integer(values.port, '--port')
  const shape = SHAPES[integer(values.input, '--input')]
  if (shape === undefined) {
    throw new RangeError(`--input takes 0 to ${SHAPES.length - 1}`)
  }
  const { url } = await startXray(await xray(syntheticBom(shape, integer(values.seed, '--seed'))), port)
  console.log(`Byte X-ray on ${url}`)
}
