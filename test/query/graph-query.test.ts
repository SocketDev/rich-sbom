import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { GRAPH_QUERY_LIMITS, GraphQueryError, Q, type GraphChained } from '../../src/query/graph-query.js'
import { ATLAS, atlas, atlasOverlaid, atlasRandom, randomAtlas } from '../helpers/test-atlas-docs.js'
import { listedNodes, queryEngine, refusal, subjectPaths, universeNodes, valueOf } from '../helpers/test-query.js'
import { chainedPaths, expandedPaths, expandedPlaces, placedPaths, rebuiltGraph, referenceGraphItems, referencePaths } from '../helpers/test-paths-reference.js'
import {
  answered,
  dependencyLayers,
  memberLayers,
  push,
  randomModules,
  rewrittenCrossedCycle,
  shortBesideLong,
  withoutUniverse,
} from '../helpers/test-utils.js'
import {
  fieldsAt,
  groupWalk,
  routeWalk,
  stepEdges,
  stepsReference,
  transposed,
  withUnresolved,
} from '../helpers/test-walk-reference.js'

import type {
  GraphQueryEngine,
  GraphQueryHost,
  GraphQueryNode,
  GraphQuerySort,
  GraphQueryValue,
  GraphSetOperation,
  NodesExpr,
  QueryExpr,
} from '../../src/query/graph-query.js'

// A brings in B and C, both bring in D, and C also x itself. D reaches x
// through y in its main group, and directly in its test group.
const MODULES: unknown[] = [
  { type: 'package', id: 'x@1' },
  { type: 'package', id: 'y@1' },
  { type: 'dependency', package: 0 },
  { type: 'dependency', package: 1, dependsOn: [2] },
  { type: 'dependency', member: 15 },
  { type: 'dependency', member: 13 },
  { type: 'dependency', member: 14 },
  { type: 'dependencyGroup', name: 'main', direct: [3] },
  { type: 'dependencyGroup', name: 'test', direct: [2] },
  { type: 'dependencyGroup', name: 'main', direct: [4] },
  { type: 'dependencyGroup', name: 'main', direct: [4, 2] },
  { type: 'dependencyGroup', name: 'main', direct: [5, 6] },
  { type: 'member', key: 'A', dependencyGroups: [11] },
  { type: 'member', key: 'B', dependencyGroups: [9] },
  { type: 'member', key: 'C', dependencyGroups: [10] },
  { type: 'member', key: 'D', dependencyGroups: [7, 8] },
  { type: 'workspace', root: 12, members: [12, 13, 14, 15] },
  { type: 'producer', tool: 't', workspaces: [16] },
]

// Two members' groups walk the same roots; one crosses into the other.
const SHARED_ROOTS: unknown[] = [
  { type: 'package', id: 'x@1' },
  { type: 'package', id: 't@1' },
  { type: 'package', id: 'y@1' },
  { type: 'dependency', package: 0, dependsOn: [4, 5, 7] },
  { type: 'dependency', package: 0, dependsOn: [6] },
  { type: 'dependency', package: 2, dependsOn: [6] },
  { type: 'dependency', member: 11 },
  { type: 'dependency', package: 1 },
  { type: 'dependencyGroup', name: 'main', direct: [3] },
  { type: 'dependencyGroup', name: 'main', direct: [3] },
  { type: 'member', key: 'a', dependencyGroups: [8] },
  { type: 'member', key: 'b', dependencyGroups: [9] },
  { type: 'workspace', root: 10, members: [10, 11] },
  { type: 'producer', tool: 't', workspaces: [12] },
]

function memberKeys(doc: readonly unknown[]): string[] {
  return doc.flatMap(record =>
    typeof record === 'object' && record !== null && 'type' in record && record.type === 'member' &&
    'key' in record && typeof record.key === 'string'
      ? [record.key]
      : [],
  )
}

const X = Q.named('package', 'id', 'x@1').listers('subject', 'dependency')
const CROSSED = Q.paths('group', Q.nodes('member'), Q.nodes('dependency'), 'all')

async function engineOf(
  doc: readonly unknown[],
  closed: readonly number[] = [],
): Promise<GraphQueryEngine> {
  const { written, overlays } = await atlasOverlaid(doc, set => {
    set.set('atlas.scenic', [15, 13, 11], true)
    for (const place of closed) {
      set.set('atlas.closed', [place], true)
    }
  })
  return queryEngine(ATLAS, written, { overlays, unresolvedOverlays: ['atlas.closed'] })
}

async function answer(
  engine: GraphQueryEngine,
  query: QueryExpr<GraphQuerySort>,
): Promise<{ value: GraphQueryValue; caveat: readonly number[] }> {
  return answered(await engine.run(engine.compile(query)))
}

const AT_D = Q.nodes('place', 'code', 'D').listers('at', 'stop')

describe('queries over a spec of another format', () => {
  it('answers per region, through transfers, with the unmapped stops passed', async () => {
    const reaches = async (engine: GraphQueryEngine, targets: NodesExpr, cross: 'all' | 'matching') =>
      (await valueOf(engine, Q.paths('route', Q.nodes('region'), targets, cross).reaches(), 'reaches')).value.reaches.map(
        ({ source, reaches, unresolved, incomplete }) => [source, reaches, [...unresolved, ...incomplete]],
      )
    const engine = await engineOf(atlas())
    expect(await reaches(engine, AT_D, 'all')).toEqual([
      [13, true, [4]],
      [14, true, [4]],
    ])
    const atC = Q.nodes('place', 'code', 'C').listers('at', 'stop')
    expect((await reaches(engine, atC, 'matching')).map(([, reaches]) => reaches)).toEqual([true, false])
    const closed = await engineOf(atlas(), [3])
    expect(await reaches(closed, AT_D, 'all')).toEqual([
      [13, true, [4, 5]],
      [14, true, [4, 5]],
    ])
  })

})

describe('paths over a walk, against brute force', () => {
  const crossings = [undefined, 'all', 'matching'] as const
  const shared = crossings.map(cross => ({
    label: `groups sharing roots, ${cross ?? 'uncrossed'}`,
    engine: () => queryEngine(MICRO_SBOM_SPEC, SHARED_ROOTS),
    reference: () => groupWalk(SHARED_ROOTS),
    walk: 'group',
    cross,
    sources: cross ? Q.nodes('dependencyGroup').union(Q.nodes('member')) : Q.nodes('dependencyGroup'),
    targets: Q.nodes('package', 'id', 't@1').listers('subject', 'dependency'),
    isUnresolved: () => false,
    isIncomplete: () => false,
  }))
  const crossedDoc = rewrittenCrossedCycle()
  const crossed = crossings.map(cross => ({
    label: `rewritten sources on a crossed cycle, ${cross ?? 'uncrossed'}`,
    engine: () => queryEngine(MICRO_SBOM_SPEC, crossedDoc),
    reference: () => groupWalk(crossedDoc),
    walk: 'group',
    cross,
    sources: Q.nodes('dependencyGroup'),
    targets: Q.nodes('package', 'id', 'q@1').listers('subject', 'dependency'),
    isUnresolved: () => false,
    isIncomplete: () => false,
  }))
  const cases = [...shared, ...crossed, ...Array.from({ length: 30 }, (_, at) => at + 1).flatMap(seed => {
    const atlasDoc = randomAtlas(seed)
    const modulesDoc = withUnresolved(randomModules(seed))
    return [
      ...crossings.map(cross => ({
        label: `atlas ${seed}, ${cross ?? 'uncrossed'}`,
        engine: () => queryEngine(ATLAS, atlasDoc),
        reference: () => routeWalk(atlasDoc),
        walk: 'route',
        cross,
        sources: cross ? Q.nodes('route').union(Q.nodes('region')) : Q.nodes('route'),
        targets: ['p1', 'p2', 'p3'].reduce((all, code) => all.union(Q.nodes('place', 'code', code)), Q.nodes('place', 'code', 'p0')).listers('at', 'stop'),
        isUnresolved: () => false,
        isIncomplete: () => false,
      })),
      ...crossings.map(cross => ({
        label: `modules ${seed}, ${cross ?? 'uncrossed'}`,
        engine: () => queryEngine(MICRO_SBOM_SPEC, modulesDoc),
        reference: () => groupWalk(modulesDoc),
        walk: 'group',
        cross,
        sources: cross ? Q.nodes('dependencyGroup').union(Q.nodes('member')) : Q.nodes('dependencyGroup'),
        targets: ['p1@1', 'p2@1'].reduce((all, id) => all.union(Q.nodes('package', 'id', id)), Q.nodes('package', 'id', 'p0@1')).listers('subject', 'dependency'),
        isUnresolved: (node: number) => fieldsAt(modulesDoc, node)['unresolved'] === true,
        isIncomplete: (node: number) => fieldsAt(modulesDoc, node)['incomplete'] === true,
      })),
    ]
  })]
  let counted = 0
  let listed = 0

  it.each(cases)('answers each selector, $label', async ({ engine: build, reference, walk, cross, sources, targets, isUnresolved, isIncomplete }) => {
    const engine = build()
    const from = (await valueOf(engine, sources, 'nodes')).value.nodes
    const to = (await valueOf(engine, targets, 'nodes')).value.nodes
    const expected = referencePaths(reference(), from, to, cross, isUnresolved)
    const relation = Q.paths(walk, sources, targets, cross)
    const caveat = expected.caveat(from)

    const reaches = await valueOf(engine, relation.reaches(), 'reaches')
    expect(reaches.value.reaches).toEqual(
      from.map(source => ({
        source,
        reaches: expected.reaches(source),
        unresolved: expected.unresolved(source).filter(node => !isIncomplete(node)),
        incomplete: expected.unresolved(source).filter(isIncomplete),
      })),
    )
    expect(reaches.caveat).toEqual(caveat)
    expect(reaches.incomplete).toEqual(caveat.filter(isIncomplete))
    expect((await valueOf(engine, relation.sources(), 'nodes')).value.nodes).toEqual(from.filter(expected.reaches))
    const graphs = (await valueOf(engine, relation.graph(), 'graph')).value.graphs
    expect(graphs).toEqual(referenceGraphItems(expected, from))
    const counts = await valueOf(engine, relation.count(), 'count')
    expect(counts.caveat).toEqual(caveat)
    const searched = from.map(source => ({ source, found: expected.counts(source, 200_000) }))
    if (searched.every(({ found }) => found)) {
      counted++
      expect(counts.value.counts.map(({ source, target, count }) => ({ source, target, count: BigInt(count) }))).toEqual(
        searched.flatMap(({ source, found }) =>
          [...(found ?? [])].sort(([a], [b]) => a - b).map(([target, count]) => ({ source, target, count })),
        ),
      )
    }
  })

  it('counts against the search for most cases', () => {
    expect(counted).toBeGreaterThan(cases.length / 2)
  })

  it.each(cases)('lists paths in path order, $label', async ({ engine: build, reference, walk, cross, sources, targets, isUnresolved }) => {
    const engine = build()
    const from = (await valueOf(engine, sources, 'nodes')).value.nodes
    const to = (await valueOf(engine, targets, 'nodes')).value.nodes
    const expected = referencePaths(reference(), from, to, cross, isUnresolved)
    const searched = from.map(source => ({ source, found: expected.listed(source, 200_000) }))
    if (!searched.every(({ found }) => found)) {
      return
    }
    listed++
    const entered = searched.flatMap(({ source, found }) =>
      [...(found ?? [])].sort(([a], [b]) => a - b).map(([target, paths]) => ({ source, target, paths })),
    )
    const listings = entered.map(listing => ({ ...listing, paths: listing.paths.map(path => path.states) }))
    const relation = Q.paths(walk, sources, targets, cross)
    const all = (await valueOf(engine, relation.all(), 'all')).value.listings
    const paths = expandedPlaces(all)
    expect(all.map(({ source, target, count }, at) => ({ source, target, count: Number(count), paths: paths[at] }))).toEqual(
      listings.map(listing => ({ ...listing, count: listing.paths.length })),
    )
    expect(all).toEqual(placedPaths(entered))
    for (const k of [1, 2, 3]) {
      const shortest = (await valueOf(engine, relation.shortest(k), 'shortest')).value.listings
      const paths = expandedPaths(shortest)
      expect(shortest.map(({ source, target }, at) => ({ source, target, paths: paths[at] }))).toEqual(
        listings.map(listing => ({ ...listing, paths: listing.paths.slice(0, k) })),
      )
      expect(shortest.map(({ chains, paths }) => ({ chains, paths }))).toEqual(chainedPaths(listings.map(listing => listing.paths.slice(0, k))))
    }
  })

  it('lists against the search for most cases', () => {
    expect(listed).toBeGreaterThan(cases.length / 2)
  })
})

describe('the query language over a spec of another format', () => {
  it('finds subjects by their anchor’s identity', async () => {
    const engine = await engineOf(atlas())
    const { value } = await answer(engine, Q.subjects('route', 'label', 'main'))
    expect(await subjectPaths(value)).toEqual([
      [15, 13, 10],
      [15, 14, 12],
    ])
  })

  it('finds where walks reach nodes, through transfers', async () => {
    const engine = await engineOf(atlas())
    const reaching = Q.occurrences('leg', AT_D).reaching()
    const { value, caveat } = await answer(engine, reaching)
    expect(await subjectPaths(value)).toEqual([
      [15, 13, 10, 5],
      [15, 14, 12, 8],
      [15, 14, 12, 5],
    ])
    expect(caveat).toEqual([4])
    const regions = await answer(engine, reaching.up('region'))
    expect(await subjectPaths(regions.value)).toEqual([
      [15, 13],
      [15, 14],
    ])
  })

  it('counts the stops at a place the host closed as unresolved', async () => {
    const engine = await engineOf(atlas(), [1])
    const { caveat } = await answer(
      engine,
      Q.occurrences('leg', AT_D).reaching(),
    )
    expect(caveat).toEqual([4, 6])
  })

  it('filters by an overlay on the subjects above', async () => {
    const engine = await engineOf(atlas())
    const scenic = Q.overlay('atlas.scenic').exists().on('route')
    const legs = await answer(engine, Q.subjects('leg').where(scenic))
    expect(await subjectPaths(legs.value)).toEqual([
      [15, 13, 11, 7],
      [15, 13, 11, 4],
    ])
    const others = await answer(engine, Q.subjects('leg').where(scenic.not()))
    expect(others.value.sort === 'subjects' && others.value.set.complemented)
      .toBe(true)
    expect((await subjectPaths(others.value)).length).toBe(5)
    const places = await answer(
      engine,
      Q.subjects('leg').where(scenic).ends().follow('at'),
    )
    expect(places.value).toMatchObject({ sort: 'nodes', nodes: [0, 2] })
  })

  it('names the nodes only some subjects end in, from all but them', async () => {
    const engine = await engineOf(atlas())
    const alt = Q.subjects('route', 'label', 'alt').under('leg')
    const onlyAlt = Q.subjects('leg').except(alt).ends().follow('at')
    const { value, caveat } = await answer(
      engine,
      Q.nodes('place').except(onlyAlt),
    )
    expect(value).toMatchObject({ sort: 'nodes', nodes: [2] })
    expect(caveat).toEqual([4])
  })

  it('answers alike after runs that ran out of budget', async () => {
    const engine = await engineOf(atlas())
    const alt = Q.subjects('route', 'label', 'alt').under('leg')
    const query = Q.nodes('place').except(
      Q.subjects('leg').except(alt).ends().follow('at'),
    )
    const plan = engine.compile(query)
    let budget = 1
    for (;;) {
      const result = await engine.run(plan, { budget })
      if (result.ok || budget > 10_000) {
        break
      }
      expect(result.error.kind).toBe('steps')
      budget++
    }
    expect(budget).toBeGreaterThan(1)
    expect(budget).toBeLessThan(10_000)
    const first = answered(await engine.run(plan))
    const again = answered(await engine.run(plan))
    expect(again.value).toEqual(first.value)
    expect(again.caveat).toEqual(first.caveat)
    expect(first.value).toMatchObject({ sort: 'nodes', nodes: [2] })
  })

  it('counts and lists paths, and answers per region', async () => {
    const engine = await engineOf(atlas())
    const relation = Q.paths('route', Q.nodes('route'), AT_D)
    expect((await answer(engine, relation.count())).value).toEqual({
      sort: 'count',
      counts: [
        { source: 10, target: 5, count: 1 },
        { source: 12, target: 5, count: 1 },
      ],
    })
    expect((await answer(engine, relation.shortest(5))).value).toEqual({
      sort: 'shortest',
      listings: [
        { source: 10, target: 5, chains: [[10, 5], [10, 6, 0], [10, 7, 1]], paths: [2] },
        { source: 12, target: 5, chains: [[12, 5], [12, 8, 3]], paths: [4] },
      ],
    })
    const regions = (await answer(engine, Q.paths('route', Q.nodes('region'), AT_D, 'all').reaches())).value
    expect(regions.sort === 'reaches' && regions.reaches.map(({ source, reaches }) => [source, reaches])).toEqual([
      [13, true],
      [14, true],
    ])
  })

  it('binds a value once for a query to reuse', async () => {
    const engine = await engineOf(atlas())
    const query = Q.let('alt', Q.subjects('route', 'label', 'alt'), alt =>
      alt.under('leg').up('route').intersect(alt),
    )
    expect(await subjectPaths((await answer(engine, query)).value)).toEqual([
      [15, 13, 11],
    ])
  })

  it('refuses a query the spec cannot answer', async () => {
    const engine = await engineOf(atlas())
    expect(() => engine.compile(Q.subjects('package'))).toThrow(GraphQueryError)
    expect(() =>
      engine.compile(Q.subjects('leg').where(Q.overlay('atlas.fare').exists())),
    ).toThrow(GraphQueryError)
  })

  it('refuses a host mark its registry lacks when the engine is built', async () => {
    const { written, overlays } = await atlasOverlaid(atlas(), () => {})
    const build = (host: GraphQueryHost) => () => queryEngine(ATLAS, written, host)
    const refused = expect.objectContaining({ rule: 'overlay', message: 'No overlay atlas.closd names subjects' })
    expect(build({ overlays, unresolvedOverlays: ['atlas.closed'] })).not.toThrow()
    expect(build({ overlays, unresolvedOverlays: ['atlas.closed', 'atlas.closd'] })).toThrow(refused)
    expect(build({ unresolvedOverlays: ['atlas.closed'] })).toThrow(
      expect.objectContaining({ rule: 'overlay', message: 'The engine has no overlays, so none names atlas.closed' }),
    )
  })

  it('lists each overlay a query reads once', async () => {
    const engine = await engineOf(atlas())
    const scenic = Q.overlay('atlas.scenic').exists()
    expect(engine.compile(Q.subjects('route').where(scenic).where(scenic)).overlays).toEqual(['atlas.scenic'])
  })

  it('refuses an overlay of another subject kind than it tests', async () => {
    const engine = await engineOf(atlas())
    const scenic = Q.overlay('atlas.scenic').exists()
    expect(() => engine.compile(Q.subjects('route').where(scenic))).not.toThrow()
    expect(() => engine.compile(Q.subjects('leg').where(scenic.on('route')))).not.toThrow()
    expect(() => engine.compile(Q.subjects('leg').where(scenic))).toThrow('names route subjects, not leg')
    expect(() => engine.compile(Q.subjects('leg').where(scenic.on('region')))).toThrow('not region')
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity])('refuses shortest with a k of %s', async k => {
    const engine = await engineOf(atlas())
    const relation = Q.paths('route', Q.nodes('route'), AT_D)
    expect(refusal(() => engine.compile(relation.shortest(1)))).toBeUndefined()
    expect(refusal(() => engine.compile(relation.shortest(k)))).toBe('limit')
  })
})

describe('the paths relation', () => {
  // A detour from C to B gives A two edges to B.
  const PARALLEL: unknown[] = [
    { type: 'place', code: 'p0' },
    { type: 'stop', place: 0, next: [2, 3] },
    { type: 'stop', place: 0 },
    { type: 'stop', place: 0 },
    { type: 'detour', skip: 3, take: 2 },
    { type: 'route', label: 'r', starts: [1], detours: [4] },
    { type: 'region', name: 'all', routes: [5] },
    { type: 'map', title: 't', regions: [6] },
  ]

  it('counts and draws parallel edges as distinct paths', async () => {
    const engine = queryEngine(ATLAS, PARALLEL)
    const relation = Q.paths('route', Q.nodes('route'), Q.nodes('stop'))
    expect((await valueOf(engine, relation.count(), 'count')).value.counts).toEqual([
      { source: 5, target: 1, count: 1 },
      { source: 5, target: 2, count: 2 },
    ])
    expect((await valueOf(engine, relation.graph(), 'graph')).value.graphs).toEqual([
      { read: 5, nodes: [1, 2], edges: [[0, 1], [0, 1]], crossings: [] },
      { source: 5, reads: [5] },
    ])
    expect((await valueOf(engine, relation.all(), 'all')).value.listings).toEqual([
      { source: 5, target: 1, count: 1, places: [[5, 2], [5, 1, 0, 0]], starts: [1] },
      { source: 5, target: 2, count: 2, places: [], starts: [1] },
    ])
  })

  it('reads alike sources once', async () => {
    const chain = 200
    const stepsWith = async (groups: number) => {
      const doc: unknown[] = [{ type: 'package', id: 'x@1' }]
      const first = doc.length
      for (let at = 0; at < chain; at++) {
        doc.push({ type: 'dependency', package: 0, ...(at + 1 < chain ? { dependsOn: [first + at + 1] } : {}) })
      }
      const firstGroup = doc.length
      for (let at = 0; at < groups; at++) {
        doc.push({ type: 'dependencyGroup', name: 'main', direct: [first] })
      }
      const firstMember = doc.length
      for (let at = 0; at < groups; at++) {
        doc.push({ type: 'member', key: `m${at}`, dependencyGroups: [firstGroup + at] })
      }
      const members = Array.from({ length: groups }, (_, at) => firstMember + at)
      const workspace = doc.push({ type: 'workspace', root: firstMember, members }) - 1
      doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      const relation = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('dependency'))
      return (await valueOf(engine, relation.sources(), 'nodes')).steps
    }
    const [fewer, more] = [await stepsWith(20), await stepsWith(40)]
    expect(more - fewer).toBeLessThan(20 * chain)
  })

  it('holds each shared block once in a graph', async () => {
    const run = async (chain: number, sources: number) => {
      const doc: unknown[] = [{ type: 'package', id: 'x@1' }]
      const first = doc.length
      for (let at = 0; at < chain; at++) {
        doc.push({ type: 'dependency', package: 0, ...(at + 1 < chain ? { dependsOn: [first + at + 1] } : {}) })
      }
      const shared = push(doc, { type: 'member', key: 'shared', dependencyGroups: [push(doc, { type: 'dependencyGroup', name: 'main', direct: [first] })] })
      const members = [shared]
      for (let at = 0; at < sources; at++) {
        const group = push(doc, { type: 'dependencyGroup', name: 'main', direct: [push(doc, { type: 'dependency', member: shared })] })
        members.push(push(doc, { type: 'member', key: `m${at}`, dependencyGroups: [group] }))
      }
      doc.push({ type: 'producer', tool: 't', workspaces: [push(doc, { type: 'workspace', root: shared, members })] })
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      const found = await engine.run(engine.compile(Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('dependency'), 'all').graph()))
      if (!found.ok || found.value.sort !== 'graph') {
        throw new Error('The graph query failed')
      }
      const { graphs } = found.value
      let expanded = 0
      for (const item of graphs) {
        if ('source' in item) {
          const graph = rebuiltGraph(graphs, item.source)
          if (!graph) {
            throw new Error(`Source ${item.source} is listed without its graph`)
          }
          expanded += graph.states.length
        }
      }
      return { held: found.stats.held, expanded }
    }
    const [few, fewLonger, many, manyLonger] = [await run(200, 20), await run(400, 20), await run(200, 80), await run(400, 80)]
    expect(manyLonger.expanded - many.expanded).toBeGreaterThanOrEqual(3 * (fewLonger.expanded - few.expanded))
    expect(manyLonger.held - many.held).toBeLessThan(2 * (fewLonger.held - few.held))
  })

  it('reads alike what lies outside each context’s shadow', async () => {
    // The right branch lies outside every group's shadow, so its states are read once.
    const read = async (chain: number, groups: number) => {
      const doc: unknown[] = [{ type: 'package', id: 'p@1' }, { type: 'package', id: 'x@1' }]
      const target = push(doc, { type: 'dependency', package: 1 })
      const right = doc.length
      for (let at = 0; at < chain; at++) {
        doc.push({ type: 'dependency', package: 0, dependsOn: [at + 1 < chain ? right + at + 1 : target] })
      }
      const key = push(doc, { type: 'dependency', package: 0, dependsOn: [target] })
      const left = push(doc, { type: 'dependency', package: 0, dependsOn: [key] })
      const top = push(doc, { type: 'dependency', package: 0, dependsOn: [left, right] })
      const tos = Array.from({ length: groups }, () => push(doc, { type: 'dependency', package: 0, dependsOn: [target] }))
      const replacements = tos.map(to => push(doc, { type: 'replacement', from: key, to }))
      const sources = replacements.map((replacement, at) =>
        push(doc, { type: 'dependencyGroup', name: `g${at}`, direct: [top], replacements: [replacement] }),
      )
      const member = push(doc, { type: 'member', key: 'm', dependencyGroups: sources })
      const workspace = push(doc, { type: 'workspace', root: member, members: [member] })
      doc.push({ type: 'producer', tool: 't', workspaces: [workspace] })
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      const relation = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('package', 'id', 'x@1').listers('subject', 'dependency'))
      const counted = await valueOf(engine, relation.count(), 'count')
      return { doc, sources, target, counts: counted.value.counts, steps: counted.steps }
    }
    const small = await read(10, 3)
    const expected = referencePaths(groupWalk(small.doc), small.sources, [small.target], undefined, () => false)
    expect(small.counts).toEqual(
      small.sources.map(source => ({ source, target: small.target, count: Number(expected.counts(source, 10_000)?.get(small.target)) })),
    )
    const chain = 200
    const [fewer, more] = await Promise.all([read(chain, 10), read(chain, 20)])
    for (const { sources, target, counts } of [fewer, more]) {
      expect(counts).toEqual(sources.map(source => ({ source, target, count: 2 })))
    }
    expect(more.steps - fewer.steps).toBeLessThan(10 * chain)
  })

  it('keeps sources on a cycle through a crossing apart', async () => {
    // g1 reads a, which crosses through c into g2; g2 reads b, then a and c, which crosses back into g2.
    const doc: unknown[] = [
      { type: 'package', id: 'p@1' },
      { type: 'package', id: 'q@1' },
      { type: 'dependency', package: 1 },
      { type: 'dependency', package: 0, dependsOn: [4, 2] },
      { type: 'dependency', member: 9, dependsOn: [2] },
      { type: 'dependency', package: 0, dependsOn: [3, 2] },
      { type: 'dependencyGroup', name: 'main', direct: [3] },
      { type: 'dependencyGroup', name: 'main', direct: [5] },
      { type: 'member', key: 'm1', dependencyGroups: [6] },
      { type: 'member', key: 'm2', dependencyGroups: [7] },
      { type: 'workspace', root: 8, members: [8, 9] },
      { type: 'producer', tool: 't', workspaces: [10] },
    ]
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const targets = Q.nodes('package', 'id', 'q@1').listers('subject', 'dependency')
    for (const cross of ['all', 'matching'] as const) {
      const relation = Q.paths('group', Q.nodes('dependencyGroup'), targets, cross)
      const expected = referencePaths(groupWalk(doc), [6, 7], [2], cross, () => false)
      expect((await valueOf(engine, relation.count(), 'count')).value.counts).toEqual([
        { source: 6, target: 2, count: 5 },
        { source: 7, target: 2, count: 3 },
      ])
      expect([6, 7].map(source => expected.counts(source, 10_000)?.get(2))).toEqual([5n, 3n])
      const graphs = (await valueOf(engine, relation.graph(), 'graph')).value.graphs
      expect(graphs).toEqual(referenceGraphItems(expected, [6, 7]))
      expect(graphs.filter(item => 'read' in item && item.read === 7)).toHaveLength(1)
      const all = (await valueOf(engine, relation.all(), 'all')).value.listings
      expect(all.map(({ source }) => source)).toEqual([6, 7])
      expect(all).toEqual(placedPaths([6, 7].map(source => ({ source, target: 2, paths: expected.listed(source, 10_000)?.get(2) ?? [] }))))
    }
  })

  it('lists paths through parallel entries side by side', async () => {
    // The group reads 6 as 5, so 7 has two entries to 5, which reaches 2 through 3 and through 4.
    const doc: unknown[] = [
      { type: 'package', id: 't@1' },
      { type: 'package', id: 'p@1' },
      { type: 'dependency', package: 0 },
      { type: 'dependency', package: 1, dependsOn: [2] },
      { type: 'dependency', package: 1, dependsOn: [2] },
      { type: 'dependency', package: 1, dependsOn: [3, 4] },
      { type: 'dependency', package: 1 },
      { type: 'dependency', package: 1, dependsOn: [5, 6] },
      { type: 'replacement', from: 6, to: 5 },
      { type: 'dependencyGroup', name: 'main', direct: [7], replacements: [8] },
      { type: 'member', key: 'm', dependencyGroups: [9] },
      { type: 'workspace', root: 10, members: [10] },
      { type: 'producer', tool: 't', workspaces: [11] },
    ]
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const relation = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('package', 'id', 't@1').listers('subject', 'dependency'))
    expect((await valueOf(engine, relation.all(), 'all')).value.listings).toEqual([
      { source: 9, target: 2, count: 4, places: [[9, 2], [9, 3, 0], [9, 4, 0], [9, 5, 1, 2], [9, 7, 3, 3]], starts: [4] },
    ])
    expect((await valueOf(engine, relation.shortest(3), 'shortest')).value.listings).toEqual([
      { source: 9, target: 2, chains: [[9, 2], [9, 3, 0], [9, 5, 1], [9, 7, 2], [9, 4, 0], [9, 5, 4], [9, 7, 5]], paths: [3, 3, 6] },
    ])
  })

  it('multiplies copies through parallel entries at two steps', async () => {
    // The group reads 6 as 5 and 4 as 3, so 7 has two entries to 5 and 5 two to 3.
    const doc: unknown[] = [
      { type: 'package', id: 't@1' },
      { type: 'package', id: 'p@1' },
      { type: 'dependency', package: 0 },
      { type: 'dependency', package: 1, dependsOn: [2] },
      { type: 'dependency', package: 1 },
      { type: 'dependency', package: 1, dependsOn: [3, 4] },
      { type: 'dependency', package: 1 },
      { type: 'dependency', package: 1, dependsOn: [5, 6] },
      { type: 'replacement', from: 6, to: 5 },
      { type: 'replacement', from: 4, to: 3 },
      { type: 'dependencyGroup', name: 'main', direct: [7], replacements: [8, 9] },
      { type: 'member', key: 'm', dependencyGroups: [10] },
      { type: 'workspace', root: 11, members: [11] },
      { type: 'producer', tool: 't', workspaces: [12] },
    ]
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const relation = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('package', 'id', 't@1').listers('subject', 'dependency'))
    expect((await valueOf(engine, relation.all(), 'all')).value.listings).toEqual([
      { source: 10, target: 2, count: 4, places: [[10, 2], [10, 3, 0], [10, 5, 1, 1], [10, 7, 2, 2]], starts: [3] },
    ])
  })

  it('counts each member’s paths through the members it brings in, under either entry rule', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, MODULES)
    const counts = async (cross: 'all' | 'matching') =>
      (await valueOf(engine, Q.paths('group', Q.nodes('member'), X, cross).count(), 'count')).value.counts.map(
        ({ source, target, count }) => [source, target, count],
      )
    expect(await counts('all')).toEqual([
      [12, 2, 5],
      [13, 2, 2],
      [14, 2, 3],
      [15, 2, 2],
    ])
    expect(await counts('matching')).toEqual([
      [12, 2, 3],
      [13, 2, 1],
      [14, 2, 2],
      [15, 2, 2],
    ])
  })

  it('keeps sources with the same roots apart across a crossing', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, SHARED_ROOTS)
    const targets = Q.nodes('package', 'id', 't@1').listers('subject', 'dependency')
    for (const cross of ['all', 'matching'] as const) {
      const { counts } = (await valueOf(engine, Q.paths('group', Q.nodes('member'), targets, cross).count(), 'count')).value
      expect(counts).toEqual([
        { source: 10, target: 7, count: 3 },
        { source: 11, target: 7, count: 1 },
      ])
    }
  })

  it('lists a member’s paths across the groups it reads', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, MODULES)
    const listings = (await valueOf(engine, Q.paths('group', Q.nodes('member'), X, 'all').all(), 'all')).value.listings
    const paths = expandedPlaces(listings)[listings.findIndex(({ source }) => source === 12)] ?? []
    expect(paths).toHaveLength(5)
    expect(new Set(paths.map(path => JSON.stringify(path))).size).toBe(5)
    expect(paths).toContainEqual([
      [11, 5],
      [9, 4],
      [7, 3],
      [7, 2],
    ])
    expect(paths).toContainEqual([
      [11, 6],
      [10, 2],
    ])
  })

  it('counts exactly past 2^53, and lists them as places within a budget their paths exceed', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, memberLayers(80))
    const relation = Q.paths('group', Q.nodes('member'), X, 'all')
    const { counts } = (await valueOf(engine, relation.count(), 'count')).value
    expect(counts.map(({ count }) => BigInt(count)).reduce((most, count) => (count > most ? count : most))).toBe(2n ** 79n)
    const all = await valueOf(engine, relation.all(), 'all', { budget: 1e6 })
    expect(all.value.listings.map(({ source, target, count }) => ({ source, target, count: BigInt(count) }))).toEqual(
      counts.map(({ source, target, count }) => ({ source, target, count: BigInt(count) })),
    )
    expect(all.value.listings.reduce((sum, listing) => sum + listing.places.length, 0)).toBe(4 * 80 - 2)
    expect(all.value.listings.every(listing => listing.starts.length > 0)).toBe(true)
  })

  it('places paths across members in steps linear in their places', async () => {
    const perPlace = async (layers: number) => {
      const doc = memberLayers(layers)
      const relation = Q.paths('group', Q.nodes('member'), X, 'all')
      const counted = await valueOf(queryEngine(MICRO_SBOM_SPEC, doc), relation.count(), 'count')
      const all = await valueOf(queryEngine(MICRO_SBOM_SPEC, doc), relation.all(), 'all')
      const places = all.value.listings.reduce((sum, listing) => sum + listing.places.length, 0)
      return (all.steps - counted.steps) / places
    }
    expect(await perPlace(48)).toBeLessThan(1.5 * (await perPlace(12)))
  })

  it('lists paths across members in steps linear in their chains', async () => {
    const perState = async (layers: number) => {
      const doc = memberLayers(layers)
      const relation = Q.paths('group', Q.nodes('member'), X, 'all')
      const chains = (listings: readonly GraphChained[]) => listings.reduce((sum, listing) => sum + listing.chains.length, 0)
      const first = await valueOf(queryEngine(MICRO_SBOM_SPEC, doc), relation.shortest(1), 'shortest')
      const many = await valueOf(queryEngine(MICRO_SBOM_SPEC, doc), relation.shortest(2 ** (layers - 1)), 'shortest')
      const sources = many.value.listings.map(listing => listing.source)
      const top = expandedPaths(many.value.listings)[sources.indexOf(Math.max(...sources))] ?? []
      expect(top).toHaveLength(2 ** (layers - 1))
      expect(top.every(path => path.length === layers)).toBe(true)
      return (many.steps - first.steps) / (chains(many.value.listings) - chains(first.value.listings))
    }
    expect(await perState(12)).toBeLessThan(1.25 * (await perState(4)))
  })

  it('refuses what its walk does not take', () => {
    const atlasEngine = queryEngine(ATLAS, PARALLEL)
    const modulesEngine = queryEngine(MICRO_SBOM_SPEC, MODULES)
    const route = (sources: NodesExpr, targets: NodesExpr, cross?: 'all') =>
      refusal(() => atlasEngine.compile(Q.paths('route', sources, targets, cross).count()))
    expect(route(Q.nodes('route'), Q.nodes('stop'))).toBeUndefined()
    expect(route(Q.nodes('region'), Q.nodes('stop'), 'all')).toBeUndefined()
    expect(route(Q.nodes('region'), Q.nodes('stop'))).toBe('sort')
    expect(route(Q.nodes('stop'), Q.nodes('stop'))).toBe('sort')
    expect(route(Q.nodes('route'), Q.nodes('place'))).toBe('sort')
    expect(refusal(() => atlasEngine.compile(Q.paths('route', Q.nodes('route'), Q.nodes('stop'))))).toBe('sort')
    expect(refusal(() => atlasEngine.compile({ op: 'count', input: Q.nodes('stop').node }))).toBe('sort')
    const relation = Q.paths('route', Q.nodes('route'), Q.nodes('stop'))
    expect(refusal(() => atlasEngine.compile(relation.shortest(0)))).toBe('limit')
    expect(refusal(() => atlasEngine.compile(relation.shortest(1.5)))).toBe('limit')
    expect(refusal(() => atlasEngine.compile({ op: 'all', input: Q.nodes('stop').node }))).toBe('sort')
    expect(refusal(() => atlasEngine.compile({ op: 'shortest', input: Q.nodes('stop').node, k: 2 }))).toBe('sort')
    expect(
      refusal(() =>
        modulesEngine.compile(Q.paths('unreached', Q.nodes('workspace'), Q.nodes('dependency'), 'all').count()),
      ),
    ).toBe('spec')
  })
})

describe('node operators', () => {
  const nodesOf = async (engine: GraphQueryEngine, query: NodesExpr, params = {}) =>
    listedNodes((await valueOf(engine, query, 'nodes', { params })).value)

  it('match a glob of any run and one code point, every other character as itself', async () => {
    const codes = ['ab', 'axb', 'a*b', 'a?b', 'a\\b', 'a\\xb', 'a\u{1F600}b', '[ab]', 'a', '']
    const engine = queryEngine(ATLAS, codes.map(code => ({ type: 'place', code })))
    const matched = async (glob: string) => (await nodesOf(engine, Q.nodes('place', 'code', glob))).map(at => codes[at])
    expect(await matched('a?b')).toEqual(['axb', 'a*b', 'a?b', 'a\\b', 'a\u{1F600}b'])
    expect(await matched('a*b')).toEqual(['ab', 'axb', 'a*b', 'a?b', 'a\\b', 'a\\xb', 'a\u{1F600}b'])
    expect(await matched('a\\*b')).toEqual(['a\\b', 'a\\xb'])
    expect(await matched('a\\?b')).toEqual(['a\\xb'])
    expect(await matched('[ab]')).toEqual(['[ab]'])
    expect(await matched('*')).toEqual(codes)
    expect(await matched('?')).toEqual(['a'])
  })

  it('match nothing for a node without the field, or for no values', async () => {
    const doc = [{ type: 'producer', tool: 't' }, { type: 'producer', tool: 't', source: 's' }]
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    expect(await nodesOf(engine, Q.nodes('producer', 'source', '*'))).toEqual([1])
    expect(await nodesOf(engine, Q.named('producer', 'source', ''))).toEqual([])
    expect(await nodesOf(engine, Q.nodes('producer', 'tool', Q.param('tools')), { tools: [] })).toEqual([])
    expect(await nodesOf(engine, Q.named('producer', 'tool', Q.param('tools')), { tools: [] })).toEqual([])
  })

  it('follow a slot from each kind that has it, to every kind it names', async () => {
    const engine = queryEngine(ATLAS, atlas())
    expect(await nodesOf(engine, Q.nodes('stop').follow('at'))).toEqual([0, 1, 2, 3, 13])
    expect(await nodesOf(engine, Q.nodes('stop').follow('at').follow('routes'))).toEqual([10, 11])
    expect(await nodesOf(engine, Q.nodes('stop').union(Q.nodes('route')).follow('next'))).toEqual([5, 6])
  })

  it('refuse what no static kind of the input has', async () => {
    const engine = queryEngine(ATLAS, atlas())
    const refused = (query: GraphQueryNode | NodesExpr, rule: string, message: string) =>
      expect(() => engine.compile(query), message).toThrow(expect.objectContaining({ rule, message }))
    const code = { arg: 'literal', value: 'A' } as const
    refused({ op: 'nodes', kind: 'place', field: 'name', match: code }, 'spec', 'Kind place has no field name')
    refused({ op: 'nodes', kind: 'place', field: 'code' }, 'sort', 'nodes takes field and match together')
    refused({ op: 'nodes', kind: 'place', match: code }, 'sort', 'nodes takes field and match together')
    refused(Q.nodes('place').follow('at'), 'spec', 'No kind of {place} has slot at')
    refused(Q.nodes('stop').follow('at').follow('next'), 'spec', 'No kind of {place, region} has slot next')
    refused(Q.nodes('stop').intersect(Q.nodes('route')).follow('next'), 'spec', 'No kind of {} has slot next')
    refused(Q.subjects('leg').ends().follow('routes'), 'spec', 'No kind of {stop} has slot routes')
    refused(Q.steps('route', Q.nodes('place')).follow('routes'), 'spec', 'No kind of {stop} has slot routes')
    refused(Q.nodes('place').listers('next', 'route'), 'spec', 'Kind route has no slot next')
    refused(Q.subjects('leg', 'name', code).node, 'spec', 'Kind route has no field name')
    refused({ op: 'subjects', kind: 'leg', field: 'label' }, 'sort', 'subjects takes field and match together')
    refused({ op: 'subjects', kind: 'leg', match: code }, 'sort', 'subjects takes field and match together')
    expect(() => engine.compile(Q.nodes('stop').except(Q.nodes('route')).follow('next'))).not.toThrow()
    for (const depth of [0, -1, 1.5, Number.NaN, Infinity]) {
      refused(Q.steps('route', Q.nodes('stop'), depth), 'limit', `steps takes a positive whole depth, not ${depth}`)
      refused(Q.reverseSteps('route', Q.nodes('stop'), depth), 'limit', `reverseSteps takes a positive whole depth, not ${depth}`)
    }
  })

  const walks = Array.from({ length: 20 }, (_, at) => at + 1).flatMap(seed => [
    {
      label: `atlas ${seed}`,
      seed,
      spec: ATLAS,
      doc: randomAtlas(seed),
      walk: 'route',
      type: 'type',
      kind: 'stop',
      step: 'next',
      anchor: { kind: 'place', field: 'code', slot: 'at', member: 'place' },
    },
    {
      label: `modules ${seed}`,
      seed,
      spec: MICRO_SBOM_SPEC,
      doc: randomModules(seed),
      walk: 'group',
      type: 'type',
      kind: 'dependency',
      step: 'dependsOn',
      anchor: { kind: 'package', field: 'id', slot: 'subject', member: 'package' },
    },
  ])

  it.each(walks)('step as composed edges, seeds reached included, $label', async ({ seed, spec, doc, walk, type, kind, step, anchor }) => {
    const engine = queryEngine(spec, doc)
    const forward = stepEdges(doc, type, kind, step)
    const backward = transposed(forward)
    const field = (at: number, name: string) => fieldsAt(doc, at)[name]
    const anchors = doc.flatMap((_, at) => (field(at, type) === anchor.kind ? [at] : []))
    const seedsAt = Q.nodes(anchor.kind, anchor.field, Q.param('anchors')).listers(anchor.slot, kind)
    const random = atlasRandom(seed)
    for (let pick = 0; pick < 4; pick++) {
      const chosen = anchors.filter(() => random(2) === 0)
      const seeds = [...forward.keys()].filter(node => chosen.includes(Number(field(node, anchor.member))))
      const params = { anchors: chosen.map(at => String(field(at, anchor.field))) }
      for (const depth of [1, 2, 3, undefined]) {
        const reference = (edges: Map<number, number[]>) => stepsReference(edges, seeds, depth ?? Infinity, doc.length)
        const label = `seeds ${seeds.join()}, depth ${depth}`
        expect(await nodesOf(engine, Q.steps(walk, seedsAt, depth), params), label).toEqual(reference(forward))
        expect(await nodesOf(engine, Q.reverseSteps(walk, seedsAt, depth), params), label).toEqual(reference(backward))
      }
    }
  })

  it('pass every unresolved node to what reaches a node, and those reached to what a node reaches', async () => {
    const engine = queryEngine(ATLAS, atlas())
    const atA = Q.nodes('place', 'code', 'A').listers('at', 'stop')
    expect((await answer(engine, Q.reverseSteps('route', atA))).caveat).toEqual([4])
    expect((await answer(engine, Q.steps('route', atA))).caveat).toEqual([])
    expect((await answer(engine, Q.steps('route', Q.nodes('stop')))).caveat).toEqual([4])
  })
})

describe('universes of all-but answers, held without listing them', () => {
  const uses = Q.subjects('group').under('use')
  const tests = Q.subjects('group', 'name', 'test').under('use')
  const ends = uses.except(tests).ends()
  const packages = (set: typeof uses) => set.ends().follow('subject')
  const queries = {
    ends,
    follow: ends.follow('subject'),
    listers: ends.listers('dependsOn', 'dependency'),
    onlyTest: packages(tests).except(packages(uses.except(tests))),
    neverTest: packages(uses.except(tests)).except(packages(tests)),
  }
  // The documents name every group main or test, so these list the same nodes without a universe.
  const mains = Q.subjects('group', 'name', 'main').under('use')
  const withPlain: [NodesExpr, NodesExpr][] = [
    [queries.ends, mains.ends()],
    [queries.follow, mains.ends().follow('subject')],
    [queries.listers, mains.ends().listers('dependsOn', 'dependency')],
    [queries.onlyTest, packages(tests).except(packages(mains))],
    [queries.neverTest, packages(mains).except(packages(tests))],
  ]

  it.each(Array.from({ length: 100 }, (_, seed) => seed + 1))(
    'hold what they list and answer as listed, seed %i',
    async seed => {
      const doc = randomModules(seed)
      const fresh = () => queryEngine(MICRO_SBOM_SPEC, doc)
      for (const [query, plain] of withPlain) {
        const held = fresh()
        const plan = held.compile(query)
        const probed = answered(await held.run(plan))
        const listed = fresh()
        const first = answered(await listed.run(plan))
        const expected = (await valueOf(listed, plain, 'nodes')).value
        expect(expected.complemented).toBeUndefined()
        const nodes = await listedNodes(first.value)
        expect(nodes.sort((a, b) => a - b)).toEqual([...expected.nodes].sort((a, b) => a - b))
        const again = answered(await listed.run(plan))
        expect(withoutUniverse(probed.value)).toEqual(withoutUniverse(again.value))
        expect(probed.caveat).toEqual(again.caveat)
      }
    },
  )

  it.each(['producerPackage', 'memberDependency'])(
    'end all but some %s subjects in all but the ends only those subjects reach',
    async kind => {
      const field = kind === 'producerPackage' ? 'tool' : 'key'
      for (let seed = 1; seed <= 30; seed++) {
        const doc = randomModules(seed)
        const engine = queryEngine(MICRO_SBOM_SPEC, doc)
        const answer = async (query: NodesExpr) => (await valueOf(engine, query, 'nodes')).value
        const all = Q.subjects(kind)
        expect(await answer(all.except(all.except(all)).ends())).toMatchObject({ complemented: true, nodes: [] })
        const values = kind === 'producerPackage' ? ['t'] : memberKeys(doc)
        for (const dropped of values) {
          const kept = new Set<number>()
          for (const other of values.filter(value => value !== dropped)) {
            for (const node of (await answer(Q.subjects(kind, field, other).ends())).nodes) {
              kept.add(node)
            }
          }
          const dropping = (await answer(Q.subjects(kind, field, dropped).ends())).nodes
          const allBut = await answer(all.except(Q.subjects(kind, field, dropped)).ends())
          expect(allBut).toMatchObject({ complemented: true, nodes: dropping.filter(node => !kept.has(node)) })
          const every = [...new Set([...kept, ...dropping])].sort((a, b) => a - b)
          expect(allBut.universe && (await universeNodes(allBut.universe)).nodes).toEqual(every)
        }
      }
    },
  )

  const operations: readonly GraphSetOperation[] = ['union', 'intersect', 'except']

  it.each(Array.from({ length: 30 }, (_, seed) => seed + 1))(
    'combine all-but answers of different universes as their lists, seed %i',
    async seed => {
      const doc = randomModules(seed)
      const engine = queryEngine(MICRO_SBOM_SPEC, doc)
      const listed = async (query: NodesExpr) => listedNodes((await valueOf(engine, query, 'nodes')).value)
      const first = Q.subjects('package', 'id', 'p1@1')
      const allBut = Q.subjects('package').except(first).ends()
      const pairs: [NodesExpr, NodesExpr][] = [
        [queries.follow, allBut],
        [Q.subjects('package').ends(), queries.follow],
        [first.ends(), queries.follow],
        [queries.follow, first.ends()],
      ]
      for (const [left, right] of pairs) {
        const lefts = new Set(await listed(left))
        const rights = new Set(await listed(right))
        const expected: Record<GraphSetOperation, number[]> = {
          union: [...new Set([...lefts, ...rights])],
          intersect: [...lefts].filter(node => rights.has(node)),
          except: [...lefts].filter(node => !rights.has(node)),
        }
        for (const operation of operations) {
          const combined = await listed(left[operation](right))
          expect(combined.sort((a, b) => a - b), operation).toEqual(expected[operation].sort((a, b) => a - b))
        }
        const twice = await listed(left.except(left.except(right)))
        expect(twice.sort((a, b) => a - b), 'except twice').toEqual(expected.intersect.sort((a, b) => a - b))
      }
    },
  )
})

describe('query results', () => {
  it('answer with what the run spent', async () => {
    const engine = await engineOf(atlas())
    const result = await engine.run(engine.compile(Q.subjects('leg').ends().follow('at')))
    expect(result.ok).toBe(true)
    expect(result.stats.steps).toBeGreaterThan(0)
    expect(result.stats.ms).toBeGreaterThanOrEqual(0)
  })

  it('fail with a result for what the query or the data rule out', async () => {
    const engine = await engineOf(atlas())
    const plan = engine.compile(Q.nodes('place', 'code', Q.param('code')))
    expect(await engine.run(plan)).toMatchObject({
      ok: false,
      error: { kind: 'query', rule: 'param', message: 'No value for $code' },
    })
    const limits = { ...GRAPH_QUERY_LIMITS, maxParamValues: 1 }
    expect(await engine.run(plan, { params: { code: ['a', 'b'] }, limits })).toMatchObject({
      ok: false,
      error: { kind: 'query', rule: 'limit' },
    })
  })

  it('refuse an eq value JSON cannot hold', async () => {
    const engine = await engineOf(atlas())
    const cyclic: unknown[] = []
    cyclic.push(cyclic)
    for (const value of [Number.NaN, Infinity, -Infinity, undefined, 1n, { limit: Infinity }, [Number.NaN], cyclic, new Date(0)]) {
      const compiled = () => engine.compile(Q.subjects('route').where(Q.overlay('atlas.scenic').eq(value)))
      expect(compiled, String(value)).toThrow(new GraphQueryError('value', 'eq takes a JSON value'))
      try {
        compiled()
      } catch (error) {
        expect(error instanceof GraphQueryError && error.rule).toBe('value')
      }
    }
    for (const value of [{ limit: 5, k: [1] }, null]) {
      const kept = engine.compile(Q.subjects('route').where(Q.overlay('atlas.scenic').eq(value)))
      expect(answered(await engine.run(kept)).value).toMatchObject({ sort: 'subjects' })
    }
    const named = engine.compile(Q.nodes('place', 'code', Q.param('equals')))
    expect(answered(await engine.run(named, { params: { equals: 'x' } })).value).toMatchObject({ sort: 'nodes' })
  })

  it('fail once the clock passes the time limit', async () => {
    const doc = memberLayers(12)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const plan = engine.compile(CROSSED.shortest(10))
    const timed = await engine.run(plan, { timeLimitMs: 0 })
    expect(timed).toMatchObject({ ok: false, error: { kind: 'time' } })
    expect(answered(await engine.run(plan)).value.sort).toBe('shortest')
    expect(answered(await engine.run(plan, { budget: Infinity, timeLimitMs: 60_000 })).value.sort).toBe('shortest')
    expect(answered(await engine.run(plan, { budget: 1e6 + 0.5 })).value.sort).toBe('shortest')
  })

  it('bound path listings before listing them', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, dependencyLayers(80))
    const relation = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('package', 'id', 'x@1').listers('subject', 'dependency'))
    const budget = 1e6
    const failed = await engine.run(engine.compile(relation.shortest(1e9)), { budget })
    expect(failed).toMatchObject({
      ok: false,
      error: { kind: 'steps', message: expect.stringMatching(/^These paths need up to \d+ steps/) },
    })
    expect(failed.stats.steps).toBeLessThan(budget)
    const shortest = await valueOf(engine, relation.shortest(3), 'shortest', { budget })
    expect(expandedPaths(shortest.value.listings).map(paths => paths.map(path => path.length))).toEqual([[81, 81, 81]])
  })

  it('bound each listed pair by its own paths', async () => {
    const targets = 20
    const doc = shortBesideLong(targets, 1000)
    const ids = Array.from({ length: targets }, (_, at) => Q.nodes('package', 'id', `t${at}@1`))
    const relation = Q.paths(
      'group',
      Q.nodes('dependencyGroup'),
      ids.reduce((all, id) => all.union(id)).listers('subject', 'dependency'),
    )
    const unbounded = queryEngine(MICRO_SBOM_SPEC, doc)
    const { steps } = (await unbounded.run(unbounded.compile(relation.shortest(1e9)))).stats
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const listed = await valueOf(engine, relation.shortest(1e9), 'shortest', { budget: steps })
    expect(expandedPaths(listed.value.listings).map(paths => paths.map(path => path.length))).toEqual(
      Array.from({ length: targets }, () => [1]),
    )
  })

  it('answer a run within its limits while another run on the same build fails', async () => {
    const doc = memberLayers(12)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const plan = engine.compile(CROSSED.shortest(10))
    const [small, large] = await Promise.all([engine.run(plan, { memoryLimit: 0 }), engine.run(plan)])
    expect(small).toMatchObject({ ok: false, error: { kind: 'memory' } })
    expect(large.ok).toBe(true)
    expect(answered(await engine.run(plan)).value).toEqual(answered(large).value)
  })

  it('charge what a run keeps to the run that builds it', async () => {
    const doc = memberLayers(12)
    const fresh = () => queryEngine(MICRO_SBOM_SPEC, doc)
    const query = CROSSED.shortest(10)
    const engine = fresh()
    const plan = engine.compile(query)
    const first = await engine.run(plan)
    expect(first.stats.held).toBeGreaterThan(0)
    const writing = (await engine.run(plan)).stats.held
    expect(writing).toBeLessThan(first.stats.held)
    expect((await engine.run(plan)).stats.held).toBe(writing)

    const limited = fresh()
    const over = await limited.run(limited.compile(query), { memoryLimit: 0 })
    expect(over).toMatchObject({ ok: false, error: { kind: 'memory' } })
    const retried = await limited.run(limited.compile(query))
    expect(retried.stats.held).toBe(first.stats.held)
    expect(withoutUniverse(answered(retried).value)).toEqual(withoutUniverse(answered(first).value))
  })

  it('drop what a failed run kept', async () => {
    const doc = memberLayers(6)
    const query = Q.paths('group', Q.nodes('dependencyGroup'), Q.nodes('dependency'), 'all').count()
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    const first = await fresh.run(fresh.compile(query))
    expect(first.stats.held).toBeGreaterThan(0)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const plan = engine.compile(query)
    expect(await engine.run(plan, { budget: first.stats.steps - 1 })).toMatchObject({
      ok: false,
      error: { kind: 'steps' },
    })
    const retried = await engine.run(plan)
    expect(retried.stats.held).toBe(first.stats.held)
    expect(answered(retried).value).toEqual(answered(first).value)
  })

  it('drop the subject caches a failed run kept', async () => {
    const doc = memberLayers(6)
    const uses = Q.subjects('group').under('use')
    const query = uses.except(Q.subjects('group', 'name', 'test').under('use')).ends()
    const fresh = queryEngine(MICRO_SBOM_SPEC, doc)
    const first = await fresh.run(fresh.compile(query))
    expect(first.stats.held).toBeGreaterThan(0)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const plan = engine.compile(query)
    expect(await engine.run(plan, { budget: first.stats.steps - 1 })).toMatchObject({
      ok: false,
      error: { kind: 'steps' },
    })
    const retried = await engine.run(plan)
    expect(retried.stats.held).toBe(first.stats.held)
    expect(answered(retried).value).toEqual(answered(first).value)
  })

  it('charge a universe listed after its run to the work listing it', async () => {
    const doc = memberLayers(4)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const uses = Q.subjects('group').under('use')
    const plan = engine.compile(uses.except(Q.subjects('group', 'name', 'test').under('use')).ends().follow('subject'))
    const { value } = answered(await engine.run(plan))
    if (value.sort !== 'nodes' || !value.universe) {
      throw new Error('Expected an all-but answer')
    }
    const { nodes, steps, held } = await universeNodes(value.universe)
    expect(steps).toBeGreaterThan(0)
    expect(held).toBeGreaterThanOrEqual(8 * nodes.length)
    const again = await universeNodes(value.universe)
    expect(again.steps).toBeGreaterThanOrEqual(nodes.length)
    expect(again.held).toBeGreaterThan(0)
    expect(again.held).toBeLessThan(held)
    expect(await value.universe.nodes({ budget: 0 })).toMatchObject({ ok: false, error: { kind: 'steps' } })
    expect(await value.universe.nodes({ memoryLimit: again.held })).toMatchObject({ ok: true })
    expect(await value.universe.nodes({ memoryLimit: again.held - 1 })).toMatchObject({ ok: false, error: { kind: 'memory' } })
  })

  it('charge the overlay index to the run that inverts it', async () => {
    const engine = await engineOf(atlas())
    const plan = engine.compile(Q.subjects('leg').where(Q.overlay('atlas.scenic').exists().on('route')))
    const first = await engine.run(plan)
    expect(first.stats.held).toBeGreaterThan(0)
    expect((await engine.run(plan)).stats.held).toBeLessThan(first.stats.held)
    const limited = await engineOf(atlas())
    const over = await limited.run(limited.compile(Q.subjects('route').where(Q.overlay('atlas.scenic').exists())), {
      memoryLimit: 0,
    })
    expect(over).toMatchObject({ ok: false, error: { kind: 'memory' } })
  })
})
