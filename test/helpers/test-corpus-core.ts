import { graphCoreProblems } from '../../src/graph/graph-validate.js'
import { corpusSpec } from './test-corpus.js'
import { example } from './test-domain.js'
import { documentText } from './test-query.js'
import { laidOut } from './test-record-list.js'
import { atlasList, changedAtlas } from './test-atlas-docs.js'

import type { GraphProblem } from '../../src/graph/graph-validate.js'
import type { GraphSpec } from '../../src/graph/graph-spec.js'
import type { CorpusFrom } from './test-corpus.js'

type Doc = { [member: string]: unknown }

/** A document and every break of its spec's own rules, as `graphCoreProblems` reports them. */
type CoreCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly spec: string
  readonly document: unknown
  readonly expected: readonly GraphProblem[]
}

export async function valueCoreProblems(spec: GraphSpec, doc: unknown): Promise<GraphProblem[]> {
  return graphCoreProblems(spec, documentText(doc))
}

function atlasCases(): Omit<CoreCase, 'spec' | 'from'>[] {
  const spec = corpusSpec('atlas')
  const atlas = laidOut(spec, atlasList())
  const unreachable = (...places: [string, number][]) =>
    places.map(([block, at]) => ({ rule: 'A9', block, at, detail: 'not reachable from a map' }))
  const shifted = (record: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(record).map(([name, value]) => [
        name,
        typeof value === 'number'
          ? value + (value >= 3 ? 1 : 0)
          : Array.isArray(value)
            ? value.map(entry => entry + (entry >= 3 ? 1 : 0))
            : value,
      ]),
    )
  return [
    { name: 'atlas/valid', document: atlas, expected: [] },
    {
      name: 'atlas/unknown-members',
      document: { ...atlas, extra: [1], p: [{ c: 'A' }, { c: 'B', code: 'X' }, { c: 'C' }] },
      expected: [],
    },
    {
      name: 'atlas/long-name',
      document: { ...atlas, p: [{ code: 'A' }, { c: 'B' }, { c: 'C' }] },
      expected: [{ rule: 'A3', block: 'place', at: 0, detail: 'A3: place 0 has no code as its form gives it' }],
    },
    { name: 'atlas/no-object', document: [], expected: [{ rule: 'A0', detail: 'the document is no JSON object' }] },
    {
      name: 'atlas/other-spec',
      document: { ...atlas, spec: 'other' },
      expected: [{ rule: 'A0', detail: "the document's spec is not atlas" }],
    },
    { name: 'atlas/no-version', document: { spec: 'atlas' }, expected: [{ rule: 'A1', detail: 'the document has no version' }] },
    {
      name: 'atlas/other-version',
      document: { spec: 'atlas', version: 2 },
      expected: [{ rule: 'A1', detail: 'no reader for version 2' }],
    },
    {
      name: 'atlas/block-before-version',
      document: { spec: 'atlas', p: [{ c: 'A' }], version: 1 },
      expected: [{ rule: 'A7', detail: 'version is out of its place' }],
    },
    {
      name: 'atlas/blocks-out-of-order',
      document: { spec: 'atlas', version: 1, s: [{ p: 0 }], p: [{ c: 'A' }] },
      expected: [{ rule: 'A7', detail: 'p is out of its place' }],
    },
    {
      name: 'atlas/block-not-a-list',
      document: { ...atlas, p: { c: 'A' } },
      expected: [{ rule: 'A7', detail: 'block p is no list of records' }],
    },
    { name: 'atlas/empty-block', document: { ...atlas, d: [] }, expected: [{ rule: 'A7', detail: 'block d is empty' }] },
    {
      name: 'atlas/unmapped-stop-goes-on',
      document: changedAtlas(3, { type: 'stop', place: 2, unmapped: true, next: [4] }),
      expected: [{ rule: 'A4', block: 'stop', at: 0, detail: 'A4: stop 0 is unmapped only as a place stop with no next' }],
    },
    {
      name: 'atlas/target-past-block',
      document: { ...atlas, s: [{ p: 2, u: true }, { n: [0], p: 9 }, { n: [1], p: 0 }, { p: 2 }] },
      expected: [{ rule: 'A3', block: 'stop', at: 1, detail: 'place names no place at 9' }],
    },
    {
      name: 'atlas/map-with-no-region',
      document: changedAtlas(11, { type: 'map', title: 't', regions: [] }),
      expected: [
        { rule: 'A10', block: 'map', at: 0, detail: 'the map has no region' },
        { rule: 'A5', block: 'map', at: 0, detail: 'regions is empty' },
        ...unreachable(
          ['place', 0],
          ['place', 1],
          ['place', 2],
          ['stop', 0],
          ['stop', 1],
          ['stop', 2],
          ['stop', 3],
          ['detour', 0],
          ['route', 0],
          ['route', 1],
          ['region', 0],
        ),
      ],
    },
    {
      name: 'atlas/later-stop',
      document: changedAtlas(4, { type: 'stop', place: 1, next: [6] }),
      expected: [{ rule: 'A13', block: 'stop', at: 1, detail: 'next names the later stop 3' }, ...unreachable(['stop', 0])],
    },
    {
      name: 'atlas/detour-takes-its-skip',
      document: changedAtlas(7, { type: 'detour', skip: 4, take: 4 }),
      expected: [
        { rule: 'A11', block: 'route', at: 1, detail: 'two detours of the route share a skip, or a take is a skip' },
        ...unreachable(['stop', 3]),
      ],
    },
    {
      name: 'atlas/equal-routes',
      document: changedAtlas(9, { type: 'route', label: 'main', starts: [5] }),
      expected: [...unreachable(['stop', 3], ['detour', 0]), { rule: 'A8', block: 'route', at: 1, detail: 'equal to route 0' }],
    },
    {
      name: 'atlas/place-no-stop-is-at',
      document: laidOut(spec, [
        ...atlasList().slice(0, 3),
        { type: 'place', code: 'D' },
        ...atlasList().slice(3).map(shifted),
      ]),
      expected: unreachable(['place', 3]),
    },
  ]
}

function microSBOMCases(): Omit<CoreCase, 'spec' | 'from'>[] {
  const { spec, version, k, ...rest }: Doc = JSON.parse(example('micro-sbom.md'))
  const doc = { spec, version, k, ...rest }
  const layout = (detail: string) => [{ rule: 'W11', detail }]
  const ranked = (d: Doc[], direct: number): Doc => ({
    spec: 'micro-sbom',
    version: 1,
    k: [{ i: 'pkg:npm/a@1' }, { i: 'pkg:npm/b@1' }],
    d,
    g: [{ n: 'main', d: [direct] }],
    m: [{ k: 'app', d: [0] }],
    w: [{ r: 0, m: [0] }],
    p: [{ t: 'npm', w: [0] }],
  })
  return [
    { name: 'micro-sbom/block-out-of-place', document: { spec, version, ...rest, k }, expected: layout('k is out of its place') },
    { name: 'micro-sbom/block-not-a-list', document: { ...doc, k: { i: 'a' } }, expected: layout('block k is no list of records') },
    { name: 'micro-sbom/empty-block', document: { ...doc, k: [] }, expected: layout('block k is empty') },
    { name: 'micro-sbom/member-of-no-block', document: { spec, version, x: [{ i: 'a' }], k, ...rest, y: 1 }, expected: [] },
    { name: 'micro-sbom/earlier-dependency', document: ranked([{ p: 1 }, { p: 0, d: [0] }], 1), expected: [] },
    {
      name: 'micro-sbom/later-dependency',
      document: ranked([{ p: 0, d: [1] }, { p: 1 }], 0),
      expected: [{ rule: 'W10', block: 'dependency', at: 0, detail: 'dependsOn names the later dependency 1' }],
    },
  ]
}

const SELF_DEPENDENT: Doc = {
  spec: 'micro-sbom',
  version: 1,
  k: [{ i: 'pkg:npm/a@1' }],
  d: [{ p: 0, d: [0] }],
  g: [{ n: 'main', d: [0] }],
  m: [{ k: 'app', d: [0] }],
  w: [{ r: 0, m: [0] }],
  p: [{ t: 'npm', w: [0] }],
}

export function coreCases(): CoreCase[] {
  const of = (spec: string, cases: readonly Omit<CoreCase, 'spec' | 'from'>[]): CoreCase[] =>
    cases.map(each => ({ ...each, from: 'construction', spec }))
  return [
    ...of('atlas', atlasCases()),
    ...of('micro-sbom', [...microSBOMCases(), { name: 'micro-sbom/self-dependency', document: SELF_DEPENDENT, expected: [] }]),
    ...of('micro-sbom-acyclic', [
      {
        name: 'micro-sbom-acyclic/self-dependency',
        document: SELF_DEPENDENT,
        expected: [
          { rule: 'W6', block: 'dependency', at: 0, detail: 'a cycle of 1 records passes through none of the edges a cycle may pass through' },
        ],
      },
    ]),
  ]
}

export function coreLine({ name, from, spec, document, expected }: CoreCase): string {
  return JSON.stringify({ name, from, spec, document, expected })
}
