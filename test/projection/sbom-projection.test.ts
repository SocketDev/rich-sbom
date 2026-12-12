import { describe, expect, it } from 'vitest'

import { build as composition } from '../../examples/composition/build.js'
import { build as replacement } from '../../examples/replacement/build.js'
import { build as workspaceModules } from '../../examples/workspace-modules/build.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { GraphBudgetError } from '../../src/graph/graph-errors.js'
import { referenceProjection, workspaceSubjects } from '../helpers/test-export-reference.js'
import { dep, identity, moduleDep, newStore, pkg, reactor } from '../helpers/test-utils.js'
import { projectSBOM, projectSBOMs } from '../../src/projection/sbom-projection.js'

import type { MicroSBOMListFlags } from '../../src/format/document.js'
import type { MicroSBOMOverlayValues } from '../../src/overlay/overlay-registry.js'
import type { ReferenceProjection } from '../helpers/test-export-reference.js'
import type { SBOMProjection } from '../../src/projection/sbom-projection.js'

function named(
  overlays: MicroSBOMOverlays<string, MicroSBOMOverlayValues>,
  { records }: SBOMProjection,
): ReferenceProjection {
  const name = (node: number) => {
    const stored = overlays.store.readStored(node)
    return stored.kind === 'package' ? stored.id : stored.kind === 'member' ? stored.key : ''
  }
  return {
    root: name(records[0]?.node ?? -1),
    components: new Map(
      records.map(({ node, dependsOn, completeness }) => [
        name(node),
        { dependsOn: dependsOn && new Set(Array.from(dependsOn, name)), completeness },
      ]),
    ),
  }
}

describe('projectSBOMs', () => {
  it('projects each workspace as the reference does', async () => {
    for (const build of [composition, replacement, workspaceModules]) {
      const doc = await (await build()).document()
      const overlays = await MicroSBOMOverlays.load(JSON.stringify(doc), identity, MICRO_SBOM_OVERLAYS)
      const numbering = await overlays.store.documentNumbering()
      const subjects = workspaceSubjects(doc)
      const projections: SBOMProjection[] = []
      for (const producer of new Set(subjects.map(([at]) => at))) {
        projections.push(...(await projectSBOMs(overlays, numbering.node(producer))))
      }
      expect(projections.map(projection => named(overlays, projection))).toEqual(
        subjects.map(([, workspace]) => referenceProjection(doc, workspace)),
      )
    }
  })

  it('lists the root first, and the files that define members and write dependencies', async () => {
    const { store, producer, workspace, a, usesGuava, guava, aPackage, parent } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS)
    overlays.state('definedAt', [producer, workspace, a], { file: 'a/pom.xml' })
    overlays.state('writtenAt', [producer, workspace, a, usesGuava], { file: 'a.lock' })
    const { records } = await projectSBOM(overlays, producer, workspace)
    expect(records[0]?.node).toBe(parent)
    const files = new Map(records.map(({ node, files }) => [node, [...files]]))
    expect(files.get(aPackage)).toEqual(['a/pom.xml'])
    expect(files.get(guava)).toEqual(['a.lock'])
  })

  // p is read through two groups as listing `fromGroup` and `fromOther`, with `flags` on the first.
  async function completenessOfP(
    flags: MicroSBOMListFlags,
    fromGroup: readonly string[],
    fromOther: readonly string[],
  ) {
    const store = newStore()
    const deps = (ids: readonly string[]) => ids.map(id => store.add(dep(store.add(pkg(id)))))
    const p = store.add(pkg('p'))
    const first = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add({ kind: 'dependency', package: p, dependsOn: deps(fromGroup), ...flags })] })
    const second = store.add({ kind: 'dependencyGroup', name: 'test', direct: [store.add(dep(p, ...deps(fromOther)))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [first, second] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const { records } = await projectSBOM(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer, workspace)
    const found = records.find(({ node }) => node === p)
    return { completeness: found?.completeness, listed: found?.dependsOn?.size }
  }

  it('gives a record more that exist only where an incomplete reading lists all the others list', async () => {
    const incomplete = { unresolved: true, incomplete: true } as const
    expect(await completenessOfP({}, ['a'], ['b'])).toEqual({ completeness: 'complete', listed: 2 })
    expect(await completenessOfP(incomplete, ['a', 'b'], ['a'])).toEqual({ completeness: 'incomplete', listed: 2 })
    expect(await completenessOfP(incomplete, ['a'], ['a', 'b'])).toEqual({ completeness: 'unknown', listed: 2 })
    expect(await completenessOfP({ unresolved: true }, ['a', 'b'], ['a'])).toEqual({ completeness: 'unknown', listed: 2 })
    expect(await completenessOfP({ unresolved: true }, [], [])).toEqual({ completeness: 'unknown', listed: 0 })
  })

  it('gives a member the completeness of its groups', async () => {
    const store = newStore()
    const a = store.add(dep(store.add(pkg('a'))))
    const member = (key: string, flags: MicroSBOMListFlags) =>
      store.add({
        kind: 'member',
        key,
        dependencyGroups: [store.add({ kind: 'dependencyGroup', name: key, direct: [a], ...flags })],
      })
    const members = [member('complete', {}), member('unknown', { unresolved: true }), member('incomplete', { unresolved: true, incomplete: true })]
    const workspace = store.add({ kind: 'workspace', root: members[0] ?? -1, members })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const { records } = await projectSBOM(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer, workspace)
    expect(members.map(node => records.find(record => record.node === node)?.completeness)).toEqual([
      'complete',
      'unknown',
      'incomplete',
    ])
  })

  it('refuses a module dependency on a member outside the workspace (W3b)', async () => {
    const store = newStore()
    const other = store.add({ kind: 'member', key: 'other' })
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add(moduleDep(other))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    await expect(projectSBOMs(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer)).rejects.toMatchObject({
      rule: 'W3b',
    })
  })

  it('charges reading a shared group for each member that lists it', async () => {
    const store = newStore()
    const direct = Array.from({ length: 100 }, (_, at) => store.add(dep(store.add(pkg(`p${at}@1`)))))
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct })
    const members = Array.from({ length: 100 }, (_, at) =>
      store.add({ kind: 'member', key: `m${at}`, dependencyGroups: [main] }),
    )
    const [root] = members
    if (root === undefined) {
      throw new Error('No member')
    }
    const workspace = store.add({ kind: 'workspace', root, members })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    await expect(
      projectSBOMs(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer, { treeBudget: 5000 }),
    ).rejects.toBeInstanceOf(GraphBudgetError)
  })
})
