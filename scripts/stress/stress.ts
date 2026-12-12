import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { constants, createBrotliCompress } from 'node:zlib'

import { MICRO_SBOM_SPEC } from '@socketsecurity/micrograph/document'
import { graphDocumentOverlays } from '@socketsecurity/micrograph/document-overlays'
import { GraphQueryEngine, Q } from '@socketsecurity/micrograph/graph-query'
import { MICRO_SBOM_BUILT_INS } from '@socketsecurity/micrograph/micro-sbom-built-ins'
import { exportMicroSBOM } from '@socketsecurity/micrograph/micro-sbom-export'
import { microSBOMQueryEngine, microSBOMStoreQueryEngine } from '@socketsecurity/micrograph/micro-sbom-query'
import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { SOCKET_UNRESOLVED_OVERLAYS } from '@socketsecurity/micrograph/socket-overlays'
import { MicroSBOMStore } from '@socketsecurity/micrograph/store'
import { GraphBudgetError } from '@socketsecurity/micrograph/graph-errors'
import { GraphTreeMeter } from '@socketsecurity/micrograph/subject-index'
import { validateMicroSBOM } from '@socketsecurity/micrograph/validate'

import { STRESS_REGISTRY, buildStressGraph, stressShape, stressTargets } from './stress-graph.js'
import {
  STRESS_EXPLAINED,
  STRESS_TIGHT_DIVISOR,
  runStressQuery,
  stressBudgetBreaks,
  stressBudgetCases,
  stressEnded,
  stressLimitBreaks,
  stressOvershoot,
  stressQueries,
  stressStats,
} from './stress-queries.js'

import type { GraphListOptions } from '@socketsecurity/micrograph/graph-query'
import type { StressValueSet, StressValues } from './stress-graph.js'
import type { StressLimits, StressParams, StressQuery, StressRun } from './stress-queries.js'

type Stage = 'build' | 'brotli' | 'listing' | 'read' | 'validate' | 'queries'

const STAGES: readonly Stage[] = ['build', 'brotli', 'listing', 'read', 'validate', 'queries']

type Options = {
  readonly size: number
  readonly seed: number
  readonly out: string
  readonly capMb: number
  readonly stages: readonly Stage[]
  readonly brotli: number
  readonly budget: number
  readonly timeLimitMs: number
  // The memory limit a query refused under the engine's default runs again with.
  readonly ampleMb: number
  readonly doc: string
  readonly values: StressValueSet
}

type Phase = {
  stage: string
  phase: string
  outcome: 'ok' | 'refused' | 'broke'
  ms: number
  rssStartMb?: number
  peakMb?: number
  rssEndMb?: number
  heapMb?: number
  detail: string
  held?: number
  built?: number
  steps?: number
  findings?: string[]
}

const MARK = '@@stress '
const BUDGETS: ReadonlySet<string> = new Set(['steps', 'time', 'memory'])
// B4 checks the clock every fixed number of steps but bounds no delay: past a time limit, a refusal later than this is late.
const LATE_MS = 100
// A trivial query's runs give the engine's fixed cost per run.
const CALIBRATION_RUNS = 5
// Left under the cap for the spawning process, so a stage that reaches the cap is killed alone.
const SPAWNER_MB = 256

function parseSize(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i.exec(text)
  if (!match) {
    throw new Error(`No size ${text}: give bytes, or KB, MB or GB`)
  }
  const scale = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 }[(match[2] ?? 'B').toUpperCase()] ?? 1
  return Math.round(Number(match[1]) * scale)
}

function isStage(name: string): name is Stage {
  return STAGES.some(stage => stage === name)
}

const FLAGS: ReadonlySet<string> = new Set(['size', 'seed', 'out', 'cap-mb', 'stages', 'brotli', 'budget', 'time-limit-ms', 'ample-mb', 'values', 'doc', 'stage'])

function parseOptions(argv: readonly string[]): Options & { readonly stage?: Stage } {
  const args = new Map<string, string>()
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at]
    if (flag === '--') {
      continue
    }
    const name = flag?.startsWith('--') ? flag.slice(2) : undefined
    if (name === undefined || !FLAGS.has(name)) {
      throw new Error(`Unknown argument ${flag}: the flags are ${[...FLAGS].map(known => `--${known}`).join(', ')}`)
    }
    const value = argv[++at]
    if (!value) {
      throw new Error(`--${name} takes a value`)
    }
    args.set(name, value)
  }
  const number = (flag: string, otherwise: number, least = 0) => {
    const value = Number(args.get(flag) ?? otherwise)
    if (!Number.isFinite(value) || value < least) {
      throw new Error(`--${flag} takes a number of at least ${least}, not ${args.get(flag)}`)
    }
    return value
  }
  const stageOf = (name: string): Stage => {
    if (!isStage(name)) {
      throw new Error(`No stage ${name}: the stages are ${STAGES.join(', ')}`)
    }
    return name
  }
  const size = parseSize(args.get('size') ?? '100MB')
  const seed = number('seed', 1)
  // The generator mixes the seed as a 32-bit integer.
  if (!Number.isInteger(seed) || seed > 0xffff_ffff) {
    throw new Error(`--seed takes an integer below 2^32, not ${seed}`)
  }
  const out = args.get('out') ?? join(tmpdir(), 'micrograph-stress')
  const stage = args.get('stage')
  const values = args.get('values') ?? 'all'
  if (values !== 'all' && values !== 'members') {
    throw new Error(`--values takes all or members, not ${values}`)
  }
  const stages = (args.get('stages') ?? STAGES.join(',')).split(',').map(stageOf)
  if (args.has('doc') && stages.includes('build') && stage === undefined) {
    throw new Error('--doc names a document to read, which the build stage would overwrite: leave out build with --stages')
  }
  return {
    size,
    seed,
    out,
    capMb: number('cap-mb', 8192, SPAWNER_MB * 2),
    stages,
    brotli: number('brotli', 9, -1),
    budget: number('budget', 1e9),
    timeLimitMs: number('time-limit-ms', 120_000),
    ampleMb: number('ample-mb', 2048),
    values,
    doc: args.get('doc') ?? join(out, `stress-${size}-s${seed}-${values}.json`),
    ...(stage === undefined ? {} : { stage: stageOf(stage) }),
  }
}

const mb = (bytes: number) => bytes / 1048576

// Samples the process's RSS from its own thread, so a phase blocking the main thread is still seen.
const SAMPLER = `
const { workerData } = require('node:worker_threads')
const { writeSync } = require('node:fs')
const shared = new Int32Array(workerData)
setInterval(() => {
  const kb = Math.ceil(process.memoryUsage.rss() / 1024)
  if (kb > Atomics.load(shared, 0)) Atomics.store(shared, 0, kb)
  const cap = Atomics.load(shared, 1)
  if (cap > 0 && kb > cap) {
    writeSync(2, 'stress: RSS ' + Math.round(kb / 1024) + ' MB is past the cap\\n')
    process.kill(process.pid, 'SIGKILL')
  }
}, 5)
`

class Meter {
  private readonly shared = new Int32Array(new SharedArrayBuffer(8))
  readonly stage: string

  constructor(stage: string, capMb: number) {
    this.stage = stage
    Atomics.store(this.shared, 1, Math.round(capMb * 1024))
    new Worker(SAMPLER, { eval: true, workerData: this.shared.buffer }).unref()
  }

  private reset(): number {
    const kb = Math.ceil(process.memoryUsage.rss() / 1024)
    Atomics.store(this.shared, 0, kb)
    return kb / 1024
  }

  private peak(): number {
    return Math.max(Atomics.load(this.shared, 0), Math.ceil(process.memoryUsage.rss() / 1024)) / 1024
  }

  emit(phase: Phase): void {
    process.stdout.write(`${MARK}${JSON.stringify(phase)}\n`)
  }

  // Prints its start first, so a kill names the phase.
  async measure<T>(name: string, run: () => Promise<T>): Promise<{ value?: T; error?: unknown; ms: number; rssStartMb: number; peakMb: number }> {
    process.stdout.write(`${MARK}${JSON.stringify({ start: name })}\n`)
    globalThis.gc?.()
    const rssStartMb = this.reset()
    const started = performance.now()
    try {
      const value = await run()
      return { value, ms: performance.now() - started, rssStartMb, peakMb: this.peak() }
    } catch (error) {
      return { error: error ?? new Error('Threw nothing'), ms: performance.now() - started, rssStartMb, peakMb: this.peak() }
    }
  }

  async phase<T>(
    name: string,
    run: () => Promise<T>,
    describe: (value: T) => Partial<Phase> = () => ({}),
  ): Promise<{ value?: T; phase: Phase; error?: unknown }> {
    const { value, error, ms, rssStartMb, peakMb } = await this.measure(name, run)
    const memory = process.memoryUsage()
    const phase: Phase = {
      stage: this.stage,
      phase: name,
      outcome: error === undefined ? 'ok' : error instanceof GraphBudgetError ? 'refused' : 'broke',
      ms,
      rssStartMb,
      peakMb,
      rssEndMb: mb(memory.rss),
      heapMb: mb(memory.heapUsed),
      detail: error === undefined ? '' : error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      ...(error === undefined && value !== undefined ? describe(value) : {}),
    }
    this.emit(phase)
    return error === undefined && value !== undefined ? { value, phase } : { phase, error }
  }
}

function readBytes(options: Options): Uint8Array {
  return readFileSync(options.doc)
}

function parseDocument(bytes: Uint8Array): unknown {
  return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'))
}

const identity = (id: string) => id

async function buildStage(meter: Meter, options: Options): Promise<void> {
  const shape = stressShape(options.size, options.seed, options.values)
  let reported = 0
  const built = await meter.phase(
    'build',
    () =>
      buildStressGraph(shape, (done, of) => {
        if (done / of >= reported + 0.1 || done === of) {
          reported = done / of
          process.stderr.write(`stress: built ${done} of ${of} producers\n`)
        }
      }),
    ({ counts }) => ({ detail: `${JSON.stringify(shape)} ${JSON.stringify(counts)}` }),
  )
  const overlays = built.value?.overlays
  if (!overlays) {
    return
  }
  mkdirSync(options.out, { recursive: true })
  await meter.phase(
    'write',
    async () => {
      const digest = createHash('sha256')
      const file = createWriteStream(options.doc)
      let bytes = 0
      for await (const text of exportMicroSBOM(overlays, { encoding: 'micrograph', size: 1 << 20 })) {
        const chunk = Buffer.from(text)
        digest.update(chunk)
        bytes += chunk.length
        if (!file.write(chunk)) {
          await new Promise<void>(resolve => file.once('drain', () => resolve()))
        }
      }
      await new Promise<void>((resolve, reject) => file.end((error?: Error | null) => (error ? reject(error) : resolve())))
      return { bytes, digest: digest.digest('hex') }
    },
    ({ bytes, digest }) => ({ detail: `${bytes} bytes, sha256 ${digest}` }),
  )
  await meter.phase('engine (store)', () => microSBOMStoreQueryEngine(overlays, { unresolvedOverlays: SOCKET_UNRESOLVED_OVERLAYS }))
}

async function brotliStage(meter: Meter, options: Options): Promise<void> {
  if (!(options.brotli >= 0)) {
    return
  }
  const size = statSync(options.doc).size
  await meter.phase(
    `brotli q${options.brotli}`,
    () =>
      new Promise<number>((resolve, reject) => {
        let bytes = 0
        const brotli = createBrotliCompress({
          params: {
            [constants.BROTLI_PARAM_QUALITY]: options.brotli,
            [constants.BROTLI_PARAM_LGWIN]: 24,
            [constants.BROTLI_PARAM_SIZE_HINT]: size,
          },
        })
        brotli.on('data', (chunk: Buffer) => {
          bytes += chunk.length
        })
        brotli.on('end', () => resolve(bytes))
        brotli.on('error', reject)
        createReadStream(options.doc).on('error', reject).pipe(brotli)
      }),
    bytes => ({ detail: `${size} bytes raw, ${bytes} brotli` }),
  )
}

async function listingStage(meter: Meter, options: Options): Promise<void> {
  const bytes = await meter.phase('read bytes', async () => readBytes(options))
  if (!bytes.value) {
    return
  }
  const doc = bytes.value
  await meter.phase(
    'overlay listing',
    () => graphDocumentOverlays(MICRO_SBOM_SPEC, doc, STRESS_REGISTRY, MICRO_SBOM_BUILT_INS),
    listed => ({ detail: `${listed.overlays.length} overlays, ${listed.types.length} types` }),
  )
}

// `needsMore`: the load is known to need more than the budget, so finishing breaks it.
async function tightLoad(
  meter: Meter,
  name: string,
  budget: 'treeBudget' | 'itemBudget',
  needsMore: boolean,
  load: () => Promise<unknown>,
): Promise<void> {
  const { phase, error } = await meter.phase(name, load)
  const findings: string[] = []
  if (error === undefined) {
    if (needsMore) {
      findings.push('finished under a budget it needs more than')
    }
  } else if (!(error instanceof GraphBudgetError)) {
    findings.push(`ended ${phase.detail}, not a GraphBudgetError`)
  } else if (error.budget !== budget) {
    findings.push(`refused for ${error.budget}, not ${budget}`)
  }
  if (findings.length) {
    meter.emit({ ...phase, phase: `${name}: check`, findings })
  }
}

// Its own scope, so the document's bytes are dropped once parsed.
async function readAndParse(meter: Meter, options: Options): Promise<unknown> {
  const bytes = await meter.phase('read bytes', async () => readBytes(options))
  const doc = bytes.value
  if (!doc) {
    return undefined
  }
  await meter.phase('store load (bytes)', async () => (await MicroSBOMStore.load(doc, identity)).store.size, size => ({ detail: `${size} nodes` }))
  return (await meter.phase('parse', async () => parseDocument(doc))).value
}

async function readStage(meter: Meter, options: Options): Promise<void> {
  const value = await readAndParse(meter, options)
  if (value === undefined) {
    return
  }
  const trees = new GraphTreeMeter()
  // Only the outcome is kept, so the tight loads below start without these overlays held.
  const { outcome } = (
    await meter.phase('overlays load', () => MicroSBOMOverlays.load(value, identity, STRESS_REGISTRY, { meter: trees }), () => ({
      detail: `${trees.used} dependencies read for lists`,
    }))
  ).phase
  if (outcome !== 'ok') {
    return
  }
  const treeBudget = Math.floor(trees.used / STRESS_TIGHT_DIVISOR)
  if (treeBudget > 0) {
    await tightLoad(meter, `overlays load, treeBudget ${treeBudget}`, 'treeBudget', true, () =>
      MicroSBOMOverlays.load(value, identity, STRESS_REGISTRY, { treeBudget }),
    )
  }
  await tightLoad(meter, 'overlays load, itemBudget 1000', 'itemBudget', false, () =>
    MicroSBOMOverlays.load(value, identity, STRESS_REGISTRY, { itemBudget: 1000 }),
  )
}

async function validateStage(meter: Meter, options: Options): Promise<void> {
  const bytes = await meter.phase('read bytes', async () => readBytes(options))
  const doc = bytes.value
  if (doc === undefined) {
    return
  }
  const problems = (found: readonly { rule: string; detail: string }[]) => ({
    detail: `${found.length} problems${found.length ? `: ${found.slice(0, 3).map(({ rule, detail }) => `${rule} ${detail}`).join('; ')}` : ''}`,
    ...(found.length ? { findings: ['the generated document breaks the spec'] } : {}),
  })
  await meter.phase('validate (no lockfile form)', () => validateMicroSBOM(doc, STRESS_REGISTRY, { lockfileForm: false }), problems)
  await meter.phase('validate', () => validateMicroSBOM(doc, STRESS_REGISTRY), problems)
  await tightLoad(meter, 'validate, itemBudget 1000', 'itemBudget', false, () => validateMicroSBOM(doc, STRESS_REGISTRY, { lockfileForm: false, itemBudget: 1000 }))
}

type Measured = { run: StressRun; rssStartMb: number; peakMb: number; wallMs: number }

async function measured(
  engine: GraphQueryEngine,
  query: StressQuery,
  params: StressParams,
  options: GraphListOptions,
  meter: Meter,
  name: string,
): Promise<Measured> {
  const { value, error, ms, rssStartMb, peakMb } = await meter.measure(name, () => runStressQuery(engine, query, params, options))
  if (!value) {
    throw error
  }
  return { run: value, rssStartMb, peakMb, wallMs: ms }
}

function runPhase(meter: Meter, name: string, limits: StressLimits, { run, rssStartMb, peakMb, wallMs }: Measured, findings: string[]): void {
  const ended = stressEnded(run)
  const stats = stressStats(run)
  const answered = ended.outcome === 'ok' || BUDGETS.has(ended.outcome)
  const parts = [
    `${ended.outcome}${ended.message ? `: ${ended.message}` : ''}`,
    stressOvershoot(limits, run),
    `${run.bytes + (run.listing?.bytes ?? 0)} answer bytes`,
    `engine ms ${Math.round(run.stats.ms)}${run.listing ? ` + listing ${Math.round(run.listing.stats.ms)}` : ''}`,
  ]
  meter.emit({
    stage: meter.stage,
    phase: name,
    outcome: ended.outcome === 'ok' ? 'ok' : BUDGETS.has(ended.outcome) ? 'refused' : 'broke',
    ms: wallMs,
    rssStartMb,
    peakMb,
    detail: parts.filter(Boolean).join('; '),
    held: stats.held,
    built: stats.built,
    steps: stats.steps,
    ...(findings.length || !answered ? { findings: answered ? findings : [...findings, 'the query does not run'] } : {}),
  })
}

async function queriesStage(meter: Meter, options: Options): Promise<void> {
  const bytes = await meter.phase('read bytes', async () => readBytes(options))
  if (!bytes.value) {
    return
  }
  const doc = bytes.value
  const loaded = await meter.phase('parse and overlays load', async () => MicroSBOMOverlays.load(parseDocument(doc), identity, STRESS_REGISTRY))
  const overlays: MicroSBOMOverlays<string, StressValues> | undefined = loaded.value
  const built = await meter.phase('engine (bytes)', async () =>
    overlays
      ? microSBOMQueryEngine(doc, overlays, { unresolvedOverlays: SOCKET_UNRESOLVED_OVERLAYS })
      : new GraphQueryEngine(MICRO_SBOM_SPEC, doc),
  )
  const engine = built.value
  if (!engine) {
    return
  }
  const params = stressTargets(stressShape(options.size, options.seed, options.values))
  const base: StressLimits = { budget: options.budget, timeLimitMs: options.timeLimitMs, memoryLimit: engine.defaultMemoryLimit }
  const trivial: StressQuery = { name: 'producers', expr: Q.nodes('producer') }
  let overheadMb = 0
  for (let at = 0; at < CALIBRATION_RUNS; at++) {
    const { run, rssStartMb, peakMb } = await measured(engine, trivial, params, base, meter, `calibration ${at}`)
    overheadMb = Math.max(overheadMb, peakMb - rssStartMb - mb(stressStats(run).built))
  }
  meter.emit({
    stage: meter.stage,
    phase: 'fixed run overhead',
    outcome: 'ok',
    ms: 0,
    detail: `${overheadMb.toFixed(1)} MB, the most RSS a trivial run adds; default memory limit ${mb(engine.defaultMemoryLimit).toFixed(1)} MB; ${overlays ? '' : 'no overlays: their load broke'}`,
  })
  // Beside B2 and B5, the host's own bounds: RSS within the limit, the cache built and a run's fixed cost; a prompt refusal past a time limit.
  const breaks = (query: StressQuery, limits: StressLimits, { run, rssStartMb, peakMb }: Measured): string[] => {
    const rssDeltaMb = peakMb - rssStartMb
    const ended = stressEnded(run)
    const findings = stressLimitBreaks(query, limits, run)
    // The set a listing reads stays held while it lists, so the run and its listing may each reach the limit.
    const allowedMb = mb(limits.memoryLimit * (run.listing ? 2 : 1) + stressStats(run).built) + overheadMb
    if (ended.outcome === 'memory' && rssDeltaMb > allowedMb) {
      findings.push(`RSS grew ${rssDeltaMb.toFixed(1)} MB past a limit, built cache and fixed overhead of ${allowedMb.toFixed(1)} MB`)
    }
    const late = ended.stats.ms - limits.timeLimitMs
    if (ended.outcome === 'time' && late > LATE_MS) {
      findings.push(`refused ${Math.round(late)} ms past a time limit of ${limits.timeLimitMs} ms`)
    }
    return findings
  }
  const ample: StressLimits = { ...base, memoryLimit: options.ampleMb * 1048576 }
  for (const query of stressQueries(overlays ? STRESS_EXPLAINED : [])) {
    let limits = base
    let cold = await measured(engine, query, params, limits, meter, `${query.name} cold`)
    runPhase(meter, `${query.name} cold`, limits, cold, breaks(query, limits, cold))
    if (stressEnded(cold.run).outcome === 'memory') {
      limits = ample
      cold = await measured(engine, query, params, limits, meter, `${query.name} ample`)
      runPhase(meter, `${query.name} cold, ${options.ampleMb} MB limit`, limits, cold, breaks(query, limits, cold))
    }
    if (stressEnded(cold.run).outcome !== 'ok') {
      continue
    }
    const warm = await measured(engine, query, params, limits, meter, `${query.name} warm`)
    runPhase(meter, `${query.name} warm`, limits, warm, breaks(query, limits, warm))
    for (const budget of stressBudgetCases(stressStats(warm.run), limits)) {
      const name = `${query.name} tight ${budget.limit}`
      const tight = await measured(engine, query, params, budget.options, meter, name)
      runPhase(meter, name, budget.options, tight, [...stressBudgetBreaks(budget, tight.run), ...breaks(query, budget.options, tight)])
    }
  }
}

async function runStage(stage: Stage, options: Options): Promise<void> {
  const meter = new Meter(stage, options.capMb - SPAWNER_MB)
  switch (stage) {
    case 'build':
      return buildStage(meter, options)
    case 'brotli':
      return brotliStage(meter, options)
    case 'listing':
      return listingStage(meter, options)
    case 'read':
      return readStage(meter, options)
    case 'validate':
      return validateStage(meter, options)
    case 'queries':
      return queriesStage(meter, options)
  }
}

function isPhase(value: unknown): value is Phase {
  return typeof value === 'object' && value !== null && 'phase' in value && 'outcome' in value
}

function startOf(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null && 'start' in value && typeof value.start === 'string' ? value.start : undefined
}

/** Runs a stage in a process of its own, so a kill or crash ends that stage alone. */
function spawnStage(stage: Stage, argv: readonly string[], options: Options): Promise<Phase[]> {
  const script = fileURLToPath(import.meta.url)
  const child = spawn(
    process.execPath,
    [...process.execArgv, `--max-old-space-size=${options.capMb - SPAWNER_MB}`, script, ...argv, '--stage', stage],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const phases: Phase[] = []
  let started = ''
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    if (!line.startsWith(MARK)) {
      process.stderr.write(`${line}\n`)
      return
    }
    let value: unknown
    try {
      value = JSON.parse(line.slice(MARK.length))
    } catch {
      // A line cut short by a kill.
      process.stderr.write(`${line}\n`)
      return
    }
    const start = startOf(value)
    if (start !== undefined) {
      started = start
      process.stderr.write(`stress: ${stage}: ${start}\n`)
    } else if (isPhase(value)) {
      phases.push(value)
      process.stderr.write(`stress: ${stage}: ${row(value)}\n`)
    }
  })
  return new Promise(resolve => {
    child.on('close', (code, signal) => {
      if (code !== 0) {
        phases.push({
          stage,
          phase: started,
          outcome: 'broke',
          ms: 0,
          detail:
            signal === 'SIGKILL'
              ? `killed by SIGKILL: the RSS cap of ${options.capMb} MB or the OS`
              : signal
                ? `killed by ${signal}`
                : `exited with code ${code}`,
          findings: ['breaks here'],
        })
      }
      resolve(phases)
    })
  })
}

const cell = (value: number | undefined, digits = 0) => (value === undefined ? '' : value.toFixed(digits))

function row(phase: Phase): string {
  const cells = [
    phase.phase,
    phase.outcome,
    phase.ms.toFixed(0),
    cell(phase.rssStartMb),
    cell(phase.peakMb),
    cell(phase.peakMb === undefined || phase.rssStartMb === undefined ? undefined : phase.peakMb - phase.rssStartMb),
    cell(phase.held === undefined ? undefined : mb(phase.held), 1),
    cell(phase.built === undefined ? undefined : mb(phase.built), 1),
    cell(phase.steps),
    [phase.detail, ...(phase.findings ?? []).map(finding => `**${finding}**`)].filter(Boolean).join('; ').replaceAll('|', '/'),
  ]
  return `| ${cells.join(' | ')} |`
}

async function orchestrate(argv: readonly string[], options: Options): Promise<void> {
  mkdirSync(options.out, { recursive: true })
  const phases: Phase[] = []
  for (const stage of options.stages) {
    const ran = await spawnStage(stage, argv, options)
    phases.push(...ran)
    if (stage === 'build' && !ran.some(phase => phase.phase === 'write' && phase.outcome === 'ok')) {
      break
    }
  }
  const table = [
    `Stress run: ${options.size} bytes asked, seed ${options.seed}, ${options.values} values, RSS cap ${options.capMb} MB`,
    '',
    '| Phase | Outcome | ms | RSS start MB | Peak MB | Added MB | Held MB | Built MB | Steps | Detail |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---|',
    ...options.stages.flatMap(stage => [`| **${stage}** | | | | | | | | | |`, ...phases.filter(phase => phase.stage === stage).map(row)]),
    '',
    `Tight rows run under 1/${STRESS_TIGHT_DIVISOR} of the warm run's need. Added MB is RSS growth, a lower bound where pages freed earlier are reused.`,
  ].join('\n')
  const name = join(options.out, `stress-${options.size}-s${options.seed}-${options.values}`)
  writeFileSync(`${name}.results.json`, JSON.stringify(phases, null, 1))
  writeFileSync(`${name}.results.md`, `${table}\n`)
  process.stdout.write(`${table}\n`)
  const findings = phases.filter(phase => phase.findings?.length).length
  process.stdout.write(`\n${findings} phases with findings; results in ${name}.results.{md,json}\n`)
}

const argv = process.argv.slice(2)
const options = parseOptions(argv)
if (options.stage) {
  await runStage(options.stage, options)
  // Exits once the phases written are flushed, whatever handles the engine keeps open.
  process.stdout.write('', () => process.exit(0))
} else {
  await orchestrate(argv, options)
}
