import { build as composition } from '../../examples/composition/build.js'
import { build as cycle } from '../../examples/cycle/build.js'
import { build as dependencyGroups } from '../../examples/dependency-groups/build.js'
import { build as replacement } from '../../examples/replacement/build.js'
import { build as sharedType } from '../../examples/shared-type/build.js'
import { build as singleProject } from '../../examples/single-project/build.js'
import { build as workspaceModules } from '../../examples/workspace-modules/build.js'
import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { nodeListOf } from './test-record-list.js'
import { microSBOMOf, newStore, randomModules } from './test-utils.js'

import type { SBOMCompleteness } from '../../src/projection/sbom-projection.js'

type Fields = { readonly [name: string]: unknown }

export type ReferenceComponent = {
  // Undefined when no reading of it is resolved or lists any.
  dependsOn: Set<string> | undefined
  completeness: SBOMCompleteness
}

export type ReferenceProjection = {
  readonly root: string
  readonly components: ReadonlyMap<string, ReferenceComponent>
}

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter(item => typeof item === 'number') : []
}

function nodesIn(doc: unknown): readonly unknown[] {
  return Array.isArray(doc) ? doc : nodeListOf(MICRO_SBOM_SPEC, doc)
}

export function referenceProjection(written: unknown, workspaceAt: number): ReferenceProjection {
  const doc = nodesIn(written)
  const record = (at: number): Fields => {
    const found = doc[at]
    if (typeof found !== 'object' || found === null || Array.isArray(found)) {
      throw new Error(`No record at ${at}`)
    }
    return { ...found }
  }
  const text = (at: number, name: string) => {
    const value = record(at)[name]
    if (typeof value !== 'string') {
      throw new Error(`Record ${at} has no ${name}`)
    }
    return value
  }
  const memberRef = (member: number) => {
    const pkg = record(member)['package']
    return typeof pkg === 'number' ? text(pkg, 'id') : text(member, 'key')
  }
  const refOf = (dependency: number) => {
    const member = record(dependency)['member']
    if (typeof member === 'number') {
      return memberRef(member)
    }
    const pkg = record(dependency)['package']
    if (typeof pkg !== 'number') {
      throw new Error(`Dependency ${dependency} names no package or member`)
    }
    return text(pkg, 'id')
  }
  type Reading = { readonly listed: Set<string>; readonly unresolved: boolean; readonly incomplete: boolean }
  const readings = new Map<string, Reading[]>()
  const read = (ref: string, listed: readonly string[], fields: Fields) => {
    const found = readings.get(ref) ?? []
    found.push({ listed: new Set(listed), unresolved: fields['unresolved'] === true, incomplete: fields['incomplete'] === true })
    readings.set(ref, found)
  }
  const reached = new Set<number>()
  const walk = (roots: readonly number[], replaced: ReadonlyMap<number, number>) => {
    const seen = new Set<number>()
    const pending = [...roots]
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (seen.has(next)) {
        continue
      }
      seen.add(next)
      reached.add(next)
      for (const child of numbers(record(next)['dependsOn'])) {
        pending.push(replaced.get(child) ?? child)
      }
    }
  }
  const workspace = record(workspaceAt)
  for (const member of numbers(workspace['members'])) {
    read(memberRef(member), [], {})
    for (const group of numbers(record(member)['dependencyGroups'])) {
      const direct = numbers(record(group)['direct'])
      read(memberRef(member), direct.map(refOf), record(group))
      const replaced = new Map<number, number>()
      for (const replacement of numbers(record(group)['replacements'])) {
        const from = record(replacement)['from']
        const to = record(replacement)['to']
        if (typeof from === 'number' && typeof to === 'number') {
          replaced.set(from, to)
        }
      }
      walk(direct, replaced)
    }
  }
  walk(numbers(workspace['unreached']), new Map())
  for (const dependency of reached) {
    read(refOf(dependency), numbers(record(dependency)['dependsOn']).map(refOf), record(dependency))
  }
  const components = new Map<string, ReferenceComponent>()
  for (const [ref, of] of readings) {
    const stating = of.filter(({ listed, unresolved }) => !unresolved || listed.size)
    const dependsOn = stating.length ? new Set(stating.flatMap(({ listed }) => [...listed])) : undefined
    const all = dependsOn ?? new Set<string>()
    components.set(ref, {
      dependsOn,
      completeness: !of.some(({ unresolved }) => unresolved)
        ? 'complete'
        : of.some(({ incomplete, listed }) => incomplete && [...all].every(target => listed.has(target)))
          ? 'incomplete'
          : 'unknown',
    })
  }
  const root = workspace['root']
  if (typeof root !== 'number') {
    throw new Error('The workspace has no root')
  }
  return { root: memberRef(root), components }
}

export function workspaceSubjects(doc: unknown): [number, number][] {
  const subjects: [number, number][] = []
  for (const [at, found] of nodesIn(doc).entries()) {
    if (typeof found === 'object' && found !== null && 'type' in found && found.type === 'producer' && 'workspaces' in found) {
      for (const workspace of numbers(found.workspaces)) {
        subjects.push([at, workspace])
      }
    }
  }
  return subjects
}

export async function randomDocuments(
  count: number,
  vary: (doc: unknown[], seed: number) => unknown[] = doc => doc,
): Promise<unknown[][]> {
  const docs: unknown[][] = []
  for (let seed = 1; seed <= 10 * count && docs.length < count; seed++) {
    const store = newStore()
    const doc = await store
      .addDocument(JSON.stringify(microSBOMOf(vary(randomModules(seed, 1 + (seed % 2)), seed))))
      .then(async () => nodeListOf(MICRO_SBOM_SPEC, await store.document()))
      .catch(() => undefined)
    if (doc && store.size) {
      docs.push(doc)
    }
  }
  if (docs.length < count) {
    throw new Error(`Only ${docs.length} random documents load`)
  }
  return docs
}

export const EXPORT_EXAMPLES = {
  'single-project': singleProject,
  'workspace-modules': workspaceModules,
  'dependency-groups': dependencyGroups,
  replacement,
  cycle,
  'shared-type': sharedType,
  composition,
}

export type ReadBack = { readonly dependsOn: string[]; readonly completeness: SBOMCompleteness }

function completenessOf(record: Fields): SBOMCompleteness {
  return record['incomplete'] === true ? 'incomplete' : record['unresolved'] === true ? 'unknown' : 'complete'
}

/** Each record's dependencies as a reader of one member and one group gives them. */
export function dependenciesIn(doc: unknown, nameOf: (idOrKey: string) => string): Map<string, ReadBack> {
  const fields: readonly Fields[] = nodeListOf(MICRO_SBOM_SPEC, doc)
  const nameAt = (at: number) => {
    const record = fields[at]
    const target = record?.['package'] ?? record?.['member']
    const named = typeof target === 'number' ? fields[target] : undefined
    const ref = named?.['id'] ?? named?.['key']
    if (typeof ref !== 'string') {
      throw new Error(`Record ${at} names no package or member`)
    }
    return nameOf(ref)
  }
  const found = new Map<string, ReadBack>()
  const set = (name: string, dependencies: ReadBack) => {
    if (found.has(name)) {
      throw new Error(`Two records are ${name}`)
    }
    found.set(name, dependencies)
  }
  for (const record of fields) {
    if (record['type'] === 'member') {
      const key = String(record['key'])
      const [group, ...more] = numbers(record['dependencyGroups']).map(at => fields[at] ?? {})
      if (!group || more.length) {
        throw new Error(`Member ${key} has no one group`)
      }
      set(nameOf(key), {
        dependsOn: numbers(group['direct']).map(nameAt).sort(),
        completeness: completenessOf(group),
      })
    }
  }
  for (const [at, record] of fields.entries()) {
    if (record['type'] === 'dependency' && 'package' in record) {
      set(nameAt(at), {
        dependsOn: numbers(record['dependsOn']).map(nameAt).sort(),
        completeness: completenessOf(fields[at] ?? {}),
      })
    }
  }
  return found
}
