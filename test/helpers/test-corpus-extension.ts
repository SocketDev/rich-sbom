import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { microSBOMValidation } from '../../src/format/validate.js'
import { GraphRecordError } from '../../src/graph/graph-errors.js'
import { GraphOverlayError } from '../../src/overlay/overlay-forms.js'
import { MicroSBOMRecordError } from '../../src/store/store.js'
import { CORPUS_REGISTRIES, corpusSpec } from './test-corpus.js'
import { valueCoreProblems } from './test-corpus-core.js'
import { corpusLoadAnswer, corpusRewrite } from './test-corpus-format.js'
import { corpusStore, documentText } from './test-corpus-store.js'
import { example } from './test-domain.js'

import type { GraphUnknownPart } from '../../src/graph/graph-builder.js'
import type { MicroSBOMProblem } from '../../src/format/validate.js'
import type { CorpusFrom, CorpusRegistryName } from './test-corpus.js'

type Doc = { readonly [member: string]: unknown }

type Placed = { readonly rule: string; readonly block?: string; readonly at?: number; readonly detail: string }

/** What a reader of the current spec makes of a document of a later grammar (§9). */
export type ExtensionAnswer = {
  readonly validation: { readonly problems: Placed[]; readonly unknown: GraphUnknownPart[]; readonly unchecked: Placed[] }
  readonly loaded: unknown
  readonly rewrite: { readonly text: string } | { readonly refused: string }
  readonly dropped: { readonly dropped: GraphUnknownPart[]; readonly text: string } | { readonly refused: string }
}

type ExtensionCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly registry: CorpusRegistryName
  readonly document: Doc
  // The document with what the reader does not know left out, where that is a document it reads alike.
  readonly base?: Doc
  readonly newer?: string
}

function placed({ rule, block, at, detail }: MicroSBOMProblem): Placed {
  return { rule, ...(block === undefined ? {} : { block }), ...(at === undefined ? {} : { at }), detail }
}

export async function corpusExtensionAnswer(doc: unknown, registry: CorpusRegistryName): Promise<ExtensionAnswer> {
  const text = JSON.stringify(doc)
  const { problems, unknown, unchecked } = await microSBOMValidation(text, CORPUS_REGISTRIES[registry])
  let rewrite: ExtensionAnswer['rewrite']
  try {
    const rewritten = await corpusRewrite(doc, registry)
    rewrite = 'rewritten' in rewritten ? { text: rewritten.rewritten } : { refused: rewritten.rewriteRefused }
  } catch (error) {
    if (!(error instanceof MicroSBOMRecordError || error instanceof GraphOverlayError)) {
      throw error
    }
    rewrite = { refused: error.message }
  }
  const store = corpusStore(MICRO_SBOM_SPEC)
  let dropped: ExtensionAnswer['dropped']
  try {
    const parts = await store.addDocument(new TextEncoder().encode(text), { dropUnknown: true })
    dropped = { dropped: parts, text: await documentText(store) }
  } catch (error) {
    if (!(error instanceof GraphRecordError)) {
      throw error
    }
    dropped = { refused: error.message }
  }
  return {
    validation: { problems: problems.map(placed), unknown, unchecked: unchecked.map(placed) },
    loaded: await corpusLoadAnswer(doc, registry),
    rewrite,
    dropped,
  }
}

function blockOf(doc: Doc, block: string): unknown[] {
  const records = doc[block]
  if (!Array.isArray(records)) {
    throw new Error(`The example has no block ${block}`)
  }
  return records
}

function withMember(doc: Doc, block: string, at: number, members: Readonly<Record<string, unknown>>): Doc {
  return { ...doc, [block]: blockOf(doc, block).map((record, each) => (each === at && isObject(record) ? { ...record, ...members } : record)) }
}

// `doc` with `added` before its block `key`.
function before(base: Doc, key: string, added: Readonly<Record<string, unknown>>): Doc {
  return Object.fromEntries(Object.entries(base).flatMap(entry => (entry[0] === key ? [...Object.entries(added), entry] : [entry])))
}

function cases(): ExtensionCase[] {
  const base: Doc = JSON.parse(example('micro-sbom.md'))
  const overlays = blockOf(base, 'o')
  const declaring = (declarations: unknown[], ...records: unknown[]): Doc => ({ ...before(base, 'o', { e: declarations }), o: [...records, ...overlays] })
  const service = withMember(before(base, 'd', { s: [{ k: [2], n: 'svc' }] }), 'p', 0, { v: [0] })
  return [
    { name: 'E2/new-block', document: before(base, 'o', { x: [{ n: 'later' }] }), base },
    { name: 'E2/new-member', document: withMember(base, 'k', 2, { x: 'note' }), base },
    { name: 'E2/new-kind', document: service, base, newer: 'micro-sbom-extended' },
    {
      name: 'W7/reached-only-through-new-edges',
      document: withMember(before({ ...base, k: [...blockOf(base, 'k'), { i: 'pkg:npm/svc@1' }] }, 'd', { s: [{ k: [5], n: 'svc' }] }), 'p', 0, { v: [0] }),
      newer: 'micro-sbom-extended',
    },
    {
      name: 'W8/new-member-tells-apart',
      document: withMember(withMember(base, 'k', 0, { x: 'a' }), 'k', 1, { i: 'pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar', x: 'b' }),
      newer: 'micro-sbom-extended',
    },
    { name: 'W13/unjudged', document: withMember(base, 'd', 0, { x: 1 }), base },
    { name: 'E2/new-member-of-overlay-record', document: withMember(base, 'o', 0, { z: 1 }), base },
    {
      name: 'E2/new-member-of-declaration',
      document: declaring([{ n: 'later.t', s: 'package', v: { type: 'string' }, z: 1 }], { a: [0], d: 0, e: ['x'], n: 'later.t', s: [], u: 5 }),
    },
    { name: 'E3/undeclared-overlay', document: { ...base, o: [{ e: ['x'], n: 'later.note', s: [], u: 1 }, ...overlays] }, base },
    {
      name: 'O1/declaration-of-unknown-kind',
      document: declaring([{ n: 'later.svc', s: 'service', v: { type: 'string' } }], { d: 0, e: ['x'], n: 'later.svc', s: [], u: 1 }),
      base,
    },
    {
      name: 'O1/declaration-of-unknown-type',
      document: declaring([{ n: 'later.size', s: 'package', v: { type: 'decimal' } }], { a: [0], d: 0, e: ['1.5'], n: 'later.size', s: [], u: 5 }),
      base,
    },
    {
      name: 'O1/declaration-using-skipped',
      document: declaring(
        [
          { h: true, n: 'later.T', v: { type: 'decimal' } },
          { n: 'later.t', s: 'package', u: [0], v: { ref: 'later.T' } },
        ],
        { a: [0], d: 1, e: ['1.5'], n: 'later.t', s: [], u: 5 },
      ),
      base,
    },
    {
      name: 'O1/skipped-declaration-still-checked',
      document: declaring([{ n: 'later.svc', s: 'service', u: ['x'], v: { type: 'string' } }], { d: 0, e: ['x'], n: 'later.svc', s: [], u: 1 }),
    },
  ].map((each): ExtensionCase => ({ from: 'construction', registry: 'micro-sbom', ...each }))
}

export type ExtensionLine = ExtensionCase & { readonly expected: ExtensionAnswer }

/**
 * Each case's answer; refuses one whose base the reader does not read alike,
 * or that the later grammar it names does not read as well-formed.
 */
export async function extensionCases(): Promise<ExtensionLine[]> {
  const lines: ExtensionLine[] = []
  for (const each of cases()) {
    const expected = await corpusExtensionAnswer(each.document, each.registry)
    if (each.base) {
      const read = await corpusExtensionAnswer(each.base, each.registry)
      const alike =
        JSON.stringify(read.validation.problems) === JSON.stringify(expected.validation.problems) &&
        JSON.stringify(read.loaded) === JSON.stringify(expected.loaded) &&
        'text' in read.dropped &&
        'text' in expected.dropped &&
        read.dropped.text === expected.dropped.text
      if (!alike) {
        throw new Error(`${each.name} reads otherwise than its base`)
      }
    }
    if (each.newer !== undefined && (await valueCoreProblems(corpusSpec(each.newer), each.document)).length) {
      throw new Error(`${each.name} breaks ${each.newer}`)
    }
    lines.push({ ...each, expected })
  }
  return lines
}

export function extensionLine({ name, from, registry, document, base, newer, expected }: ExtensionLine): string {
  return JSON.stringify({ name, from, registry, document, base, newer, expected })
}
