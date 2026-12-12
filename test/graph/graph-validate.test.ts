import { describe, expect, it } from 'vitest'

import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'
import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import microSBOMJson from '../../src/format/micro-sbom-spec.json' with { type: 'json' }
import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import { corpusFiles, corpusLines, corpusSpec, field, readCorpus, text, texts } from '../helpers/test-corpus.js'
import { example, microSBOMSpecAcyclic } from '../helpers/test-domain.js'
import { type Random, below, random } from '../helpers/test-scenarios.js'
import { RecordList, laidOut } from '../helpers/test-record-list.js'
import { valueCoreProblems } from '../helpers/test-corpus-core.js'
import { changedAtlas } from '../helpers/test-atlas-docs.js'
import { randomWithinRecords, walkedWithinBreaks } from '../helpers/test-within-reference.js'
import { type GraphSpec, GraphSpecError, compileGraphSpec } from '../../src/graph/graph-spec.js'
import { GraphQueryEngine } from '../../src/query/graph-query.js'
import { graphCoreProblems, graphExtensionProblems, validateGraph } from '../../src/graph/graph-validate.js'
import { GraphTextError } from '../../src/graph/graph-errors.js'

const ATLAS = compileGraphSpec(atlasJson)

type Doc = { [member: string]: unknown }

const bytesOf = (json: string) => new TextEncoder().encode(json)

describe('validating a document against a spec of its own', () => {
  it.each(corpusLines('format/core.jsonl').map(each => [text(each, 'name'), each] as const))(
    'reports %s as the corpus does',
    async (_, each) => {
      expect(await valueCoreProblems(corpusSpec(text(each, 'spec')), field(each, 'document'))).toEqual(field(each, 'expected'))
    },
  )

  it('stops at a record missing a member, under a rule of its own', async () => {
    const spec = compileGraphSpec({
      ...atlasJson,
      rules: { ...atlasJson.rules, member: 'A14' },
    })
    expect(
      await validateGraph(spec, JSON.stringify(changedAtlas(11, { type: 'map', regions: [10] }))),
    ).toEqual([
      {
        rule: 'A14',
        block: 'map',
        at: 0,
        detail: 'A14: map 0 has no title as its form gives it',
      },
    ])
  })
})

describe('later records within a cycle', () => {
  it('may be named over every edge the spec lets a cycle name', async () => {
    const near = { kind: 'region', slot: 'near', within: 'cycle' }
    const withNear = (forward: readonly unknown[]) =>
      compileGraphSpec({
        ...atlasJson,
        kinds: atlasJson.kinds.map(kind =>
          kind.name === 'region'
            ? {
                ...kind,
                slots: [
                  ...kind.slots,
                  { role: 'near', arity: 'set', target: 'region' },
                ],
                keys: { ...kind.keys, near: 'e' },
              }
            : kind,
        ),
        cycles: {
          ...atlasJson.cycles,
          through: [
            ...atlasJson.cycles.through,
            { kind: 'region', slot: 'near' },
          ],
        },
        references: { ...atlasJson.references, forward },
      })
    const list = [
      { type: 'place', code: 'A' },
      { type: 'stop', place: 0 },
      { type: 'route', label: 'main', starts: [1] },
      { type: 'route', label: 'alt', starts: [1] },
      { type: 'region', name: 'north', routes: [2], near: [5] },
      { type: 'region', name: 'south', routes: [3], near: [4] },
      { type: 'map', title: 't', regions: [4, 5] },
    ]
    const spec = withNear([near])
    const doc = JSON.stringify(laidOut(spec, list))
    const forward = atlasJson.references.forward
    expect(await validateGraph(withNear([...forward, near]), doc)).toEqual([])
    expect(await validateGraph(withNear([near, ...forward]), doc)).toEqual([])
    const oneWay = JSON.stringify(
      laidOut(
        spec,
        list.map((record, at) => (at === 5 ? { type: 'region', name: 'south', routes: [3] } : record)),
      ),
    )
    expect(await validateGraph(withNear([near, ...forward]), oneWay)).toEqual([
      { rule: 'A13', block: 'region', at: 0, detail: 'near names the later region 1' },
    ])
  })
})

const ACYCLIC_MICRO_SBOM = microSBOMSpecAcyclic()

const SPECS_NAMED: Readonly<Record<string, readonly (readonly [string, GraphSpec])[]>> = {
  atlas: [['', ATLAS]],
  'micro-sbom': [
    ['', MICRO_SBOM_SPEC],
    [' with no cycles', ACYCLIC_MICRO_SBOM],
  ],
}

const CORE_DOCUMENTS = corpusFiles('documents', '.json').flatMap(name => {
  const doc: unknown = JSON.parse(readCorpus(`documents/${name}`))
  if (!isObject(doc)) {
    throw new Error(`${name} is no object`)
  }
  const specs = SPECS_NAMED[String(doc['spec'])]
  if (!specs) {
    throw new Error(`${name} names no spec this test knows`)
  }
  return specs.map(([variant, spec]) => ({ name: `${name}${variant}`, spec, doc }))
})

const MEMBER_VALUES: readonly ((next: Random, size: number) => unknown)[] = [
  (next, size) => below(next, size + 4) - 2,
  (next, size) => [below(next, size + 2), below(next, size + 2)],
  (next, size) => [below(next, size)],
  () => [],
  () => 2 ** 31,
  () => 1.5,
  () => 'x',
  () => null,
  () => true,
  () => ({}),
]

function blocksOf(doc: Doc): unknown[][] {
  return Object.values(doc).flatMap(block => (Array.isArray(block) ? [block] : []))
}

function mutate(doc: Doc, next: Random): void {
  const choice = below(next, 18)
  if (choice >= 16) {
    const member = choice === 16 ? 'spec' : 'version'
    doc[member] = MEMBER_VALUES[below(next, MEMBER_VALUES.length)]?.(next, 2)
    return
  }
  const keys = Object.keys(doc).filter(key => Array.isArray(doc[key]))
  const key = keys[below(next, keys.length)] ?? ''
  const found = doc[key]
  const block: unknown[] = Array.isArray(found) ? [...found] : []
  doc[key] = block
  if (choice === 14) {
    const { [key]: moved, ...rest } = doc
    for (const name of Object.keys(doc)) {
      Reflect.deleteProperty(doc, name)
    }
    Object.assign(doc, { [key]: moved }, rest)
    return
  }
  if (choice === 15) {
    doc[key] = block.length ? block.slice(0, 1) : 'text'
    return
  }
  const at = below(next, block.length)
  const record = block[at]
  if (!isObject(record)) {
    return
  }
  const names = Object.keys(record)
  const name = names[below(next, names.length)] ?? ''
  const value = record[name]
  const records = blocksOf(doc).flat()
  if (choice < 4) {
    block[at] = { ...record, [name]: MEMBER_VALUES[below(next, MEMBER_VALUES.length)]?.(next, block.length) }
  } else if (choice < 8) {
    const other = records.filter(each => isObject(each) && name in each)
    const from = other[below(next, other.length)]
    block[at] = { ...record, [name]: isObject(from) ? from[name] : undefined }
  } else if (choice < 9 && Array.isArray(value)) {
    const other = records.filter(each => isObject(each) && Array.isArray(each[name]))
    const from = other[below(next, other.length)]
    block[at] = { ...record, [name]: [...value, ...(isObject(from) && Array.isArray(from[name]) ? from[name] : [])] }
  } else if (choice < 10 && Array.isArray(value)) {
    block[at] = { ...record, [name]: [...value].reverse() }
  } else if (choice < 12) {
    const { [name]: _, ...rest } = record
    block[at] = rest
  } else if (choice < 13) {
    block[at] = [block[below(next, block.length)], 'text', null, []][below(next, 4)]
  } else {
    block.splice(at, 1)
  }
}

// The rules the random edits break, so that a generator breaking fewer fails.
const REACHED: readonly string[] = [
  'A0', 'A1', 'A10', 'A11', 'A13', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'E3', 'E5', 'W0', 'W1', 'W10', 'W11', 'W12', 'W14', 'W2', 'W3', 'W3b', 'W3c', 'W3d', 'W4', 'W5', 'W6', 'W7', 'W8',
]

describe('the core rules', () => {
  it.each(CORE_DOCUMENTS.filter(each => each.spec !== ACYCLIC_MICRO_SBOM).map(each => [each.name, each] as const))(
    'find %s valid',
    async (_, { spec, doc }) => {
      expect(await valueCoreProblems(spec, doc)).toEqual([])
    },
  )

  it('report the rules random edits break', { timeout: 60_000 }, async () => {
    const reached = new Set<string>()
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(Math.imul(seed, 0x9e3779b1))
      const source = CORE_DOCUMENTS[below(next, CORE_DOCUMENTS.length)]
      if (!source) {
        throw new Error('No corpus documents')
      }
      const doc: Doc = { ...source.doc }
      for (let edits = 1 + below(next, 3); edits > 0; edits--) {
        mutate(doc, next)
      }
      for (const { rule } of await valueCoreProblems(source.spec, doc)) {
        reached.add(rule)
      }
    }
    expect([...reached].sort()).toEqual(REACHED)
  })

  it.for(Array.from({ length: 400 }, (_, seed) => seed + 1))(
    'find the members a walk from each workspace finds unlisted (W3b), seed %i',
    async (seed, { expect }) => {
      const records = randomWithinRecords(seed)
      const list = new RecordList(MICRO_SBOM_SPEC, records)
      const found = (await valueCoreProblems(MICRO_SBOM_SPEC, laidOut(MICRO_SBOM_SPEC, records)))
        .filter(({ rule }) => rule === 'W3b')
        .map(({ at, detail }) => `workspace ${at}: ${/names (member \d+) /.exec(detail)?.[1]}`)
      const walked = walkedWithinBreaks(records).map(
        ([workspace, member]) => `workspace ${list.place(workspace).at}: member ${list.place(member).at}`,
      )
      expect(found.sort()).toEqual(walked.sort())
    },
  )

  it('read values nested as deep as a document may', async () => {
    const deep = `${'['.repeat(GRAPH_MAX_DEPTH - 3)}1${']'.repeat(GRAPH_MAX_DEPTH - 3)}`
    const json = example('micro-sbom.md')
      .replace('"k": [', `"k": [{"i":"x","more":${deep}},`)
      .replace('"d": [', `"d": [{"p":${deep}},`)
    const problems = await valueCoreProblems(MICRO_SBOM_SPEC, JSON.parse(json))
    expect(problems.map(({ rule }) => rule)).toContain('W1')
    expect(await graphCoreProblems(MICRO_SBOM_SPEC, bytesOf(json))).toEqual(problems)
  })

  it.each(corpusLines('format/text.jsonl').map(each => [text(each, 'name'), each] as const))(
    'read the text of %s',
    async (_, each) => {
      const expected = field(each, 'expected')
      const refused = field(expected, 'refused')
      const bytes = bytesOf(text(each, 'text'))
      const read = graphCoreProblems(MICRO_SBOM_SPEC, bytes)
      if (typeof refused === 'string') {
        await expect(read).rejects.toThrow(GraphTextError)
        await expect(read).rejects.toHaveProperty('message', refused)
        let error: unknown
        try {
          new GraphQueryEngine(MICRO_SBOM_SPEC, bytes)
        } catch (thrown) {
          error = thrown
        }
        expect(error).toBeInstanceOf(GraphTextError)
        expect(error).toHaveProperty('message', refused)
      } else {
        expect((await read).map(({ rule }) => rule)).toEqual(texts(field(expected, 'rules')))
      }
    },
  )

  it('refuse bytes that are not UTF-8 as text', async () => {
    const read = graphCoreProblems(MICRO_SBOM_SPEC, Uint8Array.from([0x5b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x5d]))
    await expect(read).rejects.toThrow(GraphTextError)
    await expect(read).rejects.toHaveProperty('message', 'Document text: is not UTF-8')
  })

  it('read escaped member names as their values do', async () => {
    const json = example('micro-sbom.md')
      .replace('"k": [', String.raw`"k": [{"\u0069":"a"},`)
      .replace(
        '"d": [',
        String.raw`"d": [{"\u0070":0,"d":[1.5]},{"p":0,"dir\u0065ct":true,"\u0064":[]},`,
      )
    const problems = await valueCoreProblems(MICRO_SBOM_SPEC, JSON.parse(json))
    expect(problems.length).toBeGreaterThan(0)
    expect(await graphCoreProblems(MICRO_SBOM_SPEC, bytesOf(json))).toEqual(problems)
  })

  it('refuse text that is no JSON', async () => {
    const read = graphCoreProblems(MICRO_SBOM_SPEC, bytesOf('[{'))
    await expect(read).rejects.toThrow(GraphTextError)
    await expect(read).rejects.toThrow(/^Document text: is no JSON: /)
  })
})

describe('spec extensions', () => {
  it('refuses a spec that names an extension the engine has no check for', async () => {
    const spec = compileGraphSpec({
      ...microSBOMJson,
      extensions: microSBOMJson.extensions.map(extension => ({ ...extension, name: 'elsewhere' })),
    })
    await expect(graphExtensionProblems(spec, new TextEncoder().encode('{}'))).rejects.toThrow(
      new GraphSpecError('Spec extension elsewhere has no registered check'),
    )
  })
})
