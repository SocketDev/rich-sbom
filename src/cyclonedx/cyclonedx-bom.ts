import { compareCodeUnits, isJsonObject, isJsonValue } from '../util/canonical-json.js'
import { GRAPH_MAX_DEPTH, iJsonBreakNow, nestsDeeperThan } from '../util/i-json.js'
import { GRAPH_MAX_VALUE_DEPTH, graphDeepValueError } from '../overlay/overlay-records.js'
import { graphScopedSpec, isGraphDeclaredValue } from '../overlay/overlay-registry.js'
import {
  CYCLONEDX_COMPONENT_ORDER,
  CYCLONEDX_OVERLAYS,
  cycloneDXComponentMember,
  cycloneDXComponentOverlay,
} from './cyclonedx-overlays.js'

import type { SBOMCompleteness } from '../projection/sbom-projection.js'
import type { JsonValue } from '../util/canonical-json.js'
import type { CycloneDXComponentMember } from './cyclonedx-overlays.js'
import type { CycloneDXOverlayValues } from './cyclonedx-overlays.generated.js'

export const CYCLONEDX_SPEC_VERSIONS: readonly string[] = ['1.5', '1.6', '1.7']

export type CycloneDXRule =
  | 'notCycloneDX'
  | 'specVersion'
  | 'malformed'
  | 'unknownMember'
  | 'noRootComponent'
  | 'noBomRef'
  | 'duplicateBomRef'
  | 'invalidRef'
  | 'unknownRef'
  | 'serviceDependency'
  | 'duplicateDependency'
  | 'conflictingCompositions'
  | 'signedOrder'
  | 'notRead'
  | 'unwritable'

export class CycloneDXError extends Error {
  constructor(
    readonly rule: CycloneDXRule,
    message: string,
  ) {
    super(message)
  }
}

function refuse(rule: CycloneDXRule, message: string): never {
  throw new CycloneDXError(rule, message)
}

export type CycloneDXJsonObject = { readonly [name: string]: JsonValue }

export type CycloneDXComponent = {
  readonly bomRef: string
  readonly members: ReadonlyMap<CycloneDXComponentMember, JsonValue>
  // The bom-ref of the component whose `components` lists it.
  readonly parent: string | undefined
}

export type CycloneDXDependency = {
  readonly dependsOn: readonly string[]
  readonly provides: readonly string[] | undefined
}

/**
 * The parts of a BOM the core holds, and `rest`: every other member, with
 * `metadata` but its `component`.
 */
export type CycloneDXBom = {
  readonly rest: CycloneDXJsonObject
  readonly root: string
  // The root first.
  readonly components: readonly CycloneDXComponent[]
  // By ref; a component with no entry has dependencies the BOM does not state.
  readonly dependencies: ReadonlyMap<string, CycloneDXDependency>
}

const BOM_ORDER = [
  '$schema',
  'bomFormat',
  'specVersion',
  'serialNumber',
  'version',
  'metadata',
  'components',
  'services',
  'externalReferences',
  'dependencies',
  'compositions',
  'vulnerabilities',
  'annotations',
  'formulation',
  'declarations',
  'definitions',
  'citations',
  'properties',
  'signature',
]

function ranks(order: readonly string[]): ReadonlyMap<string, number> {
  return new Map(order.map((name, at) => [name, at]))
}

const BOM_RANKS = ranks(BOM_ORDER)
const COMPONENT_RANKS = ranks(CYCLONEDX_COMPONENT_ORDER)

function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
  return Array.isArray(value)
}

function objectOf(value: JsonValue | undefined, where: string): CycloneDXJsonObject {
  return isJsonObject(value) ? value : refuse('malformed', `${where} is not an object`)
}

function arrayOf(value: JsonValue | undefined, where: string): readonly JsonValue[] {
  if (value === undefined) {
    return []
  }
  return isJsonArray(value) ? value : refuse('malformed', `${where} is not an array`)
}

function refOf(value: JsonValue | undefined, where: string): string {
  return typeof value === 'string' && value.length > 0
    ? value
    : refuse('malformed', `${where} is not a non-empty string`)
}

function refsOf(value: JsonValue | undefined, where: string): string[] {
  const refs = arrayOf(value, where).map((ref, at) => refOf(ref, `${where}[${at}]`))
  const seen = new Set<string>()
  for (const ref of refs) {
    if (seen.has(ref)) {
      refuse('malformed', `${where} lists ${ref} twice`)
    }
    seen.add(ref)
  }
  return refs
}

type Pending = { json: JsonValue; where: string; parent: string | undefined }

// Reversed, so popping the stack reads the list in order.
function pendingOf(list: readonly JsonValue[], where: string, parent: string | undefined): Pending[] {
  return list.map((json, at) => ({ json, where: `${where}[${at}]`, parent })).reverse()
}

function isCycloneDXFormat(json: unknown): boolean {
  return (
    typeof json === 'object' &&
    json !== null &&
    !Array.isArray(json) &&
    'bomFormat' in json &&
    json.bomFormat === 'CycloneDX'
  )
}

// A refused import changes nothing, so what reading will state is checked first.
function stateTooDeep(name: keyof CycloneDXOverlayValues & string, value: JsonValue): boolean {
  return graphDeepValueError(name, graphScopedSpec(CYCLONEDX_OVERLAYS, name), value) !== undefined
}

/** Checks what the core holds; every other member is kept as the BOM gives it. */
export function parseCycloneDX(json: unknown): CycloneDXBom {
  if (!isCycloneDXFormat(json)) {
    return refuse('notCycloneDX', 'The document is not a CycloneDX JSON BOM')
  }
  if (!isJsonValue(json) || !isJsonObject(json)) {
    return refuse('malformed', 'The BOM holds a value JSON cannot')
  }
  const broken = iJsonBreakNow(json)
  if (broken) {
    return refuse('malformed', `The BOM ${broken}`)
  }
  const { components: topLevel, dependencies: entries, ...rest } = json
  const specVersion = rest['specVersion']
  if (typeof specVersion !== 'string' || !CYCLONEDX_SPEC_VERSIONS.includes(specVersion)) {
    return refuse('specVersion', `CycloneDX ${String(specVersion)} is not read`)
  }
  if (rest['signature'] !== undefined) {
    return refuse(
      'signedOrder',
      'The BOM is signed, and its signature covers the order of its components and dependencies',
    )
  }
  const { component: rootJson, ...metadata } = objectOf(rest['metadata'] ?? {}, 'metadata')
  if (rootJson === undefined) {
    return refuse('noRootComponent', 'The BOM has no metadata.component')
  }

  const kinds = new Map<string, 'component' | 'service'>()
  const root = parseComponent(rootJson, 'metadata.component', undefined)
  const components: CycloneDXComponent[] = [root.component]
  kinds.set(root.component.bomRef, 'component')
  const pending = [
    ...pendingOf(arrayOf(topLevel, 'components'), 'components', undefined),
    ...pendingOf(root.nested, 'metadata.component.components', root.component.bomRef),
  ]
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { component, nested } = parseComponent(next.json, next.where, next.parent)
    kinds.set(component.bomRef, 'component')
    components.push(component)
    for (const child of pendingOf(nested, `${next.where}.components`, component.bomRef)) {
      pending.push(child)
    }
  }
  addServices(rest['services'], kinds)
  const holders = bomRefHolders(json)
  for (const [ref, kind] of kinds) {
    if ((holders.get(ref) ?? 0) > 1) {
      refuse('duplicateBomRef', `Bom-ref ${ref} names a ${kind} and another object`)
    }
  }

  const dependencies = new Map<string, CycloneDXDependency>()
  const inGraph = (ref: string, where: string) => {
    const kind = kinds.get(ref)
    if (kind === 'service') {
      refuse('serviceDependency', `${where} names service ${ref}`)
    }
    if (kind === undefined) {
      refuse('unknownRef', `${where} names ${ref}, which no component of the BOM has`)
    }
    return ref
  }
  for (const [at, entry] of arrayOf(entries, 'dependencies').entries()) {
    const where = `dependencies[${at}]`
    const object = objectOf(entry, where)
    for (const name of Object.keys(object)) {
      if (name !== 'ref' && name !== 'dependsOn' && name !== 'provides') {
        refuse('unknownMember', `${where} has member ${name}`)
      }
    }
    const ref = inGraph(refOf(object['ref'], `${where}.ref`), `${where}.ref`)
    if (dependencies.has(ref)) {
      refuse('duplicateDependency', `${where} repeats the entry of ${ref}`)
    }
    const dependsOn = refsOf(object['dependsOn'], `${where}.dependsOn`).map(
      (target, index) => inGraph(target, `${where}.dependsOn[${index}]`),
    )
    const provides = object['provides']
    if (provides !== undefined && !isGraphDeclaredValue(CYCLONEDX_OVERLAYS['cyclonedx.provides'], provides)) {
      refuse('malformed', `${where}.provides is not a list of strings`)
    }
    dependencies.set(ref, { dependsOn, provides })
  }
  const bom = { ...rest, metadata }
  if (stateTooDeep('cyclonedx.bom', bom)) {
    refuse('malformed', `The BOM's members nest deeper than ${GRAPH_MAX_VALUE_DEPTH}`)
  }
  for (const { bomRef, members } of components) {
    for (const [member, value] of members) {
      if (stateTooDeep(cycloneDXComponentOverlay(member), value)) {
        refuse('malformed', `The ${member} of ${bomRef} nests deeper than ${GRAPH_MAX_VALUE_DEPTH}`)
      }
    }
  }
  return {
    rest: bom,
    root: root.component.bomRef,
    components,
    dependencies,
  }
}

const AGGREGATES: ReadonlyMap<string, SBOMCompleteness | undefined> = new Map([
  ['complete', 'complete'],
  ['incomplete', 'incomplete'],
  ['incomplete_first_party_only', 'incomplete'],
  ['incomplete_first_party_proprietary_only', 'incomplete'],
  ['incomplete_first_party_opensource_only', 'incomplete'],
  ['incomplete_third_party_only', 'incomplete'],
  ['incomplete_third_party_proprietary_only', 'incomplete'],
  ['incomplete_third_party_opensource_only', 'incomplete'],
  ['unknown', 'unknown'],
  ['not_specified', undefined],
])

export const CYCLONEDX_BOM_LINK = 'urn:cdx:'

export function cycloneDXCompleteness(
  rest: CycloneDXJsonObject,
  components: ReadonlySet<string>,
): Map<string, SBOMCompleteness> {
  const held = bomRefHolders(rest)
  const stated = new Map<string, SBOMCompleteness>()
  for (const [at, json] of arrayOf(rest['compositions'], 'compositions').entries()) {
    const where = `compositions[${at}]`
    const composition = objectOf(json, where)
    const aggregate = composition['aggregate']
    if (typeof aggregate !== 'string' || !AGGREGATES.has(aggregate)) {
      return refuse('malformed', `${where}.aggregate is no aggregate CycloneDX defines`)
    }
    const completeness = AGGREGATES.get(aggregate)
    for (const ref of refsOf(composition['dependencies'], `${where}.dependencies`)) {
      if (!components.has(ref)) {
        if (!held.has(ref) && !ref.startsWith(CYCLONEDX_BOM_LINK)) {
          refuse('unknownRef', `${where}.dependencies names ${ref}, which no object of the BOM has`)
        }
        continue
      }
      if (completeness === undefined) {
        continue
      }
      const before = stated.get(ref)
      if (before !== undefined && before !== completeness) {
        refuse('conflictingCompositions', `Compositions state the dependencies of ${ref} both ${before} and ${completeness}`)
      }
      stated.set(ref, completeness)
    }
  }
  return stated
}

// How many objects of the BOM have each bom-ref, wherever they are.
function bomRefHolders(bom: CycloneDXJsonObject): Map<string, number> {
  const holders = new Map<string, number>()
  const pending: (CycloneDXJsonObject | readonly JsonValue[])[] = [bom]
  const push = (value: JsonValue) => {
    if (isJsonArray(value) || isJsonObject(value)) {
      pending.push(value)
    }
  }
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (isJsonArray(next)) {
      next.forEach(push)
      continue
    }
    const ref = next['bom-ref']
    if (typeof ref === 'string') {
      holders.set(ref, (holders.get(ref) ?? 0) + 1)
    }
    Object.values(next).forEach(push)
  }
  return holders
}

function parseComponent(
  json: JsonValue,
  where: string,
  parent: string | undefined,
): { component: CycloneDXComponent; nested: readonly JsonValue[] } {
  const { 'bom-ref': bomRef, components, ...rest } = objectOf(json, where)
  if (bomRef === undefined) {
    refuse('noBomRef', `${where} has no bom-ref, so the core cannot name it`)
  }
  const members = new Map<CycloneDXComponentMember, JsonValue>()
  for (const [name, value] of Object.entries(rest)) {
    const member = cycloneDXComponentMember(name)
    if (member === undefined) {
      return refuse('unknownMember', `${where} has member ${name}`)
    }
    if (!isGraphDeclaredValue(CYCLONEDX_OVERLAYS[cycloneDXComponentOverlay(member)], value)) {
      refuse('malformed', `${where}.${name} has a value the schema refuses`)
    }
    members.set(member, value)
  }
  if (members.has('signature') && components !== undefined) {
    refuse(
      'signedOrder',
      `${where} is signed, and its signature covers its components as the BOM lists them`,
    )
  }
  return {
    component: { bomRef: refOf(bomRef, `${where}.bom-ref`), members, parent },
    nested: arrayOf(components, `${where}.components`),
  }
}

function addServices(
  json: JsonValue | undefined,
  kinds: Map<string, 'component' | 'service'>,
): void {
  const pending = pendingOf(arrayOf(json, 'services'), 'services', undefined)
  for (let next = pending.pop(); next; next = pending.pop()) {
    const object = objectOf(next.json, next.where)
    const bomRef = object['bom-ref']
    if (bomRef !== undefined) {
      kinds.set(refOf(bomRef, `${next.where}.bom-ref`), 'service')
    }
    for (const nested of pendingOf(arrayOf(object['services'], `${next.where}.services`), `${next.where}.services`, undefined)) {
      pending.push(nested)
    }
  }
}

/**
 * Writes `bom` as CycloneDX JSON: components and dependency entries by
 * bom-ref, members in the schema's order, and no empty `components`,
 * `dependencies` or `dependsOn`.
 */
export function cycloneDXJson(bom: CycloneDXBom): CycloneDXJsonObject {
  const children = new Map<string | undefined, CycloneDXComponent[]>()
  for (const component of bom.components) {
    const listed = children.get(component.parent)
    if (listed) {
      listed.push(component)
    } else {
      children.set(component.parent, [component])
    }
  }
  for (const listed of children.values()) {
    listed.sort((a, b) => compareCodeUnits(a.bomRef, b.bomRef))
  }
  const written = new Map<string, CycloneDXJsonObject>()
  const writtenAt = (ref: string) => {
    const json = written.get(ref)
    if (!json) {
      throw new Error(`Component ${ref} is not written yet`)
    }
    return json
  }
  for (const component of nestedFirst(bom, children)) {
    const listed = (children.get(component.bomRef) ?? []).map(({ bomRef }) => writtenAt(bomRef))
    written.set(
      component.bomRef,
      inOrder(COMPONENT_RANKS, {
        ...Object.fromEntries(component.members),
        'bom-ref': component.bomRef,
        components: listed.length ? listed : undefined,
      }),
    )
  }
  const metadata = bom.rest['metadata'] ?? {}
  if (!isJsonObject(metadata)) {
    return refuse('unwritable', 'The BOM keeps metadata that is not an object')
  }
  const topLevel = (children.get(undefined) ?? [])
    .filter(({ bomRef }) => bomRef !== bom.root)
    .map(({ bomRef }) => writtenAt(bomRef))
  const dependencies = [...bom.dependencies]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([ref, { dependsOn, provides }]) =>
      inOrder(new Map(), {
        ref,
        dependsOn: dependsOn.length ? [...dependsOn].sort(compareCodeUnits) : undefined,
        provides,
      }),
    )
  const json = inOrder(BOM_RANKS, {
    ...bom.rest,
    metadata: { ...metadata, component: writtenAt(bom.root) },
    components: topLevel.length ? topLevel : undefined,
    dependencies: dependencies.length ? dependencies : undefined,
  })
  if (nestsDeeperThan(json, GRAPH_MAX_DEPTH)) {
    return refuse('unwritable', `The BOM would nest deeper than ${GRAPH_MAX_DEPTH}`)
  }
  return json
}

function nestedFirst(
  bom: CycloneDXBom,
  children: ReadonlyMap<string | undefined, readonly CycloneDXComponent[]>,
): CycloneDXComponent[] {
  const root = children.get(undefined)?.find(({ bomRef }) => bomRef === bom.root)
  if (!root) {
    return refuse('unwritable', `Root component ${bom.root} is missing or listed under another`)
  }
  const order: CycloneDXComponent[] = []
  const stack = [...(children.get(undefined) ?? [])]
  for (let next = stack.pop(); next; next = stack.pop()) {
    order.push(next)
    for (const child of children.get(next.bomRef) ?? []) {
      stack.push(child)
    }
  }
  if (order.length !== bom.components.length) {
    return refuse(
      'unwritable',
      'A component is listed under one the BOM does not have, or under itself',
    )
  }
  return order.reverse()
}

// Members the schema orders first, in its order, then the rest by name.
function inOrder(
  ranks: ReadonlyMap<string, number>,
  members: { readonly [name: string]: JsonValue | undefined },
): CycloneDXJsonObject {
  const present: [string, JsonValue][] = []
  for (const [name, value] of Object.entries(members)) {
    if (value !== undefined) {
      present.push([name, value])
    }
  }
  const rank = (name: string) => ranks.get(name) ?? ranks.size
  return Object.fromEntries(
    present.sort(([a], [b]) => rank(a) - rank(b) || compareCodeUnits(a, b)),
  )
}
