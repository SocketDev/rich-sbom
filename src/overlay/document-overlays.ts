import { engine } from '../engine/engine.js'
import { GraphRecordError, engineError } from '../graph/graph-errors.js'
import { graphDeclarationOf, placeGraphDeclarations } from './overlay-declarations.js'
import { GraphOverlayError } from './overlay-forms.js'
import { GraphBudgetError } from './subject-index.js'
import { graphOverlaySpecs, isGraphSharedSpec } from './overlay-registry.js'

import type { GraphSpec } from '../graph/graph-spec.js'
import type { NativeDocumentOverlays, NativeRegistry } from '../query/graph-query-native.js'
import type { GraphOverlayRule } from './overlay-forms.js'
import type { GraphOverlayDeclaration, GraphOverlayRegistry } from './overlay-registry.js'

export type GraphDocumentOverlay = {
  // As §3a keys it: its name, or `name#i`, i its declaration's index, on a clash.
  readonly key: string
  readonly name: string
  readonly subject: string
  readonly repeatable: boolean
  // In the one spelling a declaration writes (§8).
  readonly value: unknown
  // The types `value` names, by their indices in `types`.
  readonly uses: readonly number[]
  // False for a built-in, which documents never declare.
  readonly declared: boolean
  readonly registered: boolean
}

export type GraphDocumentType = {
  readonly name: string
  readonly shared: boolean
  readonly value: unknown
  readonly uses: readonly number[]
}

export type GraphDocumentOverlays = {
  // By key, in code-unit order.
  readonly overlays: readonly GraphDocumentOverlay[]
  // Each after those it uses, in the order a walk of the overlays by key finishes them.
  readonly types: readonly GraphDocumentType[]
}

const nativeRegistries = new WeakMap<GraphSpec, WeakMap<object, NativeRegistry>>()

/**
 * The overlays a document's JSON text has records of, read without their
 * values. The bytes must not change until it settles.
 */
export async function graphDocumentOverlays<Values>(
  spec: GraphSpec,
  document: Uint8Array,
  registry: GraphOverlayRegistry<Values>,
  builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
): Promise<GraphDocumentOverlays> {
  let listed: NativeDocumentOverlays
  try {
    listed = await engine().documentOverlaysOf(
      spec.native,
      document,
      ...nativeOverlayRegistries(spec, registry, builtIns),
    )
  } catch (error) {
    throw graphOverlayEngineError(error)
  }
  return {
    overlays: listed.overlays.map(overlay => ({ ...overlay, value: parsed(overlay.value) })),
    types: listed.types.map(type => ({ ...type, value: parsed(type.value) })),
  }
}

function parsed(text: string): unknown {
  return JSON.parse(text)
}

/** An engine refusal of reading overlays as the error the host catches. */
export function graphOverlayEngineError(error: unknown): unknown {
  return engineError(error, (rule, message) => new GraphRecordError(rule, message), overlayError)
}

function overlayError(kind: string, rule: string | undefined, message: string): Error | undefined {
  if (kind === 'budget' && (rule === 'treeBudget' || rule === 'itemBudget')) {
    return new GraphBudgetError(rule, Number(message))
  }
  if (kind !== 'overlay' || rule === undefined || !isGraphOverlayRule(rule)) {
    return undefined
  }
  const pair: unknown = JSON.parse(message)
  if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
    return undefined
  }
  return new GraphOverlayError(rule, pair[0], pair[1])
}

function isGraphOverlayRule(rule: string): rule is GraphOverlayRule {
  return rule === 'O1' || rule === 'O2' || rule === 'O3' || rule === 'O4'
}

/** A registry and map of built-ins, each as `nativeOverlayRegistry` gives it. */
export function nativeOverlayRegistries<Values>(
  spec: GraphSpec,
  registry: GraphOverlayRegistry<Values>,
  builtIns: ReadonlyMap<string, GraphOverlayDeclaration<unknown>>,
): [NativeRegistry, NativeRegistry] {
  return [
    nativeOverlayRegistry(spec, registry, () => graphOverlaySpecs(registry)),
    nativeOverlayRegistry(spec, builtIns, () => [...builtIns]),
  ]
}

/**
 * `of`, a registry or map of built-ins, as the engine reads it: its entries'
 * declarations and the types they use as one declaration block (§8 Records),
 * compiled the first time it is passed with a spec.
 */
function nativeOverlayRegistry(
  spec: GraphSpec,
  of: object,
  entries: () => readonly (readonly [string, GraphOverlayDeclaration<unknown>])[],
): NativeRegistry {
  let compiled = nativeRegistries.get(spec)
  if (!compiled) {
    compiled = new WeakMap()
    nativeRegistries.set(spec, compiled)
  }
  const known = compiled.get(of)
  if (known) {
    return known
  }
  const listed = entries()
  const placed = placeGraphDeclarations(
    listed.map(([name, declaration]) => graphDeclarationOf(name, declaration)),
    spec.declarations,
  )
  const unwritten = listed.flatMap(([name, declaration]) =>
    !isGraphSharedSpec(declaration) && declaration.written === false ? [name] : [],
  )
  const native = new (engine().NativeRegistry)(spec.native, JSON.stringify(placed.records), unwritten)
  compiled.set(of, native)
  return native
}
