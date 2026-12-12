import { describe, expect, it } from 'vitest'

import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { isJsonObject } from '../../src/util/canonical-json.js'
import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import { GraphBudgetError } from '../../src/graph/graph-errors.js'
import { GraphTreeMeter } from '../../src/overlay/subject-index.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { CYCLONEDX_FULL } from '../helpers/test-cyclonedx.js'
import { cycloneDX16Errors } from '../helpers/test-cyclonedx-schema.js'
import {
  EXPORT_EXAMPLES,
  dependenciesIn,
  randomDocuments,
  referenceProjection,
  workspaceSubjects,
} from '../helpers/test-export-reference.js'
import {
  dep,
  identity,
  memberLayers,
  microSBOMOf,
  moduleDep,
  newStore,
  pkg,
  reactor,
  unresolvedDep,
} from '../helpers/test-utils.js'
import { CycloneDXError, parseCycloneDX } from '../../src/cyclonedx/cyclonedx-bom.js'
import { exportCycloneDX, projectCycloneDX } from '../../src/cyclonedx/cyclonedx-export.js'
import { CYCLONEDX_OVERLAYS } from '../../src/cyclonedx/cyclonedx-overlays.js'
import { addCycloneDX } from '../../src/cyclonedx/cyclonedx-read.js'
import { writeCycloneDX } from '../../src/cyclonedx/cyclonedx-write.js'

import type { MicroSBOMOverlayValues } from '../../src/overlay/overlay-registry.js'
import type { MicroSBOMLoadOptions } from '../../src/overlay/overlay.js'
import type { ReadBack, ReferenceComponent, ReferenceProjection } from '../helpers/test-export-reference.js'
import type { JsonValue } from '../../src/util/canonical-json.js'
import type { CycloneDXJsonObject } from '../../src/cyclonedx/cyclonedx-bom.js'
import type { CycloneDXComponentsOf } from '../../src/cyclonedx/cyclonedx-export.js'
import type { CycloneDXOverlayValues } from '../../src/cyclonedx/cyclonedx-overlays.js'

type Values = MicroSBOMOverlayValues & CycloneDXOverlayValues

const REGISTRY = defineGraphOverlayRegistry<Values>({
  ...MICRO_SBOM_OVERLAYS,
  ...CYCLONEDX_OVERLAYS,
})

const FIELDS: CycloneDXComponentsOf = {
  package: ({ id }) => ({ type: 'library', name: id }),
  member: ({ key }) => ({ type: 'application', name: key }),
}


async function loaded(doc: unknown, options: MicroSBOMLoadOptions = {}) {
  return MicroSBOMOverlays.load(microSBOMOf(JSON.parse(JSON.stringify(doc))), identity, REGISTRY, options)
}

const COMPLETENESS: ReadonlyMap<JsonValue | undefined, ReferenceComponent['completeness']> = new Map([
  ['complete', 'complete'],
  ['unknown', 'unknown'],
  ['incomplete', 'incomplete'],
])

function statedBy(bom: CycloneDXJsonObject): ReferenceProjection {
  const { root, components, dependencies, rest } = parseCycloneDX(bom)
  const stated = new Map<string, ReferenceComponent['completeness']>()
  const compositions = rest['compositions']
  for (const composition of Array.isArray(compositions) ? compositions : []) {
    const { aggregate, dependencies: refs } = isJsonObject(composition) ? composition : {}
    const completeness = COMPLETENESS.get(aggregate)
    if (completeness === undefined || !Array.isArray(refs)) {
      throw new Error(`Unexpected composition ${JSON.stringify(composition)}`)
    }
    for (const ref of refs) {
      stated.set(String(ref), completeness)
    }
  }
  return {
    root,
    components: new Map(
      components.map(({ bomRef }) => {
        const entry = dependencies.get(bomRef)
        const completeness = stated.get(bomRef)
        if (completeness === undefined) {
          throw new Error(`No composition states the dependencies of ${bomRef}`)
        }
        return [bomRef, { dependsOn: entry && new Set(entry.dependsOn), completeness }]
      }),
    ),
  }
}

async function readBack(bom: CycloneDXJsonObject): Promise<Map<string, ReadBack>> {
  const overlays = new MicroSBOMOverlays(new MicroSBOMStore(identity), REGISTRY)
  await addCycloneDX(overlays, bom)
  return dependenciesIn(await overlays.store.document(), ref => ref)
}

async function checked(doc: unknown): Promise<CycloneDXJsonObject[]> {
  const overlays = await loaded(doc)
  const numbering = await overlays.store.documentNumbering()
  const boms: CycloneDXJsonObject[] = []
  const producers = [...new Set(workspaceSubjects(doc).map(([producer]) => producer))]
  for (const producer of producers) {
    boms.push(...(await exportCycloneDX(overlays, numbering.node(producer), FIELDS)))
  }
  const references = workspaceSubjects(doc).map(([, workspace]) => referenceProjection(doc, workspace))
  expect(boms.flatMap(cycloneDX16Errors)).toEqual([])
  expect(boms.map(statedBy)).toEqual(references)
  expect(await Promise.all(boms.map(readBack))).toEqual(
    references.map(
      ({ components }) =>
        new Map(
          Array.from(components, ([ref, { dependsOn, completeness }]) => [
            ref,
            { dependsOn: [...(dependsOn ?? [])].sort(), completeness },
          ]),
        ),
    ),
  )
  return boms
}

describe('exportCycloneDX', () => {
  for (const [name, build] of Object.entries(EXPORT_EXAMPLES)) {
    it(`projects the ${name} example as the reference does`, async () => {
      await checked(await (await build()).document())
    })
  }

  it('projects random workspaces with cycles and replacements as the reference does', async () => {
    for (const doc of await randomDocuments(20)) {
      await checked(doc)
    }
  })

  it('writes one component per package, the union of its dependencies, the root as metadata.component', async () => {
    const [bom] = await checked(await (await EXPORT_EXAMPLES.replacement()).document())
    expect(bom).toEqual({
      $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      metadata: { component: { type: 'application', 'bom-ref': 'app', name: 'app' } },
      components: [
        { type: 'library', 'bom-ref': 'alpha@1.0.0', name: 'alpha@1.0.0' },
        { type: 'library', 'bom-ref': 'beta@2.0.0', name: 'beta@2.0.0' },
        { type: 'application', 'bom-ref': 'cli', name: 'cli' },
        { type: 'library', 'bom-ref': 'gamma@1.0.0', name: 'gamma@1.0.0' },
        { type: 'library', 'bom-ref': 'gamma@2.0.0', name: 'gamma@2.0.0' },
        { type: 'application', 'bom-ref': 'lib', name: 'lib' },
      ],
      dependencies: [
        { ref: 'alpha@1.0.0', dependsOn: ['beta@2.0.0'] },
        { ref: 'app', dependsOn: ['alpha@1.0.0'] },
        { ref: 'beta@2.0.0', dependsOn: ['gamma@1.0.0', 'gamma@2.0.0'] },
        { ref: 'cli', dependsOn: ['alpha@1.0.0'] },
        { ref: 'gamma@1.0.0' },
        { ref: 'gamma@2.0.0' },
        { ref: 'lib', dependsOn: ['alpha@1.0.0'] },
      ],
      compositions: [
        {
          aggregate: 'complete',
          dependencies: ['alpha@1.0.0', 'app', 'beta@2.0.0', 'cli', 'gamma@1.0.0', 'gamma@2.0.0', 'lib'],
        },
      ],
    })
  })

  it('writes no entry for an unresolved package, and states unknown where a reading is unresolved', async () => {
    const store = newStore()
    const a = store.add(pkg('a@1'))
    const b = store.add(pkg('b@1'))
    const c = store.add(pkg('c@1'))
    const usesC = store.add(dep(c))
    const resolvedB = store.add(dep(b, usesC))
    const unresolvedB = store.add(unresolvedDep(b))
    const usesA = store.add(dep(a, store.add(unresolvedDep(c))))
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [usesA, resolvedB] })
    const test = store.add({ kind: 'dependencyGroup', name: 'test', direct: [unresolvedB] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const tool = store.add({ kind: 'member', key: 'tool', dependencyGroups: [test] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app, tool] })
    store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const [bom] = await checked(await store.document())
    expect(bom?.['dependencies']).toEqual([
      { ref: 'a@1', dependsOn: ['c@1'] },
      { ref: 'app', dependsOn: ['a@1', 'b@1'] },
      { ref: 'b@1', dependsOn: ['c@1'] },
      { ref: 'c@1' },
      { ref: 'tool', dependsOn: ['b@1'] },
    ])
    expect(bom?.['compositions']).toEqual([
      { aggregate: 'complete', dependencies: ['a@1', 'app', 'tool'] },
      { aggregate: 'unknown', dependencies: ['b@1', 'c@1'] },
    ])
  })

  it('writes no entry for a package no reading resolves', async () => {
    const store = newStore()
    const a = store.add(pkg('a@1'))
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add(unresolvedDep(a))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
    store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const [bom] = await checked(await store.document())
    expect(bom?.['dependencies']).toEqual([{ ref: 'app', dependsOn: ['a@1'] }])
    expect(bom?.['compositions']).toEqual([
      { aggregate: 'complete', dependencies: ['app'] },
      { aggregate: 'unknown', dependencies: ['a@1'] },
    ])
  })

  it('names a member that is a package by its package, and a module dependency by its member', async () => {
    const { store } = reactor(newStore())
    const [bom] = await checked(await store.document())
    expect(bom?.['metadata']).toEqual({
      component: { type: 'application', 'bom-ref': 'org.example:parent', name: 'org.example:parent' },
    })
    expect(bom?.['dependencies']).toContainEqual({
      ref: 'org.example:b',
      dependsOn: ['pkg:maven/com.google.guava/guava@33.0.0-jre?ext=jar', 'pkg:maven/org.example/a@1.0'],
    })
    expect(bom?.['dependencies']).toContainEqual({ ref: 'org.example:parent' })
  })

  it('projects a store the host built as it projects its document', async () => {
    const { store, producer } = reactor(newStore())
    const held = await exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, FIELDS)
    expect(held).toEqual(await checked(await store.document()))
  })

  it('writes one BOM per workspace', async () => {
    const store = newStore()
    const workspaces = ['one', 'two'].map(key => {
      const member = store.add({ kind: 'member', key })
      return store.add({ kind: 'workspace', root: member, members: [member] })
    })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces })
    const boms = await exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, FIELDS)
    expect(boms.map(bom => parseCycloneDX(bom).root)).toEqual(['one', 'two'])
    expect(boms.map(bom => parseCycloneDX(bom).components[0]?.bomRef)).toEqual(['one', 'two'])
    await checked(await store.document())
  })

  it('walks a group two workspaces share once, and tells the host each one', async () => {
    const store = newStore()
    const ids = Array.from({ length: 50 }, (_, at) => store.add(dep(store.add(pkg(`p${at}@1`)))))
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: ids })
    const workspaces = ['one', 'two'].map(key => {
      const member = store.add({ kind: 'member', key, dependencyGroups: [main] })
      return store.add({ kind: 'workspace', root: member, members: [member] })
    })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces })
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    const separately = new GraphTreeMeter()
    for (const workspace of workspaces) {
      await projectCycloneDX(overlays, producer, workspace, { ...FIELDS, meter: separately })
    }
    const together = new GraphTreeMeter()
    const told: number[] = []
    await exportCycloneDX(overlays, producer, {
      package: FIELDS.package,
      member: ({ key, workspace }) => {
        told.push(workspace)
        return { type: 'application', name: key }
      },
      meter: together,
    })
    expect(together.used).toBeLessThan(separately.used)
    expect(told).toEqual(workspaces)
  })

  it('ignores a lockfile location the host states of no dependency of the member', async () => {
    const { store, producer, workspace, parent, usesGuava } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    overlays.state('writtenAt', [producer, workspace, parent, usesGuava], { file: 'parent.lock' })
    const [bom] = await exportCycloneDX(overlays, producer, FIELDS)
    expect(JSON.stringify(bom)).not.toContain('parent.lock')
  })

  it('writes the generating program as a tool and defining and lockfile files as occurrences', async () => {
    const nodes = reactor(newStore())
    const { store, producer, workspace, parent, a, b, usesGuava, usesFailureaccess } = nodes
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    overlays.state('producer', [producer], { name: 'example-tool', version: '1.0.0' })
    overlays.state('environment', [producer, workspace], { java: '21' })
    overlays.state('definedAt', [producer, workspace, parent], { file: 'pom.xml' })
    overlays.state('definedAt', [producer, workspace, a], { file: 'a/pom.xml', start: 1, end: 9 })
    overlays.state('declarations', [producer, workspace, a, usesGuava], { file: 'a/pom.xml' })
    overlays.state('writtenAt', [producer, workspace, a, usesGuava], { file: 'a.lock', start: 3 })
    overlays.state('writtenAt', [producer, workspace, b, usesGuava], { file: 'b.lock' })
    overlays.state('writtenAt', [producer, workspace, b, usesFailureaccess], { file: 'b.lock' })
    const [bom] = await exportCycloneDX(overlays, producer, FIELDS)
    expect(cycloneDX16Errors(bom)).toEqual([])
    const { components, rest } = parseCycloneDX(bom)
    expect(rest['metadata']).toEqual({
      tools: { components: [{ type: 'application', name: 'example-tool', version: '1.0.0' }] },
    })
    const evidence = new Map(components.map(({ bomRef, members }) => [bomRef, members.get('evidence')]))
    expect(Object.fromEntries(evidence)).toEqual({
      'org.example:parent': { occurrences: [{ location: 'pom.xml' }] },
      'pkg:maven/org.example/a@1.0': { occurrences: [{ location: 'a/pom.xml' }] },
      'org.example:b': undefined,
      'pkg:maven/com.google.guava/guava@33.0.0-jre?ext=jar': {
        occurrences: [{ location: 'a.lock' }, { location: 'b.lock' }],
      },
      'pkg:maven/com.google.guava/failureaccess@1.0.2?ext=jar': { occurrences: [{ location: 'b.lock' }] },
    })
  })

  it('writes the members the host gives in the schema’s order, and no others', async () => {
    const { store, producer } = reactor(newStore())
    const [bom] = await exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, {
      package: ({ id }) => ({ purl: id, version: '1', name: 'n', type: 'library', group: 'g' }),
      member: ({ key }) => ({ type: 'application', name: key }),
    })
    expect(cycloneDX16Errors(bom)).toEqual([])
    const guava = parseCycloneDX(bom).components.find(({ bomRef }) => bomRef.includes('guava'))
    expect(guava && [...guava.members.keys()]).toEqual(['type', 'group', 'name', 'version', 'purl'])
  })

  it('writes a BOM read from CycloneDX back as read', async () => {
    const overlays = new MicroSBOMOverlays(new MicroSBOMStore(identity), REGISTRY)
    const producer = await addCycloneDX(overlays, CYCLONEDX_FULL)
    expect(await exportCycloneDX(overlays, producer, FIELDS)).toEqual([await writeCycloneDX(overlays, producer)])
  })

  it('refuses an id or key that cannot be a bom-ref', async () => {
    for (const id of ['', 'urn:cdx:00000000-0000-4000-8000-000000000001/1#x']) {
      const store = newStore()
      const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add(dep(store.add(pkg(id))))] })
      const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
      const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
      const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
      await expect(exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, FIELDS)).rejects.toEqual(
        new CycloneDXError('invalidRef', `${JSON.stringify(id)} cannot be a bom-ref`),
      )
    }
  })

  it('refuses a member key that is also a package id of the workspace', async () => {
    const store = newStore()
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add(dep(store.add(pkg('lib'))))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const lib = store.add({ kind: 'member', key: 'lib' })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app, lib] })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    await expect(exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, FIELDS)).rejects.toMatchObject({
      rule: 'duplicateBomRef',
    })
  })

  it('refuses a module dependency on a member outside the workspace', async () => {
    const store = newStore()
    const other = store.add({ kind: 'member', key: 'other' })
    const main = store.add({ kind: 'dependencyGroup', name: 'main', direct: [store.add(moduleDep(other))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
    const producer = store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    await expect(exportCycloneDX(new MicroSBOMOverlays(store, REGISTRY), producer, FIELDS)).rejects.toMatchObject({
      rule: 'W3b',
    })
  })

  it('fails past the tree budget, and charges the meter loading charged', async () => {
    const overlays = await loaded(memberLayers(64))
    const { store } = overlays
    const numbering = await store.numbering()
    const [producer] = numbering.table('producer')
    const [workspace] = numbering.table('workspace')
    const [member] = numbering.table('member')
    const usesX = numbering.table('dependency').find(node => {
      const stored = store.readStored(node)
      return stored.kind === 'dependency' && stored.package !== undefined
    })
    if (producer === undefined || workspace === undefined || member === undefined || usesX === undefined) {
      throw new Error('No member dependency')
    }
    const exported = new GraphTreeMeter()
    await exportCycloneDX(overlays, producer, { ...FIELDS, meter: exported })
    expect(exported.used).toBeGreaterThan(0)
    await expect(exportCycloneDX(overlays, producer, { ...FIELDS, treeBudget: exported.used - 1 })).rejects.toEqual(
      new GraphBudgetError('treeBudget', exported.used - 1),
    )
    await exportCycloneDX(overlays, producer, { ...FIELDS, treeBudget: exported.used })

    overlays.state('declarations', [producer, workspace, member, usesX], { file: 'm.lock' })
    const doc = await overlays.document()
    const loading = new GraphTreeMeter()
    await loaded(doc, { meter: loading })
    expect(loading.used).toBeGreaterThan(0)
    const shared = new GraphTreeMeter(loading.used + exported.used - 1)
    const reloaded = await loaded(doc, { meter: shared })
    const [reloadedProducer] = (await reloaded.store.numbering()).table('producer')
    if (reloadedProducer === undefined) {
      throw new Error('No producer')
    }
    await expect(exportCycloneDX(reloaded, reloadedProducer, { ...FIELDS, meter: shared })).rejects.toBeInstanceOf(
      GraphBudgetError,
    )
  })

  it('projects with a registry of the format’s overlays alone', async () => {
    const { store, producer, workspace } = reactor(newStore())
    const bom = await projectCycloneDX(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer, workspace, FIELDS)
    expect(cycloneDX16Errors(bom)).toEqual([])
  })
})
