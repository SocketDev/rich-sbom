import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'
import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { loadGraphQueryNative } from '../../src/engine/engine-load.js'
import { GRAPH_QUERY_NATIVE_VERSION } from '../../src/query/graph-query-native.js'
import { GRAPH_QUERY_RULES, Q } from '../../src/query/graph-query.js'
import { ATLAS, atlas, atlasOverlaid, atlasRandom, randomAtlas } from '../helpers/test-atlas-docs.js'
import { NATIVE, listedResult, queryEngine, subjectPaths, valueOf } from '../helpers/test-query.js'
import { randomModules } from '../helpers/test-utils.js'
import { nodeListOf } from '../helpers/test-record-list.js'

import type {
  GraphOverlayView,
  GraphQueryParams,
  GraphQuerySort,
  QueryExpr,
} from '../../src/query/graph-query.js'
import type { AtlasOverlays } from '../helpers/test-atlas-docs.js'

it('names the version its native build declares', () => {
  const manifest = readFileSync(fileURLToPath(new URL('../../Cargo.toml', import.meta.url)), 'utf8')
  expect(manifest).toContain(`version = "${GRAPH_QUERY_NATIVE_VERSION}"`)
  expect(NATIVE.version()).toBe(GRAPH_QUERY_NATIVE_VERSION)
})

it('names the rules its query errors break', () => {
  expect(NATIVE.queryRules()).toEqual(GRAPH_QUERY_RULES)
})

it('refuses a module that is not the native build', () => {
  expect(() => loadGraphQueryNative(fileURLToPath(new URL('../../package.json', import.meta.url)))).toThrow(
    'is no micro-sbom native build',
  )
})


const uses = Q.subjects('group').under('use')
const tests = Q.subjects('group', 'name', 'test').under('use')
const ends = uses.except(tests).ends()
const packages = (subjects: typeof uses) => subjects.ends().follow('subject')
const dependencies = Q.nodes('dependency')
const groupPaths = Q.paths('group', Q.nodes('dependencyGroup'), dependencies)
const crossed = Q.paths('group', Q.nodes('member'), dependencies, 'matching')

const queries: QueryExpr<GraphQuerySort>[] = [
  ends,
  ends.follow('subject'),
  packages(tests).except(packages(uses.except(tests))),
  Q.subjects('memberDependency').ends(),
  Q.subjects('producerPackage').ends(),
  Q.subjects('use').up('group'),
  Q.subjects('memberDependency').up('member'),
  Q.subjects('member').under('memberDependency'),
  Q.subjects('workspace').except(Q.subjects('workspace')).under('use'),
  Q.subjects('package').under('use'),
  Q.subjects('package').under('group'),
  Q.subjects('package').under('memberDependency'),
  Q.subjects('memberDependency').under('use'),
  Q.subjects('use').at(dependencies.union(Q.nodes('member'))),
  uses.at(dependencies),
  Q.subjects('memberDependency').at(dependencies),
  Q.subjects('use').direct(),
  tests.direct(),
  Q.subjects('use').ends().listers('dependsOn', 'dependency'),
  Q.occurrences('use', dependencies),
  Q.occurrences('use', dependencies).direct(),
  Q.occurrences('use', dependencies).reaching(),
  Q.steps('group', dependencies, 2),
  Q.reverseSteps('group', dependencies),
  Q.rewrites('group', dependencies),
  groupPaths.count(),
  groupPaths.shortest(5),
  groupPaths.all(),
  groupPaths.graph(),
  crossed.reaches(),
  crossed.sources(),
  crossed.shortest(3),
  Q.dropped(Q.nodes('package').except(packages(tests))),
  Q.dropped(Q.nodes('package').except(packages(tests)), { cross: 'all', bySource: true }),
  Q.let('all', Q.subjects('use'), all => all.except(all.except(tests)).ends()),
]

describe('runs within limits', () => {
  it.each([3, 8, 12])('stop at each limit and answer alike past every one, seed %i', async seed => {
    const doc = randomModules(seed, 3)
    for (const query of queries) {
      const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
      const full = await fresh.run(fresh.compile(query))
      const expected = await listedResult(full)
      const run = async (options: { budget?: number; memoryLimit?: number }) => {
        const engine = queryEngine(MICRO_SBOM_SPEC, doc)
        return engine.run(engine.compile(query), options)
      }
      const name = JSON.stringify(query.node)
      expect(await listedResult(await run({ budget: Infinity })), name).toEqual(expected)
      if (!full.ok) {
        continue
      }
      expect(await run({ budget: full.stats.steps - 1 }), name).toMatchObject({ ok: false, error: { kind: 'steps' } })
      if (full.stats.held > 0) {
        expect(await run({ memoryLimit: full.stats.held - 1 }), name).toMatchObject({
          ok: false,
          error: { kind: 'memory' },
        })
      }
    }
  })

  it('expose the default memory limit, which an explicit one overrides', async () => {
    const engine = queryEngine(ATLAS, randomAtlas(5))
    expect(engine.defaultMemoryLimit).toBe(64e6)
    const set = (await valueOf(engine, Q.subjects('leg'), 'subjects')).value.set
    expect(await set.paths({ memoryLimit: 0 })).toMatchObject({ ok: false, error: { kind: 'memory' } })
  })

  it('charge a warm run the steps and bytes a cold one takes, under any cache limit (B6)', async () => {
    const doc = randomModules(8, 3)
    for (const cacheLimit of [undefined, 0]) {
      for (const query of queries) {
        const name = JSON.stringify(query.node)
        const engine = queryEngine(MICRO_SBOM_SPEC, doc)
        if (cacheLimit !== undefined) {
          engine.setCacheLimit(cacheLimit)
        }
        const cold = await engine.run(engine.compile(query))
        const warm = await engine.run(engine.compile(query))
        expect([warm.ok, warm.stats.steps, warm.stats.held], name).toEqual([cold.ok, cold.stats.steps, cold.stats.held])
        if (cold.ok && cacheLimit === undefined) {
          expect(warm.stats.built, name).toBe(0)
        }
      }
    }
  })

  it('expose the default cache limit and refuse one that is no number of bytes', () => {
    const engine = queryEngine(ATLAS, randomAtlas(5))
    expect(engine.defaultCacheLimit).toBe(64e6)
    expect(() => engine.setCacheLimit(Number.NaN)).toThrow(TypeError)
    expect(() => engine.setCacheLimit(-1)).toThrow(TypeError)
  })

  it('stop a listing at its limits', async () => {
    const cold = async () => {
      const engine = queryEngine(ATLAS, randomAtlas(5))
      return (await valueOf(engine, Q.subjects('leg'), 'subjects')).value.set
    }
    const set = await cold()
    const first = await set.paths()
    expect(first.stats.held).toBeGreaterThan(0)
    expect(await (await cold()).paths({ memoryLimit: first.stats.held - 1 })).toMatchObject({
      ok: false,
      error: { kind: 'memory' },
    })
    const full = await set.paths()
    expect(full.ok).toBe(true)
    expect(full.stats.held).toBe(first.stats.held)
    expect(await set.paths({ memoryLimit: full.stats.held })).toMatchObject({ ok: true })
    expect(await set.paths({ memoryLimit: full.stats.held - 1 })).toMatchObject({ ok: false, error: { kind: 'memory' } })
    expect(await set.paths({ budget: full.stats.steps - 1 })).toMatchObject({ ok: false, error: { kind: 'steps' } })
  })

  it('charge a listing for the subjects it passes over', async () => {
    const engine = queryEngine(ATLAS, randomAtlas(5))
    const query = Q.subjects('route').except(Q.subjects('route', 'label', '*'))
    const { value } = await valueOf(engine, query, 'subjects')
    expect(value.set.complemented).toBe(true)
    expect(await value.set.paths()).toMatchObject({ ok: true, value: [] })
    expect(await value.set.paths({ budget: 0 })).toMatchObject({ ok: false, error: { kind: 'steps' } })
  })

  it('reads limits past any number, and a budget below any', async () => {
    const engine = queryEngine(ATLAS, randomAtlas(5))
    const limits = { maxDepth: Infinity, maxNodes: Infinity, maxParamValues: Infinity }
    const plan = engine.compile(Q.subjects('leg').ends(), limits)
    expect((await engine.run(plan, { limits })).ok).toBe(true)
    expect(await engine.run(plan, { budget: -Infinity })).toMatchObject({ ok: false, error: { kind: 'steps' } })
  })

  it.each(['budget', 'timeLimitMs', 'memoryLimit'])('refuses a %s that is no number', async limit => {
    const engine = queryEngine(ATLAS, randomAtlas(5))
    const refused = { ok: false, error: { kind: 'query', rule: 'limit' } }
    expect(await engine.run(engine.compile(Q.subjects('leg').ends()), { [limit]: Number.NaN })).toMatchObject(refused)
    const { value } = await valueOf(engine, Q.subjects('leg'), 'subjects')
    expect(await value.set.paths({ [limit]: Number.NaN })).toMatchObject(refused)
  })
})

const scenic = Q.overlay('atlas.scenic').exists()
const toll = Q.overlay('atlas.toll')
const open = Q.overlay('atlas.open')
const landmarks = Q.overlay('atlas.landmarks').exists()
const atP0 = Q.nodes('place', 'code', 'p0').listers('at', 'stop')
const atD = Q.nodes('place', 'code', 'D').listers('at', 'stop')

const atlasQueries: { query: QueryExpr<GraphQuerySort>; params: GraphQueryParams }[] = [
  { query: Q.subjects('route').where(scenic), params: {} },
  { query: Q.subjects('place').where(landmarks), params: {} },
  { query: Q.subjects('leg').where(scenic.on('route')), params: {} },
  { query: Q.subjects('leg').where(scenic.on('route').not()), params: {} },
  { query: Q.subjects('leg').where(toll.eq(2)), params: {} },
  { query: Q.subjects('leg').where(toll.exists().not()).ends().follow('at'), params: {} },
  { query: Q.subjects('region').where(open.eq('summer')).under('leg'), params: {} },
  { query: Q.subjects('leg').where(open.eq('winter').on('region')), params: {} },
  { query: Q.nodes('place').except(Q.subjects('leg').where(scenic.on('route')).ends().follow('at')), params: {} },
  { query: Q.nodes('place', 'code', '*1'), params: {} },
  { query: Q.nodes('place', 'code', '?'), params: {} },
  { query: Q.nodes('place', 'code', Q.param('code')), params: { code: 'p2' } },
  { query: Q.subjects('route', 'label', Q.param('labels')).under('leg'), params: { labels: ['r1', 'r3*', 'main'] } },
  { query: Q.occurrences('leg', atP0).reaching(), params: {} },
  { query: Q.occurrences('leg', atD).reaching().up('region'), params: {} },
  { query: Q.occurrences('leg', atP0).direct(), params: {} },
  { query: Q.paths('route', Q.nodes('region'), atP0, 'all').reaches(), params: {} },
  { query: Q.paths('route', Q.nodes('region'), atD, 'matching').shortest(2), params: {} },
  { query: Q.paths('route', Q.nodes('route'), atP0).count(), params: {} },
  { query: Q.paths('route', Q.nodes('route'), atD).all(), params: {} },
]

async function overlaid(doc: unknown[], seed: number): Promise<{ written: unknown; overlays: AtlasOverlays }> {
  const random = atlasRandom(seed)
  const routes = await subjectPathsOf(doc, 'route')
  const legs = await subjectPathsOf(doc, 'leg')
  const regions = await subjectPathsOf(doc, 'region')
  const places = doc.flatMap((record, at) => (record && typeof record === 'object' && 'code' in record ? [at] : []))
  return atlasOverlaid(doc, set => {
    for (const path of routes) {
      if (random(2)) {
        set.set('atlas.scenic', path, true)
      }
    }
    for (const path of legs) {
      if (random(3)) {
        set.set('atlas.toll', path, random(3))
      }
    }
    for (const path of regions) {
      set.set('atlas.open', path, random(2) ? 'summer' : 'winter')
    }
    for (const place of places) {
      if (!random(3)) {
        set.set('atlas.closed', [place], true)
      }
      if (random(2)) {
        set.set('atlas.landmarks', [place], landmark)
        set.set('atlas.landmarks', [place], { name: `l${place}`, tags: [`t${random(4)}`] })
      }
    }
  })
}

const landmark = { name: 'bridge', tags: Array.from({ length: 12 }, (_, at) => `t${at}`.padEnd(100, '-')) }

async function subjectPathsOf(doc: unknown[], kind: string): Promise<readonly (readonly number[])[]> {
  const engine = queryEngine(ATLAS, doc)
  const result = await engine.run(engine.compile(Q.subjects(kind)))
  return result.ok ? subjectPaths(result.value) : []
}

describe('runs over overlays', () => {
  it.each(Array.from({ length: 6 }, (_, seed) => seed))('answer as a fresh engine after the overlays change, seed %i', async seed => {
    const doc = seed === 0 ? atlas() : randomAtlas(seed, true)
    const { written, overlays } = await overlaid(doc, seed)
    const host = { overlays, unresolvedOverlays: ['atlas.closed'] }
    const kept = queryEngine(ATLAS, written, host)
    const compare = async () => {
      const fresh = queryEngine(ATLAS, written, host)
      for (const { query, params } of atlasQueries) {
        const expected = await listedResult(await fresh.run(fresh.compile(query), { params }))
        const found = await listedResult(await kept.run(kept.compile(query), { params }))
        expect(found, JSON.stringify(query.node)).toEqual(expected)
      }
    }
    await compare()
    const [route] = await subjectPathsOf(doc, 'route')
    if (route) {
      overlays.set('atlas.scenic', route, true)
    }
    await compare()
  })

  it('read a document whose overlays share values and chunk lists', async () => {
    const doc = randomAtlas(3, true)
    const { written, overlays } = await overlaid(doc, 3)
    const names = [ATLAS.chunks, ATLAS.overlays].flatMap(({ key, keys }) => {
      const block = isObject(written) ? written[key] : undefined
      return (Array.isArray(block) ? block : []).map(record =>
        isObject(record) ? record[keys.get('name') ?? ''] : undefined,
      )
    })
    expect(names).toContain('landmark/name')
    expect(names).toContain('landmark/tags//entries/chunk')
    const engine = queryEngine(ATLAS, written, { overlays })
    const { value } = await valueOf(engine, Q.subjects('place').where(landmarks), 'subjects')
    const places = nodeListOf(ATLAS, written).flatMap((record, at) => ('code' in record ? [at] : []))
    const expected = places.filter(place => overlays.all('atlas.landmarks', [place]).length).map(place => [place])
    expect(expected.length).toBeGreaterThan(0)
    expect(await subjectPaths(value)).toEqual(expected)
  })

  it('answer over the overlays as they stand after runs asked together', async () => {
    const doc = randomAtlas(7, true)
    const { written, overlays } = await overlaid(doc, 7)
    const engine = queryEngine(ATLAS, written, { overlays })
    const scenicRoutes = Q.subjects('route').where(scenic)
    const tolled = Q.subjects('leg').where(toll.exists())
    const [route, ...routes] = await subjectPathsOf(doc, 'route')
    const asked = [engine.run(engine.compile(scenicRoutes))]
    for (const path of routes) {
      overlays.set('atlas.scenic', path, true)
    }
    asked.push(engine.run(engine.compile(tolled)))
    const answers = await Promise.all(asked.map(async run => listedResult(await run)))
    const fresh = queryEngine(ATLAS, written, { overlays })
    const expected = [
      await listedResult(await fresh.run(fresh.compile(scenicRoutes))),
      await listedResult(await fresh.run(fresh.compile(tolled))),
    ]
    expect(answers).toEqual(expected)
    if (route) {
      overlays.set('atlas.scenic', route, true)
    }
    const again = queryEngine(ATLAS, written, { overlays })
    expect(await listedResult(await engine.run(engine.compile(scenicRoutes)))).toEqual(
      await listedResult(await again.run(again.compile(scenicRoutes))),
    )
  })
})

describe('runs over records the spec does not expect', () => {
  const nested = (depth: number): unknown => (depth ? { inner: nested(depth - 1) } : 'leaf')
  const edgeQueries = [
    Q.subjects('route').under('leg'),
    Q.subjects('leg').ends().follow('at'),
    Q.reverseSteps('route', Q.nodes('stop')),
    Q.occurrences('leg', atP0).reaching(),
  ]

  it('answer past an extra member nested as deep as a document may as without it', async () => {
    const doc = randomAtlas(5)
    const [place, ...rest] = doc
    if (typeof place !== 'object' || place === null) {
      throw new Error('Expected a record')
    }
    const nestedDoc = [{ ...place, extra: nested(GRAPH_MAX_DEPTH - 3) }, ...rest]
    const plain = queryEngine(ATLAS, doc)
    const found = queryEngine(ATLAS, nestedDoc)
    for (const query of edgeQueries) {
      expect(await listedResult(await found.run(found.compile(query)))).toEqual(
        await listedResult(await plain.run(plain.compile(query))),
      )
    }
  })

  it.each([
    [{ type: 'stop', place: 99 }, "stop 7's place names no place at 99"],
    [{ type: 'stop', place: 2, next: [99] }, "stop 7's next names no stop at 99"],
    [{ type: 'stop', place: 2, next: [-1] }, "stop 7's next names no stop at -1"],
    [{ type: 'stop', place: 2 ** 32 }, "stop 7's place names no place at 4294967296"],
    [{ type: 'stop', place: 2, next: [99, 1.5] }, "stop 7's next names no stop at 99"],
  ])('refuse at open a reference to no record of its kind, %j', (record, message) => {
    const doc = randomAtlas(5)
    doc[11] = record
    expect(() => queryEngine(ATLAS, doc)).toThrow(expect.objectContaining({ rule: 'A3', message: `A3: ${message}` }))
  })
})

describe('runs over a host', () => {
  const overlay = (forEachText: () => Promise<void>): GraphOverlayView => ({
    revision: 1,
    subjectOf: () => 'route',
    forEachText,
  })
  const scenicRoutes = Q.subjects('route').where(Q.overlay('atlas.scenic').exists())

  it('rethrow what the host throws as it threw it', async () => {
    const thrown = new RangeError('query:spec\nfrom the host')
    const engine = queryEngine(ATLAS, atlas(), { overlays: overlay(() => Promise.reject(thrown)) })
    await expect(engine.run(engine.compile(scenicRoutes))).rejects.toBe(thrown)
  })

  it('count the time reading overlays takes as the run’s', async () => {
    const engine = queryEngine(ATLAS, atlas(), {
      overlays: overlay(async () => {
        const after = performance.now() + 20
        while (performance.now() < after) {
          continue
        }
      }),
    })
    const { stats } = await engine.run(engine.compile(scenicRoutes))
    expect(stats.ms).toBeGreaterThanOrEqual(20)
  })
})

describe('A MicroSBOM opened natively', () => {
  it.each<[{ readonly type: string; readonly [member: string]: unknown }, string]>([
    [{ type: 'dependency', package: 0, member: 3 }, 'names exactly one of member and package'],
    [{ type: 'dependency', package: 0, incomplete: true }, 'is incomplete only when unresolved too'],
    [{ type: 'dependency', package: 0, unresolved: false }, 'has unresolved other than true'],
    [{ type: 'dependency', package: 0, unresolved: true, incomplete: 'yes' }, 'has incomplete other than true'],
    [{ type: 'dependency', member: 3, unresolved: true }, 'is unresolved only as a package dependency'],
    [
      { type: 'dependency', member: 3, unresolved: true, incomplete: true },
      'is unresolved and incomplete only as a package dependency',
    ],
    [{ type: 'dependencyGroup', name: 'main', incomplete: true }, 'is incomplete only when unresolved too'],
    [{ type: 'dependencyGroup', name: 'main', unresolved: false }, 'has unresolved other than true'],
  ])('refuses a record of none of its forms, %j', (record, failure) => {
    const doc: unknown[] = [
      { type: 'package', id: 'a' },
      { type: 'dependency', package: 0 },
      { type: 'dependencyGroup', name: 'main', direct: [1] },
      { type: 'member', key: 'app', dependencyGroups: [2] },
      { type: 'workspace', root: 3, members: [3] },
      { type: 'producer', tool: 't', workspaces: [4] },
    ]
    doc[record.type === 'dependency' ? 1 : 2] = record
    expect(() => queryEngine(MICRO_SBOM_SPEC, doc)).toThrow(
      expect.objectContaining({ rule: 'W2', message: `W2: ${record.type} 0 ${failure}` }),
    )
  })
})
