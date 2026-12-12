import { beforeAll, describe, expect, it } from 'vitest'

import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import { PEDIGREE, extract } from './extract.ts'
import { lineage } from './realm.ts'
import { centre, generated, lines, pedigree, RINGS, rootOf, startPedigree } from './server.ts'

import type { Claim, Lineage, Role } from './realm.ts'
import type { Pedigree } from './server.ts'

// P7's parents P5 and P6 are siblings, as are their parents P3 and P4, the
// children of P1 and P2: P1 appears four times above P7.
function siblings(): Lineage {
  const claims: Claim[] = []
  const parents = (child: string, father: string, mother: string) => {
    for (const [role, parent] of [['father', father], ['mother', mother]] satisfies [Role, string][]) {
      claims.push({ child, role, parent })
    }
  }
  for (const founder of ['P1', 'P2']) {
    claims.push({ child: founder, role: 'father', unknown: true }, { child: founder, role: 'mother', unknown: true })
  }
  parents('P3', 'P1', 'P2')
  parents('P4', 'P1', 'P2')
  parents('P5', 'P3', 'P4')
  parents('P6', 'P3', 'P4')
  parents('P7', 'P5', 'P6')
  return {
    seed: 0,
    generations: 4,
    root: 'P7',
    people: Array.from({ length: 7 }, (_, at) => ({ id: `P${at + 1}`, name: `Name${at + 1}`, house: 'Aurelmont', era: 'the Founding' })),
    claims,
  }
}

let found: Pedigree

beforeAll(async () => {
  const { text, report } = await extract(siblings())
  found = await pedigree(text, report)
})

describe('pedigree collapse', () => {
  it('counts each ancestor once per line of descent', async () => {
    const answered = await centre(found, rootOf(found), 3)
    const counts = new Map(answered.counts.map(([ancestor, count]) => [found.people[ancestor]?.[0], count]))
    expect(counts).toEqual(
      new Map([
        ['P5', '1'],
        ['P6', '1'],
        ['P3', '2'],
        ['P4', '2'],
        ['P1', '4'],
        ['P2', '4'],
      ]),
    )
    expect(answered.own.map(([parent, roles]) => [found.people[parent]?.[0], roles]).sort()).toEqual([['P5', ['father']], ['P6', ['mother']]])
    expect(answered.links).toHaveLength(8)
    expect(answered.runs.count.error).toBeUndefined()
    expect(answered.caveat.incomplete).toBeGreaterThan(0)
  })

  it('lists the first lines of descent in path order', async () => {
    const answered = await lines(found, rootOf(found), found.index.get('P1') ?? -1)
    expect(answered.paths.map(path => path.map(at => found.people[at]?.[0]).join('>'))).toEqual(['P7>P5>P3>P1', 'P7>P5>P4>P1', 'P7>P6>P3>P1', 'P7>P6>P4>P1'])
  })

  it('serves the page, the start, a centre and lines', async () => {
    const server = await startPedigree(found)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('fan.js', server.url))).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ people: found.people, centre: rootOf(found) })
      expect((await fetch(new URL('api/centre?person=0&rings=3', server.url))).status).toBe(200)
      expect((await fetch(new URL(`api/centre?person=${found.people.length}&rings=3`, server.url))).status).toBe(400)
      expect((await fetch(new URL('api/centre?person=0&rings=2', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/lines?person=0&ancestor=1', server.url))).status).toBe(200)
    } finally {
      await server.close()
    }
  })
})

describe('the generated houses', () => {
  let houses: Pedigree

  beforeAll(async () => {
    houses = await generated()
  })

  it('keeps the spec and reaches back past the sixteenth generation', async () => {
    const { text } = await extract(lineage())
    expect(await validateGraph(PEDIGREE, JSON.parse(text))).toEqual([])
    expect(houses.report.generations).toBeGreaterThanOrEqual(16)
    expect(houses.report.incomplete.length).toBeGreaterThan(0)
    expect(houses.report.twoFathers.length + houses.report.bothRoles.length).toBeGreaterThan(0)
  })

  it('counts every line the lineage records', async () => {
    const parents = new Map<number, number[]>()
    for (const [child, out] of houses.roles) {
      parents.set(child, [...out.keys()])
    }
    const root = rootOf(houses)
    const lines = new Map([[root, 1n]])
    for (let child = houses.people.length - 1; child >= 0; child--) {
      const through = lines.get(child) ?? 0n
      for (const parent of parents.get(child) ?? []) {
        lines.set(parent, (lines.get(parent) ?? 0n) + through)
      }
    }
    const answered = await centre(houses, root, RINGS.max)
    expect(answered.counts.length).toBeGreaterThan(100)
    for (const [ancestor, count] of answered.counts) {
      expect(count).toBe(String(lines.get(ancestor)))
    }
    expect(BigInt(answered.counts[0]?.[1] ?? 0)).toBeGreaterThan(10n)
  })
})
