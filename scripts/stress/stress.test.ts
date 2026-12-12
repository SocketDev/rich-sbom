import { createHash } from 'node:crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import { isObject } from '@socketsecurity/micrograph/document'
import { GRAPH_QUERY_BUDGET } from '@socketsecurity/micrograph/graph-query'
import { microSBOMQueryEngine } from '@socketsecurity/micrograph/micro-sbom-query'
import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { SOCKET_UNRESOLVED_OVERLAYS } from '@socketsecurity/micrograph/socket-overlays'
import { validateMicroSBOM } from '@socketsecurity/micrograph/validate'

import { STRESS_REGISTRY, buildStressGraph, stressShape, stressTargets } from './stress-graph.js'
import {
  STRESS_EXPLAINED,
  runStressQuery,
  stressBudgetBreaks,
  stressBudgetCases,
  stressEnded,
  stressLimitBreaks,
  stressQueries,
  stressStats,
} from './stress-queries.js'

import type { GraphQueryBudget } from '@socketsecurity/micrograph/graph-query'
import type { StressBudgetCase, StressLimits, StressQuery, StressRun } from './stress-queries.js'

const SHAPE = stressShape(1_000_000, 1)
const MEMBERS_SHAPE = stressShape(300_000, 1, 'members')
const SMOKE_QUERIES = ['dependents.hot', 'why.many', 'explain.hot', 'dropped.many', 'count.hot', 'graph.many', 'introducedBy.many']
// Time limits are left to the stress run: a smoke size's queries take too few milliseconds to time.
const SMOKE_LIMITS: readonly GraphQueryBudget[] = ['steps', 'memory']

type Entry = Readonly<Record<string, unknown>>

function records(doc: unknown, block: string): Entry[] {
  const list = isObject(doc) ? doc[block] : undefined
  return Array.isArray(list) ? list.filter(isObject) : []
}

function list(record: Entry, member: string): unknown[] {
  const value = record[member]
  return Array.isArray(value) ? value : []
}

async function written(shape: typeof SHAPE): Promise<string> {
  const { overlays } = await buildStressGraph(shape)
  let text = ''
  for await (const chunk of overlays.chunks()) {
    text += chunk
  }
  return text
}

let text = ''
let doc: unknown

beforeAll(async () => {
  text = await written(SHAPE)
  doc = JSON.parse(text)
}, 120_000)

describe('the stress generator', () => {
  it('writes the same document for the same seed', () => {
    expect(createHash('sha256').update(text).digest('hex')).toBe('60ab7eb446aeba1f2174b79127f044dd9daf4e1f08d7119dbb1f5a3e292c4ff4')
  })

  it('writes a document the spec accepts, lockfile form included', async () => {
    expect(await validateMicroSBOM(JSON.stringify(doc), STRESS_REGISTRY)).toEqual([])
  })

  it('writes a document the spec accepts with members values only', async () => {
    expect(await validateMicroSBOM(await written(MEMBERS_SHAPE), STRESS_REGISTRY)).toEqual([])
  })

  it('writes the shapes the spec allows: cycles, module dependencies, replacements, flags, versions, unreached', () => {
    const dependencies = records(doc, 'd')
    const ids = records(doc, 'k').map(({ i }) => String(i))
    const names = new Set(ids.map(id => id.slice(0, id.lastIndexOf('@'))))
    const overlays = new Set(records(doc, 'o').map(({ n }) => String(n).split('/')[0]))
    expect({
      cycles: dependencies.some((dependency, at) => list(dependency, 'd').some(target => typeof target === 'number' && target >= at)),
      modules: dependencies.some(dependency => dependency['m'] !== undefined),
      replacements: records(doc, 'r').length > 0,
      unresolved: dependencies.some(dependency => dependency['u'] === true),
      incomplete: dependencies.some(dependency => dependency['i'] === true),
      versions: names.size < ids.length,
      unreached: records(doc, 'w').some(workspace => list(workspace, 'u').length > 0),
      members: records(doc, 'm').length > records(doc, 'w').length,
    }).toEqual({ cycles: true, modules: true, replacements: true, unresolved: true, incomplete: true, versions: true, unreached: true, members: true })
    expect([...overlays].sort()).toEqual([
      'declarations',
      'definedAt',
      'environment',
      'example.license',
      'maven.scope',
      'producer',
      'socket.dev',
      'socket.unknown',
      'writtenAt',
    ])
  })
})

describe('query budgets on a generated graph', () => {
  const warm = new Map<string, StressRun>()
  const tight = new Map<string, { query: StressQuery; budget: StressBudgetCase; run: StressRun }>()

  beforeAll(async () => {
    const overlays = await MicroSBOMOverlays.load(doc, (id: string) => id, STRESS_REGISTRY)
    const engine = microSBOMQueryEngine(new TextEncoder().encode(text), overlays, { unresolvedOverlays: SOCKET_UNRESOLVED_OVERLAYS })
    const params = stressTargets(SHAPE)
    const base: StressLimits = { budget: GRAPH_QUERY_BUDGET, memoryLimit: engine.defaultMemoryLimit, timeLimitMs: 120_000 }
    for (const query of stressQueries(STRESS_EXPLAINED).filter(({ name }) => SMOKE_QUERIES.includes(name))) {
      // The second run reuses the first's cache (B6), so its stats are what the query needs when warm.
      await runStressQuery(engine, query, params, base)
      const run = await runStressQuery(engine, query, params, base)
      warm.set(query.name, run)
      for (const budget of stressBudgetCases(stressStats(run), base)) {
        tight.set(`${query.name} ${budget.limit}`, { query, budget, run: await runStressQuery(engine, query, params, budget.options) })
      }
    }
  }, 120_000)

  const cases = SMOKE_QUERIES.flatMap(query => SMOKE_LIMITS.map(limit => `${query} ${limit}`))

  it.each(SMOKE_QUERIES)('%s: answers within the default limits', name => {
    const run = warm.get(name)
    expect(run && stressEnded(run)).toMatchObject({ outcome: 'ok' })
  })

  it.each(cases)('%s: refused naming the limit it hit', name => {
    const found = tight.get(name)
    expect(found && stressBudgetBreaks(found.budget, found.run)).toEqual([])
  })

  it.each(cases)('%s: refused only past the limit (B2, B3, B5)', name => {
    const found = tight.get(name)
    expect(found && stressLimitBreaks(found.query, found.budget.options, found.run)).toEqual([])
  })
})
