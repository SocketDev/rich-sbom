import { describe, expect, it } from 'vitest'

import { Q } from '../../src/query/graph-query.js'
import {
  MICRO_SBOM_OVERLAY_DECLARATIONS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { microSBOMQueryEngine, microSBOMStoreQueryEngine } from '../../src/query/micro-sbom-query.js'
import { SOCKET_OVERLAY_DECLARATIONS, SOCKET_UNRESOLVED_OVERLAYS } from '../../src/socket/socket-overlays.js'
import { NATIVE, documentText, subjectPaths } from '../helpers/test-query.js'
import { answered, identity, microSBOMOf } from '../helpers/test-utils.js'

import type { GraphQueryEngine } from '../../src/query/graph-query.js'

const REGISTRY = defineGraphOverlayRegistry({ ...MICRO_SBOM_OVERLAY_DECLARATIONS, ...SOCKET_OVERLAY_DECLARATIONS })

// D's test group lists x; its main group reaches x through y. C lists y and
// x; B lists D as a module.
const DOC: unknown[] = [
  { type: 'package', id: 'x@1' },
  { type: 'package', id: 'y@1' },
  { type: 'dependency', package: 0 },
  { type: 'dependency', package: 1, dependsOn: [2] },
  { type: 'dependency', member: 11 },
  { type: 'dependencyGroup', name: 'main', direct: [3] },
  { type: 'dependencyGroup', name: 'test', direct: [2] },
  { type: 'dependencyGroup', name: 'main', direct: [4] },
  { type: 'dependencyGroup', name: 'main', direct: [3, 2] },
  { type: 'member', key: 'B', dependencyGroups: [7] },
  { type: 'member', key: 'C', dependencyGroups: [8] },
  { type: 'member', key: 'D', dependencyGroups: [5, 6] },
  { type: 'workspace', root: 9, members: [9, 10, 11] },
  { type: 'producer', tool: 't', workspaces: [12] },
]

async function engine(
  unresolvedOverlays: readonly string[] = SOCKET_UNRESOLVED_OVERLAYS,
  fromStore = false,
): Promise<GraphQueryEngine> {
  const overlays = await MicroSBOMOverlays.load(JSON.stringify(microSBOMOf(DOC)), identity, REGISTRY)
  const numbering = await overlays.store.numbering()
  const node = (position: number) => numbering.nodeAt(position) ?? -1
  overlays.set('socket.unknown', [node(0)], true)
  overlays.set('maven.scope', [13, 12, 11, 6, 2].map(node), 'test')
  return fromStore
    ? microSBOMStoreQueryEngine(overlays, { unresolvedOverlays })
    : microSBOMQueryEngine(documentText(microSBOMOf(DOC)), overlays, { unresolvedOverlays })
}

const USES = Q.subjects('group').under('use')

describe('MicroSBOM queries through the generic engine', () => {
  it('filters uses by a host overlay and names their packages', async () => {
    const found = await engine()
    const test = USES.where(Q.overlay('maven.scope').eq('test'))
    const uses = answered(await found.run(found.compile(test)))
    expect(await subjectPaths(uses.value)).toEqual([[13, 12, 11, 6, 2]])
    const packages = answered(
      await found.run(found.compile(test.ends().follow('subject'))),
    )
    expect(packages.value).toMatchObject({ nodes: [0] })
  })

  it('answers over the store of its overlays as over their document', async () => {
    const test = Q.why(Q.nodes('package').intersect(USES.where(Q.overlay('maven.scope').eq('test')).ends().follow('subject')), 2, { total: true })
    const [text, store] = await Promise.all([engine(), engine(SOCKET_UNRESOLVED_OVERLAYS, true)])
    expect(answered(await store.run(store.compile(test))).value).toEqual(answered(await text.run(text.compile(test))).value)
  })

  it('explains packages an overlay picks', async () => {
    const found = await engine()
    const tested = Q.nodes('package').intersect(USES.where(Q.overlay('maven.scope').eq('test')).ends().follow('subject'))
    const why = answered(await found.run(found.compile(Q.why(tested, 2, { total: true }))))
    expect(why.value).toEqual({
      sort: 'why',
      listings: [{ package: 0, chains: [[6, 2], [8, 2]], paths: [0, 1], total: 4 }],
    })
  })

  it('reads the unknown overlay as unresolved packages', async () => {
    const found = await engine()
    const result = await found.run(
      found.compile(
        USES.where(Q.overlay('socket.unknown').exists().on('package')).up(
          'member',
        ),
      ),
    )
    expect(result.problems).toEqual([{ kind: 'unresolved', nodes: [2] }])
    const members = answered(result)
    expect(await subjectPaths(members.value)).toEqual([
      [13, 12, 10],
      [13, 12, 11],
    ])
    expect(members.caveat).toEqual([2])
  })

  it('reads no overlay as unresolved unless the host names it', async () => {
    const found = await engine([])
    const result = await found.run(found.compile(USES.up('member')))
    expect(result.problems).toEqual([])
  })
})

// The main group reaches 4, which is unresolved; the workspace's unreached
// lists 5, which the host marks as the end of a member dependency it names.
const UNREACHED: unknown[] = [
  { type: 'package', id: 'x@1' },
  { type: 'package', id: 'y@1' },
  { type: 'package', id: 'z@1' },
  { type: 'dependency', package: 0 },
  { type: 'dependency', package: 1, unresolved: true },
  { type: 'dependency', package: 2 },
  { type: 'dependencyGroup', name: 'main', direct: [3, 4] },
  { type: 'member', key: '.', dependencyGroups: [6] },
  { type: 'workspace', root: 7, members: [7], unreached: [5] },
  { type: 'producer', tool: 't', workspaces: [8] },
]

describe('the caveat of a lowering', () => {
  async function unresolvedOf(query: Parameters<GraphQueryEngine['compile']>[0]): Promise<unknown> {
    const overlays = await MicroSBOMOverlays.load(JSON.stringify(microSBOMOf(UNREACHED)), identity, REGISTRY)
    const numbering = await overlays.store.numbering()
    const node = (position: number) => numbering.nodeAt(position) ?? -1
    overlays.state('writtenAt', [9, 8, 7, 5].map(node), { file: 'a.lock' })
    const found = microSBOMQueryEngine(documentText(microSBOMOf(UNREACHED)), overlays, {
      unresolvedOverlays: ['writtenAt'],
    })
    return (await found.run(found.compile(query))).problems
  }

  it.each([
    ['every member', Q.subjects('member')],
    ['one member', Q.subjects('member', 'key', '.')],
    ['every workspace', Q.subjects('workspace')],
  ])('names what each walk of a member dependency passes, below %s', async (_, above) => {
    expect(await unresolvedOf(above.under('memberDependency'))).toEqual([{ kind: 'unresolved', nodes: [4, 5] }])
  })

  it('names only what the group walk passes for uses', async () => {
    expect(await unresolvedOf(Q.subjects('group').under('use'))).toEqual([{ kind: 'unresolved', nodes: [4] }])
  })
})
