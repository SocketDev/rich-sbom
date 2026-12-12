import { readFile } from 'node:fs/promises'

import { GraphBuilder, graphBuilderSpec, graphKindNamed } from '@socketsecurity/micrograph/graph-builder'
import { compileGraphSpec } from '@socketsecurity/micrograph/graph-spec'

import type { GraphBuilderInput } from '@socketsecurity/micrograph/graph-builder'
import type { GraphSpec } from '@socketsecurity/micrograph/graph-spec'

export const SCOPES = ['enter', 'safe', 'admin'] as const

export type Scope = (typeof SCOPES)[number]

export function bitOf(scope: Scope): number {
  return 1 << SCOPES.indexOf(scope)
}

export type PlaceDef = { readonly name: string; readonly within?: readonly PlaceDef[] }

/** A place a grant opens, all within it but `except`; or a holder whose grants it enters. */
export type Opens = { readonly place: string; readonly except?: readonly string[] } | { readonly holder: string }

export type HolderDef = { readonly name: string; readonly grants: Partial<Record<Scope, readonly Opens[]>> }

export type PersonDef = HolderDef & { readonly team: string }

export type SiteDef = {
  readonly name: string
  readonly places: readonly PlaceDef[]
  readonly teams: readonly HolderDef[]
  readonly people: readonly PersonDef[]
}

export function place(name: string, ...except: string[]): Opens {
  return except.length ? { place: name, except } : { place: name }
}

export function via(holder: string): Opens {
  return { holder }
}

/** Each place's name and the index of the zone it lies in, zones before what lies within them. */
type PlaceTree = { readonly names: readonly string[]; readonly parents: readonly number[] }

function placeTree(places: readonly PlaceDef[]): PlaceTree {
  const names: string[] = []
  const parents: number[] = []
  const visit = (def: PlaceDef, parent: number): void => {
    const at = names.push(def.name) - 1
    parents.push(parent)
    for (const child of def.within ?? []) {
      visit(child, at)
    }
  }
  for (const def of places) {
    visit(def, -1)
  }
  return { names, parents }
}

export const SPEC: GraphSpec = compileGraphSpec(JSON.parse(await readFile(new URL('spec.json', import.meta.url), 'utf8')))

/** Names for the engine's answers: a place by its index in the place block, an access or grant by its position. */
export type Site = {
  readonly text: string
  readonly places: readonly string[]
  /** By place, the zone it lies in, or -1. */
  readonly parents: readonly number[]
  /** The places in the order the site lists them. */
  readonly order: readonly number[]
  readonly placeOfAccess: ReadonlyMap<number, number>
  readonly holderOfAccess: ReadonlyMap<number, string>
  readonly scopeOfGrant: ReadonlyMap<number, Scope>
  /** By grant, the people who hold it as their own. */
  readonly peopleOfGrant: ReadonlyMap<number, readonly string[]>
  readonly people: readonly (readonly [name: string, team: string])[]
  /** Each person's position, to their index in `people`. */
  readonly personAt: ReadonlyMap<number, number>
}

const PLACE_KIND = graphKindNamed(SPEC, 'place').index

export async function siteOf(def: SiteDef): Promise<Site> {
  const store = new GraphBuilder(graphBuilderSpec(SPEC), (input: GraphBuilderInput) => input)
  const tree = placeTree(def.places)
  const placeAt = new Map(tree.names.map((name, at) => [name, at]))
  if (placeAt.size !== tree.names.length) {
    throw new Error('Two places of the site share a name')
  }
  const children: number[][] = tree.names.map(() => [])
  for (const [at, parent] of tree.parents.entries()) {
    children[parent]?.push(at)
  }
  const placeNodes = tree.names.map(name => store.add({ of: 'place', name }))
  const accessPlaces = new Map<number, number>()
  const accessHolders = new Map<number, string>()
  const grantScopes = new Map<number, Scope>()
  const placeAccess = (at: number, within: readonly number[]): number => {
    const node = store.add({ of: 'access', place: nodeOf(placeNodes, at), ...(within.length ? { within } : {}) })
    accessPlaces.set(node, at)
    return node
  }
  // Only accesses a grant reaches may be written (K15), so a place's full access is made when first named.
  const full = new Map<number, number>()
  const fullOf = (at: number): number => {
    const known = full.get(at)
    if (known !== undefined) {
      return known
    }
    const node = placeAccess(at, (children[at] ?? []).map(fullOf))
    full.set(at, node)
    return node
  }
  const indexOf = (name: string): number => {
    const at = placeAt.get(name)
    if (at === undefined) {
      throw new Error(`The site has no place ${name}`)
    }
    return at
  }

  const holders = new Map<string, number>()
  const grantsOf = new Map<string, readonly number[]>()
  const defs = new Map<string, HolderDef>()
  for (const holder of [...def.teams, ...def.people]) {
    if (defs.has(holder.name)) {
      throw new Error(`Two holders are named ${holder.name}`)
    }
    defs.set(holder.name, holder)
  }
  const adding = new Set<string>()
  const holderNode = (name: string): number => {
    const known = holders.get(name)
    if (known !== undefined) {
      return known
    }
    const holder = defs.get(name)
    if (holder === undefined) {
      throw new Error(`No holder ${name}`)
    }
    if (adding.has(name)) {
      throw new Error(`${name} enters itself through its own grants`)
    }
    adding.add(name)
    const grants = SCOPES.flatMap(scope => {
      const opens = holder.grants[scope]
      return opens === undefined ? [] : [grantNode(scope, opens)]
    })
    const node = store.add({ of: 'holder', name, ...(grants.length ? { grants } : {}) })
    holders.set(name, node)
    grantsOf.set(name, grants)
    return node
  }
  const grantNode = (scope: Scope, opens: readonly Opens[]): number => {
    const roots: number[] = []
    const replacements: number[] = []
    const tops = opens.map(each => ('place' in each ? indexOf(each.place) : -1))
    for (const [entry, each] of opens.entries()) {
      if ('holder' in each) {
        const node = store.add({ of: 'access', holder: holderNode(each.holder) })
        accessHolders.set(node, each.holder)
        roots.push(node)
        continue
      }
      const top = indexOf(each.place)
      const excluded = new Set((each.except ?? []).map(indexOf))
      const narrowed = new Set([...excluded].map(at => tree.parents[at] ?? -1))
      const restricted = new Map<number, number>()
      for (const zone of narrowed) {
        if (!liesWithin(tree.parents, zone, top)) {
          throw new Error(`${each.place} does not hold what its grant leaves out`)
        }
        const within = (children[zone] ?? []).filter(child => !excluded.has(child)).map(fullOf)
        restricted.set(zone, placeAccess(zone, within))
      }
      roots.push(restricted.get(top) ?? fullOf(top))
      for (const [zone, to] of restricted) {
        if (zone !== top) {
          // A grant's replacements apply to its whole reading, so they would narrow its other places too.
          if (tops.some((other, at) => at !== entry && other >= 0 && other !== zone && liesWithin(tree.parents, zone, other))) {
            throw new Error(`${scope} of ${each.place} narrows a zone another place of the grant holds`)
          }
          replacements.push(store.add({ of: 'replacement', from: fullOf(zone), to }))
        }
      }
    }
    const node = store.add({ of: 'grant', scope, opens: roots, ...(replacements.length ? { replacements } : {}) })
    grantScopes.set(node, scope)
    return node
  }

  const teams = def.teams.map(team => holderNode(team.name))
  const people = def.people.map(person => holderNode(person.name))
  store.add({ of: 'site', name: def.name, places: placeNodes, ...(teams.length ? { teams } : {}), ...(people.length ? { people } : {}) })
  let text = ''
  for await (const chunk of store.chunks()) {
    text += chunk
  }
  const numbering = await store.numbering()
  const placeIndex = tree.names.map((_, at) => numbering.position(nodeOf(placeNodes, at)) - numbering.start(PLACE_KIND))
  const indexOfPlace = (at: number): number => (at < 0 ? -1 : nodeOf(placeIndex, at))
  const places: string[] = []
  const parents: number[] = []
  for (const [at, name] of tree.names.entries()) {
    places[indexOfPlace(at)] = name
    parents[indexOfPlace(at)] = indexOfPlace(tree.parents[at] ?? -1)
  }
  const peopleOfGrant = new Map<number, string[]>()
  for (const { name } of def.people) {
    for (const grant of grantsOf.get(name) ?? []) {
      const at = numbering.position(grant)
      const holding = peopleOfGrant.get(at)
      if (holding === undefined) {
        peopleOfGrant.set(at, [name])
      } else {
        holding.push(name)
      }
    }
  }
  const positioned = <T>(byNode: ReadonlyMap<number, T>): Map<number, T> =>
    new Map([...byNode].map(([node, value]) => [numbering.position(node), value]))
  return {
    text,
    places,
    parents,
    order: placeIndex,
    placeOfAccess: new Map([...accessPlaces].map(([node, at]) => [numbering.position(node), indexOfPlace(at)])),
    holderOfAccess: positioned(accessHolders),
    scopeOfGrant: positioned(grantScopes),
    peopleOfGrant,
    people: def.people.map(({ name, team }) => [name, team]),
    personAt: new Map(people.map((node, at) => [numbering.position(node), at])),
  }
}

function nodeOf(nodes: readonly number[], at: number): number {
  const node = nodes[at]
  if (node === undefined) {
    throw new Error(`No node for place ${at}`)
  }
  return node
}

function liesWithin(parents: readonly number[], at: number, zone: number): boolean {
  for (let up = at; up >= 0; up = parents[up] ?? -1) {
    if (up === zone) {
      return true
    }
  }
  return false
}
