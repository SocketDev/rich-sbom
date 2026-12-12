import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { Q } from '../../src/query/graph-query.js'
import { GraphOverlays } from '../../src/overlay/overlay.js'
import { defineGraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import { ATLAS_OVERLAY_DECLARATIONS } from '../helpers/test-atlas-overlays.generated.js'
import { queryEngine, queryPaths, subjectPaths, valueOf } from '../helpers/test-query.js'
import { randomModules, reactorRecords } from '../helpers/test-utils.js'
import { ATLAS, ATLAS_BUILT_INS, loadedAtlas, randomAtlas } from '../helpers/test-atlas-docs.js'
import { documentOf } from '../helpers/test-record-list.js'
import { forEachGraphSubject } from '../../src/overlay/subject-index.js'
import { recordSubjectGraph } from '../helpers/test-subject-graph.js'

import type { GraphSpec } from '../../src/graph/graph-spec.js'


// Route 10 runs A, B, D; route 11 detours at B to C. Regions north and east
// both list route 10; south's route 12 transfers into north, then reaches D.
function atlas(): unknown[] {
  return [
    { type: 'place', code: 'A' },
    { type: 'place', code: 'B' },
    { type: 'place', code: 'C' },
    { type: 'place', code: 'D' },
    { type: 'stop', place: 2, unmapped: true },
    { type: 'stop', place: 3 },
    { type: 'stop', place: 1, next: [5] },
    { type: 'stop', place: 0, next: [6] },
    { type: 'stop', region: 13, next: [5] },
    { type: 'detour', skip: 6, take: 4 },
    { type: 'route', label: 'main', starts: [7] },
    { type: 'route', label: 'alt', starts: [7], detours: [9] },
    { type: 'route', label: 'main', starts: [8] },
    { type: 'region', name: 'north', routes: [10, 11] },
    { type: 'region', name: 'south', routes: [12] },
    { type: 'region', name: 'east', routes: [10] },
    { type: 'map', title: 't', regions: [13, 14, 15] },
  ]
}

const AT_D = Q.nodes('place', 'code', 'D').listers('at', 'stop')
const LEGS_AT_D = Q.occurrences('leg', AT_D).reaching()

describe('subject sets over a spec of another format', () => {
  it('lifts by the subject declarations alone', async () => {
    const engine = queryEngine(ATLAS, atlas())
    expect(await queryPaths(engine, Q.subjects('region', 'name', 'east').up('map'))).toEqual([[16]])
    expect(await queryPaths(engine, Q.subjects('route', 'label', 'alt').up('region'))).toEqual([[16, 13]])
    expect(await queryPaths(engine, Q.subjects('route', 'label', 'alt').under('leg').up('route'))).toEqual([[16, 13, 11]])
    expect(await queryPaths(engine, LEGS_AT_D.up('place'))).toEqual([[3]])
    expect(() => engine.compile(Q.subjects('place').up('route'))).toThrow(expect.objectContaining({ rule: 'spec' }))
  })

  it('holds a route under each region that lists it', async () => {
    const engine = queryEngine(ATLAS, atlas())
    const main = await queryPaths(engine, Q.subjects('route', 'label', 'main'))
    expect(main).toContainEqual([16, 13, 10])
    expect(main).toContainEqual([16, 15, 10])
    expect(await queryPaths(engine, Q.subjects('leg'))).toHaveLength(10)
  })

  it('lifts legs to their routes and regions', async () => {
    const engine = queryEngine(ATLAS, atlas())
    expect(await queryPaths(engine, LEGS_AT_D)).toEqual([
      [16, 13, 10, 5],
      [16, 14, 12, 8],
      [16, 14, 12, 5],
      [16, 15, 10, 5],
    ])
    expect(await queryPaths(engine, LEGS_AT_D.up('region'))).toEqual([
      [16, 13],
      [16, 14],
      [16, 15],
    ])
  })

  it('lifts all but some legs to all but the routes they cover', async () => {
    const engine = queryEngine(ATLAS, atlas())
    const notAlt = Q.subjects('leg').except(Q.subjects('route', 'label', 'alt').under('leg'))
    const routes = (await valueOf(engine, notAlt.up('route'), 'subjects')).value
    expect(routes.set.complemented).toBe(true)
    expect(await subjectPaths(routes)).toEqual([
      [16, 13, 10],
      [16, 14, 12],
      [16, 15, 10],
    ])
    expect(await queryPaths(engine, Q.subjects('leg').except(LEGS_AT_D).up('route'))).toEqual([
      [16, 13, 10],
      [16, 13, 11],
      [16, 15, 10],
    ])
  })

  it('lowers all but some routes to all but their legs', async () => {
    const engine = queryEngine(ATLAS, atlas())
    const allButAlt = Q.subjects('route').except(Q.subjects('route', 'label', 'alt'))
    const legs = (await valueOf(engine, allButAlt.under('leg'), 'subjects')).value
    expect(legs.set.complemented).toBe(true)
    expect(await subjectPaths(legs)).toEqual([
      [16, 13, 10, 7],
      [16, 13, 10, 6],
      [16, 13, 10, 5],
      [16, 14, 12, 8],
      [16, 14, 12, 5],
      [16, 15, 10, 7],
      [16, 15, 10, 6],
      [16, 15, 10, 5],
    ])
  })

  it('lowers regions to the legs of their routes', async () => {
    const engine = queryEngine(ATLAS, atlas())
    expect(await queryPaths(engine, Q.subjects('region', 'name', 'east').under('leg'))).toEqual([
      [16, 15, 10, 7],
      [16, 15, 10, 6],
      [16, 15, 10, 5],
    ])
  })
})

const ATLAS_OVERLAYS = defineGraphOverlayRegistry(ATLAS_OVERLAY_DECLARATIONS)

describe('overlay filters over a spec of another format', () => {
  it('finds the subjects an overlay value holds for', async () => {
    const doc = atlas()
    const overlays = new GraphOverlays(await loadedAtlas(documentOf(ATLAS, doc)), ATLAS_OVERLAYS, ATLAS_BUILT_INS)
    overlays.set('atlas.toll', [16, 13, 10, 6], 2)
    overlays.set('atlas.toll', [16, 15, 10, 6], 3)
    overlays.set('atlas.toll', [16, 14, 12, 8], 2)
    const engine = queryEngine(ATLAS, doc, { overlays })
    const toll = Q.overlay('atlas.toll')
    expect(await queryPaths(engine, Q.subjects('leg').where(toll.eq(2)))).toEqual([
      [16, 13, 10, 6],
      [16, 14, 12, 8],
    ])
    expect(await queryPaths(engine, Q.subjects('leg').where(toll.exists()).up('region'))).toEqual([
      [16, 13],
      [16, 14],
      [16, 15],
    ])
  })
})

describe('subject sets over the MicroSBOM spec', () => {
  it('lifts by its declarations', async () => {
    const engine = queryEngine(MICRO_SBOM_SPEC, reactorRecords())
    const tests = Q.subjects('group', 'name', 'test')
    const uses = tests.under('use')
    const a = Q.subjects('member', 'key', 'org.example:a')
    expect(await queryPaths(engine, tests.up('member'))).toEqual([[13, 12, 10]])
    expect(await queryPaths(engine, uses.up('group'))).toEqual([[13, 12, 10, 7]])
    expect(await queryPaths(engine, uses.up('memberDependency'))).toEqual([
      [13, 12, 10, 4],
      [13, 12, 10, 3],
    ])
    expect(await queryPaths(engine, uses.up('memberDependency').up('member'))).toEqual([[13, 12, 10]])
    expect(await queryPaths(engine, uses.up('memberDependency').up('package'))).toEqual([[0], [1]])
    expect(await queryPaths(engine, uses.up('package'))).toEqual([[0], [1]])
    expect(await queryPaths(engine, uses.up('producerPackage'))).toEqual([
      [13, 0],
      [13, 1],
    ])
    expect(await queryPaths(engine, uses.up('producerPackage').up('producer'))).toEqual([[13]])
    expect(await queryPaths(engine, a.up('workspace'))).toEqual([[13, 12]])
    expect(await queryPaths(engine, a.up('package'))).toEqual([[2]])
    expect(await queryPaths(engine, Q.subjects('workspace').up('producer'))).toEqual([[13]])
  })

  it.each([1, 2, 3])('keep the direct occurrences of some dependencies, modules %i', async seed => {
    const engine = queryEngine(MICRO_SBOM_SPEC, randomModules(seed))
    const dependencies = Q.named('package', 'id', 'p2@1').listers('subject', 'dependency')
    const { value } = await valueOf(engine, Q.occurrences('use', dependencies).direct(), 'occurrences')
    const reached = await subjectPaths({ sort: 'subjects', set: value.occurrences.reached })
    expect(reached.length).toBeGreaterThan(0)
    expect(reached.length).toBeLessThan((await queryPaths(engine, Q.subjects('use').direct())).length)
    expect(reached).toEqual(await queryPaths(engine, Q.subjects('use').at(dependencies).direct()))
  })
})

async function inSpecOrder(spec: GraphSpec, doc: readonly unknown[], kind: string): Promise<number[][]> {
  const found: number[][] = []
  await forEachGraphSubject(spec, await recordSubjectGraph(spec, doc), kind, path => found.push([...path]))
  return found
}

describe('subject listings', () => {
  const docs: [string, GraphSpec, unknown[]][] = [
    ...[1, 2, 3, 4].map((seed): [string, GraphSpec, unknown[]] => [`modules ${seed}`, MICRO_SBOM_SPEC, randomModules(seed)]),
    ['reactor', MICRO_SBOM_SPEC, reactorRecords()],
    ...[1, 2, 3].map((seed): [string, GraphSpec, unknown[]] => [`atlas ${seed}`, ATLAS, randomAtlas(seed)]),
  ]

  it.each(docs)('follow the spec’s subject order, %s', async (_, spec, doc) => {
    const engine = queryEngine(spec, doc)
    for (const kind of spec.subjects.keys()) {
      const { value } = await valueOf(engine, Q.subjects(kind), 'subjects')
      const listing = await value.set.paths()
      expect(listing, kind).toMatchObject({ ok: true, value: await inSpecOrder(spec, doc, kind) })
    }
  })

  const shared = (unreachedFirst: boolean): unknown[] => [
    { type: 'package', id: 'x@1' },
    { type: 'dependency', package: 0 },
    { type: 'member', key: 'm' },
    unreachedFirst ? { type: 'workspace', root: 2, members: [2], unreached: [1] } : { type: 'workspace', root: 2, members: [2] },
    unreachedFirst ? { type: 'workspace', root: 2, members: [2] } : { type: 'workspace', root: 2, members: [2], unreached: [1] },
    { type: 'producer', tool: 't', source: 's', workspaces: [3, 4] },
  ]

  const pathDependent: [string, unknown[]][] = [
    ...[1, 2, 3].map((seed): [string, unknown[]] => [`modules ${seed}`, randomModules(seed)]),
    ['unreached under the first workspace', shared(true)],
    ['unreached under the second workspace', shared(false)],
  ]

  async function membersAndTheirDependencies(doc: unknown[]) {
    const keyOf = (at: number | undefined) => {
      const record = at === undefined ? undefined : doc[at]
      return typeof record === 'object' && record !== null && 'key' in record && typeof record.key === 'string'
        ? record.key
        : undefined
    }
    const dependencies = await inSpecOrder(MICRO_SBOM_SPEC, doc, 'memberDependency')
    const keys = [...new Set(dependencies.flatMap(path => keyOf(path[2]) ?? []))]
    expect(keys.length).toBeGreaterThan(0)
    const members = await inSpecOrder(MICRO_SBOM_SPEC, doc, 'member')
    const prefixOf = (path: readonly number[]) => path.slice(0, 3).join()
    return {
      dependencies,
      keys,
      members,
      keyed: (key: string) => dependencies.filter(path => keyOf(path[2]) === key),
      under: (paths: readonly (readonly number[])[]) => {
        const prefixes = new Set(paths.map(prefixOf))
        return members.filter(path => prefixes.has(prefixOf(path)))
      },
    }
  }

  it.each(pathDependent)('select subjects by their anchor under each path above it, %s', async (_, doc) => {
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const { keys, keyed } = await membersAndTheirDependencies(doc)
    for (const key of keys) {
      expect(await queryPaths(engine, Q.subjects('memberDependency', 'key', key)), key).toEqual(keyed(key))
    }
  })

  it.each(pathDependent)('lower to subjects under each path above their anchor, %s', async (_, doc) => {
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const { keys, keyed } = await membersAndTheirDependencies(doc)
    for (const key of keys) {
      expect(await queryPaths(engine, Q.subjects('member', 'key', key).under('memberDependency')), key).toEqual(
        keyed(key),
      )
    }
  })

  it.each(pathDependent)('complement subjects under each path above their anchor, %s', async (_, doc) => {
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const { dependencies, keys, keyed, under } = await membersAndTheirDependencies(doc)
    for (const key of keys) {
      const rest = dependencies.filter(path => !keyed(key).includes(path))
      const others = Q.subjects('memberDependency').except(Q.subjects('memberDependency', 'key', key))
      expect(await queryPaths(engine, others), key).toEqual(rest)
      expect(await queryPaths(engine, others.up('member')), key).toEqual(under(rest))
    }
    expect(await queryPaths(engine, Q.subjects('memberDependency').up('member'))).toEqual(under(dependencies))
  })

  it.each([1, 2, 3])('keep that order for a subset, modules %i', async seed => {
    const doc = randomModules(seed)
    const engine = queryEngine(MICRO_SBOM_SPEC, doc)
    const { value } = await valueOf(engine, Q.subjects('group', 'name', 'test').under('use'), 'subjects')
    const named = (at: number | undefined) => {
      const record = at === undefined ? undefined : doc[at]
      return typeof record === 'object' && record !== null && 'name' in record ? record.name : undefined
    }
    const expected = (await inSpecOrder(MICRO_SBOM_SPEC, doc, 'use')).filter(path => named(path[3]) === 'test')
    expect(expected.length).toBeGreaterThan(0)
    expect(await subjectPaths(value)).toEqual(expected)
  })
})
