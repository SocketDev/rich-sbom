import { MICRO_SBOM_OVERLAY_DECLARATIONS } from './micro-sbom-overlays.generated.js'
import {
  graphValueCheck,
  isGraphUnion,
  sameGraphValueType,
} from '../graph/graph-spec.js'
import { compareCodeUnits, refuseNonIJsonString } from '../util/canonical-json.js'

import type { GraphNamedValueType, GraphValueType } from '../graph/graph-spec.js'
import type { MicroSBOMSubjectKind } from '../format/micro-sbom.generated.js'
import type { MicroSBOMOverlayValues } from './micro-sbom-overlays.generated.js'
import type {
  GraphEntryDeclaration,
  GraphRegistryDeclaration,
  GraphRegistryValues,
  GraphTypeDeclaration,
} from './overlay-type-declarations.js'

export type {
  MicroSBOMGeneratedBy,
  MicroSBOMLocation,
  MicroSBOMOverlayValues,
} from './micro-sbom-overlays.generated.js'
export type { MicroSBOMSubjectKind } from '../format/micro-sbom.generated.js'
export { MICRO_SBOM_OVERLAY_DECLARATIONS }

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

export function graphSharedTypes(type: GraphValueType): Map<string, GraphNamedValueType> {
  return namedTypes(type, false, 'A value type')
}

function namedTypes(
  type: GraphValueType,
  refs: boolean,
  where: string,
  found: Map<string, GraphNamedValueType> = new Map(),
): Map<string, GraphNamedValueType> {
  switch (type.type) {
    case 'ref':
    case 'shared': {
      const known = found.get(type.name)
      if (type.type === 'ref' && !refs) {
        namedTypes(type.value, refs, where, found)
      } else if (!known) {
        found.set(type.name, type)
        namedTypes(type.value, refs, where, found)
      } else if (!sameGraphValueType(known, type)) {
        throw new Error(`${where} gives type ${type.name} two types`)
      }
      break
    }
    case 'map':
      namedTypes(type.values, refs, where, found)
      break
    case 'list':
      namedTypes(type.items, refs, where, found)
      break
    case 'union':
      for (const alternative of type.alternatives.values()) {
        namedTypes(alternative, refs, where, found)
      }
      break
    case 'object':
      for (const property of type.properties.values()) {
        namedTypes(property, refs, where, found)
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

/** A registry's values, by name. */
export type GraphOverlayValues<R> = R extends GraphOverlayRegistry<infer Values> ? Values : never

/**
 * The registry `declarations` declare, each value as its declared type accepts it.
 * Refuses as `checkGraphOverlayRegistry` does, and a union of fewer than two
 * alternatives or one with a `/` or `#` in an alternative's name, or an object that
 * requires a member it does not have.
 */
export function defineGraphOverlayRegistry<const R extends GraphRegistryDeclaration>(
  declarations: R,
): GraphOverlayRegistry<GraphRegistryValues<R>> {
  const registry: { readonly [name: string]: GraphOverlayDeclaration<never> } = Object.fromEntries(
    Object.entries(declarations).map(([name, entry]) => [name, compiledEntry(name, entry)]),
  )
  if (!declaresEvery(declarations, registry)) {
    throw new Error('A registry declaration lost an entry while it was compiled')
  }
  checkGraphOverlayRegistry(registry)
  return registry
}

function declaresEvery<R extends GraphRegistryDeclaration, Value>(
  declarations: R,
  registry: { readonly [name: string]: Value },
): registry is { readonly [name: string]: Value } & { readonly [Name in keyof R]: Value } {
  return Object.keys(declarations).every(name => Object.hasOwn(registry, name))
}

function compiledEntry(name: string, entry: GraphEntryDeclaration): GraphOverlayDeclaration<never> {
  const value = compiledType(entry.value, `Overlay ${name}`)
  return 'shared' in entry
    ? { shared: true, value }
    : {
        subject: entry.subject,
        repeatable: entry.repeatable,
        value,
        ...(entry.written === undefined ? {} : { written: entry.written }),
      }
}

const compiledTypes = new WeakMap<GraphTypeDeclaration, GraphValueType>()

function compiledType(type: GraphTypeDeclaration, where: string): GraphValueType {
  let compiled = compiledTypes.get(type)
  if (!compiled) {
    compiled = compileType(type, where)
    compiledTypes.set(type, compiled)
  }
  return compiled
}

function compileType(type: GraphTypeDeclaration, where: string): GraphValueType {
  switch (type.type) {
    case 'string':
    case 'hex':
    case 'natural':
    case 'true':
    case 'boolean':
    case 'json':
      return { type: type.type }
    case 'enum':
      return { type: 'enum', values: [...type.values] }
    case 'map':
      return { type: 'map', values: compiledType(type.values, where) }
    case 'list':
      return { type: 'list', items: compiledType(type.items, where) }
    case 'ref':
    case 'shared':
      return { type: type.type, name: type.name, value: compiledType(type.value, where) }
    case 'union': {
      const alternatives = Object.entries(type.alternatives).sort(([x], [y]) => compareCodeUnits(x, y))
      if (alternatives.length < 2) {
        throw new Error(`${where} has a union of fewer than two alternatives`)
      }
      return {
        type: 'union',
        alternatives: new Map(
          alternatives.map(([name, alternative]) => {
            const character = graphNameBreak(name)
            if (character) {
              throw new Error(`${where} has a ${character} in alternative ${name}`)
            }
            return [name, compiledType(alternative, where)]
          }),
        ),
      }
    }
    case 'object': {
      const required = [...(type.required ?? [])]
      const missing = required.find(name => !Object.hasOwn(type.properties, name))
      if (missing !== undefined) {
        throw new Error(`${where} requires member ${missing}, which its object does not have`)
      }
      return {
        type: 'object',
        properties: new Map(
          Object.entries(type.properties).map(([name, property]) => [name, compiledType(property, where)]),
        ),
        required,
      }
    }
  }
}

/**
 * Refuses a registry with a `/` or `#` in a name, a name that is not I-JSON,
 * a single-valued overlay whose value is a union, a union whose alternatives
 * are not in code-unit order, a shared type it does not register as that
 * type, or a value type giving one type name two types.
 */
export function checkGraphOverlayRegistry<Values>(registry: GraphOverlayRegistry<Values>): void {
  for (const name of graphOverlayNames(registry)) {
    refuseDeclaredName(name, 'Overlay')
    refuseNonIJsonString(name)
    const spec = registry[name]
    if (!isGraphSharedSpec(spec) && !spec.repeatable && isGraphUnion(spec.value)) {
      throw new Error(`Overlay ${name} has a union for its value, which no record of its own holds`)
    }
    const named = namedTypes(spec.value, true, `Overlay ${name}`)
    for (const type of named.keys()) {
      refuseDeclaredName(type, `Overlay ${name} names type`)
    }
    if (![spec.value, ...[...named.values()].map(type => type.value)].every(unionsInOrder)) {
      throw new Error(`Overlay ${name} has a union whose alternatives are not in code-unit order`)
    }
    for (const [shared, type] of namedTypes(spec.value, false, `Overlay ${name}`)) {
      if (!sameGraphValueType(graphReferencedSpec(registry, name, shared).value, type.value)) {
        throw new Error(`Overlay ${name} gives shared type ${shared} another type`)
      }
    }
  }
}

export type MicroSBOMRegistryDeclaration = GraphRegistryDeclaration<MicroSBOMSubjectKind>

/** As `defineGraphOverlayRegistry`, each overlay of a micro-SBOM subject kind. */
export function defineMicroSBOMRegistry<const R extends MicroSBOMRegistryDeclaration>(
  declarations: R,
): GraphOverlayRegistry<GraphRegistryValues<R>> {
  return defineGraphOverlayRegistry(declarations)
}

export const MICRO_SBOM_OVERLAYS: GraphOverlayRegistry<MicroSBOMOverlayValues> =
  defineMicroSBOMRegistry(MICRO_SBOM_OVERLAY_DECLARATIONS)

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
