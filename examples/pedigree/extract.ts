import { readFileSync } from 'node:fs'

import { GraphBuilder, graphBuilderSpec } from '@socketsecurity/micrograph/graph-builder'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'
import { GraphOverlays } from '@socketsecurity/micrograph/overlay'
import { defineGraphOverlayRegistry } from '@socketsecurity/micrograph/overlay-registry'

import type { GraphBuilderInput } from '@socketsecurity/micrograph/graph-builder'
import type { GraphOverlayDeclaration } from '@socketsecurity/micrograph/overlay-registry'
import type { Lineage, Role } from './realm.ts'

const HERE = new URL('./', import.meta.url)

function json(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, HERE), 'utf8'))
}

export const PEDIGREE = compileGraphSpec(json('spec.json'))

const PERSON = { subject: 'person', repeatable: false, written: true, value: { type: 'string' } } as const

export const PEDIGREE_OVERLAYS = defineGraphOverlayRegistry({
  label: PERSON,
  house: PERSON,
  era: PERSON,
  chronicle: PERSON,
  role: { subject: 'parentage', repeatable: true, written: true, value: { type: 'ref', name: 'role', value: { type: 'enum', values: ['father', 'mother'] } } },
})

export const PEDIGREE_BUILT_INS: ReadonlyMap<string, GraphOverlayDeclaration<unknown>> = new Map()

export function pedigreeStore(): GraphBuilder<string, GraphBuilderInput, GraphBuilderInput> {
  return new GraphBuilder(graphBuilderSpec(PEDIGREE), (node: GraphBuilderInput) => node)
}

export type ExtractReport = {
  readonly seed: number
  readonly root: string
  readonly people: number
  readonly edges: number
  // Generations above the root.
  readonly generations: number
  readonly unknownParent: readonly { readonly child: string; readonly role: Role }[]
  // Kept as stated.
  readonly twoFathers: readonly string[]
  readonly twoMothers: readonly string[]
  readonly fatherAndMother: readonly { readonly child: string; readonly parent: string }[]
  readonly bothRoles: readonly string[]
  readonly unresolved: readonly string[]
  readonly incomplete: readonly string[]
}

export type Extracted = { readonly text: string; readonly report: ExtractReport }

type Edge = { readonly roles: Set<Role> }

function byId(a: string, b: string): number {
  return Number(a.slice(1)) - Number(b.slice(1))
}

function sorted(ids: Iterable<string>): string[] {
  return [...ids].sort(byId)
}

/** The micrograph of the root's ancestry, every parent claim kept as the chronicle states it. */
export async function extract(lineage: Lineage): Promise<Extracted> {
  const edges = new Map<string, Map<string, Edge>>()
  const unknown = new Map<string, Set<Role>>()
  for (const claim of lineage.claims) {
    if ('unknown' in claim) {
      unknown.set(claim.child, (unknown.get(claim.child) ?? new Set()).add(claim.role))
      continue
    }
    const out = edges.get(claim.child) ?? new Map<string, Edge>()
    edges.set(claim.child, out)
    const edge = out.get(claim.parent) ?? { roles: new Set() }
    out.set(claim.parent, edge)
    edge.roles.add(claim.role)
  }
  const depth = new Map([[lineage.root, 0]])
  for (const [at, generation] of depth) {
    for (const parent of edges.get(at)?.keys() ?? []) {
      if (!depth.has(parent)) {
        depth.set(parent, generation + 1)
      }
    }
  }
  const kept = sorted(depth.keys())
  const unresolved = new Set<string>()
  const incomplete = new Set<string>()
  for (const child of kept) {
    for (const role of unknown.get(child) ?? []) {
      const listed = [...(edges.get(child)?.values() ?? [])].some(edge => edge.roles.has(role))
      ;(listed ? unresolved : incomplete).add(child)
    }
  }
  const childrenOf = new Map<string, { father: Set<string>; mother: Set<string> }>()
  const fatherAndMother: { child: string; parent: string }[] = []
  const counted = (child: string, role: Role) => [...(edges.get(child)?.values() ?? [])].filter(edge => edge.roles.has(role)).length
  for (const child of kept) {
    for (const [parent, edge] of edges.get(child) ?? []) {
      const children = childrenOf.get(parent) ?? { father: new Set<string>(), mother: new Set<string>() }
      childrenOf.set(parent, children)
      for (const role of edge.roles) {
        children[role].add(child)
      }
      if (edge.roles.size > 1) {
        fatherAndMother.push({ child, parent })
      }
    }
  }

  const store = pedigreeStore()
  const nodeOf = new Map<string, number>()
  const nodeAt = (id: string): number => {
    const node = nodeOf.get(id)
    if (node === undefined) {
      throw new Error(`${id} is not added before its child`)
    }
    return node
  }
  for (const id of kept) {
    const parents = sorted(edges.get(id)?.keys() ?? []).map(nodeAt).sort((a, b) => a - b)
    const flags = incomplete.has(id) ? { unresolved: true, incomplete: true } : unresolved.has(id) ? { unresolved: true } : {}
    nodeOf.set(id, store.add({ of: 'person', id, ...flags, ...(parents.length ? { parents } : {}) }))
  }
  store.add({ of: 'chronicle', title: `The houses, seed ${lineage.seed}`, heirs: [nodeAt(lineage.root)] })
  const overlays = new GraphOverlays(store, PEDIGREE_OVERLAYS, PEDIGREE_BUILT_INS)
  for (const person of lineage.people) {
    const node = nodeOf.get(person.id)
    if (node === undefined) {
      continue
    }
    overlays.set('label', [node], person.name)
    overlays.set('era', [node], person.era)
    if (person.house !== null) {
      overlays.set('house', [node], person.house)
    }
    if (person.chronicle !== undefined) {
      overlays.set('chronicle', [node], person.chronicle)
    }
  }
  for (const child of kept) {
    for (const [parent, edge] of edges.get(child) ?? []) {
      for (const role of ['father', 'mother'] as const) {
        if (edge.roles.has(role)) {
          overlays.set('role', [nodeAt(child), nodeAt(parent)], role)
        }
      }
    }
  }
  const parts: string[] = []
  for await (const chunk of overlays.chunks()) {
    parts.push(chunk)
  }
  const keptSet = new Set(kept)
  return {
    text: parts.join(''),
    report: {
      seed: lineage.seed,
      root: lineage.root,
      people: kept.length,
      edges: kept.reduce((sum, id) => sum + (edges.get(id)?.size ?? 0), 0),
      generations: Math.max(...depth.values()),
      unknownParent: kept.flatMap(child => [...(unknown.get(child) ?? [])].sort().map(role => ({ child, role }))),
      twoFathers: kept.filter(child => counted(child, 'father') > 1),
      twoMothers: kept.filter(child => counted(child, 'mother') > 1),
      fatherAndMother,
      bothRoles: sorted([...childrenOf].filter(([id, { father, mother }]) => keptSet.has(id) && father.size > 0 && mother.size > 0 && new Set([...father, ...mother]).size > 1).map(([id]) => id)),
      unresolved: kept.filter(id => unresolved.has(id) && !incomplete.has(id)),
      incomplete: kept.filter(id => incomplete.has(id)),
    },
  }
}
