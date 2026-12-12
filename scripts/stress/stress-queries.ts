import { Q } from '@socketsecurity/micrograph/graph-query'

import { STRESS_REGISTRY } from './stress-graph.js'

import type {
  GraphListOptions,
  GraphQueryBudget,
  GraphQueryEngine,
  GraphQueryFailure,
  GraphQuerySort,
  GraphQueryStats,
  GraphListing,
  NodesExpr,
  QueryExpr,
} from '@socketsecurity/micrograph/graph-query'

const EXPLAINED_SUBJECTS: ReadonlySet<string> = new Set(['member', 'group', 'use', 'memberDependency'])

/** The overlays `explain` may name (C2): those whose subject's last level is the walk's dependency, group or member. */
export const STRESS_EXPLAINED: readonly string[] = Object.entries(STRESS_REGISTRY)
  .filter(([, overlay]) => 'subject' in overlay && EXPLAINED_SUBJECTS.has(overlay.subject))
  .map(([name]) => name)

export type StressParams = { readonly hot: readonly string[]; readonly many: readonly string[]; readonly top: readonly string[] }

export type StressQuery = { readonly name: string; readonly expr: QueryExpr<GraphQuerySort> }

export function stressQueries(explained: readonly string[]): StressQuery[] {
  const named = (param: keyof StressParams): NodesExpr => Q.named('package', 'id', Q.param(param))
  const hot = named('hot')
  const many = named('many')
  const top = named('top')
  const members = Q.nodes('member')
  const paths = (packages: NodesExpr) => Q.paths('group', members, packages.listers('subject', 'dependency'), 'all')
  return [
    { name: 'dependents.hot', expr: Q.dependents(hot, undefined, 'all') },
    { name: 'dependents.hot.depth1', expr: Q.dependents(hot, 1, 'all') },
    { name: 'dependents.many', expr: Q.dependents(many, undefined, 'all') },
    { name: 'dependencies.top', expr: Q.dependencies(top, undefined, 'all') },
    { name: 'dependencies.many', expr: Q.dependencies(many, undefined, 'all') },
    { name: 'why.hot', expr: Q.why(hot, 3, { cross: 'all', total: true }) },
    { name: 'why.many', expr: Q.why(many, 3, { cross: 'all', total: true, bySource: true }) },
    { name: 'explain.hot', expr: Q.explain(hot, explained, { cross: 'all' }) },
    { name: 'explain.many', expr: Q.explain(many, explained, { cross: 'all' }) },
    { name: 'dropped.hot', expr: Q.dropped(hot, { cross: 'all' }) },
    { name: 'dropped.many', expr: Q.dropped(many, { cross: 'all', bySource: true }) },
    { name: 'shortest.hot', expr: paths(hot).shortest(3) },
    { name: 'shortest.many', expr: paths(many).shortest(3) },
    { name: 'count.hot', expr: paths(hot).count() },
    { name: 'count.many', expr: paths(many).count() },
    { name: 'graph.hot', expr: paths(hot).graph() },
    { name: 'graph.many', expr: paths(many).graph() },
    { name: 'introducedBy.hot', expr: Q.introducedBy('use', hot, 'all') },
    { name: 'introducedBy.many', expr: Q.introducedBy('use', many, 'all') },
    { name: 'variants', expr: Q.variants() },
  ]
}

export type StressOutcome = 'ok' | GraphQueryFailure['kind'] | 'thrown'

type Ended = {
  readonly outcome: StressOutcome
  readonly message?: string
  readonly stats: GraphQueryStats
  // UTF-8 bytes of the items streamed, as JSON.
  readonly bytes: number
}

export type StressRun = Ended & { readonly listing?: Ended }

/** Every limit set, as the engine would otherwise default them. */
export type StressLimits = GraphListOptions & { readonly budget: number; readonly memoryLimit: number; readonly timeLimitMs: number }

const NO_STATS: GraphQueryStats = { ms: 0, steps: 0, held: 0, built: 0 }

function ended(stats: GraphQueryStats, bytes: number, error?: GraphQueryFailure): Ended {
  return error ? { outcome: error.kind, message: error.message, stats, bytes } : { outcome: 'ok', stats, bytes }
}

function textBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, (_, at: unknown) => (typeof at === 'bigint' ? String(at) : at)))
}

type Lister = (options: GraphListOptions) => Promise<GraphListing<unknown>>

// A listing runs under the limits alone.
async function listed(list: Lister, options: GraphListOptions): Promise<Ended> {
  const listing = await list(options)
  return listing.ok ? ended(listing.stats, textBytes(listing.value)) : ended(listing.stats, 0, listing.error)
}

/** The run's and its listing's time, steps and cache summed, and the most either held. */
export function stressStats(run: StressRun): GraphQueryStats {
  const listing = run.listing?.stats ?? NO_STATS
  return {
    ms: run.stats.ms + listing.ms,
    steps: run.stats.steps + listing.steps,
    held: Math.max(run.stats.held, listing.held),
    built: run.stats.built + listing.built,
  }
}

// The host holds at most a chunk or the one listing an answer asks for.
export async function runStressQuery(
  engine: GraphQueryEngine,
  query: StressQuery,
  params: StressParams,
  options: GraphListOptions,
): Promise<StressRun> {
  const started = performance.now()
  try {
    const plan = engine.compile(query.expr)
    let bytes = 0
    let list: Lister | undefined
    for await (const chunk of engine.stream(plan, { ...options, params })) {
      if (chunk.chunk === 'items') {
        const { value } = chunk
        if (value.sort === 'subjects') {
          list = sent => value.set.paths(sent)
        } else {
          if (value.sort === 'nodes' && value.complemented && value.universe) {
            const { universe } = value
            list = sent => universe.nodes(sent)
          }
          bytes += textBytes(value)
        }
        continue
      }
      const run = ended(chunk.stats, bytes, chunk.status === 'error' ? chunk.error : undefined)
      return run.outcome === 'ok' && list ? { ...run, listing: await listed(list, options) } : run
    }
    throw new Error('The stream ended without an end chunk')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { outcome: 'thrown', message, stats: { ...NO_STATS, ms: performance.now() - started }, bytes: 0 }
  }
}

export type StressBudgetCase = { readonly limit: GraphQueryBudget; readonly options: StressLimits }

export const STRESS_TIGHT_DIVISOR = 4

// Below these, a limit a fraction of the need is too small to tell a prompt refusal from noise.
const MIN_STEPS = 1000
const MIN_HELD = 64 * 1024
const MIN_MS = 40

export function stressBudgetCases(warm: GraphQueryStats, base: StressLimits): StressBudgetCase[] {
  const tight = (need: number) => Math.floor(need / STRESS_TIGHT_DIVISOR)
  const cases: StressBudgetCase[] = []
  if (warm.steps >= MIN_STEPS) {
    cases.push({ limit: 'steps', options: { ...base, budget: tight(warm.steps) } })
  }
  if (warm.held >= MIN_HELD) {
    cases.push({ limit: 'memory', options: { ...base, memoryLimit: tight(warm.held) } })
  }
  if (warm.ms >= MIN_MS) {
    cases.push({ limit: 'time', options: { ...base, timeLimitMs: tight(warm.ms) } })
  }
  return cases
}

export function stressEnded(run: StressRun): Ended {
  return run.listing && run.outcome === 'ok' ? run.listing : run
}

/** B2 and B5 refuse before a charge would pass the limit, so no run's `steps` or `held` passes it; B4 refuses only past the time limit. */
export function stressLimitBreaks(limits: StressLimits, run: StressRun): string[] {
  const { outcome, stats } = stressEnded(run)
  const breaks: string[] = []
  if (stats.steps > limits.budget) {
    breaks.push(`spent ${stats.steps} steps, past a budget of ${limits.budget}`)
  }
  if (stats.held > limits.memoryLimit) {
    breaks.push(`held ${stats.held} bytes, past a limit of ${limits.memoryLimit}`)
  }
  if (outcome === 'time' && !(stats.ms > limits.timeLimitMs)) {
    breaks.push(`refused for time at ${stats.ms} ms, within a limit of ${limits.timeLimitMs} ms`)
  }
  return breaks
}

/** How close to the limit it names a refused run came, or how late past a time limit. */
export function stressOvershoot(limits: StressLimits, run: StressRun): string | undefined {
  const { outcome, stats } = stressEnded(run)
  switch (outcome) {
    case 'steps':
      return `${limits.budget - stats.steps} steps left of the budget`
    case 'memory':
      return `${limits.memoryLimit - stats.held} bytes left of the limit`
    case 'time':
      return `${Math.round(stats.ms - limits.timeLimitMs)} ms past the limit`
    default:
      return undefined
  }
}

/** A tight run must refuse for the limit set. */
export function stressBudgetBreaks(budget: StressBudgetCase, run: StressRun): string[] {
  const { outcome, message } = stressEnded(run)
  return outcome === budget.limit ? [] : [`ended ${outcome}${message ? ` (${message})` : ''}, not ${budget.limit}`]
}
