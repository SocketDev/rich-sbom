import { describe, expect, it } from 'vitest'

import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS, MICRO_SBOM_OVERLAY_DECLARATIONS, defineGraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import {
  EXPORT_EXAMPLES,
  dependenciesIn,
  randomDocuments,
  referenceProjection,
  workspaceSubjects,
} from '../helpers/test-export-reference.js'
import { SPDX_NAMESPACE, SPDX_FULL } from '../helpers/test-spdx.js'
import { spdx23Errors } from '../helpers/test-spdx-schema.js'
import { dep, identity, microSBOMOf, newStore, pkg, reactor, unresolvedDep } from '../helpers/test-utils.js'
import { isJsonObject } from '../../src/util/canonical-json.js'
import { exportSPDX, projectSPDX } from '../../src/spdx/spdx-export.js'
import { SPDX_OVERLAY_DECLARATIONS } from '../../src/spdx/spdx-overlays.js'
import { addSPDX, spdxPackageId } from '../../src/spdx/spdx-read.js'
import { writeSPDX } from '../../src/spdx/spdx-write.js'

import type { GraphOverlayValues } from '../../src/overlay/overlay-registry.js'
import type { ReadBack, ReferenceComponent, ReferenceProjection } from '../helpers/test-export-reference.js'
import type { JsonValue } from '../../src/util/canonical-json.js'
import type { SPDXJsonObject, SPDXRule } from '../../src/spdx/spdx-document.js'
import type { SPDXElementsOf } from '../../src/spdx/spdx-export.js'

type Values = GraphOverlayValues<typeof REGISTRY>

const REGISTRY = defineGraphOverlayRegistry({ ...MICRO_SBOM_OVERLAY_DECLARATIONS, ...SPDX_OVERLAY_DECLARATIONS })

// SPDXIDs by the order the host is asked, so the test needs no id syntax.
function elements(): SPDXElementsOf {
  const ids = new Map<string, string>()
  const spdxId = (name: string) => {
    let id = ids.get(name)
    if (id === undefined) {
      id = `SPDXRef-${ids.size + 1}`
      ids.set(name, id)
    }
    return id
  }
  return {
    document: ({ workspace }) => ({
      name: `workspace-${workspace}`,
      documentNamespace: `https://example.com/spdxdocs/workspace-${workspace}`,
      creationInfo: { created: '2000-01-01T00:00:00Z', creators: ['Organization: Example'] },
    }),
    package: ({ id }) => ({ SPDXID: spdxId(id), name: id }),
    member: ({ key }) => ({ SPDXID: spdxId(key), name: key }),
  }
}

function objects(value: JsonValue | undefined): SPDXJsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : []
}

function namesOf(doc: SPDXJsonObject): Map<string, string> {
  return new Map(objects(doc['packages']).map(found => [String(found['SPDXID']), String(found['name'])]))
}

function statedBy(doc: SPDXJsonObject): ReferenceProjection {
  const names = namesOf(doc)
  const name = (id: unknown) => names.get(String(id)) ?? String(id)
  const components = new Map<string, ReferenceComponent>()
  for (const found of names.values()) {
    components.set(found, { dependsOn: undefined, completeness: 'complete' })
  }
  let root = ''
  for (const { spdxElementId, relationshipType, relatedSpdxElement } of objects(doc['relationships'])) {
    if (relationshipType === 'DESCRIBES') {
      root = name(relatedSpdxElement)
      continue
    }
    const of = components.get(name(spdxElementId))
    if (!of || relationshipType !== 'DEPENDS_ON') {
      throw new Error(`Unexpected relationship ${String(relationshipType)}`)
    }
    if (relatedSpdxElement === 'NOASSERTION') {
      of.completeness = 'unknown'
    } else {
      of.dependsOn ??= new Set()
      if (relatedSpdxElement !== 'NONE') {
        of.dependsOn.add(name(relatedSpdxElement))
      }
    }
  }
  return { root, components }
}

async function readBack(doc: SPDXJsonObject): Promise<Map<string, ReadBack>> {
  const overlays = new MicroSBOMOverlays(new MicroSBOMStore(identity), REGISTRY)
  await addSPDX(overlays, doc)
  const names = namesOf(doc)
  const prefix = spdxPackageId(String(doc['documentNamespace']), '')
  return dependenciesIn(await overlays.store.document(), id => {
    const name = id.startsWith(prefix) ? names.get(id.slice(prefix.length)) : undefined
    if (name === undefined) {
      throw new Error(`${id} is no package of the document`)
    }
    return name
  })
}

async function checked(doc: unknown): Promise<SPDXJsonObject[]> {
  const overlays = await MicroSBOMOverlays.load(JSON.stringify(microSBOMOf(JSON.parse(JSON.stringify(doc)))), identity, REGISTRY)
  const numbering = await overlays.store.documentNumbering()
  const subjects = workspaceSubjects(doc)
  const docs: SPDXJsonObject[] = []
  for (const producer of new Set(subjects.map(([at]) => at))) {
    docs.push(...(await exportSPDX(overlays, numbering.node(producer), elements())))
  }
  const references = subjects.map(([, workspace]) => referenceProjection(doc, workspace))
  expect(docs.flatMap(spdx23Errors)).toEqual([])
  // SPDX 2.3 states no more than NOASSERTION: more may exist.
  const inSPDX = references.map(({ root, components }) => ({
    root,
    components: new Map(
      Array.from(components, ([ref, { dependsOn, completeness }]): [string, ReferenceComponent] => [
        ref,
        { dependsOn, completeness: completeness === 'incomplete' ? 'unknown' : completeness },
      ]),
    ),
  }))
  expect(docs.map(statedBy)).toEqual(inSPDX)
  for (const [at, exported] of docs.entries()) {
    const { components } = inSPDX[at] ?? { components: new Map<string, ReferenceComponent>() }
    expect(await readBack(exported)).toEqual(
      new Map(
        Array.from(components, ([ref, { dependsOn, completeness }]) => [
          ref,
          { dependsOn: [...(dependsOn ?? [])].sort(), completeness },
        ]),
      ),
    )
  }
  return docs
}

describe('exportSPDX', () => {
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

  it('states unknown dependencies with NOASSERTION beside the known, and none with NONE', async () => {
    const store = newStore()
    const a = store.add(pkg('a@1'))
    const b = store.add(pkg('b@1'))
    const c = store.add(pkg('c@1'))
    const main = store.add({
      kind: 'dependencyGroup',
      name: 'main',
      direct: [store.add(dep(a, store.add(dep(c)))), store.add(unresolvedDep(b))],
    })
    const test = store.add({ kind: 'dependencyGroup', name: 'test', direct: [store.add(unresolvedDep(a))] })
    const app = store.add({ kind: 'member', key: 'app', dependencyGroups: [main, test] })
    const workspace = store.add({ kind: 'workspace', root: app, members: [app] })
    store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const [exported] = await checked(await store.document())
    const names = namesOf(exported ?? {})
    expect(
      objects(exported?.['relationships']).map(({ spdxElementId, relationshipType, relatedSpdxElement }) =>
        [spdxElementId, relationshipType, relatedSpdxElement].map(id => names.get(String(id)) ?? id).join(' '),
      ),
    ).toEqual([
      'SPDXRef-DOCUMENT DESCRIBES app',
      'app DEPENDS_ON a@1',
      'app DEPENDS_ON b@1',
      'a@1 DEPENDS_ON c@1',
      'a@1 DEPENDS_ON NOASSERTION',
      'b@1 DEPENDS_ON NOASSERTION',
      'c@1 DEPENDS_ON NONE',
    ])
  })

  it('writes the fixed members, the host’s, the defaults, and the generating tool as a creator', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    overlays.state('producer', [producer], { name: 'example-tool', version: '1.0.0' })
    const host = elements()
    const [exported] = await exportSPDX(overlays, producer, {
      ...host,
      package: subject => ({ ...host.package(subject), versionInfo: '1', downloadLocation: 'NONE' }),
    })
    expect(spdx23Errors(exported)).toEqual([])
    const { packages, relationships, ...rest } = exported ?? {}
    expect(rest).toEqual({
      spdxVersion: 'SPDX-2.3',
      dataLicense: 'CC0-1.0',
      SPDXID: 'SPDXRef-DOCUMENT',
      name: expect.any(String),
      documentNamespace: expect.any(String),
      creationInfo: {
        created: '2000-01-01T00:00:00Z',
        creators: ['Organization: Example', 'Tool: example-tool-1.0.0'],
      },
    })
    const byName = new Map(objects(packages).map(found => [found['name'], found]))
    expect(byName.get('org.example:parent')).toEqual({
      SPDXID: expect.any(String),
      name: 'org.example:parent',
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
    })
    expect(byName.get('pkg:maven/org.example/a@1.0')).toMatchObject({ versionInfo: '1', downloadLocation: 'NONE' })
  })

  it('writes no member SPDX does not define for a package, nor one about files', async () => {
    const { store, producer } = reactor(newStore())
    const host = elements()
    const [exported] = await exportSPDX(new MicroSBOMOverlays(store, REGISTRY), producer, {
      ...host,
      package: subject => {
        const fields = { ...host.package(subject), purl: 'pkg:maven/x', filesAnalyzed: true, hasFiles: ['SPDXRef-f'] }
        return fields
      },
    })
    expect(spdx23Errors(exported)).toEqual([])
    for (const found of objects(exported?.['packages'])) {
      expect(Object.keys(found).sort()).toEqual(['SPDXID', 'downloadLocation', 'filesAnalyzed', 'name'])
      expect(found['filesAnalyzed']).toBe(false)
    }
  })

  it('names the generating tool once', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    overlays.state('producer', [producer], { name: 'example-tool', version: '1.0.0' })
    const host = elements()
    const [exported] = await exportSPDX(overlays, producer, {
      ...host,
      document: subject => ({
        ...host.document(subject),
        creationInfo: { created: '2000-01-01T00:00:00Z', creators: ['Tool: example-tool-1.0.0'] },
      }),
    })
    expect(exported?.['creationInfo']).toEqual({ created: '2000-01-01T00:00:00Z', creators: ['Tool: example-tool-1.0.0'] })
  })

  it('writes a document read from SPDX back as read', async () => {
    const overlays = new MicroSBOMOverlays(new MicroSBOMStore(identity), REGISTRY)
    const producer = await addSPDX(overlays, SPDX_FULL)
    expect(await exportSPDX(overlays, producer, elements())).toEqual([await writeSPDX(overlays, producer)])
  })

  it('refuses an SPDXID SPDX does not allow, or two packages with one', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    const cases: [string, SPDXRule][] = [
      ['SPDXRef-a b', 'malformed'],
      ['pkg', 'malformed'],
      ['SPDXRef-DOCUMENT', 'duplicateSpdxId'],
      ['SPDXRef-same', 'duplicateSpdxId'],
    ]
    for (const [spdxId, rule] of cases) {
      await expect(
        exportSPDX(overlays, producer, { ...elements(), package: ({ id }) => ({ SPDXID: spdxId, name: id }) }),
      ).rejects.toMatchObject({ rule })
    }
  })

  it('refuses a namespace with no scheme or with a "#"', async () => {
    const { store, producer } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, REGISTRY)
    const host = elements()
    for (const documentNamespace of ['', 'example.org/x', `${SPDX_NAMESPACE}#x`]) {
      await expect(
        exportSPDX(overlays, producer, {
          ...host,
          document: subject => ({ ...host.document(subject), documentNamespace }),
        }),
      ).rejects.toMatchObject({ rule: 'malformed' })
    }
  })

  it('projects with a registry of the format’s overlays alone', async () => {
    const { store, producer, workspace } = reactor(newStore())
    const exported = await projectSPDX(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS), producer, workspace, elements())
    expect(spdx23Errors(exported)).toEqual([])
  })
})
