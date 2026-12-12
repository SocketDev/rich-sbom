import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { GraphQueryEngine, Q, collectGraphQuery } from '../../src/query/graph-query.js'
import { FAILUREACCESS, example } from '../helpers/test-domain.js'
import { NATIVE, documentText, listedResult, listedValue, queryEngine } from '../helpers/test-query.js'
import { identity, microSBOMOf, randomModules } from '../helpers/test-utils.js'

import type { NativeCursor, NativeEngine, NativeOverlayValues, NativeSpec } from '../../src/query/graph-query-native.js'
import type {
  GraphQueryChunk,
  GraphQueryEnd,
  GraphQuerySort,
  GraphQueryValue,
  GraphStreamOptions,
  QueryExpr,
} from '../../src/query/graph-query.js'

const dependencies = Q.nodes('dependency')
const packages = Q.nodes('package')
const groupPaths = Q.paths('group', Q.nodes('dependencyGroup'), dependencies)
const crossed = Q.paths('group', Q.nodes('member'), dependencies, 'matching')
const uses = Q.subjects('group').under('use')

const queries: QueryExpr<GraphQuerySort>[] = [
  packages,
  uses.except(Q.subjects('group', 'name', 'test').under('use')).ends(),
  packages.except(packages),
  uses,
  Q.occurrences('use', dependencies),
  Q.rewrites('group', dependencies),
  groupPaths.count(),
  groupPaths.shortest(3),
  groupPaths.all(),
  groupPaths.graph(),
  crossed.reaches(),
  crossed.sources(),
  Q.why(packages, 2, { total: true, bySource: true }),
  Q.variants(),
  Q.introducedBy('use', packages),
  Q.dependents(packages),
]

async function streamed(
  engine: GraphQueryEngine,
  query: QueryExpr<GraphQuerySort>,
  options: GraphStreamOptions,
): Promise<GraphQueryChunk[]> {
  const chunks: GraphQueryChunk[] = []
  for await (const chunk of engine.stream(engine.compile(query), options)) {
    chunks.push(chunk)
  }
  return chunks
}

async function* replayed(chunks: readonly GraphQueryChunk[]): AsyncIterable<GraphQueryChunk> {
  yield* chunks
}

function endOf(chunks: readonly GraphQueryChunk[]): GraphQueryEnd {
  const ends = chunks.filter(chunk => chunk.chunk === 'end')
  const last = chunks.at(-1)
  expect(ends).toHaveLength(1)
  if (last?.chunk !== 'end') {
    throw new Error('A stream ends with its end chunk')
  }
  return last
}

function runsOf(chunks: readonly GraphQueryChunk[]): GraphQueryValue[] {
  return chunks.flatMap(chunk => (chunk.chunk === 'items' ? [chunk.value] : []))
}

function itemsOf(value: GraphQueryValue): readonly unknown[] {
  switch (value.sort) {
    case 'nodes':
      return value.complemented || value.universe ? [value] : value.nodes
    case 'subjects':
    case 'occurrences':
      return [value]
    case 'rewrites':
      return value.rewrites
    case 'count':
      return value.counts
    case 'reaches':
      return value.reaches
    case 'graph':
      return value.graphs
    default:
      return value.listings
  }
}

const encoder = new TextEncoder()

// As the native build writes an item, a bigint as `{ $bigint }`.
function bytesOf(item: unknown): number {
  const text = JSON.stringify(item, (_, at: unknown) => (typeof at === 'bigint' ? { $bigint: String(at) } : at))
  return encoder.encode(text).length
}

async function explaining(): Promise<GraphQueryEngine> {
  const text = example('micro-sbom.md')
  const doc = JSON.parse(text)
  const overlays = await MicroSBOMOverlays.load(text, identity, MICRO_SBOM_OVERLAYS)
  return queryEngine(MICRO_SBOM_SPEC, doc, { overlays })
}

const explain = Q.explain(Q.nodes('package', 'id', FAILUREACCESS), ['declarations', 'definedAt'], { cross: 'all' })

function counted(largestBytes?: number): {
  engineOf: (document: Uint8Array) => GraphQueryEngine
  started: () => number
  closed: () => number
  asked: () => readonly (number | undefined)[]
  sent: () => readonly string[]
} {
  let started = 0
  let closed = 0
  const asked: (number | undefined)[] = []
  const sent: string[] = []
  const Engine = NATIVE.NativeEngine
  class Counted implements NativeEngine {
    readonly #engine: NativeEngine
    constructor(
      spec: NativeSpec,
      document: Uint8Array,
      hasOverlays: boolean,
      unresolvedOverlays: string[],
      unresolvedKinds: Record<string, string>,
    ) {
      this.#engine = new Engine(spec, document, hasOverlays, unresolvedOverlays, unresolvedKinds)
    }
    overlayKinds(kinds: Record<string, string>): void {
      this.#engine.overlayKinds(kinds)
    }
    overlayRevision(revision: number): void {
      this.#engine.overlayRevision(revision)
    }
    overlayValues(name: string, starts: Uint32Array, paths: Int32Array, texts: string[]): void {
      this.#engine.overlayValues(name, starts, paths, texts)
    }
    overlayValuesOf(name: string, values: NativeOverlayValues): void {
      this.#engine.overlayValuesOf(name, values)
    }
    overlaysIn(node: string): string[] {
      return this.#engine.overlaysIn(node)
    }
    compile(node: string, limits: string | null): { readonly sort: GraphQuerySort; readonly params: string[] } {
      return this.#engine.compile(node, limits)
    }
    defaultMemoryLimit(): number {
      return this.#engine.defaultMemoryLimit()
    }

    defaultCacheLimit(): number {
      return this.#engine.defaultCacheLimit()
    }

    setCacheLimit(bytes: number): void {
      this.#engine.setCacheLimit(bytes)
    }
    async start(node: string, params: string[], options: string): Promise<NativeCursor> {
      started++
      sent.push(options)
      const cursor = await this.#engine.start(node, params, options)
      return {
        next: maxBytes => {
          asked.push(maxBytes)
          return cursor.next(maxBytes, largestBytes)
        },
        close: () => {
          closed++
          cursor.close()
        },
      }
    }
  }
  const engineOf = (document: Uint8Array) => {
    NATIVE.NativeEngine = Counted
    try {
      return new GraphQueryEngine(MICRO_SBOM_SPEC, document)
    } finally {
      NATIVE.NativeEngine = Engine
    }
  }
  return { engineOf, started: () => started, closed: () => closed, asked: () => asked, sent: () => sent }
}

describe('stream', () => {
  it.each([3, 8])('collects, cut small, into what run answers, seed %i', async seed => {
    const doc = randomModules(seed, 3)
    let complemented = false
    for (const query of queries) {
      const ran = queryEngine(MICRO_SBOM_SPEC, doc)
      const result = await ran.run(ran.compile(query))
      for (const maxChunkBytes of [0, 48]) {
        const name = `${JSON.stringify(query.node)} in ${maxChunkBytes}`
        const engine = queryEngine(MICRO_SBOM_SPEC, doc)
        const chunks = await streamed(engine, query, { maxChunkBytes })
        expect(await listedResult(await collectGraphQuery(replayed(chunks))), name).toEqual(await listedResult(result))
        expect(endOf(chunks).stats.steps, name).toBe(result.stats.steps)
        const runs = runsOf(chunks)
        if (runs.length > 1) {
          expect(runs.every(run => itemsOf(run).length > 0), name).toBe(true)
        }
        complemented ||= runs.some(run => run.sort === 'nodes' && run.complemented === true)
      }
    }
    expect(complemented).toBe(true)
  })

  it('collects explain, with its overlay values, into what run answers', async () => {
    const engine = await explaining()
    const result = await engine.run(engine.compile(explain))
    const chunks = await streamed(await explaining(), explain, { maxChunkBytes: 0 })
    expect(await collectGraphQuery(replayed(chunks))).toEqual({ ...result, stats: endOf(chunks).stats })
  })

  it.each([0, 48, 200, 1000])('fills each chunk to %i bytes of items, but one item', async maxChunkBytes => {
    const doc = randomModules(8, 3)
    let several = false
    for (const query of [...queries, explain]) {
      const engine = query === explain ? await explaining() : queryEngine(MICRO_SBOM_SPEC, doc)
      const runs = runsOf(await streamed(engine, query, { maxChunkBytes })).map(run => itemsOf(run).map(bytesOf))
      const name = JSON.stringify(query.node)
      for (const [at, run] of runs.entries()) {
        const bytes = run.reduce((sum, each) => sum + each, 0)
        if (run.length > 1) {
          expect(bytes, name).toBeLessThanOrEqual(maxChunkBytes)
        }
        const next = runs[at + 1]?.[0]
        if (next !== undefined) {
          expect(bytes + next, name).toBeGreaterThan(maxChunkBytes)
        }
      }
      several ||= runs.some(run => run.length > 1)
    }
    expect(several).toBe(maxChunkBytes > 0)
  })

  it('ends a run past its budget in one error end, as run fails', async () => {
    const doc = randomModules(3, 3)
    for (const query of queries) {
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      const chunks = await streamed(engine, query, { budget: 0, maxChunkBytes: 0 })
      const end = endOf(chunks)
      expect(chunks).toEqual([end])
      expect(end).toMatchObject({ status: 'error', error: { kind: 'steps' }, problems: expect.any(Array) })
      expect(end.stats.steps).toBe(0)
      const failed = await engine.run(engine.compile(query), { budget: 0 })
      expect(failed).toMatchObject({ ok: false, error: end.status === 'error' ? end.error : {} })
    }
  })

  it('may yield items before an error end, which run never returns', async () => {
    const doc = randomModules(3, 3)
    for (const query of [packages, groupPaths.all(), Q.why(packages, 2, { bySource: true })]) {
      const full = await streamed(queryEngine(MICRO_SBOM_SPEC, doc), query, { maxChunkBytes: 0 })
      const items = runsOf(full).flatMap(itemsOf)
      const budget = endOf(full).stats.steps - 1
      const cut = await streamed(queryEngine(MICRO_SBOM_SPEC, doc), query, { budget, maxChunkBytes: 0 })
      const partial = runsOf(cut).flatMap(itemsOf)
      const end = endOf(cut)
      expect(end).toMatchObject({ status: 'error', error: { kind: 'steps' } })
      expect(await collectGraphQuery(replayed(cut))).toEqual({
        ok: false,
        error: end.status === 'error' ? end.error : undefined,
        problems: end.problems,
        stats: end.stats,
      })
      expect(partial.length).toBeGreaterThan(0)
      expect(partial.length).toBeLessThan(items.length)
      expect(partial).toEqual(items.slice(0, partial.length))
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      expect(await engine.run(engine.compile(query), { budget })).toMatchObject({ ok: false, error: { kind: 'steps' } })
    }
  })

  it('is done after its end, and its native cursor refuses another chunk', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, randomModules(3))
    const chunks = engine.stream(engine.compile(packages), { maxChunkBytes: 0 })[Symbol.asyncIterator]()
    let next = await chunks.next()
    while (!next.done && next.value.chunk !== 'end') {
      next = await chunks.next()
    }
    expect(next.done).toBe(false)
    expect(await chunks.next()).toEqual({ done: true, value: undefined })
    const native = new NATIVE.NativeEngine(MICRO_SBOM_SPEC.native, documentText(microSBOMOf(randomModules(3))), false, [], {})
    const node = JSON.stringify(packages.node)
    native.compile(node, null)
    const cursor = await native.start(node, [], '{}')
    let chunk: { readonly chunk: string } = JSON.parse((await cursor.next(0)).json)
    while (chunk.chunk !== 'end') {
      chunk = JSON.parse((await cursor.next(0)).json)
    }
    await expect(cursor.next(0)).rejects.toThrow('ended')
    await expect(cursor.next(0)).rejects.toThrow('closed')
    expect(() => cursor.next(Number.NaN)).toThrow('A chunk cannot hold NaN bytes')
  })

  it("sends the engine's default memory limit unless the host sets one", async () => {
    const { engineOf, sent } = counted()
    const engine = engineOf(documentText(microSBOMOf(randomModules(3))))
    await engine.run(engine.compile(packages))
    await engine.run(engine.compile(packages), { memoryLimit: 1234 })
    expect(sent().map(options => JSON.parse(options))).toMatchObject([
      { memoryLimit: engine.defaultMemoryLimit },
      { memoryLimit: 1234 },
    ])
  })

  it('closes its native cursor as it yields the end', async () => {
    const { engineOf, closed } = counted()
    const engine = engineOf(documentText(microSBOMOf(randomModules(3))))
    const chunks = engine.stream(engine.compile(packages), { maxChunkBytes: 0 })
    let next = await chunks.next()
    while (!next.done && next.value.chunk !== 'end') {
      expect(closed()).toBe(0)
      next = await chunks.next()
    }
    expect(next.done).toBe(false)
    expect(closed()).toBe(1)
  })

  it('holds no other call back while left unread', async () => {
    const doc = randomModules(3, 3)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const chunks = engine.stream(engine.compile(groupPaths.all()), { maxChunkBytes: 0 })[Symbol.asyncIterator]()
    const first = await chunks.next()
    expect(first).toMatchObject({ done: false, value: { chunk: 'items' } })
    expect(await engine.run(engine.compile(packages))).toMatchObject({ ok: true })
    const rest: GraphQueryChunk[] = first.done ? [] : [first.value]
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      rest.push(next.value)
    }
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    expect(await collectGraphQuery(replayed(rest))).toEqual({
      ...(await fresh.run(fresh.compile(groupPaths.all()))),
      stats: endOf(rest).stats,
    })
  })

  it('closes its native cursor after its end or an early break, and answers later runs', async () => {
    const doc = randomModules(3, 3)
    const { engineOf, started, closed } = counted()
    const engine = engineOf(documentText(microSBOMOf(doc)))
    const plan = engine.compile(groupPaths.all())
    await streamed(engine, groupPaths.all(), { maxChunkBytes: 0 })
    expect([started(), closed()]).toEqual([1, 1])
    for await (const chunk of engine.stream(plan, { maxChunkBytes: 0 })) {
      expect(chunk.chunk).toBe('items')
      break
    }
    expect([started(), closed()]).toEqual([2, 2])
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    for (const query of [groupPaths.all(), packages, uses]) {
      expect(await listedResult(await engine.run(engine.compile(query)))).toEqual(
        await listedResult(await fresh.run(fresh.compile(query))),
      )
    }
    expect([started(), closed()]).toEqual([5, 5])
    const cursor = await new NATIVE.NativeEngine(MICRO_SBOM_SPEC.native, documentText(microSBOMOf(doc)), false, [], {}).start(
      JSON.stringify(packages.node),
      [],
      '{}',
    )
    cursor.close()
    await expect(cursor.next(0)).rejects.toThrow('closed')
  })

  it.each([Number.NaN, -1])('refuses %d bytes a chunk as it is asked', maxChunkBytes => {
    const { engineOf, started } = counted()
    const engine = engineOf(documentText(microSBOMOf(randomModules(3))))
    expect(() => engine.stream(engine.compile(packages), { maxChunkBytes })).toThrow(RangeError)
    expect(started()).toBe(0)
  })

  it('stops its clock between chunks', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, randomModules(3, 500))
    const timeLimitMs = 100
    const chunks: GraphQueryChunk[] = []
    for await (const chunk of engine.stream(engine.compile(dependencies), { timeLimitMs, maxChunkBytes: 1000 })) {
      if (chunks.length === 0) {
        await new Promise(done => setTimeout(done, 2.5 * timeLimitMs))
      }
      chunks.push(chunk)
    }
    const end = endOf(chunks)
    expect(end.status).toBe('ok')
    expect(end.stats.steps).toBeGreaterThan(2 * 4096)
    expect(runsOf(chunks).length).toBeGreaterThan(2)
    expect(end.stats.ms).toBeLessThan(timeLimitMs)
  })

  it('names in each chunk its own sets and universes, across streams read in turn', async () => {
    const doc = randomModules(8, 3)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const queries = [uses, Q.occurrences('use', dependencies), uses.except(Q.subjects('group', 'name', 'test').under('use')).ends()]
    const streams = queries.map(query => engine.stream(engine.compile(query), { maxChunkBytes: 0 })[Symbol.asyncIterator]())
    const read: GraphQueryChunk[][] = queries.map(() => [])
    for (let open = streams.length; open > 0; ) {
      open = 0
      for (const [at, stream] of streams.entries()) {
        const next = await stream.next()
        if (!next.done) {
          read[at]?.push(next.value)
          open++
        }
      }
    }
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    for (const [at, query] of queries.entries()) {
      const [value, ...rest] = runsOf(read[at] ?? [])
      expect(rest).toEqual([])
      const expected = await fresh.run(fresh.compile(query))
      expect(value && (await listedValue(value))).toEqual(expected.ok && (await listedValue(expected.value)))
    }
  })

  it("runs in the engine's own chunks, as a stream collects", async () => {
    const doc = randomModules(3, 100)
    const { engineOf, asked } = counted()
    const engine = engineOf(documentText(microSBOMOf(doc)))
    const result = await engine.run(engine.compile(groupPaths.graph()))
    expect(asked().length).toBeGreaterThan(2)
    expect(asked().every(size => size === undefined)).toBe(true)
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    const chunks = await streamed(fresh, groupPaths.graph(), {})
    expect(result).toEqual({ ...(await collectGraphQuery(replayed(chunks))), stats: result.stats })
    expect(result.stats.steps).toBe(endOf(chunks).stats.steps)
  })

  it('throws when not even its failure fits the largest string the host holds', async () => {
    const { engineOf, started, closed } = counted(1)
    const engine = engineOf(documentText(microSBOMOf(randomModules(3))))
    await expect(engine.run(engine.compile(packages))).rejects.toThrow('The run failed memory, and not even that fits')
    expect([started(), closed()]).toEqual([1, 1])
  })

  it('fails memory on an item past the largest string the host holds', async () => {
    const doc = documentText(microSBOMOf(randomModules(3, 6)))
    const explained = Q.explain(packages)
    const whole = new GraphQueryEngine(MICRO_SBOM_SPEC, doc)
    const { problems, ...result } = await whole.run(whole.compile(explained))
    if (!result.ok || result.value.sort !== 'explain') {
      throw new Error('Expected an explain answer')
    }
    expect(Math.max(...result.value.listings.map(bytesOf))).toBeGreaterThan(500)
    expect(problems.length).toBeGreaterThan(0)
    const engine = counted(500).engineOf(doc)
    expect(await engine.run(engine.compile(explained))).toMatchObject({
      ok: false,
      error: { kind: 'memory', message: expect.stringContaining("the host's largest, 500 bytes") },
      problems,
    })
    expect(await engine.run(engine.compile(packages))).toMatchObject({ ok: true })
  })
})
