import { describe, expect, it } from 'vitest'

import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import { PEDIGREE, extract } from './extract.ts'

import type { Claim, Lineage, Role } from './realm.ts'

function parent(child: string, role: Role, of: string): Claim {
  return { child, role, parent: of }
}

function unknown(child: string, role: Role): Claim {
  return { child, role, unknown: true }
}

// P5 has a rival father, P3; P4 fathers P6 but is written as P7's mother;
// P7's mother is also recorded as unknown.
function disputed(): Lineage {
  return {
    seed: 0,
    generations: 4,
    root: 'P8',
    people: Array.from({ length: 9 }, (_, at) => ({ id: `P${at + 1}`, name: `Name${at + 1}`, house: at % 2 ? 'Vane' : null, era: 'the Founding' })),
    claims: [
      ...['P1', 'P2', 'P3'].flatMap(child => [unknown(child, 'father'), unknown(child, 'mother')]),
      parent('P4', 'father', 'P1'),
      parent('P4', 'mother', 'P2'),
      parent('P5', 'father', 'P1'),
      parent('P5', 'father', 'P3'),
      parent('P5', 'mother', 'P2'),
      parent('P6', 'father', 'P4'),
      parent('P6', 'mother', 'P5'),
      parent('P7', 'father', 'P3'),
      parent('P7', 'mother', 'P4'),
      unknown('P7', 'mother'),
      parent('P8', 'father', 'P6'),
      parent('P8', 'mother', 'P7'),
      parent('P9', 'father', 'P8'),
    ],
  }
}

describe('the pedigree document', () => {
  it('keeps every claim as stated, and reports what disagrees or is unrecorded', async () => {
    const { text, report } = await extract(disputed())
    expect(await validateGraph(PEDIGREE, JSON.parse(text))).toEqual([])
    expect(report).toMatchObject({
      root: 'P8',
      people: 8,
      edges: 11,
      generations: 3,
      twoFathers: ['P5'],
      twoMothers: [],
      fatherAndMother: [],
      bothRoles: ['P4'],
      unresolved: ['P7'],
      incomplete: ['P1', 'P2', 'P3'],
    })
  })

  it('writes the same document from the same lineage', async () => {
    const [first, second] = await Promise.all([extract(disputed()), extract(disputed())])
    expect(second.text).toBe(first.text)
  })
})
