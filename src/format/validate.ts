import { MICRO_SBOM_SPEC } from './document.js'
import { engine } from '../engine/engine.js'
import { nativeGraphSpec } from '../graph/graph-builder.js'
import { graphOverlayEngineError, nativeOverlayRegistries } from '../overlay/document-overlays.js'
import { defineGraphOverlayRegistry } from '../overlay/overlay-registry.js'
import { MICRO_SBOM_BUILT_INS } from './micro-sbom-built-ins.js'

import type { GraphOverlayRegistry } from '../overlay/overlay-registry.js'
import type { NativeProblem } from '../query/graph-query-native.js'

const SPEC = MICRO_SBOM_SPEC

const MICRO_SBOM_RULES = [
  'W0',
  'W1',
  'W2',
  'W3',
  'W3b',
  'W3c',
  'W3d',
  'W4',
  'W5',
  'W6',
  'W7',
  'W8',
  'W10',
  'W11',
  'W12',
  'W13',
  'W14',
  'E3',
  'E5',
  'O1',
  'O2',
  'O3',
  'O4',
] as const

export type MicroSBOMRule = (typeof MICRO_SBOM_RULES)[number]

/** A break, at the record of `block` it names by its index there. */
export type MicroSBOMProblem = {
  rule: MicroSBOMRule
  block?: string
  at?: number
  detail: string
}

export type MicroSBOMValidateOptions = {
  // W13 costs the size of every group's tree, which an untrusted document can
  // make far larger than itself.
  readonly lockfileForm?: boolean
  // As loading takes it (`GraphOverlayLoadOptions`).
  readonly itemBudget?: number
}

/**
 * A document's JSON text, checked by the engine: breaks of W1 or W2 are
 * reported alone, as later rules read edges; overlays and the lockfile form
 * are checked once the core breaks none. Throws a `GraphTextError` for text
 * that is not I-JSON, and a `GraphBudgetError` past `itemBudget`. The bytes
 * must not change until it settles.
 */
export async function validateMicroSBOM<Values>(
  document: Uint8Array | string,
  registry: GraphOverlayRegistry<Values>,
  { lockfileForm = true, itemBudget }: MicroSBOMValidateOptions = {},
): Promise<MicroSBOMProblem[]> {
  defineGraphOverlayRegistry(registry)
  const bytes = typeof document === 'string' ? new TextEncoder().encode(document) : document
  let problems: NativeProblem[]
  try {
    problems = await engine().validateOf(
      nativeGraphSpec(SPEC),
      bytes,
      ...nativeOverlayRegistries(SPEC, registry, MICRO_SBOM_BUILT_INS),
      { lockfileForm, ...(itemBudget === undefined ? {} : { itemBudget }) },
    )
  } catch (error) {
    throw graphOverlayEngineError(error)
  }
  return problems.map(({ rule: name, block, at, detail }) => ({
    rule: rule(name),
    ...(block === undefined ? {} : { block }),
    ...(at === undefined ? {} : { at }),
    detail,
  }))
}

function rule(name: string): MicroSBOMRule {
  const known = MICRO_SBOM_RULES.find(rule => rule === name)
  if (known === undefined) {
    throw new Error(`The spec names a rule ${name} the types do not`)
  }
  return known
}
