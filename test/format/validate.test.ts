import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import {
  FAILUREACCESS,
  GUAVA,
  MODULE_A,
  microSBOMOf,
  newStore,
  reactor,
  reactorRecords,
} from '../helpers/test-utils.js'
import { declaredDocument } from '../helpers/test-declarations.js'
import { validateMicroSBOM } from '../../src/format/validate.js'
import { GraphTextError } from '../../src/graph/graph-errors.js'

import type { GraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import type { MicroSBOMRule } from '../../src/format/validate.js'

type Doc = { [member: string]: unknown }

function withRecord(
  doc: readonly unknown[],
  at: number,
  record: unknown,
): unknown[] {
  const changed = [...doc]
  changed[at] = record
  return changed
}

async function rulesBroken(doc: unknown): Promise<MicroSBOMRule[]> {
  return [
    ...new Set(
      (await validateMicroSBOM(JSON.stringify(microSBOMOf(doc)), MICRO_SBOM_OVERLAYS)).map(({ rule }) => rule),
    ),
  ]
}

function check(doc: unknown) {
  return validateMicroSBOM(JSON.stringify(microSBOMOf(doc)), MICRO_SBOM_OVERLAYS)
}

// A workspace whose members a and b depend on each other as modules.
function mutualRecords(source: string): unknown[] {
  return [
    { type: 'dependency', member: 5 },
    { type: 'dependency', member: 4 },
    { type: 'dependencyGroup', name: 'main', direct: [0] },
    { type: 'dependencyGroup', name: 'main', direct: [1] },
    { type: 'member', key: 'a', dependencyGroups: [2] },
    { type: 'member', key: 'b', dependencyGroups: [3] },
    { type: 'workspace', root: 4, members: [4, 5] },
    { type: 'producer', tool: 'maven', source, workspaces: [6] },
  ]
}

describe('validateMicroSBOM', () => {
  it('accepts the reactor of the spec', async () => {
    expect(await check(reactorRecords())).toEqual([])
  })

  // §1's edge kinds leave no cycle W6 forbids: every other edge leads to a
  // kind nearer package and file.
  it('accepts cycles through member edges', async () => {
    expect(await check(mutualRecords('a/pom.xml'))).toEqual([])
  })

  it('accepts cycles through dependsOn', async () => {
    const doc = withRecord(
      withRecord(reactorRecords(), 3, {
        type: 'dependency',
        package: 0,
        dependsOn: [4],
      }),
      4,
      { type: 'dependency', package: 1, dependsOn: [3] },
    )
    expect(await check(doc)).toEqual([])
  })

  it.for<{
    rule: MicroSBOMRule
    title: string
    broken: (doc: unknown[]) => unknown[]
  }>([
    {
      rule: 'W1',
      title: 'an index past its block',
      broken: doc =>
        withRecord(doc, 4, { type: 'dependency', package: 1, dependsOn: [99] }),
    },
    {
      rule: 'W3',
      title: 'a root that is not a member',
      broken: doc =>
        withRecord(doc, 12, { type: 'workspace', root: 11, members: [9, 10] }),
    },
    {
      rule: 'W14',
      title: 'a producer with no workspace',
      broken: doc => [...doc, { type: 'producer', tool: 'gradle', workspaces: [] }],
    },
    {
      rule: 'W3c',
      title: 'two members of one key in a workspace',
      broken: doc =>
        withRecord(doc, 11, {
          type: 'member',
          key: 'org.example:a',
          dependencyGroups: [8],
        }),
    },
    {
      rule: 'W4',
      title: 'a set out of order',
      broken: doc =>
        withRecord(doc, 4, { type: 'dependency', package: 1, dependsOn: [5, 3] }),
    },
    {
      rule: 'W4',
      title: 'an ordered list with a repeat',
      broken: doc =>
        withRecord(doc, 12, {
          type: 'workspace',
          root: 9,
          members: [9, 10, 11, 10],
        }),
    },
    {
      rule: 'W5',
      title: 'an empty edge list',
      broken: doc =>
        withRecord(doc, 9, {
          type: 'member',
          key: 'org.example:parent',
          dependencyGroups: [],
        }),
    },
    {
      rule: 'W5',
      title: 'an empty direct',
      broken: doc =>
        withRecord(doc, 6, { type: 'dependencyGroup', name: 'main', direct: [] }),
    },
    {
      rule: 'W7',
      title: 'a node no start reaches',
      broken: doc => [
        ...doc.slice(0, 12),
        { type: 'member', key: 'org.example:c' },
        { type: 'workspace', root: 9, members: [9, 10, 11] },
        { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [13] },
      ],
    },
    {
      rule: 'W8',
      title: 'two equal nodes',
      broken: doc => [
        ...doc.slice(0, 5),
        { type: 'dependency', member: 11 },
        ...doc.slice(6, 9),
        { type: 'dependencyGroup', name: 'main', direct: [4] },
        { type: 'member', key: 'org.example:parent' },
        { type: 'member', key: 'org.example:a', package: 2, dependencyGroups: [9, 7] },
        { type: 'member', key: 'org.example:b', dependencyGroups: [8] },
        { type: 'workspace', root: 10, members: [10, 11, 12] },
        { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [13] },
      ],
    },
    {
      rule: 'W8',
      title: 'two packages of one id',
      broken: () => [
        { type: 'package', id: FAILUREACCESS },
        { type: 'package', id: GUAVA },
        { type: 'package', id: MODULE_A },
        { type: 'package', id: GUAVA },
        { type: 'dependency', package: 0 },
        { type: 'dependency', package: 1, dependsOn: [4] },
        { type: 'dependency', member: 12 },
        { type: 'dependency', package: 3 },
        { type: 'dependencyGroup', name: 'main', direct: [5] },
        { type: 'dependencyGroup', name: 'test', direct: [5] },
        { type: 'dependencyGroup', name: 'main', direct: [5, 6] },
        { type: 'member', key: 'org.example:parent' },
        { type: 'member', key: 'org.example:a', package: 2, dependencyGroups: [8, 9] },
        { type: 'member', key: 'org.example:b', dependencyGroups: [10] },
        { type: 'workspace', root: 11, members: [11, 12, 13], unreached: [7] },
        { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [14] },
      ],
    },
    {
      rule: 'W12',
      title: 'a replacement between two packages',
      broken: doc => [
        ...doc.slice(0, 5),
        { type: 'dependency', member: 11 },
        { type: 'replacement', from: 3, to: 4 },
        { type: 'dependencyGroup', name: 'main', direct: [4], replacements: [6] },
        { type: 'dependencyGroup', name: 'test', direct: [4] },
        { type: 'dependencyGroup', name: 'main', direct: [4, 5] },
        { type: 'member', key: 'org.example:parent' },
        { type: 'member', key: 'org.example:a', package: 2, dependencyGroups: [7, 8] },
        { type: 'member', key: 'org.example:b', dependencyGroups: [9] },
        { type: 'workspace', root: 10, members: [10, 11, 12] },
        { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [13] },
      ],
    },
    {
      rule: 'W3b',
      title: 'a module dependency on a member of another workspace',
      broken: doc => [
        ...doc.slice(0, 5),
        { type: 'dependency', member: 12 },
        { type: 'dependency', member: 12 },
        { type: 'dependencyGroup', name: 'main', direct: [4] },
        { type: 'dependencyGroup', name: 'test', direct: [4] },
        { type: 'dependencyGroup', name: 'main', direct: [4, 5] },
        { type: 'dependencyGroup', name: 'main', direct: [6] },
        { type: 'member', key: 'org.example:parent' },
        { type: 'member', key: 'org.example:a', package: 2, dependencyGroups: [7, 8] },
        { type: 'member', key: 'org.example:b', dependencyGroups: [9] },
        { type: 'member', key: 'org.example:d', dependencyGroups: [10] },
        { type: 'workspace', root: 11, members: [11, 12, 13] },
        { type: 'workspace', root: 14, members: [14] },
        { type: 'producer', tool: 'maven', source: 'pom.xml', workspaces: [15, 16] },
      ],
    },
  ])('reports $title as $rule', async ({ rule, broken }) => {
    expect(await rulesBroken(broken(reactorRecords()))).toContain(rule)
  })

  it('reports a dependency of both forms as W2', async () => {
    const both: Record<string, unknown> = { type: 'dependency', package: 0, member: 10 }
    const broken: unknown[] = withRecord(reactorRecords(), 3, both)
    expect((await check(broken)).map(({ rule }) => rule)).toContain('W2')
  })

  it('reports incomplete without unresolved, a flag other than true, or a flagged module dependency as W2', async () => {
    const records = (dependency: object, group: object): unknown[] => [
      { type: 'package', id: 'a' },
      { type: 'dependency', package: 0, ...dependency },
      { type: 'dependencyGroup', name: 'main', direct: [1], ...group },
      { type: 'member', key: 'app', dependencyGroups: [2] },
      { type: 'workspace', root: 3, members: [3] },
      { type: 'producer', tool: 't', workspaces: [4] },
    ]
    const w2 = async (doc: unknown[]) =>
      (await check(doc)).filter(({ rule }) => rule === 'W2').map(({ detail }) => detail)
    expect(await w2(records({ incomplete: true }, { unresolved: false }))).toEqual([
      'W2: dependency 0 is incomplete only when unresolved too',
      'W2: dependencyGroup 0 has unresolved other than true',
    ])
    expect(await w2(records({ unresolved: true, incomplete: true, dependsOn: [] }, { unresolved: true, incomplete: true }))).toEqual([])
    const flaggedModule = records({}, {})
    flaggedModule[1] = { type: 'dependency', member: 3, unresolved: true }
    expect(await w2(flaggedModule)).toEqual(['W2: dependency 0 is unresolved only as a package dependency'])
  })

  it('refuses text with a lone surrogate, which UTF-8 cannot hold', async () => {
    const text = JSON.stringify(microSBOMDoc(reactorRecords())).replace('"micro-sbom"', '"micro-sbom\ud800"')
    const validated = validateMicroSBOM(text, MICRO_SBOM_OVERLAYS)
    await expect(validated).rejects.toThrow(GraphTextError)
    await expect(validated).rejects.toThrow('Document text: has a lone surrogate')
  })

  it('validates a document from its bytes', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(microSBOMDoc(reactorRecords())))
    expect(await validateMicroSBOM(bytes, MICRO_SBOM_OVERLAYS)).toEqual([])
  })

  it('refuses bytes that are not UTF-8', async () => {
    const validated = validateMicroSBOM(Uint8Array.of(0x5b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x5d), MICRO_SBOM_OVERLAYS)
    await expect(validated).rejects.toThrow(GraphTextError)
    await expect(validated).rejects.toThrow('Document text: is not UTF-8')
  })

  it('reports a document that is no object as W0', async () => {
    for (const parsed of [JSON.parse('[]'), JSON.parse('null'), 'micro-sbom']) {
      expect(await validateMicroSBOM(JSON.stringify(parsed), MICRO_SBOM_OVERLAYS)).toEqual([
        { rule: 'W0', detail: 'the document is no JSON object' },
      ])
      await expect(
        MicroSBOMOverlays.load(parsed, (id: string) => id, MICRO_SBOM_OVERLAYS),
      ).rejects.toMatchObject({ rule: 'W0' })
    }
  })

  it('reports no spec or another as W0, and no version or another as E5, alone', async () => {
    const doc: Doc = { ...microSBOMDoc(reactorRecords()) }
    const bare: object = Object.create(null)
    for (const [changed, rule] of [
      [{ spec: 'micro-sbom-v1' }, 'W0'],
      [{ spec: undefined }, 'W0'],
      [{ version: 2 }, 'E5'],
      [{ version: undefined }, 'E5'],
      [{ version: '1' }, 'E5'],
      [{ version: bare }, 'E5'],
    ] as const) {
      const other: Doc = { ...doc, ...changed }
      for (const [member, value] of Object.entries(changed)) {
        if (value === undefined) {
          delete other[member]
        }
      }
      expect(await validateMicroSBOM(JSON.stringify(other), MICRO_SBOM_OVERLAYS)).toMatchObject([{ rule }])
    }
  })

  it('reports a block out of its place, one that is no list, or an empty one as W11, alone', async () => {
    const doc = microSBOMDoc(reactorRecords())
    const { k: packages, ...rest } = doc
    for (const broken of [
      { ...rest, k: packages },
      { k: packages, ...doc },
      { ...doc, d: {} },
      Object.fromEntries(
        Object.entries(doc).flatMap(([key, value]): [string, unknown][] =>
          key === 'g' ? [['r', []], [key, value]] : [[key, value]],
        ),
      ),
    ]) {
      expect(await validateMicroSBOM(JSON.stringify(broken), MICRO_SBOM_OVERLAYS)).toMatchObject([{ rule: 'W11' }])
    }
    expect(await validateMicroSBOM(JSON.stringify({ ...doc, x: [] }), MICRO_SBOM_OVERLAYS)).toEqual([])
  })

  it('reports a reference to a later record of its own kind as W10, but for the edges that may', async () => {
    expect(await check(mutualRecords('.'))).toEqual([])
    const doc: unknown[] = [
      { type: 'package', id: 'pkg:npm/a' },
      { type: 'package', id: 'pkg:npm/b' },
      { type: 'dependency', package: 0, dependsOn: [3] },
      { type: 'dependency', package: 1 },
      { type: 'dependencyGroup', name: 'main', direct: [2] },
      { type: 'member', key: 'm', dependencyGroups: [4] },
      { type: 'workspace', root: 5, members: [5] },
      { type: 'producer', tool: 'npm', workspaces: [6] },
    ]
    expect(await check(doc)).toMatchObject([{ rule: 'W10', block: 'dependency', at: 0 }])
  })
})

function microSBOMDoc(list: readonly unknown[]): Doc {
  const doc = microSBOMOf(list)
  if (!isObject(doc)) {
    throw new Error('No document')
  }
  return { ...doc }
}

const KEYS = {
  name: MICRO_SBOM_SPEC.overlays.keys.get('name') ?? '',
  scope: MICRO_SBOM_SPEC.overlays.keys.get('scope') ?? '',
  subjects: MICRO_SBOM_SPEC.overlays.keys.get('subjects') ?? '',
  at: MICRO_SBOM_SPEC.overlays.keys.get('at') ?? '',
  entries: MICRO_SBOM_SPEC.overlays.keys.get('entries') ?? '',
  declaration: MICRO_SBOM_SPEC.overlays.keys.get('declaration') ?? '',
  value: MICRO_SBOM_SPEC.chunks.keys.get('value') ?? '',
}
const OVERLAYS = MICRO_SBOM_SPEC.overlays.key
const CHUNKS = MICRO_SBOM_SPEC.chunks.key

function blockOf(doc: Doc, key: string): Record<string, unknown>[] {
  const block = doc[key]
  return Array.isArray(block) ? block.filter(isObject) : []
}

function withBlock(doc: Doc, key: string, records: readonly unknown[]): Doc {
  return { ...doc, [key]: records }
}

type Flag = true

const FLAGGED: GraphOverlayRegistry<{ flag: Flag; locations: { file: string } }> = {
  flag: {
    subject: 'group',
    repeatable: false,
    value: { type: 'true' },
    isValue: (value: unknown): value is Flag => value === true,
  },
  locations: {
    subject: 'member',
    repeatable: true,
    value: { type: 'object', properties: new Map([['file', { type: 'string' }]]), required: ['file'] },
    isValue: (value: unknown): value is { file: string } =>
      typeof value === 'object' && value !== null && 'file' in value,
  },
}

async function withOverlays(): Promise<Doc> {
  const { store } = reactor(newStore())
  const overlays = new MicroSBOMOverlays(store, FLAGGED)
  const numbering = await store.numbering()
  const [producer = -1] = numbering.table('producer')
  const [workspace = -1] = numbering.table('workspace')
  for (const member of numbering.table('member')) {
    overlays.set('locations', [producer, workspace, member], { file: 'pom.xml' })
    const read = store.readStored(member)
    for (const group of read.kind === 'member' ? (read.dependencyGroups ?? []) : []) {
      overlays.set('flag', [producer, workspace, member, group], true)
    }
  }
  return documentOf(overlays)
}

async function documentOf<Values>(overlays: MicroSBOMOverlays<string, Values>): Promise<Doc> {
  const doc = await overlays.document()
  if (!isObject(doc)) {
    throw new Error('No document')
  }
  return { ...doc }
}

function named(doc: Doc, name: string): number {
  const at = blockOf(doc, OVERLAYS).findIndex(record => record[KEYS.name] === name)
  if (at < 0) {
    throw new Error(`No record named ${name}`)
  }
  return at
}

function overlayAt(doc: Doc, at: number): Record<string, unknown> {
  const record = blockOf(doc, OVERLAYS)[at]
  if (!record) {
    throw new Error(`No overlay record ${at}`)
  }
  return record
}

function withOverlay(doc: Doc, at: number, record: unknown): Doc {
  return withBlock(doc, OVERLAYS, withRecord(blockOf(doc, OVERLAYS), at, record))
}

describe('validateMicroSBOM on overlays', () => {
  it('accepts the overlays a store writes', async () => {
    expect(await validateMicroSBOM(JSON.stringify(await withOverlays()), FLAGGED)).toEqual([])
  })

  it('skips overlays of names the registry lacks', async () => {
    const doc = await withOverlays()
    expect(await validateMicroSBOM(JSON.stringify(doc), MICRO_SBOM_OVERLAYS)).toEqual([])
  })

  it('reports a scope that is no subject path, or two over one subject, as O1', async () => {
    const doc = await withOverlays()
    const at = named(doc, 'flag')
    const record = overlayAt(doc, at)
    const strayed = withOverlay(doc, at, { ...record, [KEYS.scope]: [1] })
    expect(
      (await validateMicroSBOM(JSON.stringify(strayed), FLAGGED)).map(({ rule }) => rule),
    ).toEqual(['O1'])
    const scope = record[KEYS.scope]
    const over = withBlock(doc, OVERLAYS, [
      ...blockOf(doc, OVERLAYS),
      { ...record, [KEYS.scope]: Array.isArray(scope) ? scope.slice(0, 2) : [] },
    ])
    expect(
      (await validateMicroSBOM(JSON.stringify(over), FLAGGED)).map(({ rule }) => rule),
    ).toEqual(['O1'])
  })

  it('reports a subject count other than its scope has as O2', async () => {
    const doc = await withOverlays()
    const record = overlayAt(doc, 0)
    const subjects = record[KEYS.subjects]
    const miscounted = withOverlay(doc, 0, {
      ...record,
      [KEYS.subjects]: typeof subjects === 'number' ? subjects + 1 : 0,
    })
    expect(
      (await validateMicroSBOM(JSON.stringify(miscounted), FLAGGED)).map(({ rule }) => rule),
    ).toEqual(['O2'])
  })

  it('reports a value its spec refuses as O3', async () => {
    const doc = await withOverlays()
    const at = named(doc, 'flag')
    const record = overlayAt(doc, at)
    const refused = withOverlay(doc, at, {
      [KEYS.name]: 'flag',
      [KEYS.declaration]: record[KEYS.declaration],
      [KEYS.scope]: record[KEYS.scope],
      [KEYS.subjects]: record[KEYS.subjects],
      [KEYS.at]: [0],
      [KEYS.entries]: ['yes'],
    })
    expect(
      (await validateMicroSBOM(JSON.stringify(refused), FLAGGED)).map(({ rule }) => rule),
    ).toEqual(['O3'])
  })
})

type Advisory = { id: string }

const SHARED: GraphOverlayRegistry<{
  'example.advisory': Advisory
  'example.note': Advisory
  'example.affects': Advisory
}> = {
  'example.advisory': {
    shared: true,
    value: { type: 'json' },
    isValue: (value: unknown): value is Advisory =>
      typeof value === 'object' && value !== null && 'id' in value,
  },
  'example.note': {
    shared: true,
    value: { type: 'json' },
    isValue: (value: unknown): value is Advisory =>
      typeof value === 'object' && value !== null && 'id' in value,
  },
  'example.affects': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
    isValue: (value: unknown): value is Advisory =>
      typeof value === 'object' && value !== null && 'id' in value,
  },
}

async function withShared(ids: readonly string[] = ['EX-1', 'EX-2']): Promise<Doc> {
  const { store } = reactor(newStore())
  const overlays = new MicroSBOMOverlays(store, SHARED)
  const numbering = await store.numbering()
  const [first = -1, ...rest] = numbering.table('package')
  for (const pkg of rest) {
    overlays.set('example.affects', [pkg], { id: 'EX-1' })
  }
  for (const id of ids) {
    overlays.set('example.affects', [first], { id })
  }
  return documentOf(overlays)
}

async function sharedRules(doc: Doc): Promise<MicroSBOMRule[]> {
  return (await validateMicroSBOM(JSON.stringify(declaredDocument(SHARED, doc)), SHARED)).map(
    ({ rule }) => rule,
  )
}

function appended(doc: Doc, ...records: unknown[]): Doc {
  return withBlock(doc, OVERLAYS, [...blockOf(doc, OVERLAYS), ...records])
}

function withChunks(doc: Doc, ...records: unknown[]): Doc {
  const chunks = blockOf(doc, CHUNKS)
  const { [OVERLAYS]: overlays, ...rest } = doc
  return { ...rest, [CHUNKS]: [...chunks, ...records], [OVERLAYS]: overlays }
}

describe('validateMicroSBOM on shared types', () => {
  it("accepts the item spaces a store writes, and items of a shared type no value holds", async () => {
    const doc = await withShared()
    expect(await sharedRules(doc)).toEqual([])
    const unheld = { [KEYS.name]: 'example.note', [KEYS.scope]: [], [KEYS.subjects]: 1, [KEYS.entries]: [{ id: 'EX-3' }] }
    expect(await sharedRules(appended(doc, unheld))).toEqual([])
  })

  it('reports an item number past its space as O3', async () => {
    const doc = await withShared()
    const affects = named(doc, 'example.affects')
    const record = overlayAt(doc, affects)
    const entries = record[KEYS.entries]
    const past = { ...record, [KEYS.entries]: Array.isArray(entries) ? entries.map(() => [2]) : [] }
    expect(await sharedRules(withOverlay(doc, affects, past))).toEqual(['O3'])
  })

  it('reads a declaration by its keys, never by a member spelled as a name', async () => {
    const doc = declaredDocument(SHARED, await withShared())
    const DECLARATIONS = MICRO_SBOM_SPEC.declarations.key
    const nameKey = MICRO_SBOM_SPEC.declarations.keys.get('name') ?? ''
    const rules = async (records: Record<string, unknown>[]) =>
      (await validateMicroSBOM(JSON.stringify({ ...doc, [DECLARATIONS]: records }), SHARED)).map(({ rule }) => rule)
    const declarations = blockOf(doc, DECLARATIONS)
    expect(await rules(declarations.map(record => ({ ...record, name: 'example.other' })))).toEqual([])
    const [first = {}, ...rest] = declarations
    const { [nameKey]: name, ...unnamed } = first
    expect(await rules([{ ...unnamed, name }, ...rest])).toEqual(['O1'])
  })

  it('reports two equal chunks as W8, and the chunks after the overlays as W11', async () => {
    const doc = await withShared(Array.from({ length: 12 }, (_, at) => `EX-${at}`.padEnd(200, '.')))
    const [chunk] = blockOf(doc, CHUNKS).filter(record => String(record[KEYS.name]).endsWith('/chunk'))
    expect(chunk).toBeDefined()
    expect(await sharedRules(withChunks(doc, chunk))).toEqual(['W8'])
    const { [CHUNKS]: chunks, ...rest } = doc
    expect(await sharedRules({ ...rest, [CHUNKS]: chunks })).toEqual(['W11'])
  })

  it('reports a space record with a scope, a second one, or one of no spot, as O1', async () => {
    const doc = await withShared()
    const space = named(doc, 'example.advisory')
    const record = overlayAt(doc, space)
    expect(await sharedRules(withOverlay(doc, space, { ...record, [KEYS.scope]: [0] }))).toEqual(['O1'])
    expect(await sharedRules(appended(doc, record))).toEqual(['O1'])
    expect(await sharedRules(appended(doc, { ...record, [KEYS.name]: 'example.advisory/id' }))).toEqual(['O1'])
  })

  it('reports a chunk that is no chunk of a list as O1, and one with no value as O3, but skips one of no declared overlay', async () => {
    const doc = await withShared()
    expect(await sharedRules(withChunks(doc, { [KEYS.name]: 'example.note', [KEYS.value]: { id: 'EX-3' } }))).toEqual(['O1'])
    expect(await sharedRules(withChunks(doc, { [KEYS.name]: 'example.affects/entries/chunk' }))).toEqual(['O3'])
    const undeclared = { [KEYS.name]: 'example.unknown/entries/chunk', [KEYS.value]: [null] }
    expect(await sharedRules(withChunks(doc, undeclared))).toEqual([])
  })

  it('reports a space record, or a scoped record, without a subject count as O2', async () => {
    const doc = await withShared()
    for (const name of ['example.advisory', 'example.affects']) {
      const at = named(doc, name)
      const { [KEYS.subjects]: _, ...uncounted } = overlayAt(doc, at)
      expect(await sharedRules(withOverlay(doc, at, uncounted))).toEqual(['O2'])
    }
  })
})