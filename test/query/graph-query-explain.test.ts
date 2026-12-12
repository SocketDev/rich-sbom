import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { type GraphOverlayView, Q } from '../../src/query/graph-query.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { ATLAS, atlas } from '../helpers/test-atlas-docs.js'
import { FAILUREACCESS, dependenciesOf, example as exampleText, exampleDoc } from '../helpers/test-domain.js'
import { referencePaths } from '../helpers/test-paths-reference.js'
import { queryEngine, queryPaths, refusal, valueOf } from '../helpers/test-query.js'
import { identity, randomModules } from '../helpers/test-utils.js'
import { type ReferenceWalk, fieldsAt, groupWalk, withUnresolved } from '../helpers/test-walk-reference.js'

import type { GraphCrossingEntry, GraphStateAttribution, NodesExpr } from '../../src/query/graph-query.js'

const PACKAGE = Q.nodes('package', 'id', FAILUREACCESS)

async function example() {
  const text = exampleText('micro-sbom.md')
  const doc = JSON.parse(text)
  const overlays = await MicroSBOMOverlays.load(text, identity, MICRO_SBOM_OVERLAYS)
  return queryEngine(MICRO_SBOM_SPEC, doc, { overlays })
}

describe('explain', () => {
  it('gives §10 the states on a path to a package, with the overlays on them', async () => {
    const engine = await example()
    const declared = { overlay: 'declarations', subject: [19, 18, 15, 6], value: { end: 961, file: 'a/pom.xml', start: 812 } }
    const definedAt = (member: number, file: string) => ({ overlay: 'definedAt', subject: [19, 18, member], value: { file } })
    const attributions = [
      { state: 1, ...declared },
      { state: 1, ...definedAt(15, 'a/pom.xml') },
      { state: 2, ...definedAt(16, 'b/pom.xml') },
      { state: 4, ...declared },
      { state: 4, ...definedAt(15, 'a/pom.xml') },
    ]
    const states = [[12, 5], [12, 6], [13, 8], [14, 5], [14, 6]]
    const explain = (cross: GraphCrossingEntry) => Q.explain(PACKAGE, ['declarations', 'definedAt'], { cross })
    expect((await valueOf(engine, explain('all'), 'explain')).value.listings).toEqual([
      { package: 1, states, edges: [[1, 0], [2, 1], [2, 4], [4, 3]], attributions },
    ])
    expect((await valueOf(engine, explain('matching'), 'explain')).value.listings).toEqual([
      { package: 1, states, edges: [[1, 0], [2, 1], [4, 3]], attributions },
    ])
  })

  it('refuses overlays ending in no node of the walk, and what why refuses', async () => {
    const engine = await example()
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['definedAt', 'declarations', 'writtenAt'])))).toBeUndefined()
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['environment'])))).toBe('sort')
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['producer'])))).toBe('sort')
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['missing'])))).toBe('overlay')
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['definedAt', 'declarations', 'definedAt'])))).toBe('overlay')
    expect(refusal(() => engine.compile(Q.explain(Q.nodes('member'))))).toBe('sort')
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, [], { sources: Q.nodes('dependency') })))).toBe('sort')
    expect(refusal(() => queryEngine(ATLAS, atlas()).compile(Q.explain(Q.nodes('place'))))).toBe('spec')
  })

  it('needs overlays only when it names one', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, exampleDoc())
    expect(refusal(() => engine.compile(Q.explain(PACKAGE, ['definedAt'])))).toBe('overlay')
    const [listing] = (await valueOf(engine, Q.explain(PACKAGE), 'explain')).value.listings
    expect(listing?.states).toEqual([[12, 5], [12, 6], [14, 5], [14, 6]])
    expect(listing?.attributions).toEqual([])
  })
})

const KINDS: Readonly<Record<string, string>> = {
  'test.use': 'use',
  'test.read': 'memberDependency',
  'test.member': 'member',
  'test.group': 'group',
}

type Values = Map<string, (readonly [path: readonly number[], value: unknown])[]>

function overlayView(values: Values): GraphOverlayView {
  return {
    revision: 1,
    subjectOf: name => KINDS[name],
    forEachText: async (name, visit) => {
      for (const [path, value] of values.get(name) ?? []) {
        visit(path, JSON.stringify(value))
      }
    },
  }
}

function key(path: readonly number[]): string {
  return path.join(',')
}

type State = readonly [source: number, node: number]

// §1's crossed reading graph by explicit states: those reachable from a source's roots
// that reach a target, the edges between them, and each crossing edge's entered group
// and member.
function onPath(
  walk: ReferenceWalk,
  sources: readonly number[],
  targets: readonly number[],
  cross: GraphCrossingEntry | undefined,
): { states: State[]; edges: number[][]; crossings: [number, number][] } {
  const next = (source: number, node: number): (readonly [State, number | undefined])[] => {
    const out: (readonly [State, number | undefined])[] = walk
      .steps(source, node)
      .map(child => [[source, child], undefined] as const)
    const into = cross === undefined ? undefined : walk.crossesInto(node)
    for (const entered of into === undefined ? [] : walk.enter(into)) {
      if (cross === 'all' || walk.name(entered) === walk.name(source)) {
        out.push(...walk.roots(entered).map(root => [[entered, root], into] as const))
      }
    }
    return out
  }
  const isSource = new Set(walk.sources)
  const forward = new Map<string, State>()
  const walking: State[] = []
  const visit = (state: State) => {
    if (!forward.has(key(state))) {
      forward.set(key(state), state)
      walking.push(state)
    }
  }
  for (const source of sources) {
    for (const group of isSource.has(source) ? [source] : walk.enter(source)) {
      walk.roots(group).forEach(root => visit([group, root]))
    }
  }
  const back = new Map<string, State[]>()
  for (let state = walking.pop(); state; state = walking.pop()) {
    for (const [to] of next(...state)) {
      back.set(key(to), [...(back.get(key(to)) ?? []), state])
      visit(to)
    }
  }
  const wanted = new Set(targets)
  const kept = new Map([...forward].filter(([, [, node]]) => wanted.has(node)))
  const leading = [...kept.values()]
  for (let state = leading.pop(); state; state = leading.pop()) {
    for (const from of back.get(key(state)) ?? []) {
      if (!kept.has(key(from))) {
        kept.set(key(from), from)
        leading.push(from)
      }
    }
  }
  const states = [...kept.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const at = new Map(states.map((state, index) => [key(state), index]))
  const edges: number[][] = []
  const crossings: [number, number][] = []
  for (const [from, state] of states.entries()) {
    for (const [to, member] of next(...state)) {
      const index = at.get(key(to))
      if (index !== undefined) {
        edges.push([from, index])
        if (member !== undefined) {
          crossings.push([to[0], member])
        }
      }
    }
  }
  edges.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0))
  return { states, edges, crossings }
}

describe('explain, against brute force', () => {
  const seeds = Array.from({ length: 20 }, (_, at) => at + 1)

  it.each(seeds)('lists the states on paths and the overlays agreeing with them, modules %i', async seed => {
    const doc = withUnresolved(randomModules(seed))
    const type = (at: number) => fieldsAt(doc, at)['type']
    const plain = queryEngine(MICRO_SBOM_SPEC, doc)
    const values: Values = new Map()
    const ranks = new Map<string, Map<string, number>>()
    for (const [name, kind] of Object.entries(KINDS)) {
      const subjects = await queryPaths(plain, Q.subjects(kind))
      ranks.set(name, new Map(subjects.map((path, at) => [key(path), at])))
      const listed = new Set(subjects.map(key))
      const strays = subjects.flatMap((path, at) => {
        const stray = [path[1] ?? -1, ...path.slice(1)]
        return listed.has(key(stray)) ? [] : [[stray, { name, stray: at }] as const]
      })
      values.set(name, [
        ...subjects.flatMap((path, at) => ((at + seed) % 3 ? [[path, { name, at }] as const] : [])).reverse(),
        ...strays,
      ])
    }
    const engine = queryEngine(MICRO_SBOM_SPEC, doc, { overlays: overlayView(values) })
    const isUnresolved = (node: number) => fieldsAt(doc, node)['unresolved'] === true
    const walk = groupWalk(doc)
    const of = (kind: string, field?: string, value?: string) =>
      doc.flatMap((_, at) => (type(at) === kind && (field === undefined || fieldsAt(doc, at)[field] === value) ? [at] : []))
    const choices: (readonly [NodesExpr | undefined, readonly number[]])[] = [
      [undefined, of('member')],
      [
        Q.nodes('member', 'key', 'm0').union(Q.nodes('dependencyGroup', 'name', 'test')),
        [...of('member', 'key', 'm0'), ...of('dependencyGroup', 'name', 'test')].sort((a, b) => a - b),
      ],
      [Q.nodes('dependencyGroup'), of('dependencyGroup')],
    ]
    const overlays = Object.keys(KINDS)
    const explain = (packages: NodesExpr, cross: GraphCrossingEntry | undefined, query: NodesExpr | undefined) =>
      valueOf(
        engine,
        Q.explain(packages, overlays, {
          ...(query === undefined ? {} : { sources: query }),
          ...(cross === undefined ? {} : { cross }),
        }),
        'explain',
      )
    const together = new Map<string, { package: number }[]>()
    for (const [pkg, dependencies] of dependenciesOf(doc)) {
      const id = String(fieldsAt(doc, pkg)['id'])
      for (const cross of [undefined, 'all', 'matching'] as const) {
        for (const [query, sources] of choices) {
          const paths = referencePaths(walk, sources, dependencies, cross, isUnresolved)
          const { states: ordered, edges: expectedEdges, crossings } = onPath(walk, sources, dependencies, cross)
          const index = new Set(ordered.map(key))
          const listed = [...sources].flatMap(source =>
            [...(paths.listings(source, 1e6)?.values() ?? [])].flat(2).map(key),
          )
          expect(listed.filter(state => !index.has(state))).toEqual([])
          const entering = new Map<number, Set<number>>()
          const enter = (group: number, member: number) =>
            entering.set(group, (entering.get(group) ?? new Set()).add(member))
          const groups = new Set(ordered.map(([group]) => group))
          for (const source of sources) {
            if (type(source) === 'dependencyGroup' && groups.has(source)) {
              for (const member of of('member').filter(member => walk.enter(member).includes(source))) {
                enter(source, member)
              }
            }
            for (const group of type(source) === 'member' ? walk.enter(source) : []) {
              if (groups.has(group)) {
                enter(group, source)
              }
            }
          }
          for (const [group, member] of crossings) {
            enter(group, member)
          }
          const attributions: GraphStateAttribution[] = []
          for (const [state, [group, node]] of ordered.entries()) {
            const members = entering.get(group) ?? new Set()
            const root = walk.roots(group).includes(node)
            for (const overlay of overlays) {
              const rank = ranks.get(overlay)
              const agreeing = (values.get(overlay) ?? []).filter(([path]) => {
                if (!rank?.has(key(path))) {
                  return false
                }
                const last = path.at(-1) ?? -1
                const anchored =
                  type(last) === 'dependency'
                    ? last === node
                    : root && (type(last) === 'dependencyGroup' ? last === group : members.has(last))
                return (
                  anchored &&
                  path.every(at =>
                    type(at) === 'dependencyGroup' ? at === group : type(at) === 'member' ? members.has(at) : true,
                  )
                )
              })
              agreeing.sort(([a], [b]) => (rank?.get(key(a)) ?? 0) - (rank?.get(key(b)) ?? 0))
              for (const [subject, value] of agreeing) {
                attributions.push({ state, overlay, subject, value })
              }
            }
          }
          const found = await explain(Q.nodes('package', 'id', id), cross, query)
          const expected = ordered.length
            ? [{ package: pkg, states: ordered, edges: expectedEdges, attributions }]
            : []
          expect(found.value.listings, `${pkg} ${cross} ${key(sources)}`).toEqual(expected)
          expect(found.caveat).toEqual(paths.caveat(sources))
          const both = `${cross} ${key(sources)}`
          together.set(both, [...(together.get(both) ?? []), ...expected])
        }
      }
    }
    const lone = of('package').find(pkg => !dependenciesOf(doc).has(pkg))
    for (const cross of [undefined, 'all', 'matching'] as const) {
      for (const [query, sources] of choices) {
        const caveat = referencePaths(walk, sources, [], cross, isUnresolved).caveat(sources)
        const found = await explain(Q.nodes('package'), cross, query)
        expect(found.value.listings).toEqual(
          [...(together.get(`${cross} ${key(sources)}`) ?? [])].sort((a, b) => a.package - b.package),
        )
        expect(found.caveat).toEqual(caveat)
        if (lone !== undefined) {
          const alone = await explain(Q.nodes('package', 'id', String(fieldsAt(doc, lone)['id'])), cross, query)
          expect(alone.value.listings).toEqual([])
          expect(alone.caveat).toEqual(caveat)
        }
      }
    }
  })
})

describe('explain, on values that hold no JSON', () => {
  function textView(texts: Map<string, (readonly [readonly number[], string])[]>): GraphOverlayView {
    return {
      revision: 1,
      subjectOf: name => KINDS[name],
      forEachText: async (name, visit) => {
        for (const [path, text] of texts.get(name) ?? []) {
          visit(path, text)
        }
      },
    }
  }

  it('fails at the first in attribution order, and ignores those on no subject', async () => {
    const doc = withUnresolved(randomModules(3))
    const plain = queryEngine(MICRO_SBOM_SPEC, doc)
    const overlays = ['test.use', 'test.member']
    const texts = new Map<string, (readonly [readonly number[], string])[]>()
    for (const name of overlays) {
      const subjects = await queryPaths(plain, Q.subjects(KINDS[name] ?? ''))
      texts.set(
        name,
        subjects.map((path, at) => [path, JSON.stringify({ at })] as const),
      )
    }
    const query = Q.explain(Q.nodes('package'), overlays, { cross: 'all' })
    const valid = await valueOf(queryEngine(MICRO_SBOM_SPEC, doc, { overlays: textView(texts) }), query, 'explain')
    const attributions = valid.value.listings.flatMap(listing => listing.attributions)
    const [first] = attributions
    const later = attributions.find(each => each.overlay !== first?.overlay)
    expect(first).toBeDefined()
    expect(later).toBeDefined()
    const broken = (attribution: GraphStateAttribution) => [attribution.subject, '{'] as const
    const strays = new Map(texts)
    for (const name of overlays) {
      const stray = (texts.get(name) ?? []).map(([path]) => [[-1, ...path.slice(1)], '{'] as const)
      strays.set(name, [...(texts.get(name) ?? []), ...stray])
    }
    const tolerant = queryEngine(MICRO_SBOM_SPEC, doc, { overlays: textView(strays) })
    expect((await valueOf(tolerant, query, 'explain')).value.listings).toEqual(valid.value.listings)
    const malformed = new Map(texts)
    for (const each of [later, first]) {
      if (each !== undefined) {
        malformed.set(each.overlay, [...(malformed.get(each.overlay) ?? []), broken(each)])
      }
    }
    const failing = queryEngine(MICRO_SBOM_SPEC, doc, { overlays: textView(malformed) })
    await expect(failing.run(failing.compile(query))).rejects.toThrow(`Overlay ${first?.overlay} holds no JSON`)
  })
})
