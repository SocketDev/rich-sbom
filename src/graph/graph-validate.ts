import { engine } from '../engine/engine.js'
import { engineCall } from './graph-errors.js'
import { graphTextBytes, graphUnknownParts } from './graph-builder.js'

import type { GraphUnknownPart } from './graph-builder.js'
import type { GraphSpec } from './graph-spec.js'
import type { NativeOverlayPaths, NativeProblem } from '../query/graph-query-native.js'

/** A break, at the record of `block` it names by its index there. */
export type GraphProblem = {
  readonly rule: string
  readonly block?: string
  readonly at?: number
  readonly detail: string
}

/**
 * The spec's rules on a document's JSON text; overlays are the host's.
 * Breaks of a record's members or targets are reported alone, as later rules
 * read edges. Throws a `GraphTextError` for text that is not I-JSON or nests
 * past `GRAPH_MAX_DEPTH`. The bytes must not change until it settles.
 */
export async function graphCoreProblems(spec: GraphSpec, bytes: Uint8Array): Promise<GraphProblem[]> {
  return engineCall(() => engine().coreProblemsOf(spec.native, bytes))
}

/** Its breaks; what its reader does not know and reads around (E3); the workspaces whose W13 it cannot judge for that. */
export type GraphValidation = {
  readonly problems: GraphProblem[]
  readonly unknown: GraphUnknownPart[]
  readonly unchecked: GraphProblem[]
}

/**
 * The spec's extensions on the JSON text of a document whose own rules hold,
 * given the paths of the overlays they read.
 */
export async function graphExtensionProblems(
  spec: GraphSpec,
  bytes: Uint8Array,
  overlays: readonly NativeOverlayPaths[] = [],
): Promise<GraphValidation> {
  if (!spec.extensions.length) {
    return { problems: [], unknown: [], unchecked: [] }
  }
  const found = await engineCall(() => engine().extensionProblemsOf(spec.native, bytes, [...overlays]))
  const rules = new Set(spec.extensions.map(({ rule }) => rule))
  const extensionProblem = ({ rule, block, at, detail }: NativeProblem): GraphProblem => {
    if (!rules.has(rule)) {
      throw new Error(`The engine breaks ${rule} on a document whose own rules hold`)
    }
    return {
      rule,
      ...(block === undefined ? {} : { block }),
      ...(at === undefined ? {} : { at }),
      detail,
    }
  }
  return {
    problems: found.problems.map(extensionProblem),
    unknown: graphUnknownParts(found.unknown),
    unchecked: found.unchecked.map(extensionProblem),
  }
}

/**
 * A spec's own rules and extensions, for a spec with no overlays, with what it read around. The
 * bytes must not change until it settles.
 */
export async function graphValidation(spec: GraphSpec, doc: Uint8Array | string): Promise<GraphValidation> {
  const bytes = graphTextBytes(doc)
  const problems = await graphCoreProblems(spec, bytes)
  return problems.length ? { problems, unknown: [], unchecked: [] } : graphExtensionProblems(spec, bytes)
}

/** As `graphValidation`, its breaks alone. */
export async function validateGraph(spec: GraphSpec, doc: Uint8Array | string): Promise<GraphProblem[]> {
  return (await graphValidation(spec, doc)).problems
}
