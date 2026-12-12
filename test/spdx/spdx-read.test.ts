import { describe, expect, it } from 'vitest'

import { microSBOMMacrograph } from '../../src/format/macrograph.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import {
  SPDX_DOCUMENTS,
  SPDX_FULL,
  SPDX_NAMESPACE,
  SPDX_ROOT_ONLY,
  SPDX_NOASSERTION_BESIDE,
  SPDX_ROOT_UNKNOWN,
  reorderedSPDX,
} from '../helpers/test-spdx.js'
import { SPDX_OVERLAYS } from '../../src/spdx/spdx-overlays.js'
import { GRAPH_MAX_VALUE_DEPTH } from '../../src/overlay/overlay-records.js'
import { nestedObjectText } from '../helpers/test-utils.js'
import { spdxRun } from '../../src/spdx/spdx-equivalence.js'
import { addSPDX } from '../../src/spdx/spdx-read.js'

import type { MicroSBOMListFlags } from '../../src/format/document.js'
import type { MicroSBOMMacrographWorkspace } from '../../src/format/macrograph.js'
import type { MicroSBOMOverlayValues } from '../../src/overlay/overlay-registry.js'
import type { SPDXOverlayValues } from '../../src/spdx/spdx-overlays.js'

type Values = MicroSBOMOverlayValues & SPDXOverlayValues

const REGISTRY = defineGraphOverlayRegistry<Values>({
  ...MICRO_SBOM_OVERLAYS,
  ...SPDX_OVERLAYS,
})

function emptyOverlays() {
  return new MicroSBOMOverlays(new MicroSBOMStore((id: string) => id), REGISTRY)
}

async function read(json: unknown, source?: string) {
  const overlays = emptyOverlays()
  const producer = await addSPDX(overlays, json, source === undefined ? {} : { source })
  return { overlays, producer }
}

// Each dependency by its package's SPDXID, `?` when unresolved, or `member:` its SPDXID.
// `?`: more may exist; `+`: more do.
function suffix(listed: MicroSBOMListFlags): string {
  return listed.incomplete ? '+' : listed.unresolved ? '?' : ''
}

function graphOf(workspace: MicroSBOMMacrographWorkspace | undefined) {
  const local = (id: string) => id.slice(id.indexOf('#') + 1)
  const dependencies = workspace?.dependencies ?? []
  const name = (index: number) => {
    const dependency = dependencies[index]
    if (!dependency) {
      throw new Error(`No dependency ${index}`)
    }
    return 'member' in dependency
      ? `member:${local(dependency.member)}`
      : `${local(dependency.package.id)}${suffix(dependency)}`
  }
  return {
    groups: workspace?.members.map(({ key, dependencyGroups = [] }) => ({
      key: local(key),
      groups: dependencyGroups.map(({ name: group, direct = [], ...listed }) => ({
        group,
        direct: direct.map(name),
        more: suffix(listed),
      })),
    })),
    dependsOn: Object.fromEntries(
      dependencies.map((dependency, index) => [
        name(index),
        'dependsOn' in dependency ? (dependency.dependsOn ?? []).map(name).sort() : [],
      ]),
    ),
    unreached: (workspace?.unreached ?? []).map(name).sort(),
  }
}

describe('addSPDX', () => {
  it('reads a document as one producer, the package it describes as its one member', async () => {
    const { overlays } = await read(SPDX_FULL, 'app.spdx.json')
    const { producers } = await microSBOMMacrograph(overlays)
    expect(producers.map(({ tool, source }) => ({ tool, source }))).toEqual([
      { tool: 'spdx', source: 'app.spdx.json' },
    ])
    const [workspace] = producers[0]?.workspaces ?? []
    expect(workspace?.members[0]?.key).toBe(`${SPDX_NAMESPACE}#SPDXRef-app`)
    expect(graphOf(workspace)).toEqual({
      groups: [
        {
          key: 'SPDXRef-app',
          groups: [{ group: 'dependencies', direct: ['SPDXRef-alpha', 'SPDXRef-beta', 'SPDXRef-iota'], more: '' }],
        },
      ],
      dependsOn: {
        'SPDXRef-alpha': ['SPDXRef-beta', 'SPDXRef-eps?'],
        'SPDXRef-beta': ['SPDXRef-alpha', 'SPDXRef-gamma'],
        'SPDXRef-gamma': ['SPDXRef-delta'],
        'SPDXRef-delta': ['SPDXRef-zeta'],
        'SPDXRef-zeta': [],
        'SPDXRef-eps?': [],
        'SPDXRef-iota': ['member:SPDXRef-app'],
        'member:SPDXRef-app': [],
        'SPDXRef-eta': ['SPDXRef-theta'],
        'SPDXRef-theta': [],
        'SPDXRef-kappa': [],
      },
      unreached: ['SPDXRef-eta', 'SPDXRef-kappa', 'SPDXRef-theta'],
    })
  })

  it('gives a root of unknown dependencies an unresolved group, and one with none an empty one', async () => {
    const unknown = (await microSBOMMacrograph((await read(SPDX_ROOT_UNKNOWN)).overlays)).producers[0]
    expect(graphOf(unknown?.workspaces[0])).toMatchObject({
      groups: [{ key: 'SPDXRef-one', groups: [{ group: 'dependencies', direct: [], more: '?' }] }],
      unreached: ['SPDXRef-two'],
    })
    const none = (await microSBOMMacrograph((await read(SPDX_ROOT_ONLY)).overlays)).producers[0]
    expect(graphOf(none?.workspaces[0])).toMatchObject({
      groups: [{ key: 'SPDXRef-one', groups: [{ group: 'dependencies', direct: [], more: '' }] }],
    })
  })

  it('reads NOASSERTION beside stated dependencies as more that may exist', async () => {
    const { producers } = await microSBOMMacrograph((await read(SPDX_NOASSERTION_BESIDE)).overlays)
    expect(graphOf(producers[0]?.workspaces[0])).toEqual({
      groups: [{ key: 'SPDXRef-one', groups: [{ group: 'dependencies', direct: ['SPDXRef-two?'], more: '?' }] }],
      dependsOn: { 'SPDXRef-two?': ['SPDXRef-three?'], 'SPDXRef-three?': ['SPDXRef-four'], 'SPDXRef-four': [] },
      unreached: [],
    })
  })

  it('keeps the document, each package member, and the dependencies the graph does not state, in overlays', async () => {
    const { overlays, producer } = await read(SPDX_FULL)
    expect(overlays.get('spdx.document', [producer])).toMatchObject({ name: 'app', documentDescribes: ['SPDXRef-app'] })
    expect(overlays.get('spdx.relationships', [producer])).toHaveLength(7)
    const statements = await overlays.under('spdx.dependencies', [producer])
    expect(statements.size).toBe(6)
    expect([...statements.values()].flat().flat()).toHaveLength(11)
    expect((await overlays.under('spdx.name', [producer])).size).toBe(11)
    expect([...(await overlays.under('spdx.primaryPackagePurpose', [producer])).values()]).toEqual([['APPLICATION']])
  })

  it('writes documents the validator accepts, lockfile form included', async () => {
    for (const [, json] of SPDX_DOCUMENTS) {
      const { overlays } = await read(json)
      expect(await validateMicroSBOM(JSON.stringify(await overlays.document()), REGISTRY)).toEqual([])
    }
  })

  it('gives equivalent documents the same document', async () => {
    for (const [, json] of SPDX_DOCUMENTS) {
      const one = (await read(json)).overlays
      const other = (await read(reorderedSPDX(json))).overlays
      expect(JSON.stringify(await other.document())).toBe(JSON.stringify(await one.document()))
    }
  })

  // The document's members are one value, with its comment one below it.
  it.for([
    ['is not I-JSON', '"A synthetic \\uffff"', 'The document has noncharacter U+FFFF'],
    [
      'nests a value too deep for an overlay',
      nestedObjectText(GRAPH_MAX_VALUE_DEPTH),
      `The document's members nest deeper than ${GRAPH_MAX_VALUE_DEPTH}`,
    ],
  ])('refuses a document that %s before changing the store', async ([, replacement = '', message = '']) => {
    const { overlays } = await read(SPDX_ROOT_ONLY, 'other.json')
    const before = JSON.stringify(await overlays.document())
    const text = JSON.stringify(SPDX_FULL)
    expect(text).toContain('"A synthetic document."')
    const broken: unknown = JSON.parse(text.replace('"A synthetic document."', replacement))
    await expect(addSPDX(overlays, broken, { source: 'a.json' })).rejects.toMatchObject({
      rule: 'malformed',
      message: expect.stringContaining(message),
    })
    expect(JSON.stringify(await overlays.document())).toBe(before)
    await addSPDX(overlays, SPDX_FULL, { source: 'a.json' })
  })

  it('reads two documents with one source as two producers, and one twice as one', async () => {
    const { overlays, producer } = await read(SPDX_FULL, 'a.json')
    const other = await addSPDX(overlays, SPDX_ROOT_ONLY, { source: 'a.json' })
    expect(other).not.toBe(producer)
    expect(await addSPDX(overlays, reorderedSPDX(SPDX_FULL), { source: 'a.json' })).toBe(producer)
    expect((await microSBOMMacrograph(overlays)).producers.map(({ source, run }) => `${source} ${run}`).sort()).toEqual(
      [`a.json ${spdxRun(SPDX_FULL)}`, `a.json ${spdxRun(SPDX_ROOT_ONLY)}`].sort(),
    )
    expect(await validateMicroSBOM(JSON.stringify(await overlays.document()), REGISTRY)).toEqual([])
    const both = emptyOverlays()
    await Promise.all([
      addSPDX(both, SPDX_FULL, { source: 'b.json' }),
      addSPDX(both, SPDX_ROOT_ONLY, { source: 'b.json' }),
    ])
    expect((await microSBOMMacrograph(both)).producers).toHaveLength(2)
  })

  it('leaves the store and overlays as they were when a loaded store refuses a cycle', async () => {
    const { overlays: first } = await read(SPDX_ROOT_ONLY)
    const overlays = await MicroSBOMOverlays.load(await first.document(), (id: string) => id, REGISTRY)
    const before = JSON.stringify(await overlays.document())
    const size = overlays.store.size
    await expect(addSPDX(overlays, SPDX_FULL)).rejects.toThrow('A loaded store takes no cycles')
    expect(overlays.store.size).toBe(size)
    expect(JSON.stringify(await overlays.document())).toBe(before)
  })
})
