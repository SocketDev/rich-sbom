import { describe, expect, it } from 'vitest'

import { LockfileWorkspace, lockfileGraph } from '../../src/lockfile/lockfile.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { newStore, pkg } from '../helpers/test-utils.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { nodeListOf } from '../helpers/test-record-list.js'
import { MicroSBOMRecordError } from '../../src/store/store.js'
import { GraphBuilder } from '../../src/graph/graph-builder.js'
import { GraphRecordError } from '../../src/graph/graph-errors.js'
import { GraphSpecError, compileGraphSpec } from '../../src/graph/graph-spec.js'
import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import { ATLAS_KIND_NAMES, atlasNodeInputOf } from '../helpers/test-atlas.generated.js'

import type { AtlasNodeInput } from '../helpers/test-atlas.generated.js'

describe('LockfileWorkspace', () => {
  it('writes a package one group resolves and another does not as one replacement', async () => {
    const store = newStore()
    const p = store.add(pkg('pkg:npm/p@1'))
    const k = store.add(pkg('pkg:npm/k@1'))
    const workspace = new LockfileWorkspace(store)
    await workspace.addMember(
      { key: 'app', groups: [{ name: 'main', direct: [0] }, { name: 'test', direct: [2] }] },
      lockfileGraph(
        [{ package: p }, { package: k }, { package: p }, { package: k, unresolved: true }],
        [[1], [], [3], []],
      ),
    )
    const written = await workspace.commit('app')
    const batch = store.batch()
    batch.add({ kind: 'producer', tool: 'npm', workspaces: [written.workspace] })
    await batch.commit()
    const doc = await store.document()
    const nodes = nodeListOf(MICRO_SBOM_SPEC, doc)
    expect(nodes.filter(({ type }) => type === 'dependency')).toEqual([
      { type: 'dependency', package: 0 },
      { type: 'dependency', package: 1, dependsOn: [2] },
      { type: 'dependency', package: 0, unresolved: true },
    ])
    expect(nodes.filter(({ type }) => type === 'replacement')).toEqual([
      { type: 'replacement', from: 2, to: 4 },
    ])
    expect(await validateMicroSBOM(JSON.stringify(doc), MICRO_SBOM_OVERLAYS)).toEqual([])
  })

  it('refuses a module dependency on a member the workspace does not have', async () => {
    const store = newStore()
    const workspace = new LockfileWorkspace(store)
    await workspace.addMember({ key: 'app', groups: [{ name: 'main', direct: [0] }] }, lockfileGraph([{ member: 'lib' }], [[]]))
    await expect(workspace.commit('app')).rejects.toThrow(
      new MicroSBOMRecordError('W3b', 'W3b: the workspace has no member lib'),
    )
    await expect(workspace.commit('app')).rejects.toMatchObject({ rule: 'W3b' })
    expect(store.size).toBe(0)
  })

  it('refuses a node that is no package', async () => {
    const store = newStore()
    const member = store.add({ kind: 'member', key: 'other' })
    const workspace = new LockfileWorkspace(store)
    await workspace.addMember({ key: 'app', groups: [{ name: 'main', direct: [0] }] }, lockfileGraph([{ package: member }], [[]]))
    await expect(workspace.commit('app')).rejects.toThrow(`Node ${member} is no package`)
    expect(store.size).toBe(1)
  })

  it('refuses a package that is no stored node', async () => {
    const workspace = new LockfileWorkspace(newStore())
    expect(() => lockfileGraph([{ package: -1 }], [[]])).toThrow('Package -1 is no stored node')
    for (const pkg of [1.5, Number.NaN, 2 ** 32]) {
      await expect(workspace.addMember({ key: 'app', package: pkg, groups: [] }, lockfileGraph([], []))).rejects.toThrow(
        `Package ${pkg} is no stored node`,
      )
    }
  })

  it('refuses a key, group name or root that is not I-JSON', async () => {
    const workspace = new LockfileWorkspace(newStore())
    const surrogate = new TypeError('A string that has a lone surrogate is not I-JSON')
    await expect(workspace.addMember({ key: '\uD800', groups: [] }, lockfileGraph([], []))).rejects.toThrow(surrogate)
    expect(() => lockfileGraph([{ member: '\uD800' }], [[]])).toThrow(surrogate)
    await expect(
      workspace.addMember({ key: 'm', groups: [{ name: '\uFDD0', direct: [] }] }, lockfileGraph([], [])),
    ).rejects.toThrow(new TypeError('A string that has noncharacter U+FDD0 is not I-JSON'))
    await expect(workspace.commit('\uD800')).rejects.toThrow(surrogate)
  })

  it('refuses a member keyed twice, and a root it does not have', async () => {
    const store = newStore()
    const workspace = new LockfileWorkspace(store)
    await workspace.addMember({ key: 'app', groups: [] }, lockfileGraph([], []))
    await expect(workspace.addMember({ key: 'app', groups: [] }, lockfileGraph([], []))).rejects.toThrow(
      new MicroSBOMRecordError('W3c', 'W3c: the workspace has a member app already'),
    )
    await expect(workspace.commit('lib')).rejects.toThrow('The workspace has no member lib')
  })

  it('runs calls in call order', async () => {
    const store = newStore()
    const p = store.add(pkg('pkg:npm/p@1'))
    const workspace = new LockfileWorkspace(store)
    const [, , written] = await Promise.all([
      workspace.addMember({ key: 'app', groups: [{ name: 'main', direct: [0] }] }, lockfileGraph([{ member: 'lib' }], [[]])),
      workspace.addMember({ key: 'lib', package: p, groups: [] }, lockfileGraph([], [])),
      workspace.commit('app'),
    ])
    expect(written.members).toHaveLength(2)
  })

  it('refuses a spec with no lockfileForm', () => {
    const atlas = new GraphBuilder(
      {
        spec: compileGraphSpec(atlasJson),
        kinds: ATLAS_KIND_NAMES,
        inputOf: atlasNodeInputOf,
        refuse: (rule, message) => new GraphRecordError(rule, message),
      },
      (node: AtlasNodeInput<string>) => node,
    )
    expect(() => new LockfileWorkspace(atlas)).toThrow(GraphSpecError)
  })

  it('gives the nodes of the members, groups and dependencies it was asked about', async () => {
    const store = newStore()
    const p = store.add(pkg('pkg:npm/p@1'))
    const workspace = new LockfileWorkspace(store)
    const { declarations, uses } = await workspace.addMember(
      { key: 'app', package: p, groups: [{ name: 'main', direct: [0], unresolved: true }] },
      lockfileGraph([{ package: p }, { package: p, unresolved: true }], [[], []]),
      [1],
      [0, 1],
    )
    const written = await workspace.commit('app')
    const [direct = -1, unreached = -1] = [uses[0]?.[0], declarations[0]?.[0]].map(id => written.dependency(id ?? -1))
    expect(uses[0]?.[1]).toBe(-1)
    expect(store.readStored(written.workspace)).toMatchObject({ root: written.members[0], members: written.members, unreached: [unreached] })
    expect(store.readStored(written.members[0] ?? -1)).toMatchObject({ key: 'app', package: p, dependencyGroups: written.groups[0] })
    expect(store.readStored(written.groups[0]?.[0] ?? -1)).toMatchObject({ name: 'main', unresolved: true, direct: [direct] })
    expect(store.readStored(unreached)).toMatchObject({ package: p, unresolved: true })
    expect(() => written.dependency(99)).toThrow('No dependency stands for id 99')
  })
})
