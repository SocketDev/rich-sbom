import { MICRO_SBOM_OVERLAY_SPECS } from './micro-sbom-overlays.generated.js'
import {
  graphValueCheck,
  isGraphUnion,
  sameGraphValueType,
} from '../graph/graph-spec.js'
import { compareCodeUnits, refuseNonIJsonString } from '../util/canonical-json.js'

import type { GraphValueType } from '../graph/graph-spec.js'
import type { MicroSBOMSubjectKind } from '../format/micro-sbom.generated.js'
import type { MicroSBOMOverlayValues } from './micro-sbom-overlays.generated.js'

export type {
  MicroSBOMGeneratedBy,
  MicroSBOMLocation,
  MicroSBOMOverlayValues,
} from './micro-sbom-overlays.generated.js'
export type { MicroSBOMSubjectKind } from '../format/micro-sbom.generated.js'
export { MICRO_SBOM_OVERLAY_SPECS }

// The registry states `Value`; only `value` (§8) is checked, so it must accept nothing outside `Value`.
export type GraphOverlaySpec<Value> = {
  readonly subject: string
  readonly repeatable: boolean
  readonly value: GraphValueType
  // False, writers leave the overlay's values out.
  readonly written?: boolean
  readonly [declaredValue]?: Value
}

export type GraphSharedSpec<Value> = {
  readonly shared: true
  readonly value: GraphValueType
  readonly [declaredValue]?: Value
}

declare const declaredValue: unique symbol

export type GraphOverlayDeclaration<Value> =
  GraphOverlaySpec<Value> | GraphSharedSpec<Value>

export type GraphOverlayRegistry<Values> = {
  readonly [Name in keyof Values]: GraphOverlayDeclaration<Values[Name]>
}

export function isGraphSharedSpec<Value>(
  spec: GraphOverlayDeclaration<Value>,
): spec is GraphSharedSpec<Value> {
  return 'shared' in spec
}

export function graphScopedSpec<Values, Name extends keyof Values & string>(
  registry: GraphOverlayRegistry<Values>,
  name: Name,
): GraphOverlaySpec<Values[Name]> {
  const spec = registry[name]
  if (isGraphSharedSpec(spec)) {
    throw new Error(`Overlay ${name} is a shared type, not an overlay of subjects`)
  }
  return spec
}

export function graphSharedSpecOf<Values>(
  registry: GraphOverlayRegistry<Values>,
  name: string,
): GraphSharedSpec<unknown> | undefined {
  const spec = isGraphOverlayName(registry, name) ? registry[name] : undefined
  return spec && isGraphSharedSpec(spec) ? spec : undefined
}

export function graphReferencedSpec<Values>(
  registry: GraphOverlayRegistry<Values>,
  name: string,
  references: string,
): GraphSharedSpec<unknown> {
  const spec = graphSharedSpecOf(registry, references)
  if (!spec) {
    throw new Error(
      `Overlay ${name} references ${references}, which is no shared type`,
    )
  }
  return spec
}

export function graphSharedTypes(type: GraphValueType): Map<string, GraphValueType> {
  return namedTypes(type, false)
}

function namedTypes(
  type: GraphValueType,
  refs: boolean,
  found: Map<string, GraphValueType> = new Map(),
): Map<string, GraphValueType> {
  switch (type.type) {
    case 'ref':
    case 'shared':
      if (type.type === 'ref' && !refs) {
        namedTypes(type.value, refs, found)
      } else if (!found.has(type.name)) {
        found.set(type.name, type.value)
        namedTypes(type.value, refs, found)
      }
      break
    case 'map':
      namedTypes(type.values, refs, found)
      break
    case 'list':
      namedTypes(type.items, refs, found)
      break
    case 'union':
      for (const alternative of type.alternatives.values()) {
        namedTypes(alternative, refs, found)
      }
      break
    case 'object':
      for (const property of type.properties.values()) {
        namedTypes(property, refs, found)
      }
      break
  }
  return found
}

const declaredChecks = new WeakMap<GraphValueType, (value: unknown) => boolean>()

/** Whether the type `spec` declares (§8) accepts `value`. */
export function isGraphDeclaredValue<Value>(
  spec: GraphOverlayDeclaration<Value>,
  value: unknown,
): value is Value {
  let check = declaredChecks.get(spec.value)
  if (!check) {
    check = graphValueCheck(spec.value)
    declaredChecks.set(spec.value, check)
  }
  return check(value)
}

/** A subject's value: a repeatable overlay's is the list of its values. */
export function graphSubjectValueType(
  spec: GraphOverlaySpec<unknown>,
): GraphValueType {
  return spec.repeatable ? { type: 'list', items: spec.value } : spec.value
}

// Declarations (§8) give a union's alternatives in code-unit order.
function unionsInOrder(type: GraphValueType): boolean {
  switch (type.type) {
    case 'union': {
      const names = [...type.alternatives.keys()]
      return (
        names.every((name, at) => at === 0 || compareCodeUnits(names[at - 1] ?? '', name) < 0) &&
        [...type.alternatives.values()].every(unionsInOrder)
      )
    }
    case 'map':
      return unionsInOrder(type.values)
    case 'list':
      return unionsInOrder(type.items)
    case 'object':
      return [...type.properties.values()].every(unionsInOrder)
    default:
      return true
  }
}

/** The character §8 keeps out of names, if `name` has one. */
export function graphNameBreak(name: string): string | undefined {
  return ['/', '#'].find(character => name.includes(character))
}

function refuseDeclaredName(name: string, what: string): void {
  const character = graphNameBreak(name)
  if (character) {
    throw new Error(`${what} ${name} has a ${character} in its name`)
  }
}

/**
 * Refuses a registry with a `/` or `#` in a name, a name that is not I-JSON,
 * a single-valued overlay whose value is a union, a union whose alternatives
 * are not in code-unit order, or a shared type it does not register as that
 * type.
 */
export function defineGraphOverlayRegistry<Values>(
  registry: GraphOverlayRegistry<Values>,
): GraphOverlayRegistry<Values> {
  for (const name of graphOverlayNames(registry)) {
    refuseDeclaredName(name, 'Overlay')
    refuseNonIJsonString(name)
    const spec = registry[name]
    if (!isGraphSharedSpec(spec) && !spec.repeatable && isGraphUnion(spec.value)) {
      throw new Error(`Overlay ${name} has a union for its value, which no record of its own holds`)
    }
    const named = namedTypes(spec.value, true)
    for (const type of named.keys()) {
      refuseDeclaredName(type, `Overlay ${name} names type`)
    }
    if (![spec.value, ...named.values()].every(unionsInOrder)) {
      throw new Error(`Overlay ${name} has a union whose alternatives are not in code-unit order`)
    }
    for (const [shared, type] of graphSharedTypes(spec.value)) {
      if (!sameGraphValueType(graphReferencedSpec(registry, name, shared).value, type)) {
        throw new Error(`Overlay ${name} gives shared type ${shared} another type`)
      }
    }
  }
  return registry
}

export type MicroSBOMOverlaySpec<Value> = GraphOverlaySpec<Value> & {
  readonly subject: MicroSBOMSubjectKind
}

export type MicroSBOMSharedSpec<Value> = GraphSharedSpec<Value>

export type MicroSBOMSpec<Value> =
  | MicroSBOMOverlaySpec<Value>
  | MicroSBOMSharedSpec<Value>

export type MicroSBOMRegistry<Values> = {
  readonly [Name in keyof Values]: MicroSBOMSpec<Values[Name]>
}

export function defineMicroSBOMRegistry<Values>(
  registry: MicroSBOMRegistry<Values>,
): MicroSBOMRegistry<Values> {
  defineGraphOverlayRegistry(registry)
  return registry
}

export const MICRO_SBOM_OVERLAYS: MicroSBOMRegistry<MicroSBOMOverlayValues> =
  defineMicroSBOMRegistry(MICRO_SBOM_OVERLAY_SPECS)

export function microSBOMScopedSpec<Values, Name extends keyof Values & string>(
  registry: MicroSBOMRegistry<Values>,
  name: Name,
): MicroSBOMOverlaySpec<Values[Name]> {
  const spec = registry[name]
  if (isGraphSharedSpec(spec)) {
    throw new Error(`Overlay ${name} is a shared type, not an overlay of subjects`)
  }
  return spec
}

export const isMicroSBOMSharedSpec: <Value>(
  spec: MicroSBOMSpec<Value>,
) => spec is MicroSBOMSharedSpec<Value> = isGraphSharedSpec

export const microSBOMReferencedSpec: <Values>(
  registry: MicroSBOMRegistry<Values>,
  name: string,
  references: string,
) => MicroSBOMSharedSpec<unknown> = graphReferencedSpec

export type GraphOverlayName<Values> = keyof Values & string

export function isGraphOverlayName<Values>(
  registry: GraphOverlayRegistry<Values>,
  name: string,
): name is GraphOverlayName<Values> {
  return Object.hasOwn(registry, name)
}

export function graphOverlayNames<Values>(
  registry: GraphOverlayRegistry<Values>,
): GraphOverlayName<Values>[] {
  return Object.keys(registry)
    .filter(name => isGraphOverlayName(registry, name))
    .sort()
}

export function graphOverlaySpecs<Values>(
  registry: GraphOverlayRegistry<Values>,
): [string, GraphOverlayDeclaration<unknown>][] {
  return graphOverlayNames(registry).map(name => [name, registry[name]])
}

export type MicroSBOMOverlayName<Values> = GraphOverlayName<Values>

export const isMicroSBOMOverlayName: <Values>(
  registry: MicroSBOMRegistry<Values>,
  name: string,
) => name is MicroSBOMOverlayName<Values> = isGraphOverlayName

export const microSBOMOverlayNames: <Values>(
  registry: MicroSBOMRegistry<Values>,
) => MicroSBOMOverlayName<Values>[] = graphOverlayNames
