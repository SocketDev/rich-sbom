import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { compileGraphSpec } from '../../src/graph/graph-spec.js'
import { ATLAS, atlasRandom, atlasStore } from '../helpers/test-atlas-docs.js'
import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import {
  MICRO_SBOM_SUBJECT_PATHS,
  GraphSubjectIndex,
  GraphTreeMeter,
  MicroSBOMBudgetError,
  MicroSBOMSubjectIndex,
  MicroSBOMTreeMeter,
  storeSubjectGraph,
} from '../../src/overlay/subject-index.js'
import { newStore, reactor, replaced } from '../helpers/test-utils.js'

import type { GraphSubjectGraph } from '../../src/overlay/subject-index.js'
import type { MicroSBOMSubjectKind } from '../../src/overlay/overlay-registry.js'

const KINDS: readonly MicroSBOMSubjectKind[] = [
  'producer',
  'workspace',
  'member',
  'group',
  'use',
  'memberDependency',
  'package',
  'producerPackage',
]

describe('GraphSubjectIndex', () => {
  it.for([reactor, replaced])(
    'lists each subject below each of its prefixes as the walk lists it, %#',
    async fixture => {
      const { store } = fixture(newStore())
      const graph = storeSubjectGraph(store, await store.numbering())
      for (const kind of KINDS) {
        const index = new GraphSubjectIndex(graph, new GraphTreeMeter(), MICRO_SBOM_SPEC)
        const paths: number[][] = []
        await index.forEach(kind, path => {
          paths.push([...path])
        })
        const depth = MICRO_SBOM_SUBJECT_PATHS[kind].length
        for (const path of paths) {
          for (let length = 0; length < depth; length++) {
            const prefix = path.slice(0, length)
            const below = paths
              .filter(other => prefix.every((at, level) => other[level] === at))
              .map(other => other[length])
            const listed = [...(await index.listBelow(kind, prefix))]
            expect(listed.filter(node => below.includes(node))).toEqual([...new Set(below)])
          }
        }
      }
    },
  )

  it('charges its meter for the trees it walks, past the limit with a typed error', async () => {
    const { store } = reactor(newStore())
    const graph = storeSubjectGraph(store, await store.numbering())
    const meter = new MicroSBOMTreeMeter()
    await new MicroSBOMSubjectIndex(graph, meter).forEach('use', () => undefined)
    expect(meter.used).toBeGreaterThan(0)
    const limited = new MicroSBOMSubjectIndex(
      graph,
      new MicroSBOMTreeMeter(meter.used - 1),
    )
    await expect(limited.forEach('use', () => undefined)).rejects.toThrow(MicroSBOMBudgetError)
  })
})

describe('GraphSubjectIndex over walks', () => {
  const walk = ATLAS.walks.get('route')
  if (!walk) {
    throw new Error('The atlas spec has no route walk')
  }

  const network = async () => {
    const store = atlasStore()
    const random = atlasRandom(7)
    const stops: number[] = []
    for (let at = 0; at < 400; at++) {
      const next = stops.length
        ? Array.from({ length: random(4) }, () => stops[random(stops.length)] ?? -1)
        : []
      const place = store.add({ of: 'place', code: `P${at}` })
      stops.push(store.add({ of: 'stop', place, next: [...new Set(next)] }))
    }
    const pick = () => stops[random(stops.length)] ?? -1
    const routes = Array.from({ length: 60 }, (_, at) =>
      store.add({
        of: 'route',
        label: `r${at}`,
        starts: [...new Set([pick(), pick(), pick()])],
        detours: [
          store.add({
            of: 'detour',
            skip: stops[random(200)] ?? -1,
            take: stops[200 + random(200)] ?? -1,
          }),
        ],
      }),
    )
    const region = store.add({ of: 'region', name: 'n', routes })
    store.add({ of: 'map', title: 't', regions: [region] })
    const numbering = await store.numbering()
    const graph = storeSubjectGraph(store, numbering)
    const stop = ATLAS.kinds.find(kind => kind.name === 'stop')?.index ?? -1
    return {
      graph,
      stops: graph.block(stop),
      routes: routes.map(route => numbering.position(route)),
    }
  }

  const leading = (
    graph: GraphSubjectGraph,
    from: readonly number[],
    to: number,
    known: boolean,
  ): GraphSubjectGraph => ({
    size: graph.size,
    block: kind => graph.block(kind),
    kindOf: position => graph.kindOf(position),
    rewrites: (position, through) => graph.rewrites(position, through),
    targets: (position, slot) => {
      if (known && position === to) {
        return []
      }
      const targets = graph.targets(position, slot)
      return slot === walk.step && from.includes(position)
        ? [...Array.from(targets), to]
        : targets
    },
  })

  const legs = async (graph: GraphSubjectGraph) => {
    const byRoute = new Map<number, number[]>()
    await new GraphSubjectIndex(graph, new GraphTreeMeter(), ATLAS).forEach(
      'leg',
      path => {
        const route = path[2] ?? -1
        byRoute.set(route, [...(byRoute.get(route) ?? []), path[3] ?? -1])
      },
    )
    return byRoute
  }

  // Positions outside the graph are never marked, so each reach lists them.
  const reference = (graph: GraphSubjectGraph, route: number) => {
    const listed: number[] = []
    const seen = new Set<number>()
    const rewrites = graph.rewrites(route, walk)
    const visit = (node: number) => {
      if (node >= 0 && node < graph.size) {
        if (seen.has(node)) {
          return
        }
        seen.add(node)
      }
      listed.push(node)
      for (const child of Array.from(graph.targets(node, walk.step))) {
        visit(rewrites.get(child) ?? child)
      }
    }
    for (const root of Array.from(graph.targets(route, walk.roots))) {
      visit(root)
    }
    return listed
  }

  it('lists each walk from routes sharing their stops as a plain search does', async () => {
    const { graph, stops, routes } = await network()
    const outside = leading(graph, stops.slice(0, 2), graph.size + 1, true)
    const listed = await legs(outside)
    expect(listed.size).toBe(routes.length)
    for (const route of routes) {
      expect(listed.get(route)).toEqual(reference(outside, route))
    }
    expect([...listed.values()].flat()).toContain(graph.size + 1)
  })

  it('fails as the graph does on reaching a position it lacks', async () => {
    const { graph, stops } = await network()
    const missing = graph.size + 9
    const expected = (() => {
      try {
        graph.targets(missing, walk.step)
      } catch (error) {
        return error
      }
      throw new Error('The graph has targets for a position it lacks')
    })()
    await expect(legs(leading(graph, stops, missing, false))).rejects.toEqual(
      expected,
    )
  })
})

describe('GraphSubjectIndex over unions', () => {
  it('lists each union level by its own walks', async () => {
    const regionsUnion = (walk: string) => [
      { block: 'map' },
      { slot: 'regions' },
      { union: [{ each: 'routes', walk }] },
    ]
    const spec = compileGraphSpec({
      ...atlasJson,
      walks: {
        ...atlasJson.walks,
        plain: { from: 'route', roots: 'starts', step: 'next' },
        reversed: {
          from: 'route',
          roots: 'starts',
          step: 'next',
          rewrite: { slot: 'detours', from: 'take', to: 'skip' },
        },
      },
      subjects: {
        ...atlasJson.subjects,
        detoured: regionsUnion('route'),
        plain: regionsUnion('plain'),
        reversed: regionsUnion('reversed'),
      },
    })
    const store = atlasStore(spec)
    const place = (code: string) => store.add({ of: 'place', code })
    const c = store.add({ of: 'stop', place: place('C') })
    const d = store.add({ of: 'stop', place: place('D') })
    const a = store.add({ of: 'stop', place: place('A'), next: [c] })
    const detour = store.add({ of: 'detour', skip: c, take: d })
    const route = store.add({
      of: 'route',
      label: 'r',
      starts: [a],
      detours: [detour],
    })
    const region = store.add({ of: 'region', name: 'n', routes: [route] })
    store.add({ of: 'map', title: 't', regions: [region] })
    const numbering = await store.numbering()
    const index = new GraphSubjectIndex(
      storeSubjectGraph(store, numbering),
      new GraphTreeMeter(),
      spec,
    )
    const reached = async (kind: string) => {
      const nodes: number[] = []
      await index.forEach(kind, path => {
        nodes.push(numbering.node(path.at(-1) ?? -1))
      })
      return nodes.sort((x, y) => x - y)
    }
    expect(await reached('detoured')).toEqual([d, a])
    expect(await reached('plain')).toEqual([c, a])
    expect(await reached('reversed')).toEqual([c, a])
  })
})
