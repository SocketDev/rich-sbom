import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  GraphListing,
  GraphQueryEngine,
  GraphQueryFailure,
  GraphQueryParams,
  GraphQueryPlan,
  GraphQueryResult,
  GraphQueryStats,
} from '@socketsecurity/micrograph/graph-query'

export type TileLimits = { readonly budget: number; readonly timeLimitMs: number; readonly memoryLimit: number }

export const TILE_LIMITS: TileLimits = { budget: 10_000_000, timeLimitMs: 20, memoryLimit: 32 * 2 ** 20 }

export const TILE_DOCUMENT_BYTES = 4 * 2 ** 20

export type Charge = { readonly stats: GraphQueryStats; readonly error?: GraphQueryFailure }

export type TileAsk = {
  readonly limits: TileLimits
  run(engine: GraphQueryEngine, plan: GraphQueryPlan, params?: GraphQueryParams): Promise<GraphQueryResult>
  /** Charges a run or listing the demo made itself with `limits`, such as a subject set's `paths`. */
  charge(charge: Charge): void
}

export type DemoTile = {
  readonly setup: unknown
  /** Document bytes the tile's engines hold. */
  readonly bytes: number
  tick(ask: TileAsk): Promise<unknown>
}

/** Data the demo cannot ship, and the command that fetches it. */
export type DemoMissing = { readonly missing: string }

export type DemoView = {
  /** `path` is below the mount, `/d/<id>/`, and starts with `/`. */
  route(request: IncomingMessage, response: ServerResponse, path: string): Promise<void>
  release?(): void
}

export type Demo = {
  /** The demo's directory under `examples/`. */
  readonly id: string
  readonly title: string
  readonly everyMs: number
  tile(): Promise<DemoTile | DemoMissing>
  view(ran: (charge: Charge) => void): Promise<DemoView>
}

export function chargeOf(result: GraphQueryResult | GraphListing<unknown>): Charge {
  return result.ok ? { stats: result.stats } : { stats: result.stats, error: result.error }
}

export function tileAsk(limits: TileLimits, charged: (charge: Charge) => void): TileAsk {
  return {
    limits,
    async run(engine, plan, params) {
      const result = await engine.run(plan, { ...limits, ...(params === undefined ? {} : { params }) })
      charged(chargeOf(result))
      return result
    },
    charge: charged,
  }
}

/** Builds once; a failed build is tried again on the next call. */
export function once<T>(build: () => Promise<T>): () => Promise<T> {
  let built: Promise<T> | undefined
  return () => {
    built ??= build().catch((error: unknown) => {
      built = undefined
      throw error
    })
    return built
  }
}
