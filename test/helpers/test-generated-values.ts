import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { exportMicroSBOM } from '../../src/format/micro-sbom-export.js'
import {
  MicroSBOMOverlays,
  composeMicroSBOMOverlays,
} from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import {
  forEachGraphSubject,
  storeSubjectGraph,
} from '../../src/overlay/subject-index.js'
import { randomDocuments } from './test-export-reference.js'
import { below, random } from './test-scenarios.js'
import { identity, microSBOMOf } from './test-utils.js'
import { withUnresolved } from './test-walk-reference.js'

import type { MicroSBOMExportOptions } from '../../src/format/micro-sbom-export.js'
import type {
  GraphOverlayRegistry,
  MicroSBOMOverlayValues,
  MicroSBOMSubjectKind,
} from '../../src/overlay/overlay-registry.js'
import type { Random } from './test-scenarios.js'
import type { GraphValueType } from '../../src/graph/graph-spec.js'

type Note = { [member: string]: unknown }

export type GeneratedValues = MicroSBOMOverlayValues & {
  'test.note': Note
  'test.producer': Note
  'test.workspace': Note
  'test.member': Note
  'test.group': Note
  'test.use': Note
  'test.memberDependency': Note
  'test.package': Note
  'test.producerPackage': Note
  'test.lists': Note
}

const KINDS = [
  'producer',
  'workspace',
  'member',
  'group',
  'use',
  'memberDependency',
  'package',
  'producerPackage',
] as const satisfies readonly MicroSBOMSubjectKind[]

export const GENERATED_REGISTRY: GraphOverlayRegistry<GeneratedValues> = {
  ...MICRO_SBOM_OVERLAYS,
  'test.note': { shared: true, value: { type: 'json' }, isValue: isObject },
  'test.producer': { subject: 'producer', repeatable: false, value: { type: 'json' }, isValue: isObject },
  'test.workspace': { subject: 'workspace', repeatable: false, value: { type: 'json' }, isValue: isObject },
  'test.member': { subject: 'member', repeatable: true, value: { type: 'json' }, isValue: isObject },
  'test.group': { subject: 'group', repeatable: false, value: { type: 'json' }, isValue: isObject },
  'test.use': { subject: 'use', repeatable: true, value: { type: 'json' }, isValue: isObject },
  'test.memberDependency': {
    subject: 'memberDependency',
    repeatable: false,
    value: { type: 'json' },
    isValue: isObject,
  },
  'test.package': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'test.note', value: { type: 'json' } },
    isValue: isObject,
  },
  'test.producerPackage': {
    subject: 'producerPackage',
    repeatable: false,
    value: { type: 'json' },
    isValue: isObject,
  },
  'test.lists': {
    subject: 'producerPackage',
    repeatable: false,
    value: {
      type: 'object',
      properties: new Map<string, GraphValueType>([
        [
          'notes',
          { type: 'list', items: { type: 'shared', name: 'test.note', value: { type: 'json' } } },
        ],
        ['lines', { type: 'list', items: { type: 'natural' } }],
      ]),
      required: [],
    },
    isValue: isObject,
  },
}

function note(next: Random): Note {
  const text = 'x'.repeat(below(next, 90))
  return below(next, 2)
    ? { text, '10': below(next, 3), '9': [text, { b: 1, a: [] }] }
    : { id: `n${below(next, 3)}` }
}

/** `doc` with values on about a third of its subjects of each kind. */
export async function withValues(
  doc: unknown,
  seed: number,
): Promise<MicroSBOMOverlays<string, GeneratedValues>> {
  const overlays = await MicroSBOMOverlays.load(microSBOMOf(doc), identity, GENERATED_REGISTRY)
  const { store } = overlays
  const numbering = await store.numbering()
  const graph = storeSubjectGraph(store, numbering)
  const next = random(seed)
  for (const kind of KINDS) {
    await forEachGraphSubject(MICRO_SBOM_SPEC, graph, kind, path => {
      if (below(next, 3)) {
        return
      }
      const nodes = path.map(position => numbering.node(position))
      overlays.set(`test.${kind}`, nodes, note(next))
    })
  }
  // Lists long enough to chunk, of shared values and of plain ones.
  await forEachGraphSubject(MICRO_SBOM_SPEC, graph, 'producerPackage', path => {
    if (below(next, 2)) {
      return
    }
    const nodes = path.map(position => numbering.node(position))
    overlays.set('test.lists', nodes, {
      notes: Array.from({ length: below(next, 40) }, () => note(next)),
      lines: Array.from({ length: below(next, 400) }, () => below(next, 1e12)),
    })
  })
  return overlays
}

function withUnreached(doc: readonly unknown[]): unknown[] {
  const first = doc.findIndex(
    record => isObject(record) && record['type'] === 'dependency',
  )
  return doc.map(record =>
    isObject(record) && record['type'] === 'workspace' && first >= 0
      ? { ...record, unreached: [first] }
      : record,
  )
}

/**
 * Documents of random cyclic modules, with replacements, some with
 * unresolved dependencies, some with an unreached one.
 */
export function generatedDocuments(count: number): Promise<unknown[][]> {
  return randomDocuments(count, (doc, seed) => {
    const varied = seed % 3 ? doc : withUnresolved(doc)
    return seed % 4 < 2 ? varied : withUnreached(varied)
  })
}

/** `doc`'s graph under two producers, which share its workspaces. */
export async function twoProducers(
  doc: readonly unknown[],
  seed: number,
): Promise<MicroSBOMOverlays<string, GeneratedValues>> {
  const other = doc.map(record =>
    isObject(record) && record['type'] === 'producer'
      ? { ...record, tool: 'other' }
      : record,
  )
  return composeMicroSBOMOverlays(
    GENERATED_REGISTRY,
    identity,
    [await withValues(doc, seed), await withValues(other, seed + 1)],
  )
}

export async function exportedText<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
  options: MicroSBOMExportOptions,
): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of exportMicroSBOM(overlays, options)) {
    chunks.push(chunk)
  }
  return chunks.join('')
}
