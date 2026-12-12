import { describe, expect, it } from 'vitest'

import { ERAS, HOUSES, eraOf, lineage } from './realm.ts'

import type { Lineage } from './realm.ts'

function parentsOf(found: Lineage): Map<string, string[]> {
  const parents = new Map<string, string[]>()
  for (const claim of found.claims) {
    if ('parent' in claim) {
      parents.set(claim.child, [...(parents.get(claim.child) ?? []), claim.parent])
    }
  }
  return parents
}

describe('the houses', () => {
  const found = lineage()

  it('gives the same lineage for the same seed, and another for another', () => {
    expect(lineage()).toEqual(found)
    expect(lineage(found.seed + 1).claims).not.toEqual(found.claims)
  })

  it('crowns an heir with every generation above them, and collapses their pedigree', () => {
    const parents = parentsOf(found)
    const depth = new Map([[found.root, 0]])
    for (const [at, d] of depth) {
      for (const parent of parents.get(at) ?? []) {
        if (!depth.has(parent)) {
          depth.set(parent, d + 1)
        }
      }
    }
    expect(Math.max(...depth.values())).toBe(found.generations - 1)
    const lines = new Map([[found.root, 1n]])
    for (const id of [...depth.keys()].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))) {
      for (const parent of parents.get(id) ?? []) {
        lines.set(parent, (lines.get(parent) ?? 0n) + (lines.get(id) ?? 0n))
      }
    }
    expect([...lines.values()].some(count => count > 1000n)).toBe(true)
  })

  it('records unknown parents and disagreeing claims', () => {
    expect(found.claims.some(claim => 'unknown' in claim)).toBe(true)
    const roles = new Map<string, Set<string>>()
    for (const claim of found.claims) {
      if ('parent' in claim) {
        roles.set(claim.parent, (roles.get(claim.parent) ?? new Set()).add(claim.role))
      }
    }
    expect([...roles.values()].some(both => both.size === 2)).toBe(true)
  })

  it('ends its extinct houses and chronicles notable unions', () => {
    const byId = new Map(found.people.map(person => [person.id, person]))
    const fathers = new Set(found.claims.flatMap(claim => ('parent' in claim && claim.role === 'father' ? [claim.parent] : [])))
    for (const house of HOUSES.filter(entry => entry.endsIn !== undefined)) {
      const late = found.people.filter(person => person.house === house.name && ERAS.findIndex(era => era.name === person.era) >= (house.endsIn ?? 0) && fathers.has(person.id))
      expect(late).toEqual([])
    }
    expect(found.people.filter(person => person.chronicle !== undefined).length).toBeGreaterThan(10)
    expect(byId.get(found.root)?.house).toBe('Aurelmont')
    expect(eraOf(found.generations - 1)).toBe(ERAS.length - 1)
  })
})
