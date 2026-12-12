import { readFileSync } from 'node:fs'

import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { graphLayout } from '../../src/graph/graph-layout.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { GraphOverlayOwners, graphDeclarationOf, graphKeyedRecord } from '../../src/overlay/overlay-declarations.js'
import { GraphOverlayError, MicroSBOMOverlays, graphItemSpots, graphOverlayRecords } from '../../src/overlay/overlay.js'
import { graphScopedSpec, graphSubjectValueType, isGraphSharedSpec } from '../../src/overlay/overlay-registry.js'
import { GraphBudgetError } from '../../src/graph/graph-errors.js'
import { identity, rejection } from './test-utils.js'
import { canonicalJson, compareCodeUnits } from '../../src/util/canonical-json.js'
import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'
import { compactDocument, documentLines, field } from './test-corpus.js'
import { below, random } from './test-scenarios.js'
import { example, exampleDoc } from './test-domain.js'
import { exportedText, withValues } from './test-generated-values.js'
import { macrographKeys } from '../../src/format/macrograph.js'
import { lockfileDocument } from './test-corpus-documents.js'
import { RecordList, laidOut } from './test-record-list.js'
import { fieldsAt } from './test-walk-reference.js'
import { ReferenceWriter, referenceOverlayRecord } from './test-chunks-reference.js'
import { CORPUS_REGISTRIES } from './test-corpus.js'
import { referenceDeclarations } from './test-declarations-reference.js'
import { storeCases, storeLine } from './test-corpus-store.js'
import { coreCases, coreLine } from './test-corpus-core.js'
import { extensionCases, extensionLine } from './test-corpus-extension.js'
import { MicroSBOMRecordError } from '../../src/store/store.js'
import { GraphTextError } from '../../src/graph/graph-errors.js'
import { graphCoreProblems } from '../../src/graph/graph-validate.js'

import type { CorpusFrom, CorpusRegistryName } from './test-corpus.js'
import type { GraphRecordBlock } from '../../src/graph/graph-spec.js'
import type { ReferenceRecord } from './test-chunks-reference.js'
import type { GraphDocumentOverlays, GraphDocumentType } from '../../src/overlay/document-overlays.js'
import type { GraphDeclared, GraphOverlayOwner } from '../../src/overlay/overlay-declarations.js'
import type { GraphOverlaySpec } from '../../src/overlay/overlay-registry.js'

export type Generated = { readonly path: string; readonly text: string }

function matched(pattern: RegExp, text: string): string {
  const [, found] = pattern.exec(text) ?? []
  if (found === undefined) {
    throw new Error(`The docs have no ${pattern}`)
  }
  return found
}

type BuilderNode = Readonly<Record<string, unknown>>

type BuilderValue = { readonly overlay: string; readonly subject: readonly number[]; readonly value: unknown }

type WriteCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly registry: CorpusRegistryName
  readonly nodes: readonly BuilderNode[]
  readonly values: readonly BuilderValue[]
  readonly expected: string
}

function writeLine({ name, from, registry, nodes, values, expected }: WriteCase): string {
  return JSON.stringify({ name, from, registry, input: { nodes, values }, expected })
}

// One producer, workspace, member and group, the group reading `count` packages directly: canonical
// by inspection, since nothing below a dependency differs, so its input is its record list.
function flatCore(count: number): { nodes: BuilderNode[]; subjects: Record<string, number[]> } {
  const ids = Array.from({ length: count }, (_, at) => `p${String(at).padStart(4, '0')}@1`)
  const nodes: BuilderNode[] = [
    ...ids.map(id => ({ type: 'package', id })),
    ...ids.map((_, at) => ({ type: 'dependency', package: at })),
  ]
  const group = nodes.push({ type: 'dependencyGroup', name: 'main', direct: ids.map((_, at) => count + at) }) - 1
  const member = nodes.push({ type: 'member', key: 'm', dependencyGroups: [group] }) - 1
  const workspace = nodes.push({ type: 'workspace', root: member, members: [member] }) - 1
  const producer = nodes.push({ type: 'producer', tool: 't', workspaces: [workspace] }) - 1
  return {
    nodes,
    subjects: {
      group: [producer, workspace, member, group],
      producer: [producer],
      packages: ids.map((_, at) => at),
      dependencies: ids.map((_, at) => count + at),
    },
  }
}

// A micrograph's text as its writer writes it: the node blocks of `graph`, a record list, then the
// declaration, chunk and overlay blocks, each record canonical JSON; scoped records by declaration,
// then name (RS §8's writing).
function writtenText(
  graph: readonly unknown[],
  declarations: readonly string[],
  chunks: readonly string[],
  scoped: readonly string[],
): string {
  const named = scoped
    .map(text => {
      const record = JSON.parse(text)
      const declaration = field(record, OVERLAY_KEYS.declaration)
      return { text, name: String(field(record, OVERLAY_KEYS.name)), declaration: typeof declaration === 'number' ? declaration : -1 }
    })
    .sort((a, b) => a.declaration - b.declaration || compareCodeUnits(a.name, b.name))
  const blocks: [string, readonly string[]][] = [
    ...Object.entries(laidOut(MICRO_SBOM_SPEC, graph)).flatMap(([key, value]): [string, string[]][] =>
      Array.isArray(value) ? [[key, value.map(record => canonicalJson(record))]] : [],
    ),
    [MICRO_SBOM_SPEC.declarations.key, declarations],
    [MICRO_SBOM_SPEC.chunks.key, chunks],
    [MICRO_SBOM_SPEC.overlays.key, named.map(({ text }) => text)],
  ]
  const members = blocks.flatMap(([key, records]) => (records.length ? [`${JSON.stringify(key)}:[${records.join(',')}]`] : []))
  return `{"spec":${JSON.stringify(MICRO_SBOM_SPEC.name)},"version":${MICRO_SBOM_SPEC.version}${members.map(member => `,${member}`).join('')}}`
}

const OVERLAY_KEYS = {
  name: MICRO_SBOM_SPEC.overlays.keys.get('name') ?? 'name',
  declaration: MICRO_SBOM_SPEC.overlays.keys.get('declaration') ?? 'declaration',
  entries: MICRO_SBOM_SPEC.overlays.keys.get('entries') ?? 'entries',
  scope: MICRO_SBOM_SPEC.overlays.keys.get('scope') ?? 'scope',
}

// `records`' scopes are list positions in `graph`, a record list.
function writtenDocument(
  registry: CorpusRegistryName,
  graph: readonly unknown[],
  records: readonly (ReferenceRecord | undefined)[],
  others: readonly string[] = [],
): string {
  const list = new RecordList(MICRO_SBOM_SPEC, graph)
  const writer = new ReferenceWriter()
  const names: string[] = []
  for (const record of records) {
    if (record) {
      writer.scoped(
        { ...record, scope: record.scope.map(position => list.place(position).at) },
        graphSubjectValueType(graphScopedSpec(CORPUS_REGISTRIES[registry], record.name)),
      )
      names.push(record.name)
    }
  }
  const declarations = referenceDeclarations(CORPUS_REGISTRIES[registry], names)
  const { chunks, scoped } = writer.records(declarations.declarationOf)
  return writtenText(graph, declarations.lines, chunks, [...others, ...scoped])
}

// RS §10's node records as a record list, and its scoped records as written.
function exampleParts(): { graph: unknown[]; scoped: string[] } {
  const doc: unknown = JSON.parse(example('micro-sbom.md'))
  const scoped = field(doc, MICRO_SBOM_SPEC.overlays.key)
  return { graph: exampleDoc(), scoped: Array.isArray(scoped) ? scoped.map(record => canonicalJson(record)) : [] }
}

type Core = ReturnType<typeof flatCore>

function producerPackageValues(core: Core, overlay: string, perSubject: readonly unknown[]): BuilderValue[] {
  return perSubject.flatMap((value, at): BuilderValue[] =>
    value === undefined
      ? []
      : [{ overlay, subject: [...(core.subjects['producer'] ?? []), core.subjects['packages']?.[at] ?? -1], value }],
  )
}

function useValues(core: Core, overlay: string, perSubject: readonly unknown[]): BuilderValue[] {
  return perSubject.flatMap((value, at): BuilderValue[] =>
    Array.isArray(value)
      ? value.map(each => ({
          overlay,
          subject: [...(core.subjects['group'] ?? []), core.subjects['dependencies']?.[at] ?? -1],
          value: each,
        }))
      : [],
  )
}

function formCases(): WriteCase[] {
  const count = 40
  const patterns: readonly (readonly [string, (at: number) => unknown])[] = [
    ['runs', at => ({ v: Math.floor(at / 10) })],
    ['alternating', at => ({ v: at % 2 })],
    ['sparse-shared', at => (at % 5 === 2 ? { v: 'shared' } : undefined)],
    ['sparse-runs', at => (at < 30 ? undefined : { v: at < 35 ? 1 : 2 })],
    ['distinct', at => (at % 3 ? { v: at } : undefined)],
    ['every-distinct', at => ({ v: at })],
    ['one', at => (at === 17 ? { v: 'only' } : undefined)],
    ['none', () => undefined],
    ['all-equal', () => ({ v: 0 })],
    ['many-runs', at => ({ v: Math.floor(at / 4) % 3 })],
    ['repeatable', at => (at % 4 ? [{ v: at % 2 }, { v: 'x' }] : undefined)],
  ]
  const cases: WriteCase[] = []
  for (const [label, valueAt] of patterns) {
    const core = flatCore(count)
    const repeatable = label === 'repeatable'
    const overlay = repeatable ? 'test.use' : 'test.producerPackage'
    const perSubject = Array.from({ length: count }, (_, at) => valueAt(at))
    const scope = (repeatable ? core.subjects['group'] : core.subjects['producer']) ?? []
    cases.push({
      name: `forms/${label}`,
      from: 'reference',
      registry: 'test',
      nodes: core.nodes,
      values: repeatable ? useValues(core, overlay, perSubject) : producerPackageValues(core, overlay, perSubject),
      expected: writtenDocument('test', core.nodes, [referenceOverlayRecord(overlay, scope, perSubject, repeatable)]),
    })
  }
  const wide = flatCore(200)
  const values = Array.from({ length: 200 }, (_, at) => ({ v: at % 62 }))
  cases.push({
    name: 'forms/wide-symbols',
    from: 'reference',
    registry: 'test',
    nodes: wide.nodes,
    values: producerPackageValues(wide, 'test.producerPackage', values),
    expected: writtenDocument('test', wide.nodes, [referenceOverlayRecord('test.producerPackage', wide.subjects['producer'] ?? [], values, false)]),
  })
  return cases
}

function randomNaturals(seed: number, length: number, bound: number): number[] {
  const next = random(seed)
  return Array.from({ length }, () => below(next, bound))
}

function words(prefix: string, length: number): string[] {
  return Array.from({ length }, (_, at) => `${prefix}${at}`)
}

// Lists inline, chunked once, and chunked over several levels, holding shared values and nested lists.
function chunkCases(): WriteCase[] {
  const count = 12
  const core = flatCore(count)
  const producer = core.subjects['producer'] ?? []
  const group = core.subjects['group'] ?? []
  const note = (at: number) => (at % 3 ? { id: `n${at % 4}` } : { text: 'x'.repeat(at), '10': at, '9': [{ b: 1, a: [] }] })
  const lists = Array.from({ length: count }, (_, at) =>
    at % 4 === 3
      ? undefined
      : {
          lines: randomNaturals(at + 1, [2, 9, 1500, 40][at % 4] ?? 0, at % 4 === 2 ? 1e9 : 50),
          notes: Array.from({ length: [0, 12, 3, 80][at % 4] ?? 0 }, (_, each) => note(each + at)),
        },
  )
  const tags = Array.from({ length: count }, (_, at) =>
    at % 2 ? undefined : { 'a/b~c': randomNaturals(at + 7, 4 + 30 * at, 1e9), byName: { x: words('x'.repeat(100), at), y: ['y'] } },
  )
  const items = Array.from({ length: count }, (_, at) =>
    at % 5 ? undefined : Array.from({ length: 6 + 2 * at }, (_, each) => ({ tags: words(`t${each}-`.padEnd(50, '-'), each) })),
  )
  return [
    {
      name: 'chunks/lists',
      from: 'reference',
      registry: 'test',
      nodes: core.nodes,
      values: producerPackageValues(core, 'test.lists', lists),
      expected: writtenDocument('test', core.nodes, [referenceOverlayRecord('test.lists', producer, lists, false)]),
    },
    {
      name: 'chunks/spots',
      from: 'reference',
      registry: 'chunks',
      nodes: core.nodes,
      values: [...useValues(core, 'chunks.items', items), ...producerPackageValues(core, 'chunks.tags', tags)],
      expected: writtenDocument('chunks', core.nodes, [
        referenceOverlayRecord('chunks.items', group, items, true),
        referenceOverlayRecord('chunks.tags', producer, tags, false),
      ]),
    },
  ]
}

// RS §10's graph as a builder records it, children before parents; references are input indices.
function exampleInput(): { nodes: BuilderNode[]; values: BuilderValue[] } {
  const nodes: BuilderNode[] = []
  const add = (node: BuilderNode) => nodes.push(node) - 1
  const [older, newer, guava, jimfs, a] = [
    'pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar',
    'pkg:maven/com.google.guava/failureaccess@1.0.2?type=jar',
    'pkg:maven/com.google.guava/guava@33.0.0-jre?type=jar',
    'pkg:maven/com.google.jimfs/jimfs@1.3.0?type=jar',
    'pkg:maven/org.example/a@1.0',
  ].map(id => add({ type: 'package', id }))
  const usesNewer = add({ type: 'dependency', package: newer })
  const usesGuava = add({ type: 'dependency', package: guava, dependsOn: [usesNewer] })
  const main = add({ type: 'dependencyGroup', name: 'main', direct: [usesGuava] })
  const test = add({ type: 'dependencyGroup', name: 'test', direct: [usesGuava] })
  const memberA = add({ type: 'member', key: 'org.example:a', package: a, dependencyGroups: [main, test] })
  const usesJimfs = add({ type: 'dependency', package: jimfs, dependsOn: [usesGuava] })
  const usesA = add({ type: 'dependency', member: memberA })
  const usesOlder = add({ type: 'dependency', package: older })
  const usesGuavaOlder = add({ type: 'dependency', package: guava, dependsOn: [usesOlder] })
  const replaced = add({ type: 'replacement', from: usesGuava, to: usesGuavaOlder })
  const mainB = add({ type: 'dependencyGroup', name: 'main', direct: [usesJimfs, usesA], replacements: [replaced] })
  const memberB = add({ type: 'member', key: 'org.example:b', dependencyGroups: [mainB] })
  const parent = add({ type: 'member', key: 'org.example:parent' })
  const workspace = add({ type: 'workspace', root: parent, members: [parent, memberA, memberB] })
  const producer = add({ type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [workspace] })
  const values: BuilderValue[] = [
    { overlay: 'declarations', subject: [producer, workspace, memberA, usesGuava], value: { end: 961, file: 'a/pom.xml', start: 812 } },
    { overlay: 'definedAt', subject: [producer, workspace, parent], value: { file: 'pom.xml' } },
    { overlay: 'definedAt', subject: [producer, workspace, memberA], value: { file: 'a/pom.xml' } },
    { overlay: 'definedAt', subject: [producer, workspace, memberB], value: { file: 'b/pom.xml' } },
    { overlay: 'environment', subject: [producer, workspace], value: { java: '21.0.3', maven: '3.9.9' } },
    { overlay: 'producer', subject: [producer], value: { name: 'example-tool', version: '1.0.0' } },
  ]
  return { nodes, values }
}

function readmeCase(): WriteCase {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  const shown = matched(/writes:\n\n```json\n(.*?)\n```/s, readme)
  const value: unknown = JSON.parse(shown)
  if (JSON.stringify(value, null, 2) !== shown) {
    throw new Error("The README's example is not laid out with two-space indents")
  }
  const expected = JSON.stringify(value)
  const nodes: BuilderNode[] = [
    { type: 'package', id: 'lodash@4.17.21' },
    { type: 'dependency', package: 0 },
    { type: 'dependencyGroup', name: 'main', direct: [1] },
    { type: 'member', key: '.', dependencyGroups: [2] },
    { type: 'workspace', root: 3, members: [3] },
    { type: 'producer', tool: 'example', workspaces: [4] },
  ]
  return {
    name: 'readme',
    from: 'docs',
    registry: 'micro-sbom',
    nodes,
    values: [{ overlay: 'definedAt', subject: [5, 4, 3], value: { file: 'package.json' } }],
    expected,
  }
}

// RS §8's example: §10 with two advisories of a shared type, failureaccess 1.0.1 and 1.0.2 sharing the first.
function sharedTypeCase(): WriteCase {
  const { nodes, values } = exampleInput()
  const section = readFileSync(new URL('../../docs/micro-sbom.md', import.meta.url), 'utf8')
  const block = matched(/adds two declarations.*?```json\n(.*?)```/s, section)
  const lines = block
    .trim()
    .split('\n')
    .map(line => canonicalJson(JSON.parse(line.trim().replace(/,$/, ''))))
  const [advisoryType, affectsType, ids, summaries, affects] = lines
  if (
    lines.length !== 5 ||
    advisoryType === undefined ||
    affectsType === undefined ||
    ids === undefined ||
    summaries === undefined ||
    affects === undefined
  ) {
    throw new Error("RS §8 no longer shows two declarations, a shared type's two member records and a scoped record")
  }
  const { graph, scoped } = exampleParts()
  const expected = writtenText(graph, [advisoryType, affectsType], [], [...scoped, ids, summaries, affects])
  const member = (line: string, at: number): unknown => {
    const entries = field(JSON.parse(line), OVERLAY_KEYS.entries)
    return Array.isArray(entries) ? entries[at] : undefined
  }
  const advisory = (at: number) => ({ id: member(ids, at), summary: member(summaries, at) })
  return {
    name: 'shared-type',
    from: 'docs',
    registry: 'example',
    nodes,
    values: [
      ...values,
      { overlay: 'example.affects', subject: [0], value: advisory(0) },
      { overlay: 'example.affects', subject: [1], value: advisory(0) },
      { overlay: 'example.affects', subject: [2], value: advisory(1) },
    ],
    expected,
  }
}

// RS §8's chunk examples on §10: guava's long list of advisories, and an advisory's long aliases.
function advisoriesCase(): WriteCase {
  const { nodes, values } = exampleInput()
  const { graph, scoped } = exampleParts()
  const advisory = (at: number) => ({
    id: `EX-2026-${at}`,
    summary: `A flaw ${at}`.padEnd(100, '.'),
    ...(at % 3 ? {} : { aliases: words(`ALIAS-${at}-`.padEnd(100, '-'), at + 3) }),
  })
  const perPackage = [[advisory(1)], undefined, Array.from({ length: 20 }, (_, at) => advisory(at + 3)), undefined, undefined]
  return {
    name: 'chunks/advisories',
    from: 'reference',
    registry: 'example',
    nodes,
    values: [
      ...values,
      ...perPackage.flatMap((list, at) => (list ?? []).map(value => ({ overlay: 'example.affects', subject: [at], value }))),
    ],
    expected: writtenDocument('example', graph, [referenceOverlayRecord('example.affects', [], perPackage, true)], scoped),
  }
}

function writeCases(): WriteCase[] {
  const { nodes, values } = exampleInput()
  return [
    readmeCase(),
    { name: 'spec-example', from: 'docs', registry: 'micro-sbom', nodes, values, expected: compactDocument(example('micro-sbom.md')) },
    sharedTypeCase(),
    ...formCases(),
    advisoriesCase(),
    ...chunkCases(),
  ]
}

type Doc = { [member: string]: unknown }

type ValidateCase = {
  readonly name: string
  readonly document: unknown
  readonly expected: readonly string[]
  readonly lockfileForm?: false
  readonly registry?: CorpusRegistryName
  readonly problems?: readonly ProblemPlace[]
}

type ProblemPlace = { readonly rule: string; readonly block?: string; readonly at?: number; readonly detail?: string }

// RS §10's node records with each record `edit` names changed, or dropped where it gives undefined.
function editedList(edit: Readonly<Record<number, (record: Record<string, unknown>) => unknown>>): unknown[] {
  const doc = exampleDoc()
  return doc.flatMap((record, at) => {
    const change = edit[at]
    if (!change) {
      return [record]
    }
    const changed = change({ ...fieldsAt(doc, at) })
    return changed === undefined ? [] : [changed]
  })
}

function edited(edit: Readonly<Record<number, (record: Record<string, unknown>) => unknown>>): Doc {
  return laidOut(MICRO_SBOM_SPEC, editedList(edit))
}

function rewritten(doc: Doc, entries: (members: [string, unknown][]) => [string, unknown][]): Doc {
  return Object.fromEntries(entries(Object.entries(doc)))
}

function validateCases(): ValidateCase[] {
  const without = (name: string) => (record: Record<string, unknown>) => {
    const { [name]: _, ...rest } = record
    return rest
  }
  const valid = laidOut(MICRO_SBOM_SPEC, exampleDoc())
  const key = (kind: string) => MICRO_SBOM_SPEC.kinds[MICRO_SBOM_SPEC.kindIndex.get(kind) ?? -1]?.blockKey ?? kind
  const [packages, dependencies, replacements] = [key('package'), key('dependency'), key('replacement')]
  const block = (name: string): unknown[] => {
    const found = valid[name]
    return Array.isArray(found) ? found : []
  }
  const patched = (name: string, at: number, fields: Record<string, unknown>): Doc => ({
    ...valid,
    [name]: block(name).map((record, each) => (each === at && isObject(record) ? { ...record, ...fields } : record)),
  })
  const list = new RecordList(MICRO_SBOM_SPEC, exampleDoc())
  const placed = (rule: string, kind: string, at: number): ProblemPlace => ({ rule, block: kind, at })
  const on = (rule: string, position: number): ProblemPlace => {
    const { block: key, at } = list.place(position)
    const kind = MICRO_SBOM_SPEC.kinds.find(each => each.blockKey === key)
    return { rule, block: kind?.name ?? key, at }
  }
  const places = new Map<string, readonly ProblemPlace[]>([
    ['W0/spec', [{ rule: 'W0' }]],
    ['W0/list', [{ rule: 'W0' }]],
    ['E5/version', [{ rule: 'E5' }]],
    ['E5/no-version', [{ rule: 'E5' }]],
    ['W11/block-order', [{ rule: 'W11' }]],
    ['W11/header-after-block', [{ rule: 'W11' }]],
    ['W11/block-not-a-list', [{ rule: 'W11' }]],
    ['W11/empty-block', [{ rule: 'W11' }]],
    ['E3/not-an-object', [{ rule: 'E3', block: 'package', at: block(packages).length }]],
    ['W1/target', [on('W1', 5)]],
    ['W1/long-name', [on('W1', 2)]],
    ['W2/long-name', [on('W2', 5)]],
    ['W2/both-forms', [on('W2', 5)]],
    ['W2/incomplete-alone', [on('W2', 5)]],
    ['W2/module-unresolved', [on('W2', 8)]],
    ['W3c/keys', [on('W3c', 18)]],
    ['W3d/group-names', [on('W3d', 15)]],
    ['W4/ordered-repeat', [on('W4', 14)]],
    ['W4/set-order', [on('W4', 18)]],
    ['W5/empty-list', [on('W5', 12)]],
    ['W7/unreachable', [on('W7', 4)]],
    ['W10/later-dependency', [on('W10', 5)]],
    ['W3/root', [placed('W3', 'workspace', 0), placed('W3b', 'workspace', 0)]],
    ['W8/alike-groups', [placed('W3d', 'member', 0), placed('W8', 'dependencyGroup', 2)]],
    ['W8/equal-packages', [placed('W8', 'package', 1), placed('W8', 'dependency', 4), placed('W8', 'dependency', 5)]],
    [
      'W12/same-ends',
      [
        placed('W12', 'replacement', 0),
        placed('W12', 'dependencyGroup', 1),
        placed('W7', 'package', 0),
        placed('W7', 'dependency', 4),
        placed('W7', 'dependency', 5),
      ],
    ],
    ['W12/other-package', [placed('W12', 'replacement', 0), placed('W7', 'dependency', 5)]],
    [
      'W14/no-workspace',
      [
        placed('W14', 'producer', 0),
        ...Object.entries({ package: 5, dependency: 6, replacement: 1, dependencyGroup: 3, member: 3, workspace: 1 }).flatMap(
          ([kind, size]) => Array.from({ length: size }, (_, at) => placed('W7', kind, at)),
        ),
      ],
    ],
  ])
  const cases: ValidateCase[] = [
    { name: 'valid', document: valid, expected: [] },
    { name: 'valid-without-lockfile-form', document: valid, expected: [], lockfileForm: false },
    { name: 'valid/unknown-member', document: { ...valid, x: [1] }, expected: [] },
    { name: 'W0/spec', document: { ...valid, spec: 'other' }, expected: ['W0'] },
    { name: 'W0/list', document: [valid], expected: ['W0'] },
    { name: 'E5/version', document: { ...valid, version: 2 }, expected: ['E5'] },
    { name: 'E5/no-version', document: rewritten(valid, members => members.filter(([name]) => name !== 'version')), expected: ['E5'] },
    {
      name: 'W11/block-order',
      document: rewritten(valid, members => {
        const at = members.findIndex(([name]) => name === packages)
        const moved = members[at]
        return moved ? [...members.slice(0, at), ...members.slice(at + 1), moved] : members
      }),
      expected: ['W11'],
    },
    {
      name: 'W11/header-after-block',
      document: rewritten(valid, members => [...members.filter(([name]) => name !== 'version'), ['version', 1]]),
      expected: ['W11'],
    },
    { name: 'W11/block-not-a-list', document: { ...valid, [dependencies]: { ...block(dependencies) } }, expected: ['W11'] },
    {
      name: 'W11/empty-block',
      document: rewritten(valid, members => members.flatMap(member => (member[0] === dependencies ? [member, [replacements, []]] : member[0] === replacements ? [] : [member]))),
      expected: ['W11'],
    },
    { name: 'E3/not-an-object', document: { ...valid, [packages]: [...block(packages), 'text'] }, expected: ['E3'] },
    { name: 'E3/unknown-key', document: edited({ 5: set({ x: 1 }) }), expected: [] },
    { name: 'W1/target', document: patched(dependencies, 0, { p: block(packages).length }), expected: ['W1'] },
    { name: 'W1/long-name', document: { ...valid, [packages]: block(packages).map((record, at) => (at === 2 && isObject(record) ? { id: record['i'] } : record)) }, expected: ['W1'] },
    { name: 'W2/long-name', document: { ...valid, [dependencies]: block(dependencies).map((record, at) => (at === 0 && isObject(record) ? { package: record['p'] } : record)) }, expected: ['W2'] },
    { name: 'W2/both-forms', document: edited({ 5: set({ member: 15 }) }), expected: ['W2'] },
    { name: 'W2/incomplete-alone', document: edited({ 5: set({ incomplete: true }) }), expected: ['W2'] },
    { name: 'W2/module-unresolved', document: edited({ 8: set({ unresolved: true }) }), expected: ['W2'] },
    { name: 'W3/root', document: edited({ 18: set({ root: 15, members: [17, 16] }) }), expected: ['W3', 'W3b'] },
    { name: 'W3c/keys', document: edited({ 16: set({ key: 'org.example:a' }) }), expected: ['W3c'] },
    { name: 'W3d/group-names', document: edited({ 14: set({ name: 'main', unresolved: true }) }), expected: ['W3d'] },
    { name: 'W4/ordered-repeat', document: edited({ 14: set({ direct: [6, 6] }) }), expected: ['W4'] },
    {
      name: 'W4/set-order',
      document: edited({ 18: set({ unreached: [9, 5] }) }),
      expected: ['W4'],
      lockfileForm: false,
    },
    { name: 'W5/empty-list', document: edited({ 12: set({ direct: [6], replacements: [] }) }), expected: ['W5'] },
    { name: 'W7/unreachable', document: edited({ 15: without('package') }), expected: ['W7'] },
    { name: 'W8/alike-groups', document: edited({ 14: set({ name: 'main' }) }), expected: ['W3d', 'W8'] },
    { name: 'W8/equal-packages', document: edited({ 0: set({ id: 'pkg:maven/com.google.guava/failureaccess@1.0.2?type=jar' }) }), expected: ['W8'] },
    { name: 'W10/later-dependency', document: edited({ 5: set({ dependsOn: [10] }) }), expected: ['W10'] },
    { name: 'W12/same-ends', document: edited({ 11: set({ to: 6 }) }), expected: ['W12', 'W7'] },
    { name: 'W12/other-package', document: edited({ 11: set({ to: 9 }) }), expected: ['W12', 'W7'] },
    { name: 'W14/no-workspace', document: edited({ 19: without('workspaces') }), expected: ['W14', 'W7'] },
  ]
  return cases.map(each => {
    const problems = places.get(each.name)
    return problems === undefined ? each : { ...each, problems }
  })
}

// RS §10 with `example.affects` and `example.hash` on its packages, as the reference writes them.
function exampleWith(affects: readonly unknown[], hashes: readonly unknown[] = []): Doc {
  const { graph, scoped } = exampleParts()
  return JSON.parse(
    writtenDocument(
      'example',
      graph,
      [referenceOverlayRecord('example.affects', [], affects, true), referenceOverlayRecord('example.hash', [], hashes, false)],
      scoped,
    ),
  )
}

type Edit = (record: Record<string, unknown>) => unknown

function named(block: GraphRecordBlock, record: unknown): Record<string, unknown> {
  const names = new Map([...block.keys].map(([name, key]) => [key, name]))
  return isObject(record) ? Object.fromEntries(Object.entries(record).map(([key, value]) => [names.get(key) ?? key, value])) : {}
}

function blockOf(doc: Doc, block: GraphRecordBlock): unknown[] {
  const found = doc[block.key]
  return Array.isArray(found) ? found : []
}

// `doc` with each overlay record `edits` names changed, or dropped where its edit gives undefined;
// `chunks` after its chunks and `scoped` after its scoped records, each naming its overlay's
// declaration. Records are given and edited by their members' names.
function editedOverlays(
  doc: Doc,
  edits: Readonly<Record<string, Edit>>,
  { chunks = [], scoped = [] }: { chunks?: readonly Record<string, unknown>[]; scoped?: readonly Record<string, unknown>[] } = {},
): Doc {
  const { overlays, chunks: chunkBlock } = MICRO_SBOM_SPEC
  const records = blockOf(doc, overlays).map(record => named(overlays, record))
  const ownerOf = (record: Record<string, unknown>) => String(record['name']).split('/')[0]
  const declarations = new Map(
    records.flatMap(record => {
      const declaration = record['declaration']
      return declaration === undefined ? [] : [[ownerOf(record), declaration]]
    }),
  )
  const declared = (record: Record<string, unknown>) => {
    const declaration = declarations.get(ownerOf(record))
    return declaration === undefined ? record : { ...record, declaration }
  }
  const edited = records.flatMap(record => {
    const edit = edits[String(record['name'])]
    if (!edit) {
      return [record]
    }
    const changed = edit({ ...record })
    return changed === undefined ? [] : [changed]
  })
  const keyed = (block: GraphRecordBlock, record: unknown) =>
    isObject(record) ? graphKeyedRecord(block, record) : record
  const replaced: [string, unknown][] = [
    [chunkBlock.key, [...blockOf(doc, chunkBlock), ...chunks.map(record => keyed(chunkBlock, declared(record)))]],
    [overlays.key, [...edited, ...scoped.map(declared)].map(record => keyed(overlays, record))],
  ]
  const kept = Object.entries(doc).filter(([key]) => key !== chunkBlock.key && key !== overlays.key)
  return Object.fromEntries([...kept, ...replaced].filter(([, value]) => !Array.isArray(value) || value.length > 0))
}

// The index the first of chunks added to `doc` takes.
function chunkCount(doc: Doc): number {
  return blockOf(doc, MICRO_SBOM_SPEC.chunks).length
}

const set = (fields: Record<string, unknown>) => (record: Record<string, unknown>) => ({ ...record, ...fields })

function undeclared(doc: Doc): unknown[] {
  const { overlays } = MICRO_SBOM_SPEC
  return blockOf(doc, overlays).filter(record => named(overlays, record)['declaration'] === undefined)
}

// A scoped record giving every package of the example the one value `entry`.
function packageRecord(name: string, declaration: number, entry: unknown): Record<string, unknown> {
  return graphKeyedRecord(MICRO_SBOM_SPEC.overlays, { at: [0], declaration, entries: [entry], name, scope: [], subjects: 5 })
}

// Two types named T, one used through A, each by its own overlay.
function typesOfOneName(doc: Doc): Doc {
  const { declarations, overlays } = MICRO_SBOM_SPEC
  return {
    ...doc,
    [declarations.key]: [
      { name: 'T', value: { type: 'natural' } },
      { name: 'T', value: { type: 'string' } },
      { name: 'A', uses: [0], value: { ref: 'T' } },
      { name: 'example.label', subject: 'package', uses: [1], value: { ref: 'T' } },
      { name: 'example.count', subject: 'package', uses: [2], value: { ref: 'A' } },
    ].map((record: Record<string, unknown>) => graphKeyedRecord(declarations, record)),
    [overlays.key]: [...undeclared(doc), packageRecord('example.label', 3, 'x'), packageRecord('example.count', 4, 7)],
  }
}

// Declared overlays named as a built-in and as each other, so §3a keys them by declaration indices
// that differ from the order their records are read in; declaration 4 repeats 2 (W8).
function namesClash(doc: Doc): Doc {
  const { declarations, overlays } = MICRO_SBOM_SPEC
  const label = { name: 'example.label', subject: 'package', value: { type: 'string' } }
  return {
    ...doc,
    [declarations.key]: [
      { name: 'T', value: { type: 'natural' } },
      { name: 'environment', subject: 'package', value: { type: 'string' } },
      label,
      { name: 'example.label', subject: 'package', uses: [0], value: { ref: 'T' } },
      label,
    ].map((record: Record<string, unknown>) => graphKeyedRecord(declarations, record)),
    [overlays.key]: [
      ...undeclared(doc),
      packageRecord('example.label', 3, 7),
      packageRecord('example.label', 4, 'x'),
      packageRecord('environment', 1, 'y'),
    ],
  }
}

// `doc` with its declarations, by their members' names, as `edit` gives them, and `scoped` after its scoped records.
function declaring(
  doc: Doc,
  edit: (records: Record<string, unknown>[]) => Record<string, unknown>[],
  scoped: readonly Record<string, unknown>[] = [],
): Doc {
  const { declarations, overlays } = MICRO_SBOM_SPEC
  const records = edit(blockOf(doc, declarations).map(record => named(declarations, record)))
  return {
    ...doc,
    [declarations.key]: records.map(record => graphKeyedRecord(declarations, record)),
    [overlays.key]: [...blockOf(doc, overlays), ...scoped.map(record => graphKeyedRecord(overlays, record))],
  }
}

// Each break of O1 a declaration alone makes, on the example's declarations: 0 the shared
// `example.advisory`, 1 the overlay `example.affects` using it.
function declarationCases(valid: Doc): ValidateCase[] {
  const at = (index: number, edit: (record: Record<string, unknown>) => Record<string, unknown>) => (records: Record<string, unknown>[]) =>
    records.map((record, each) => (each === index ? edit(record) : record))
  const without = (member: string) => (record: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(record).filter(([name]) => name !== member))
  const adding = (...added: Record<string, unknown>[]) => (records: Record<string, unknown>[]) => [...records, ...added]
  const affectsRecord = (declaration: number) => ({ at: [0], declaration, entries: ['x'], name: 'example.t', scope: [], subjects: 5 })
  const cases: [string, Doc][] = [
    ['no-name', declaring(valid, at(1, without('name')))],
    ['slash-name', declaring(valid, at(1, set({ name: 'example/affects' })))],
    ['hash-name', declaring(valid, at(1, set({ name: 'example.affects#1' })))],
    ['no-subject-kind', declaring(valid, at(1, set({ subject: 7 })))],
    ['false-flag', declaring(valid, at(1, set({ repeatable: false })))],
    ['repeatable-type', declaring(valid, at(0, set({ repeatable: true })))],
    ['shared-overlay', declaring(valid, at(1, set({ shared: true })))],
    ['uses-empty', declaring(valid, at(1, set({ uses: [] })))],
    ['uses-later', declaring(valid, at(1, set({ uses: [1] })))],
    ['uses-text', declaring(valid, at(1, set({ uses: ['0'] })))],
    [
      'uses-overlay',
      declaring(valid, adding({ name: 'example.t', subject: 'package', uses: [1], value: { ref: 'example.affects' } })),
    ],
    [
      'uses-one-name-twice',
      declaring(
        valid,
        adding(
          { name: 'T', value: { type: 'natural' } },
          { name: 'T', value: { type: 'string' } },
          { name: 'example.t', subject: 'package', uses: [2, 3], value: { ref: 'T' } },
        ),
      ),
    ],
    ['uses-descending', declaring(valid, adding({ name: 'T', value: { type: 'natural' } }, { name: 'U', uses: [2, 0], value: { ref: 'T' } }))],
    ['type-uncompiled', declaring(valid, at(1, set({ value: { type: 'list' } })))],
    ['use-unnamed', declaring(valid, at(1, set({ value: { type: 'string' } })))],
    [
      'single-valued-union',
      declaring(
        valid,
        adding({
          name: 'example.t',
          subject: 'package',
          value: { alternatives: { a: { type: 'string' }, b: { type: 'natural' } }, type: 'union' },
        }),
      ),
    ],
    [
      'other-spelling',
      declaring(
        valid,
        at(
          0,
          set({
            value: {
              properties: { id: { type: 'string' }, summary: { type: 'string' } },
              required: ['summary', 'id'],
              type: 'object',
            },
          }),
        ),
      ),
    ],
    [
      'built-in',
      declaring(valid, adding({ name: 'environment', subject: 'workspace', value: { type: 'map', values: { type: 'string' } } })),
    ],
    ['type-with-records', declaring(valid, adding({ name: 'example.t', value: { type: 'string' } }), [affectsRecord(2)])],
    ['unnamed', declaring(valid, adding({ name: 'example.t', value: { type: 'string' } }))],
  ]
  return cases.map(([name, document]) => ({ name: `O1/declaration-${name}`, document, expected: ['O1'] }))
}

// A shared map type with two entries, the second with no value: held by the type's
// second item, held by no value, or by no item.
function unheldMapEntry(doc: Doc, heldByItem: boolean): Doc {
  const { declarations, overlays } = MICRO_SBOM_SPEC
  const items = heldByItem ? [[0], [1]] : [[0]]
  const records: Record<string, unknown>[] = [
    { declaration: 0, entries: items, name: 'example.env', scope: [], subjects: items.length },
    { declaration: 0, entries: ['a', 'b'], name: 'example.env//key', scope: [], subjects: 2 },
    { at: [0], declaration: 0, entries: ['1'], name: 'example.env//value', scope: [], subjects: 2 },
    { at: [0], declaration: 1, entries: [[0]], name: 'example.envs', scope: [], subjects: 5 },
  ]
  return {
    ...doc,
    [declarations.key]: [
      { name: 'example.env', shared: true, value: { type: 'map', values: { type: 'string' } } },
      { name: 'example.envs', repeatable: true, subject: 'package', uses: [0], value: { ref: 'example.env' } },
    ].map((record: Record<string, unknown>) => graphKeyedRecord(declarations, record)),
    [overlays.key]: [...undeclared(doc), ...records.map(record => graphKeyedRecord(overlays, record))],
  }
}

// A map of json values whose second entry has no value: the json type refuses it too.
function jsonMapEntryNoValue(doc: Doc): Doc {
  const { declarations, overlays } = MICRO_SBOM_SPEC
  const records: Record<string, unknown>[] = [
    { at: [0], declaration: 0, entries: [[0, 1]], name: 'example.vars', scope: [], subjects: 5 },
    { declaration: 0, entries: ['a', 'b'], name: 'example.vars//key', scope: [], subjects: 2 },
    { at: [0], declaration: 0, entries: [{ x: 1 }], name: 'example.vars//value', scope: [], subjects: 2 },
  ]
  return {
    ...doc,
    [declarations.key]: [graphKeyedRecord(declarations, { name: 'example.vars', subject: 'package', value: { type: 'map', values: { type: 'json' } } })],
    [overlays.key]: [...undeclared(doc), ...records.map(record => graphKeyedRecord(overlays, record))],
  }
}

function overlayCases(): ValidateCase[] {
  const at = (position: number, value: unknown) => [undefined, undefined, undefined, undefined, undefined].map((none, each) => (each === position ? value : none))
  const flaw = (fields: Record<string, unknown> = {}) => ({ id: 'EX-1', summary: 'A flaw', ...fields })
  const valid = exampleWith(at(2, [flaw({ aliases: ['a', 'b'] })]))
  const two = exampleWith([[flaw()], undefined, [flaw({ id: 'EX-2' })], undefined, undefined])
  const many = words('alias-', 400)
  const chunked = exampleWith(at(2, [flaw({ aliases: many })]))
  const sharedChunks = exampleWith(at(2, [flaw({ aliases: many }), flaw({ id: 'EX-2', aliases: many })]))
  const chunkNames = blockOf(chunked, MICRO_SBOM_SPEC.chunks).map(record => named(MICRO_SBOM_SPEC.chunks, record)['name'])
  if (!chunkNames.includes('example.advisory/aliases/value/chunk')) {
    throw new Error('The chunk cases need aliases the reference writes in chunks')
  }
  if (chunkCount(sharedChunks) !== chunkCount(chunked)) {
    throw new Error('The shared chunk case needs both advisories to read one chunk tree')
  }
  const aliasesChunk = (value: unknown) => ({ name: 'example.advisory/aliases/value/chunk', value })
  const numbers = (count: number) => Array.from({ length: count }, (_, each) => each)
  const nine = exampleWith(at(2, [flaw({ aliases: words('a', 9) })]))
  const ninePlaced = (value: unknown) => set({ entries: [value] })
  const hashes = exampleWith([], at(1, { alg: 'SHA-1', content: 'ab01' }).map((value, each) => (each === 2 ? { alg: 'X', content: 'Not hex' } : value)))
  const { declarations, chunks } = MICRO_SBOM_SPEC
  const affects = blockOf(valid, MICRO_SBOM_SPEC.overlays)
    .map(record => named(MICRO_SBOM_SPEC.overlays, record))
    .find(record => record['name'] === 'example.affects')
  const appended = (doc: Doc, record: Record<string, unknown>): Doc => ({
    ...doc,
    [MICRO_SBOM_SPEC.overlays.key]: [...blockOf(doc, MICRO_SBOM_SPEC.overlays), graphKeyedRecord(MICRO_SBOM_SPEC.overlays, record)],
  })
  // A second advisory, which no value of the document's declared overlays holds.
  const unheldSecond = {
    'example.advisory/aliases': set({ at: [0], subjects: 2 }),
    'example.advisory/id': set({ entries: ['EX-1', 'EX-2'], subjects: 2 }),
    'example.advisory/summary': set({ entries: ['A flaw', 'A flaw'], subjects: 2 }),
  }
  const cases: ValidateCase[] = [
    { name: 'O/valid', document: valid, expected: [] },
    { name: 'O/valid-chunked', document: chunked, expected: [] },
    { name: 'O/valid-chunks-shared', document: sharedChunks, expected: [] },
    { name: 'O/valid-hashes', document: hashes, expected: [] },
    {
      name: 'O/shared-unheld',
      document: editedOverlays(valid, unheldSecond),
      expected: [],
    },
    {
      name: 'O/shared-held-by-skipped',
      document: editedOverlays(valid, unheldSecond, { scoped: [{ at: [0], entries: [[1]], name: 'example.unknown', scope: [], subjects: 5 }] }),
      expected: [],
    },
    { name: 'O/small-in-place', document: nine, expected: [] },
    { name: 'O1/space-scope', document: editedOverlays(valid, { 'example.advisory/id': set({ scope: [0] }) }), expected: ['O1'] },
    {
      name: 'O1/space-twice',
      document: editedOverlays(valid, {}, { scoped: [{ entries: ['EX-1'], name: 'example.advisory/id', scope: [], subjects: 1 }] }),
      expected: ['O1'],
    },
    {
      name: 'O1/unknown-spot',
      document: editedOverlays(valid, {}, { scoped: [{ entries: ['x'], name: 'example.advisory/nope', scope: [], subjects: 1 }] }),
      expected: ['O1'],
    },
    { name: 'O2/space-count', document: editedOverlays(valid, { 'example.advisory/summary': set({ entries: ['A flaw', 'B'], subjects: 2 }) }), expected: ['O2'] },
    { name: 'O2/entries-short', document: editedOverlays(valid, { 'example.affects': set({ at: undefined, entries: [[0], [0], [0], [0]] }) }), expected: ['O2'] },
    {
      name: 'O2/entries-with-column',
      document: editedOverlays(valid, { 'example.affects': set({ at: undefined, entries: [[0], [0], [0], [0], [0]], column: '00000' }) }),
      expected: ['O2'],
    },
    { name: 'O/valid-every-subject', document: editedOverlays(valid, { 'example.affects': set({ at: undefined, entries: [[0], [0], [0], [0], [0]] }) }), expected: [] },
    { name: 'O3/shared-member-type', document: editedOverlays(valid, { 'example.advisory/id': set({ entries: [7] }) }), expected: ['O3'] },
    { name: 'O3/item-order', document: editedOverlays(two, { 'example.advisory/id': set({ entries: ['EX-2', 'EX-1'] }) }), expected: ['O3'] },
    { name: 'O3/item-range', document: editedOverlays(valid, { 'example.affects': set({ entries: [[3]] }) }), expected: ['O3'] },
    { name: 'O3/unheld-item', document: editedOverlays(valid, { 'example.advisory/aliases/': set({ entries: ['a', 'b', 'c'], subjects: 3 }) }), expected: ['O3'] },
    { name: 'O3/union-both', document: editedOverlays(hashes, { 'example.hash/content/text': set({ at: undefined, entries: ['Text', 'Not hex'] }) }), expected: ['O3'] },
    { name: 'O3/union-later', document: editedOverlays(hashes, { 'example.hash/content/text': set({ entries: ['cafe'] }) }), expected: ['O3'] },
    { name: 'O3/hex-spelling', document: editedOverlays(hashes, { 'example.hash/content/hex': set({ entries: ['qwE'] }) }), expected: ['O3'] },
    { name: 'O3/hex-empty', document: editedOverlays(hashes, { 'example.hash/content/hex': set({ entries: [''] }) }), expected: ['O3'] },
    { name: 'O4/inline-long', document: editedOverlays(chunked, { 'example.advisory/aliases': set({ entries: [numbers(400)] }) }), expected: ['O4'] },
    {
      name: 'O4/short-chunk',
      document: editedOverlays(nine, { 'example.advisory/aliases': ninePlaced(chunkCount(nine)) }, { chunks: [aliasesChunk([0, 1])] }),
      expected: ['O4'],
    },
    {
      name: 'O4/small-chunk',
      document: editedOverlays(nine, { 'example.advisory/aliases': ninePlaced(chunkCount(nine)) }, { chunks: [aliasesChunk(numbers(9))] }),
      expected: ['O4'],
    },
    {
      name: 'O4/other-split',
      document: editedOverlays(
        chunked,
        { 'example.advisory/aliases': ninePlaced(chunkCount(chunked) + 2) },
        {
          chunks: [
            aliasesChunk(numbers(200)),
            aliasesChunk(numbers(400).slice(200)),
            { name: 'example.advisory/aliases/value/chunks', value: [chunkCount(chunked), chunkCount(chunked) + 1] },
          ],
        },
      ),
      expected: ['O4'],
    },
    { name: 'O4/no-chunk', document: editedOverlays(chunked, { 'example.advisory/aliases': ninePlaced(chunkCount(chunked)) }), expected: ['O4'] },
    { name: 'W8/declaration-twice', document: { ...valid, [declarations.key]: [...blockOf(valid, declarations), blockOf(valid, declarations)[0]] }, expected: ['W8'] },
    { name: 'W8/chunk-twice', document: editedOverlays(chunked, {}, { chunks: [named(chunks, blockOf(chunked, chunks)[0])] }), expected: ['W8'] },
    { name: 'O3/chunk-no-value', document: editedOverlays(chunked, {}, { chunks: [{ name: 'example.advisory/aliases/value/chunk' }] }), expected: ['O3'] },
    { name: 'O1/chunk-of-no-list', document: editedOverlays(valid, {}, { chunks: [{ name: 'example.advisory/id', value: ['x'] }] }), expected: ['O1'] },
    { name: 'O1/no-scope', document: editedOverlays(valid, { 'example.affects': set({ scope: undefined }) }), expected: ['O1'] },
    { name: 'O1/scope-twice', document: editedOverlays(valid, {}, { scoped: affects ? [affects] : [] }), expected: ['O1'] },
    { name: 'O1/scope-no-subject', document: editedOverlays(valid, { 'example.affects': set({ scope: [9] }) }), expected: ['O1'] },
    { name: 'O2/scope-count', document: editedOverlays(valid, { 'example.affects': set({ subjects: 4 }) }), expected: ['O2'] },
    { name: 'O3/value-refused', document: editedOverlays(valid, { 'example.affects': set({ entries: [[0, 0]] }) }), expected: ['O3'] },
    { name: 'O1/declaration-no-index', document: appended(valid, { ...affects, declaration: 99 }), expected: ['O1'] },
    { name: 'O2/column-past-subjects', document: editedOverlays(valid, { 'example.advisory/id': set({ entries: undefined, column: '0', subjects: 1e21, values: ['EX-1'] }) }), expected: ['O2'] },
    { name: 'O1/declared-as-other', document: editedOverlays(valid, { 'example.affects': set({ name: 'example.other' }) }), expected: ['O1'] },
    { name: 'E5/listed-version', document: { ...valid, version: 2 }, expected: ['E5'] },
    {
      name: 'O/undeclared-skipped',
      document: editedOverlays(valid, {}, { scoped: [{ at: [0], entries: ['x'], name: 'example.unknown', scope: [], subjects: 5 }] }),
      expected: [],
    },
    { name: 'O/types-of-one-name', document: typesOfOneName(valid), expected: [] },
    { name: 'O/names-clash', document: namesClash(valid), expected: ['W8'] },
    {
      name: 'O/built-in-unregistered',
      document: editedOverlays(valid, {}, { scoped: [{ entries: ['text/plain'], name: 'cyclonedx.mime-type', scope: [0, 0], subjects: 1 }] }),
      expected: [],
    },
    { name: 'O3/map-entry-unused', document: unheldMapEntry(valid, false), expected: ['O3'] },
    { name: 'O3/map-entry-in-unheld-item', document: unheldMapEntry(valid, true), expected: ['O3'] },
    {
      name: 'O3/map-entry-no-value',
      document: editedOverlays(valid, { 'environment//value': set({ at: [0], entries: ['21.0.3'] }) }),
      expected: ['O3'],
    },
    { name: 'O3/json-map-entry-no-value', document: jsonMapEntryNoValue(valid), expected: ['O3'] },
    ...declarationCases(valid),
  ]
  return cases.map(each => ({ ...each, registry: 'example' }))
}

function validateLine({ name, document, expected, lockfileForm, registry, problems }: ValidateCase): string {
  return JSON.stringify({
    name,
    from: 'construction',
    registry: registry ?? 'micro-sbom',
    ...(lockfileForm === undefined ? {} : { options: { lockfileForm } }),
    document,
    expected: [...expected].sort(),
    ...(problems === undefined ? {} : { problems }),
  })
}

type TextAnswer = { readonly refused: string } | { readonly rules: readonly string[] }

type TextCase = {
  readonly name: string
  readonly from?: CorpusFrom
  readonly text: string
  readonly expected: TextAnswer
  // Null for text that is no JSON, which parses to no value.
  readonly parsed?: TextAnswer | null
}

// RS §10's text with members after its version, and the first package's id, as written here.
async function textCases(): Promise<TextCase[]> {
  const valid = laidOut(MICRO_SBOM_SPEC, exampleDoc())
  const doc = JSON.stringify(valid)
  const version = `"version":${MICRO_SBOM_SPEC.version}`
  const id = '"pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar"'
  if (!doc.includes(version) || !doc.includes(id)) {
    throw new Error('The text cases need RS §10 as written')
  }
  const text = (members: string, value = id) => doc.replace(version, `${version}${members}`).replace(id, value)
  const refused = (problem: string) => ({ refused: `Document text: ${problem}` })
  const accepted = { rules: [] }
  const beyond = "has a number beyond binary64's range"
  // The document object is at depth 1.
  const nested = (depth: number) => `,"n":${'['.repeat(depth - 1)}1${']'.repeat(depth - 1)}`
  const deep = `nests deeper than ${GRAPH_MAX_DEPTH}`
  const { declarations, overlays } = MICRO_SBOM_SPEC
  const flag = graphKeyedRecord(declarations, { name: 'example.flag', subject: 'producer', value: { type: 'true' } })
  const flagged = graphKeyedRecord(overlays, { declaration: 0, entries: [true], name: 'example.flag', scope: [], subjects: 1 })
  const withFlag = (order: (members: [string, unknown][]) => [string, unknown][]) =>
    JSON.stringify(
      rewritten({ ...valid, [declarations.key]: [flag], [overlays.key]: [...blockOf(valid, overlays), flagged] }, order),
    )
  const moved = (name: string, after: string) => (members: [string, unknown][]) => {
    const found = members.find(([each]) => each === name)
    const rest = members.filter(([each]) => each !== name)
    const at = rest.findIndex(([each]) => each === after)
    return found ? [...rest.slice(0, at + 1), found, ...rest.slice(at + 1)] : members
  }
  const producers = MICRO_SBOM_SPEC.kinds[MICRO_SBOM_SPEC.kindIndex.get('producer') ?? -1]?.blockKey ?? 'producer'
  return [
    { name: 'blocks/declaration', text: withFlag(moved(declarations.key, producers)), expected: accepted },
    {
      name: 'blocks/declaration-after-overlay',
      text: withFlag(moved(declarations.key, overlays.key)),
      expected: { rules: ['W11'] },
    },
    {
      name: 'blocks/producer-after-declaration',
      text: withFlag(members => moved(producers, declarations.key)(moved(declarations.key, producers)(members))),
      expected: { rules: ['W11'] },
    },
    { name: 'valid/escaped-pair', text: text('', '"pkg:generic/a\\ud83d\\ude00@1"'), expected: accepted },
    { name: 'valid/largest-number', text: text(',"n":-1.7976931348623157e308'), expected: accepted },
    { name: 'valid/underflow', text: text(',"n":1e-400'), expected: accepted },
    { name: 'valid/long-number', text: text(`,"n":1${'0'.repeat(308)}`), expected: accepted },
    { name: 'valid/deepest', text: text(nested(GRAPH_MAX_DEPTH)), expected: accepted },
    { name: 'valid/range-edges', text: text('', '"pkg:generic/\\ufdcf\\ufdf0@1"'), expected: accepted },
    { name: 'lone-surrogate', text: text('', '"pkg:generic/\\ud800@1"'), expected: refused('has a lone surrogate') },
    { name: 'lone-surrogate/low', text: text('', '"pkg:generic/\\udc00@1"'), expected: refused('has a lone surrogate') },
    { name: 'lone-surrogate/reversed', text: text('', '"pkg:generic/\\ude00\\ud83d@1"'), expected: refused('has a lone surrogate') },
    { name: 'lone-surrogate/name', text: text(',"\\udfff":1'), expected: refused('has a lone surrogate') },
    { name: 'noncharacter/escaped', text: text('', '"pkg:generic/\\uffff@1"'), expected: refused('has noncharacter U+FFFF') },
    {
      name: 'noncharacter/escaped-pair',
      text: text('', '"pkg:generic/\\udbff\\udfff@1"'),
      expected: refused('has noncharacter U+10FFFF'),
    },
    {
      name: 'noncharacter/after-pair',
      text: text('', '"pkg:generic/\\ud83d\\ude00\\ufdef@1"'),
      expected: refused('has noncharacter U+FDEF'),
    },
    { name: 'noncharacter/raw-name', text: text(',"\u{1fffe}":1'), expected: refused('has noncharacter U+1FFFE') },
    { name: 'number/exponent', text: text(',"n":-1e400'), expected: refused(beyond) },
    { name: 'number/digits', text: text(`,"n":1${'0'.repeat(309)}`), expected: refused(beyond) },
    { name: 'first-in-order', text: text(',"n":1e400', '"\\ud800"'), expected: refused(beyond) },
    { name: 'depth', text: text(nested(GRAPH_MAX_DEPTH + 1)), expected: refused(deep) },
    { name: 'depth/first-in-order', text: text(nested(GRAPH_MAX_DEPTH + 1), '"\\ud800"'), expected: refused(deep) },
    { name: 'text-before-rules', text: text(',"n":1e400', '1'), expected: refused(beyond) },
    {
      name: 'duplicate-name',
      text: text(`,${version}`),
      expected: refused('duplicate member "version"'),
      parsed: accepted,
    },
    {
      name: 'duplicate-name/escaped',
      text: text(`,"\\u0076ersion":${MICRO_SBOM_SPEC.version}`),
      expected: refused('duplicate member "version"'),
      parsed: accepted,
    },
    await noJson('no-json/empty', ''),
    await noJson('no-json/truncated', doc.slice(0, -1)),
    await noJson('no-json/trailing', `${doc}x`),
    await noJson('no-json/before-rules', text('', '1').slice(0, -1)),
  ]
}

// The message is the engine's parser's, so it is taken from the engine.
async function noJson(name: string, text: string): Promise<TextCase> {
  const read = graphCoreProblems(MICRO_SBOM_SPEC, new TextEncoder().encode(text))
  const error = await rejection(read)
  if (!(error instanceof GraphTextError) || !error.message.startsWith('Document text: is no JSON: ')) {
    throw new Error(`The text case ${name} is refused otherwise than as no JSON`)
  }
  return { name, from: 'snapshot', text, expected: { refused: error.message }, parsed: null }
}

type RoundTrip = {
  readonly name: string
  readonly from: CorpusFrom
  readonly micrograph: string
  readonly macrograph: string
  readonly registry: CorpusRegistryName
}

function examplesMacrograph(): string {
  const section = readFileSync(new URL('../../docs/micro-sbom.md', import.meta.url), 'utf8')
  const block = matched(/The same document as a macrograph.*?```json\n(.*?)```/s, section)
  return block
}

const EXAMPLES = ['single-project', 'workspace-modules', 'dependency-groups', 'replacement', 'cycle', 'shared-type', 'composition']

async function roundTrips(): Promise<{ cases: RoundTrip[]; files: Generated[] }> {
  const files: Generated[] = []
  const cases: RoundTrip[] = []
  const add = async (name: string, from: CorpusFrom, registry: CorpusRegistryName, micrograph: string, macrograph: string) => {
    const problems = await validateMicroSBOM(compactDocument(micrograph), CORPUS_REGISTRIES[registry])
    if (problems.length) {
      throw new Error(`Round trip ${name} breaks ${problems.map(problem => problem.rule).join(', ')}`)
    }
    files.push({ path: `format/micrographs/${name}.json`, text: micrograph })
    files.push({ path: `format/macrographs/${name}.json`, text: macrograph })
    cases.push({ name, from, registry, micrograph: name, macrograph: name })
  }
  await add('spec-example', 'docs', 'micro-sbom', documentLines(JSON.parse(example('micro-sbom.md'))), examplesMacrograph())
  for (const name of EXAMPLES) {
    const read = (file: string) => readFileSync(new URL(`../../examples/${name}/${file}`, import.meta.url), 'utf8')
    await add(`example-${name}`, 'snapshot', name === 'shared-type' || name === 'dependency-groups' ? 'example' : 'micro-sbom', read('micrograph.json'), read('macrograph.json'))
  }
  for (const seed of [1, 2, 3, 4]) {
    const overlays = await withValues((await lockfileDocument(seed, 1 + (seed % 2), seed % 2 === 0)).written, seed)
    const micrograph = await exportedText(overlays, { encoding: 'micrograph' })
    const macrograph = await exportedText(overlays, { encoding: 'macrograph' })
    await add(`generated-${seed}`, 'snapshot', 'test', documentLines(JSON.parse(micrograph)), macrograph)
  }
  return { cases, files }
}

// App reads alpha, which brings in beta; lib reads the same alpha with a beta that brings in gamma,
// by a replacement.
function lockfileRecords(): Record<string, unknown>[] {
  return [
    { type: 'package', id: 'alpha@1' },
    { type: 'package', id: 'beta@1' },
    { type: 'package', id: 'gamma@1' },
    { type: 'dependency', package: 2 },
    { type: 'dependency', package: 1 },
    { type: 'dependency', package: 1, dependsOn: [3] },
    { type: 'dependency', package: 0, dependsOn: [4] },
    { type: 'replacement', from: 4, to: 5 },
    { type: 'dependencyGroup', name: 'main', direct: [6] },
    { type: 'dependencyGroup', name: 'main', direct: [6], replacements: [7] },
    { type: 'member', key: 'app', dependencyGroups: [8] },
    { type: 'member', key: 'lib', dependencyGroups: [9] },
    { type: 'workspace', root: 10, members: [10, 11] },
    { type: 'producer', tool: 'example', workspaces: [12] },
  ]
}

// Lib's group has an alpha of its own in place of the replacement, so the trees are not in lockfile form.
function copiedTreeRecords(): Record<string, unknown>[] {
  const records = lockfileRecords()
  records.splice(
    7,
    3,
    { type: 'dependency', package: 0, dependsOn: [5] },
    { type: 'dependencyGroup', name: 'main', direct: [6] },
    { type: 'dependencyGroup', name: 'main', direct: [7] },
  )
  return records
}

// App reads alpha, which brings in beta; delta, which no group reads, is listed as unreached, and
// app declares it where `declared`.
async function unreachedDelta(declared: boolean): Promise<Doc> {
  const doc = laidOut(MICRO_SBOM_SPEC, [
    { type: 'package', id: 'alpha@1' },
    { type: 'package', id: 'beta@1' },
    { type: 'package', id: 'delta@1' },
    { type: 'dependency', package: 1 },
    { type: 'dependency', package: 0, dependsOn: [3] },
    { type: 'dependency', package: 2 },
    { type: 'dependencyGroup', name: 'main', direct: [4] },
    { type: 'member', key: 'app', dependencyGroups: [6] },
    { type: 'workspace', root: 7, members: [7], unreached: [5] },
    { type: 'producer', tool: 'example', workspaces: [8] },
  ])
  if (!declared) {
    return doc
  }
  const overlays = await MicroSBOMOverlays.load(doc, identity, CORPUS_REGISTRIES['micro-sbom'])
  const numbering = await overlays.store.documentNumbering()
  overlays.set('declarations', [9, 8, 7, 5].map(position => numbering.node(position)), { file: 'app/build.file' })
  return JSON.parse(await exportedText(overlays, { encoding: 'micrograph' }))
}

async function lockfileFormCases(): Promise<ValidateCase[]> {
  const copied = laidOut(MICRO_SBOM_SPEC, copiedTreeRecords())
  const unreachedRead = laidOut(MICRO_SBOM_SPEC, lockfileRecords().map((record, at) => (at === 12 ? { ...record, unreached: [4] } : record)))
  return Promise.all(
    [
      { name: 'W13/copied-tree', document: copied, expected: ['W13'] },
      { name: 'W13/copied-tree-unchecked', document: copied, expected: [], lockfileForm: false as const },
      { name: 'W13/unreached-read', document: unreachedRead, expected: ['W13'] },
      { name: 'W13/unreached-unread', document: await unreachedDelta(false), expected: [] },
      { name: 'W13/unreached-unread-declared', document: await unreachedDelta(true), expected: [] },
    ].map(withProblems),
  )
}

// An overlay case's problems in full, so each runner checks their messages.
async function withProblems(each: ValidateCase): Promise<ValidateCase> {
  const problems = await validateMicroSBOM(JSON.stringify(each.document), CORPUS_REGISTRIES[each.registry ?? 'micro-sbom'], {
    lockfileForm: each.lockfileForm ?? true,
  })
  return {
    ...each,
    problems: problems.map(({ rule, block, at, detail }) => ({
      rule,
      ...(block === undefined ? {} : { block }),
      ...(at === undefined ? {} : { at }),
      detail,
    })),
  }
}

type LoadAnswer =
  | { readonly overlays: readonly { readonly key: string; readonly kind: string; readonly values: readonly (readonly [readonly number[], string])[] }[] }
  | { readonly refused: string }

// Each overlay's subjects by their positions in the document, each with its values' canonical JSON.
export async function corpusLoadAnswer(doc: unknown, registry: CorpusRegistryName): Promise<LoadAnswer> {
  let loaded: MicroSBOMOverlays<string, Record<string, unknown>>
  try {
    loaded = await MicroSBOMOverlays.load(doc, identity, CORPUS_REGISTRIES[registry])
  } catch (error) {
    if (error instanceof GraphOverlayError || error instanceof GraphBudgetError || error instanceof MicroSBOMRecordError) {
      return { refused: error.message }
    }
    throw error
  }
  const numbering = await loaded.store.documentNumbering()
  const layout = graphLayout(MICRO_SBOM_SPEC, doc)
  if ('rule' in layout) {
    throw new Error(`A loaded document breaks ${layout.rule}`)
  }
  const { declarations } = graphOverlayRecords(layout, GraphOverlayOwners.of(CORPUS_REGISTRIES[registry], MICRO_SBOM_BUILT_INS))
  const keys = macrographKeys(loaded.owners, loaded.keys, firstDeclaration(declarations))
  const overlays = [...keys].sort(([, x], [, y]) => compareCodeUnits(x, y)).map(([key, written]) => {
    const values: [number[], string][] = []
    for (const path of loaded.subjects(key)) {
      const positions: number[] = []
      positions.length = path.length
      if (!numbering.positionsOf(path, positions)) {
        throw new Error(`Overlay ${key} has a subject the document does not number`)
      }
      values.push([positions, canonicalJson(loaded.valuesOf(key, path))])
    }
    return { key: written, kind: loaded.overlaySpec(key).subject, values }
  })
  return { overlays }
}

// A declaration's index in a document's declarations: the first of those equal to it.
function firstDeclaration(declarations: ReadonlyMap<number, GraphDeclared>): (declared: GraphDeclared) => number {
  const indices = new Map<string, number>()
  for (const [at, { digest }] of declarations) {
    if (!indices.has(digest)) {
      indices.set(digest, at)
    }
  }
  return ({ digest }) => {
    const at = indices.get(digest)
    if (at === undefined) {
      throw new Error(`The document does not declare ${digest}`)
    }
    return at
  }
}

// The micrograph a document's loaded overlays write again, with the nodes they were loaded for.
export async function corpusRewritten(doc: unknown, registry: CorpusRegistryName): Promise<string> {
  return exportedText(await MicroSBOMOverlays.load(doc, identity, CORPUS_REGISTRIES[registry]), { encoding: 'micrograph' })
}

// The text a rewrite writes, or its refusal for dropping what the reader does not know (E8).
export async function corpusRewrite(
  doc: unknown,
  registry: CorpusRegistryName,
): Promise<{ rewritten: string } | { rewriteRefused: string }> {
  try {
    return { rewritten: await corpusRewritten(doc, registry) }
  } catch (error) {
    if (error instanceof MicroSBOMRecordError && error.rule === 'E8') {
      return { rewriteRefused: error.message }
    }
    throw error
  }
}

export type ListAnswer = GraphDocumentOverlays | { readonly refused: string }

// The overlays a document has records of, from the owners the TypeScript reader keys its records by.
export function corpusListAnswer(doc: unknown, registry: CorpusRegistryName): ListAnswer {
  const layout = graphLayout(MICRO_SBOM_SPEC, doc)
  if ('rule' in layout) {
    return { refused: `${layout.rule}: ${layout.detail}` }
  }
  const owners = GraphOverlayOwners.of(CORPUS_REGISTRIES[registry], MICRO_SBOM_BUILT_INS)
  let scoped: ReadonlyMap<string, unknown>
  let declarations: ReadonlyMap<number, GraphDeclared>
  try {
    ;({ scoped, declarations } = graphOverlayRecords(layout, owners))
  } catch (error) {
    if (error instanceof GraphOverlayError) {
      return { refused: error.message }
    }
    throw error
  }
  const listed = new Map<string, { owner: GraphOverlayOwner; spec: GraphOverlaySpec<unknown> }>()
  for (const key of scoped.keys()) {
    const owner = owners.ownerOfSpot(key)
    if (!owner) {
      throw new Error(`No owner keys ${key}`)
    }
    const spots = graphItemSpots(owners, owner.key)
    const ownSpec = owners.spec(key)
    if (spots && !(ownSpec && !isGraphSharedSpec(ownSpec)) && !spots.has(key)) {
      const error = new GraphOverlayError('O1', key, `names no spot of ${owner.key}`)
      return { refused: owners.writtenError(error).message }
    }
    if (!isGraphSharedSpec(owner.spec)) {
      listed.set(owner.key, { owner, spec: owner.spec })
    }
  }
  const types: GraphDocumentType[] = []
  const typeAt = new Map<string, number>()
  const usesOf = (declared: GraphDeclared): number[] =>
    declared.uses.map(use => {
      const known = typeAt.get(use.digest)
      if (known !== undefined) {
        return known
      }
      const uses = usesOf(use)
      typeAt.set(use.digest, types.length)
      types.push({ name: use.name, shared: use.shared, value: use.value, uses })
      return types.length - 1
    })
  const keys = macrographKeys(owners, [...listed.keys()], firstDeclaration(declarations))
  const overlays = [...keys]
    .sort(([, x], [, y]) => compareCodeUnits(x, y))
    .map(([key, written]) => {
      const { owner, spec } = listed.get(key) ?? {}
      if (!owner || !spec) {
        throw new Error(`No overlay ${key} is listed`)
      }
      const builtIn = MICRO_SBOM_BUILT_INS.get(owner.name)
      const declared = owner.declared ?? (builtIn && graphDeclarationOf(owner.name, builtIn))
      if (!declared) {
        throw new Error(`Overlay ${owner.key} is neither declared nor built in`)
      }
      return {
        key: written,
        name: owner.name,
        subject: spec.subject,
        repeatable: spec.repeatable,
        value: declared.value,
        uses: usesOf(declared),
        declared: owner.declared !== undefined,
        registered: owner.registered,
      }
    })
  return { overlays, types }
}

async function loadCases(
  trips: readonly RoundTrip[],
  files: readonly Generated[],
  overlays: readonly ValidateCase[],
): Promise<string[]> {
  const lines: string[] = []
  for (const { name, registry, micrograph } of trips) {
    const file = files.find(({ path }) => path === `format/micrographs/${micrograph}.json`)
    if (!file) {
      throw new Error(`No micrograph ${micrograph} was generated`)
    }
    const doc: unknown = JSON.parse(compactDocument(file.text))
    lines.push(JSON.stringify({ name, from: 'snapshot', registry, micrograph, expected: await corpusLoadAnswer(doc, registry), listed: corpusListAnswer(doc, registry) }))
  }
  for (const { name, registry = 'micro-sbom', document } of overlays) {
    const expected = await corpusLoadAnswer(document, registry)
    const rewritten = 'refused' in expected ? {} : await corpusRewrite(document, registry)
    lines.push(JSON.stringify({ name, from: 'snapshot', registry, validate: name, expected, ...rewritten, listed: corpusListAnswer(document, registry) }))
  }
  return lines
}

export async function formatFiles(): Promise<Generated[]> {
  const { cases, files } = await roundTrips()
  const overlays = await Promise.all(overlayCases().map(withProblems))
  return [
    { path: 'format/core.jsonl', text: `${coreCases().map(coreLine).join('\n')}\n` },
    { path: 'format/validate.jsonl', text: `${[...validateCases(), ...overlays, ...(await lockfileFormCases())].map(validateLine).join('\n')}\n` },
    { path: 'format/overlays.jsonl', text: `${(await loadCases(cases, files, overlays)).join('\n')}\n` },
    { path: 'format/text.jsonl', text: `${(await textCases()).map(({ name, from = 'construction', ...each }) => JSON.stringify({ name, from, registry: 'micro-sbom', ...each })).join('\n')}\n` },
    { path: 'format/write.jsonl', text: `${writeCases().map(writeLine).join('\n')}\n` },
    { path: 'format/store.jsonl', text: `${(await storeCases()).map(storeLine).join('\n')}\n` },
    { path: 'format/roundtrip.jsonl', text: `${cases.map(each => JSON.stringify(each)).join('\n')}\n` },
    { path: 'format/extension.jsonl', text: `${(await extensionCases()).map(extensionLine).join('\n')}\n` },
    ...files,
  ]
}
