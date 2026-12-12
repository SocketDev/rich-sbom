import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { GraphBuilder, graphBuilderSpec, graphInputKind, graphKindAt } from '../../src/graph/graph-builder.js'
import { GraphRecordError, GraphTextError } from '../../src/graph/graph-errors.js'
import { compactDocument, corpusFiles, corpusSpec, field, readCorpus, text } from './test-corpus.js'
import { laidOut } from './test-record-list.js'
import { below, random } from './test-scenarios.js'
import { reactorRecords } from './test-utils.js'

import type { GraphBuilderInput } from '../../src/graph/graph-builder.js'
import type { GraphSpec } from '../../src/graph/graph-spec.js'
import type { CorpusFrom } from './test-corpus.js'

type Input = Readonly<Record<string, unknown>>

/**
 * How one store is made, in turn: a document's text loaded into it,
 * documents' texts added to it, and batches of builder input, each target
 * the index of a row of this or an earlier batch, counted across the batches.
 */
export type StoreSteps = {
  readonly load?: string
  readonly documents?: readonly string[]
  readonly batches?: readonly (readonly Input[])[]
}

export type StoreAnswer =
  | { readonly text: string }
  | { readonly refused: { readonly kind: 'record'; readonly rule: string; readonly message: string } }
  | { readonly refused: { readonly kind: 'text' | 'error'; readonly message: string } }

export type StoreCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly spec: string
  readonly stores: readonly StoreSteps[]
  readonly expected: StoreAnswer
}

type CorpusStore = GraphBuilder<string, GraphBuilderInput, GraphBuilderInput>

export function corpusStore(spec: GraphSpec): CorpusStore {
  return new GraphBuilder(graphBuilderSpec(spec), (node: GraphBuilderInput) => node)
}

export async function documentText(store: CorpusStore): Promise<string> {
  let out = ''
  for await (const chunk of store.chunks()) {
    out += chunk
  }
  return out
}

// Each target of a row: in this batch its ref, else the node an earlier row gave.
function mapped(spec: GraphSpec, input: Input, at: (row: number) => number): GraphBuilderInput {
  const kind = graphInputKind(spec, input)
  const slots = new Set(kind.forms.flatMap(form => form.slots.map(slot => slot.name)))
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => [
      name,
      !slots.has(name)
        ? value
        : Array.isArray(value)
          ? value.map(entry => (typeof entry === 'number' ? at(entry) : entry))
          : typeof value === 'number'
            ? at(value)
            : value,
    ]),
  )
}

async function made(spec: GraphSpec, { load, documents = [], batches = [] }: StoreSteps): Promise<CorpusStore> {
  const store = corpusStore(spec)
  if (load !== undefined) {
    await store.loadWritten(load)
  }
  for (const doc of documents) {
    await store.addDocument(doc)
  }
  const nodes: number[] = []
  for (const inputs of batches) {
    const batch = store.batch()
    const first = nodes.length
    const refs = inputs.map(() => batch.reserve())
    const at = (row: number) => {
      const found = row >= first ? refs[row - first] : nodes[row]
      if (found === undefined) {
        throw new Error(`No row ${row} yet`)
      }
      return found
    }
    for (const [index, input] of inputs.entries()) {
      batch.define(refs[index] ?? 0, mapped(spec, input, at))
    }
    const resolve = await batch.commit()
    nodes.push(...refs.map(ref => resolve(ref)))
  }
  return store
}

/** What a store, or the stores composed in turn, write; or the first refusal. */
export async function storeAnswer(spec: string, stores: readonly StoreSteps[]): Promise<StoreAnswer> {
  const compiled = corpusSpec(spec)
  try {
    const built: CorpusStore[] = []
    for (const steps of stores) {
      built.push(await made(compiled, steps))
    }
    let store = built[0]
    if (built.length > 1) {
      store = corpusStore(compiled)
      for (const part of built) {
        await store.addStore(part)
      }
    }
    if (!store) {
      throw new Error('A case makes no store')
    }
    return { text: await documentText(store) }
  } catch (error) {
    if (error instanceof GraphRecordError) {
      return { refused: { kind: 'record', rule: error.rule, message: error.message } }
    }
    if (error instanceof GraphTextError) {
      return { refused: { kind: 'text', message: error.message } }
    }
    if (error instanceof Error) {
      return { refused: { kind: 'error', message: error.message } }
    }
    throw error
  }
}

function at<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new Error(`No item ${index}`)
  }
  return found
}

function pick<T>(next: () => number, list: readonly T[]): T {
  return at(list, below(next, list.length))
}

function some(next: () => number, rows: readonly number[]): number[] {
  return rows.filter(() => below(next, 3) === 0)
}

function rowsFrom(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, at) => first + at)
}

// Atlas batches of stops on cycles, and of routes and regions on cycles through stops, each
// naming rows of itself and of earlier batches; the second batch is the first permuted.
function atlasBatches(seed: number): Input[][] {
  const next = random(seed)
  const batches: Input[][] = []
  let rows = 0
  const add = (inputs: Input[]) => {
    batches.push(inputs)
    rows += inputs.length
  }
  const places = rowsFrom(0, 3)
  add(['A', 'Ø', '\u{1F30D}'].map(code => ({ of: 'place', code })))
  const stops = (count: number, earlier: readonly number[]): Input[] => {
    const local = rowsFrom(rows, count)
    return local.map(() =>
      below(next, 4) === 0
        ? { of: 'stop', unmapped: true, place: pick(next, places) }
        : { of: 'stop', place: pick(next, places), next: [...some(next, local), ...some(next, earlier)] },
    )
  }
  const firstAt = rows
  const first = stops(2 + below(next, 7), [])
  add(first)
  const shuffled = first.map((_, index) => index)
  for (let index = shuffled.length - 1; index > 0; index--) {
    const other = below(next, index + 1)
    ;[shuffled[index], shuffled[other]] = [at(shuffled, other), at(shuffled, index)]
  }
  const permutedAt = rows
  const movedTo = new Map(shuffled.map((from, to) => [firstAt + from, permutedAt + to]))
  add(
    shuffled.map(from => {
      const input = at(first, from)
      const listed = input['next']
      if (!Array.isArray(listed)) {
        return input
      }
      const targets = listed.map(target => movedTo.get(target) ?? target)
      return { ...input, next: [...targets.reverse(), ...targets.slice(0, 1)] }
    }),
  )
  const earlier = rowsFrom(firstAt, first.length)
  add(stops(1 + below(next, 6), earlier))
  const all = rowsFrom(firstAt, rows - firstAt)
  const [count, routes, regions, detours] = [1 + below(next, 4), 1 + below(next, 3), 1 + below(next, 2), below(next, 3)]
  const stopRows = rowsFrom(rows, count)
  const routeRows = rowsFrom(rows + count, routes)
  const regionRows = rowsFrom(rows + count + routes, regions)
  const detourRows = rowsFrom(rows + count + routes + regions, detours)
  add([
    ...stopRows.map(() => ({ of: 'stop', region: pick(next, regionRows), next: [...some(next, stopRows), ...some(next, all)] })),
    ...routeRows.map(() => ({ of: 'route', label: pick(next, ['r', 's']), starts: some(next, stopRows), detours: some(next, detourRows) })),
    ...regionRows.map(() => ({ of: 'region', name: pick(next, ['north', 'Ø']), routes: some(next, routeRows) })),
    ...detourRows.map(() => ({ of: 'detour', skip: pick(next, stopRows), take: pick(next, stopRows) })),
  ])
  const roots = regionRows.filter(() => below(next, 2) === 0)
  const region = rows
  add([{ of: 'region', name: 'south', routes: some(next, routeRows) }])
  add([{ of: 'map', title: pick(next, ['t', 'u']), regions: [...roots, region] }])
  return batches
}

// A record list as one batch, `type` naming each record's kind.
function listBatch(spec: GraphSpec, list: readonly unknown[]): Input[] {
  return list.map(record => {
    if (!isObject(record)) {
      throw new Error('A record is no object')
    }
    const { type, ...rest } = record
    return { [spec.inputTypeMember]: type, ...rest }
  })
}

function microSBOMText(list: readonly unknown[]): string {
  return JSON.stringify(laidOut(MICRO_SBOM_SPEC, list))
}

function withRecord(list: readonly unknown[], index: number, record: unknown): unknown[] {
  const changed = [...list]
  changed[index] = record
  return changed
}

const REACTOR = microSBOMText(reactorRecords())

// App's group brings in a module dependency on lib, a member of another workspace.
const CROSSED = [
  { type: 'dependency', member: 3 },
  { type: 'dependencyGroup', name: 'main', direct: [0] },
  { type: 'member', key: 'app', dependencyGroups: [1] },
  { type: 'member', key: 'lib' },
  { type: 'workspace', root: 2, members: [2] },
  { type: 'workspace', root: 3, members: [3] },
  { type: 'producer', tool: 'example', workspaces: [4, 5] },
]

// A replacement of a dependency no workspace walk reaches.
const UNNUMBERED = [
  { type: 'package', id: 'pkg:npm/p@1' },
  { type: 'package', id: 'pkg:npm/q@1' },
  { type: 'dependency', package: 0 },
  { type: 'dependency', package: 1 },
  { type: 'dependency', package: 1, dependsOn: [2] },
  { type: 'replacement', from: 3, to: 4 },
  { type: 'dependencyGroup', name: 'main', direct: [2], replacements: [5] },
  { type: 'member', key: 'a', dependencyGroups: [6] },
  { type: 'workspace', root: 7, members: [7] },
  { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [8] },
]

// Two alike groups one member lists: a reader merges them, so W3d holds.
const ALIKE_GROUPS = [
  { type: 'package', id: 'pkg:npm/a@1' },
  { type: 'dependency', package: 0 },
  { type: 'dependencyGroup', name: 'main', direct: [1] },
  { type: 'dependencyGroup', name: 'main', direct: [1] },
  { type: 'member', key: 'app', dependencyGroups: [2, 3] },
  { type: 'workspace', root: 4, members: [4] },
  { type: 'producer', tool: 'npm', workspaces: [5] },
]

function refusedLoads(): { name: string; text: string }[] {
  const records = reactorRecords()
  const laid = laidOut(MICRO_SBOM_SPEC, records)
  const { k, ...rest } = laid
  const header = (change: Record<string, unknown>) => JSON.stringify({ ...laid, ...change })
  return [
    { name: 'repeated', text: microSBOMText(withRecord(records, 1, { type: 'package', id: field(at(records, 0), 'id') })) },
    { name: 'target-past-block', text: microSBOMText(withRecord(records, 3, { type: 'dependency', package: 99 })) },
    {
      name: 'set-out-of-order',
      text: microSBOMText(withRecord(records, 12, { type: 'workspace', root: 9, members: [9, 10, 11], unreached: [4, 3] })),
    },
    { name: 'list-repeats', text: microSBOMText(withRecord(records, 12, { type: 'workspace', root: 9, members: [9, 10, 10, 11] })) },
    { name: 'blocks-out-of-order', text: JSON.stringify({ ...rest, k }) },
    { name: 'empty-list', text: microSBOMText(withRecord(records, 12, { type: 'workspace', root: 9, members: [9, 10, 11], unreached: [] })) },
    { name: 'rootless', text: microSBOMText(withRecord(records, 12, { type: 'workspace', root: 9, members: [10, 11] })) },
    { name: 'no-form', text: microSBOMText(withRecord(records, 3, { type: 'dependency', package: 0, member: 10 })) },
    { name: 'no-member', text: microSBOMText(withRecord(records, 9, { type: 'member' })) },
    { name: 'member-no-string', text: microSBOMText(withRecord(records, 9, { type: 'member', key: 7 })) },
    { name: 'unresolved-module', text: microSBOMText(withRecord(records, 5, { type: 'dependency', member: 10, unresolved: true })) },
    { name: 'other-spec', text: header({ spec: 'atlas' }) },
    { name: 'other-version', text: header({ version: 2 }) },
    { name: 'version-text', text: header({ version: '1' }) },
    { name: 'no-object', text: JSON.stringify([laid]) },
    { name: 'record-no-object', text: JSON.stringify({ ...laid, k: [...(Array.isArray(k) ? k : []), 7] }) },
    { name: 'lone-surrogate', text: REACTOR.replace('com.google.guava', 'com.google.\\ud800') },
    { name: 'noncharacter', text: REACTOR.replace('com.google.guava', 'com.google.\\uffff') },
    { name: 'crossed-workspaces', text: microSBOMText(CROSSED) },
    { name: 'no-json', text: REACTOR.slice(0, REACTOR.lastIndexOf('}')) },
  ]
}

function refusedBatches(): { name: string; spec: string; batches: Input[][] }[] {
  return [
    {
      name: 'atlas-root-refused',
      spec: 'atlas',
      batches: [
        [{ of: 'place', code: 'P' }],
        [
          { of: 'place', code: 'Q' },
          { of: 'stop', place: 1, next: [3] },
          { of: 'stop', place: 1, next: [2] },
          { of: 'route', label: 'L', starts: [2] },
          { of: 'region', name: 'R', routes: [4] },
          { of: 'map', title: 'M', regions: [5] },
          { of: 'map', title: 'N' },
        ],
      ],
    },
    {
      name: 'atlas-cycle-refused',
      spec: 'atlas',
      batches: [[{ of: 'place', code: 'Q' }, { of: 'stop', place: 0, next: [2] }, { of: 'stop', place: 0, next: [1] }, { of: 'map', title: 'M' }]],
    },
    { name: 'producer-without-workspace', spec: 'micro-sbom', batches: [[{ kind: 'producer', tool: 'npm' }]] },
    {
      name: 'root-no-member',
      spec: 'micro-sbom',
      batches: [[{ kind: 'member', key: 'a' }, { kind: 'member', key: 'b' }, { kind: 'workspace', root: 0, members: [1] }]],
    },
    {
      name: 'two-members-one-key',
      spec: 'micro-sbom',
      batches: [
        [
          { kind: 'member', key: 'a' },
          { kind: 'package', id: 'pkg:npm/a@1' },
          { kind: 'member', key: 'a', package: 1 },
          { kind: 'workspace', root: 0, members: [0, 2] },
        ],
      ],
    },
    { name: 'unnumbered-dependency', spec: 'micro-sbom', batches: [listBatch(MICRO_SBOM_SPEC, UNNUMBERED)] },
  ]
}

const refused = (answer: StoreAnswer) => 'refused' in answer
// A store writes a document's node blocks back as they were, and drops the rest.
function writes(spec: string, doc: string): (answer: StoreAnswer) => boolean {
  const compiled = corpusSpec(spec)
  const blocks = new Set(compiled.blocks.map(kind => graphKindAt(compiled, kind).blockKey))
  const parsed: unknown = JSON.parse(doc)
  const nodes = Object.entries(isObject(parsed) ? parsed : {}).filter(
    ([key, value]) => key === 'spec' || key === 'version' || (blocks.has(key) && Array.isArray(value) && value.length > 0),
  )
  const written = compactDocument(JSON.stringify(Object.fromEntries(nodes)))
  return answer => 'text' in answer && answer.text === written
}

/**
 * The store cases, each answered by the builder; one whose answer the input
 * settles is checked against it.
 */
export async function storeCases(): Promise<StoreCase[]> {
  const cases: StoreCase[] = []
  const add = async (name: string, spec: string, stores: StoreSteps[], settled?: (answer: StoreAnswer) => boolean) => {
    const expected = await storeAnswer(spec, stores)
    if (settled && !settled(expected)) {
      throw new Error(`The store case ${name} answers ${JSON.stringify(expected)}`)
    }
    cases.push({ name, from: settled ? 'construction' : 'snapshot', spec, stores, expected })
  }
  for (let seed = 1; seed <= 24; seed++) {
    await add(`atlas-batches-${seed}`, 'atlas', [{ batches: atlasBatches(seed) }])
  }
  for (let seed = 1; seed <= 6; seed++) {
    const left = { batches: atlasBatches(seed) }
    const right = { batches: atlasBatches(seed + 100) }
    await add(`atlas-composed-${seed}`, 'atlas', [left, right])
    await add(`atlas-composed-${seed}-reversed`, 'atlas', [right, left])
  }
  for (const file of corpusFiles('documents', '.json')) {
    const doc = compactDocument(readCorpus(`documents/${file}`))
    const spec = text(JSON.parse(doc), 'spec')
    const name = file.replace(/\.json$/, '')
    await add(`${name}-loaded`, spec, [{ load: doc }], writes(spec, doc))
    await add(`${name}-added`, spec, [{ documents: [doc, doc] }])
    await add(`${name}-composed`, spec, [{ load: doc }, { documents: [doc] }])
  }
  for (const { name, text: doc } of refusedLoads()) {
    await add(`load-${name}`, 'micro-sbom', [{ load: doc }], refused)
    await add(`add-${name}`, 'micro-sbom', [{ documents: [doc] }])
  }
  await add('added-alike-groups', 'micro-sbom', [{ documents: [microSBOMText(ALIKE_GROUPS)] }])
  await add(
    'loaded-takes-no-cycle',
    'micro-sbom',
    [
      {
        load: REACTOR,
        batches: [
          [
            { kind: 'package', id: 'pkg:npm/x@1' },
            { kind: 'dependency', package: 0, dependsOn: [2] },
            { kind: 'dependency', package: 0, dependsOn: [1] },
          ],
        ],
      },
    ],
    refused,
  )
  await add(
    'loaded-merges-added',
    'micro-sbom',
    [{ load: REACTOR, batches: [listBatch(MICRO_SBOM_SPEC, reactorRecords())] }],
    writes('micro-sbom', REACTOR),
  )
  for (const { name, spec, batches } of refusedBatches()) {
    await add(name, spec, [{ batches }], refused)
  }
  await add('crossed-workspaces-built', 'micro-sbom', [{ batches: [listBatch(MICRO_SBOM_SPEC, CROSSED)] }])
  await add('micro-sbom-reactor-batch', 'micro-sbom', [{ batches: [listBatch(MICRO_SBOM_SPEC, reactorRecords())] }])
  return cases
}

export function storeLine(each: StoreCase): string {
  return JSON.stringify(each)
}

export function storeCaseOf(value: unknown): { name: string; spec: string; stores: StoreSteps[]; expected: unknown } {
  const stores = field(value, 'stores')
  if (!Array.isArray(stores)) {
    throw new Error('A store case has no stores')
  }
  return {
    name: text(value, 'name'),
    spec: text(value, 'spec'),
    stores: stores.map(steps => {
      const load = field(steps, 'load')
      const documents = field(steps, 'documents')
      const batches = field(steps, 'batches')
      return {
        ...(load === undefined ? {} : { load: caseText(load) }),
        ...(documents === undefined ? {} : { documents: caseList(documents).map(caseText) }),
        ...(batches === undefined ? {} : { batches: caseList(batches).map(inputs => caseList(inputs).map(caseInput)) }),
      }
    }),
    expected: field(value, 'expected'),
  }
}

function caseText(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`A store case holds ${JSON.stringify(value)} for a document`)
  }
  return value
}

function caseList(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`A store case holds ${JSON.stringify(value)} for a list`)
  }
  return value
}

function caseInput(value: unknown): Input {
  if (!isObject(value)) {
    throw new Error(`A store case holds ${JSON.stringify(value)} for an input`)
  }
  return value
}
