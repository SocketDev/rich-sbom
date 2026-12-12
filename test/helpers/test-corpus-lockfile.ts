import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { graphLayout } from '../../src/graph/graph-layout.js'
import { lockfileFormProblems, lockfileEncoding } from './test-lockfile.js'
import {
  graphItemReader,
  graphOverlayRecords,
  graphOverlaysAmong,
  microSBOMOverlayValues,
  microSBOMSubjectGraph,
} from '../../src/overlay/overlay.js'
import { GraphOverlayOwners } from '../../src/overlay/overlay-declarations.js'
import { GraphRecordReader, graphItemBudget } from '../../src/overlay/overlay-records.js'
import { CORPUS_REGISTRIES } from './test-corpus.js'
import { lockfileDocument } from './test-corpus-documents.js'
import { valueCoreProblems } from './test-corpus-core.js'
import { laidOut } from './test-record-list.js'
import { below, random } from './test-scenarios.js'

import type { CorpusFrom } from './test-corpus.js'
import type { LockfileCase, LockfileFormCase, ContentsMemberInput } from './test-lockfile.js'
import type { Random } from './test-scenarios.js'

// A content is a package or member and a variant of its facts, two flag bits.
const FLAGS = 2

function variant(label: number, bits = 0): number {
  return (label << FLAGS) | bits
}

const chain = (leaf: number): ContentsMemberInput => ({
  contents: [variant(0), variant(1), variant(2), variant(3, leaf)],
  children: [[1], [2], [3], []],
  groups: [[0]],
})

const tie = (leaf: number): ContentsMemberInput => ({
  contents: [variant(0), variant(1, leaf)],
  children: [[1], []],
  groups: [[0]],
})

const cycle: ContentsMemberInput = {
  contents: [variant(0), variant(1)],
  children: [[1], [0]],
  groups: [],
  declarations: [0],
}

function fan(order: readonly number[]): ContentsMemberInput {
  return {
    contents: [variant(0), ...order.map(label => variant(label))],
    children: [order.map((_, index) => index + 1), ...order.map(() => [])],
    groups: [[0]],
  }
}

function fans(count: number): ContentsMemberInput[] {
  const labels = Array.from({ length: count }, (_, index) => index + 1)
  return [
    fan(labels),
    fan([...labels].reverse()),
    fan([...labels.filter(label => label % 2), ...labels.filter(label => !(label % 2))]),
  ]
}

const HANDMADE: readonly [string, readonly ContentsMemberInput[]][] = [
  ['a difference deep in a tree', [chain(0), chain(0), chain(1)]],
  ['a tie broken by the contents that sort first', [tie(1), tie(0)]],
  [
    'a tree reaching a package twice',
    [{ contents: [variant(0), variant(1), variant(2), variant(3), variant(3, 1)], children: [[1, 2], [3], [4], [], []], groups: [[0]] }],
  ],
  [
    'unreached dependencies read with no replacements',
    [
      { contents: [variant(0), variant(1)], children: [[1], []], groups: [[0]] },
      {
        contents: [variant(0), variant(1, 1), variant(2), variant(1)],
        children: [[1], [], [3], []],
        groups: [[0]],
        declarations: [2, 0],
      },
    ],
  ],
  [
    'a declaration a group of its member reaches',
    [
      { contents: [0, 4, 0, 4], children: [[2], [1], [], [0]], groups: [[0, 1]] },
      { contents: [0, 0, 0, 0, 0, 0], children: [[], [0], [3], [4, 4], [2, 5], [3]], groups: [[0, 3], [3]], declarations: [1] },
    ],
  ],
  ['alike cycles', [cycle, cycle]],
  ['a package that depends on itself, reached twice', [{ contents: [4, 4, 4], children: [[], [1], [0]], groups: [[2], [1]] }]],
  [
    'two packages that depend on each other',
    [
      { contents: [4, 0, 4], children: [[], [0], [1]], groups: [[2], [2]] },
      { contents: [0, 5, 0], children: [[], [0], [1]], groups: [[1], [2], [2]] },
    ],
  ],
  ['a fan of 3 in three orders', fans(3)],
  ['a fan of 12 in three orders', fans(12)],
  ['a fan of 40 in three orders', fans(40)],
]

export function lockfileRandom(seed: number): (below: number) => number {
  let state = seed >>> 0
  return (under: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % under
  }
}

export function randomLockfileMember(next: (below: number) => number, cycles: boolean): ContentsMemberInput {
  const size = 2 + next(24)
  const contents = Array.from({ length: size }, () => variant(next(6), next(2)))
  const children = contents.map((_, position) => {
    const labels = new Set<number>()
    const list: number[] = []
    for (let tries = next(4); tries > 0; tries--) {
      const child = cycles && next(5) === 0 ? next(size) : position + 1 + next(size)
      const label = (contents[child] ?? -1) >> FLAGS
      if (child < size && !labels.has(label)) {
        labels.add(label)
        list.push(child)
      }
    }
    return list
  })
  return {
    contents,
    children,
    groups: Array.from({ length: next(3) }, () => Array.from({ length: 1 + next(3) }, () => next(size))),
    declarations: Array.from({ length: next(4) }, () => next(size)),
    asked: Array.from({ length: next(3) }, () => next(size)),
  }
}

const RANDOM_SEEDS = 60

async function encoderCase(name: string, from: CorpusFrom, members: readonly ContentsMemberInput[]): Promise<LockfileCase> {
  return { name, from, flags: FLAGS, members, expected: await lockfileEncoding(FLAGS, members) }
}

async function encoderCases(): Promise<LockfileCase[]> {
  const cases: LockfileCase[] = []
  for (const [name, members] of HANDMADE) {
    cases.push(await encoderCase(name, 'snapshot', members))
  }
  for (let seed = 1; seed <= RANDOM_SEEDS; seed++) {
    const next = lockfileRandom(seed)
    const members = Array.from({ length: 1 + next(4) }, () => randomLockfileMember(next, seed % 4 === 0))
    cases.push(await encoderCase(`random-${seed}`, 'snapshot', members))
  }
  return cases
}

type Doc = Record<string, unknown>[]

async function declaredPaths(written: unknown): Promise<number[][]> {
  const layout = graphLayout(MICRO_SBOM_SPEC, written)
  if ('rule' in layout || (await valueCoreProblems(MICRO_SBOM_SPEC, written)).length) {
    throw new Error('A generated document breaks the core rules')
  }
  const owners = GraphOverlayOwners.of(CORPUS_REGISTRIES['micro-sbom'], MICRO_SBOM_BUILT_INS)
  const { scoped, chunks } = graphOverlayRecords(layout, owners)
  const reader = new GraphRecordReader(chunks, graphItemBudget(written))
  const items = await graphItemReader(owners, scoped, reader)
  const registered = graphOverlaysAmong(owners, scoped)
  const walked = await microSBOMOverlayValues(await microSBOMSubjectGraph(JSON.stringify(written)), registered, reader, items)
  const values = walked[registered.findIndex(overlay => overlay.name === 'declarations')]
  if (!Array.isArray(values)) {
    throw new Error('A generated document has no declarations')
  }
  return values.map(({ path }) => path)
}

function listOf(record: Record<string, unknown>, name: string): number[] {
  const value = record[name]
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'number') : []
}

function ofType(doc: Doc, type: string): number[] {
  return doc.flatMap((record, at) => (record['type'] === type ? [at] : []))
}

function sortedWith(list: readonly number[], entry: number): number[] {
  return [...new Set([...list, entry])].sort((a, b) => a - b)
}

// Each edits lists in place, so positions and the declarations' paths hold.
const UNREACHED_ADDED = 'an unreached dependency added'

const MUTATIONS: readonly ((doc: Doc, next: Random) => string | undefined)[] = [
  (doc, next) => {
    const groups = ofType(doc, 'dependencyGroup')
    const group = doc[groups[below(next, groups.length)] ?? -1]
    const dependencies = ofType(doc, 'dependency')
    const direct = group ? listOf(group, 'direct') : []
    const replaced = dependencies[below(next, dependencies.length)]
    if (!group || !direct.length || replaced === undefined || direct.includes(replaced)) {
      return undefined
    }
    direct[below(next, direct.length)] = replaced
    group['direct'] = direct
    return 'a direct dependency swapped'
  },
  (doc, next) => {
    const workspaces = ofType(doc, 'workspace')
    const workspace = doc[workspaces[below(next, workspaces.length)] ?? -1]
    const dependencies = ofType(doc, 'dependency')
    const added = dependencies[below(next, dependencies.length)]
    if (!workspace || added === undefined || listOf(workspace, 'unreached').includes(added)) {
      return undefined
    }
    workspace['unreached'] = sortedWith(listOf(workspace, 'unreached'), added)
    return UNREACHED_ADDED
  },
  (doc, next) => {
    const workspaces = ofType(doc, 'workspace')
    const workspace = doc[workspaces[below(next, workspaces.length)] ?? -1]
    const unreached = workspace ? listOf(workspace, 'unreached') : []
    if (!workspace || !unreached.length) {
      return undefined
    }
    unreached.splice(below(next, unreached.length), 1)
    if (unreached.length) {
      workspace['unreached'] = unreached
    } else {
      delete workspace['unreached']
    }
    return 'an unreached dependency dropped'
  },
  (doc, next) => {
    const dependencies = ofType(doc, 'dependency')
    const dependency = doc[dependencies[below(next, dependencies.length)] ?? -1]
    const dependsOn = dependency ? listOf(dependency, 'dependsOn') : []
    const added = dependencies[below(next, dependencies.length)]
    if (!dependency || added === undefined || dependsOn.includes(added)) {
      return undefined
    }
    dependency['dependsOn'] = sortedWith(dependsOn, added)
    return 'an edge added'
  },
  (doc, next) => {
    const groups = ofType(doc, 'dependencyGroup')
    const group = doc[groups[below(next, groups.length)] ?? -1]
    const replacements = group ? listOf(group, 'replacements') : []
    const all = ofType(doc, 'replacement')
    const added = all[below(next, all.length)]
    if (!group || added === undefined || replacements.includes(added)) {
      return undefined
    }
    group['replacements'] = sortedWith(replacements, added)
    return 'a replacement added'
  },
]

const MUTATIONS_PER_DOCUMENT = 24

async function formCases(): Promise<LockfileFormCase[]> {
  const cases: LockfileFormCase[] = []
  const add = async (name: string, from: CorpusFrom, document: unknown, paths: number[][] | undefined) => {
    const declared = paths && { name: 'declarations', subject: 'memberDependency', paths }
    const expected = (await valueCoreProblems(MICRO_SBOM_SPEC, document)).length ? undefined : await lockfileFormProblems(document, declared)
    if (from === 'construction' && expected?.length !== 0) {
      throw new Error(`${name} is not in lockfile form, though built through the encoder`)
    }
    if (expected) {
      cases.push({ name, from, document, ...(declared && { declared }), expected })
    }
  }
  for (const seed of [1, 2, 3]) {
    for (const shared of [false, true]) {
      const { doc: listed, written } = await lockfileDocument(seed, 1, shared)
      const doc: Doc = listed.filter(isObject)
      const base = `${shared ? 'workspaces' : 'modules'}-${seed}`
      const paths = await declaredPaths(written)
      await add(base, 'construction', laidOut(MICRO_SBOM_SPEC, doc), paths)
      const next = random(seed * 2 + (shared ? 1 : 0))
      for (let turn = 0; turn < MUTATIONS_PER_DOCUMENT; turn++) {
        const mutated: Doc = structuredClone(doc)
        const mutation = MUTATIONS[below(next, MUTATIONS.length)]
        const named = mutation?.(mutated, next)
        if (named !== undefined) {
          await add(`${base}, ${named} (${turn})`, 'snapshot', laidOut(MICRO_SBOM_SPEC, mutated), paths)
        }
        if (named === UNREACHED_ADDED) {
          await add(`${base}, ${named} (${turn}), no declarations overlay`, 'snapshot', laidOut(MICRO_SBOM_SPEC, mutated), undefined)
        }
      }
      await add(`${base}, no declarations overlay`, 'construction', laidOut(MICRO_SBOM_SPEC, doc), undefined)
    }
  }
  return cases
}

function lines(cases: readonly unknown[]): string {
  return `${cases.map(each => JSON.stringify(each)).join('\n')}\n`
}

export async function lockfileCorpusFiles(): Promise<{ path: string; text: string }[]> {
  return [
    { path: 'format/lockfile.jsonl', text: lines(await encoderCases()) },
    { path: 'format/lockfile-form.jsonl', text: lines(await formCases()) },
  ]
}
