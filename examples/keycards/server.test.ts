import { beforeAll, describe, expect, it } from 'vitest'

import { VIEW_LIMITS, building, keycards, person, relation, room, sites, startKeycards } from './server.ts'
import { place, siteOf } from './site.ts'
import { NORTHGATE, campus } from './sites.ts'

import type { GraphCrossingEntry } from '@socketsecurity/micrograph/graph-query'
import type { Keycards, RoomAnswer, RunPlan } from './server.ts'

let site: Keycards

beforeAll(async () => {
  site = await building()
})

// The view's step budget; its wall-clock limit is not deterministic on a loaded runner.
function runOn(found: Keycards): RunPlan {
  return (plan, params) => found.engine.run(plan, { ...VIEW_LIMITS, timeLimitMs: 60_000, params })
}

function masksOf(answer: RoomAnswer): Map<string, number> {
  const masks = new Map<string, number>()
  for (const grant of answer.grants) {
    expect(grant.more).toBe(0)
    for (const name of grant.people) {
      masks.set(name, (masks.get(name) ?? 0) | grant.mask)
    }
  }
  expect(masks.size).toBe(answer.people)
  return masks
}

async function scopesOf(who: string, cross: GraphCrossingEntry): Promise<Map<string, number>> {
  const answer = await person(site, who, cross, runOn(site))
  expect(answer.run.error).toBeUndefined()
  return new Map(answer.masks.map(([at, mask]) => [site.site.places[at] ?? '', mask]))
}

describe('keycards', () => {
  it('writes the same small, valid building every time', async () => {
    const { text } = await siteOf(NORTHGATE)
    expect((await siteOf(NORTHGATE)).text).toBe(text)
    expect(site.bytes).toBe(new TextEncoder().encode(text).length)
    expect(site.bytes).toBeLessThan(4096)
    const doc: { r?: unknown[] } = JSON.parse(text)
    expect(doc.r?.length).toBeGreaterThan(0)
  })

  it('narrows a route to the scope it was granted in', async () => {
    const quinn = await scopesOf('Quinn', 'matching')
    expect(quinn.get('CEO office')).toBe(1)
    expect([...quinn.values()].every(mask => mask === 1)).toBe(true)
    expect((await scopesOf('Quinn', 'all')).get('CEO office')).toBe(3)
    const tess = await scopesOf('Tess', 'matching')
    expect(tess.get('Plant room')).toBe(1)
    expect((await scopesOf('Tess', 'all')).get('Plant room')).toBe(5)
  })

  it('reads one zone differently through a grant that replaces it', async () => {
    const rosa = await scopesOf('Rosa', 'matching')
    const tess = await scopesOf('Tess', 'matching')
    expect(rosa.has('Floor 2')).toBe(true)
    expect(rosa.has('Network closet')).toBe(false)
    expect(rosa.has('Boardroom')).toBe(false)
    expect(tess.has('Network closet')).toBe(true)
    expect(tess.has('Vault')).toBe(false)
  })

  it('refuses a narrowing that would narrow another place of its grant', async () => {
    const places = [{ name: 'Hall', within: [{ name: 'Wing', within: [{ name: 'Lab' }, { name: 'Store' }] }] }]
    const grant = (enter: ReturnType<typeof place>[]) => siteOf({ name: 'Test', places, teams: [], people: [{ name: 'Ann', team: '', grants: { enter } }] })
    await expect(grant([place('Hall', 'Store'), place('Hall')])).rejects.toThrow(/narrows a zone/)
    await expect(grant([place('Hall', 'Store'), place('Hall', 'Lab')])).rejects.toThrow(/narrows a zone/)
    await expect(grant([place('Hall', 'Store'), place('Wing')])).resolves.toBeDefined()
    expect((await grant([place('Wing', 'Store')])).places).toContain('Hall')
  })

  it('lists who may do what in a room, and how', async () => {
    const vault = await room(site, 'Vault', 'matching', runOn(site))
    expect(vault.runs.every(run => run.error === undefined)).toBe(true)
    expect(Object.fromEntries(masksOf(vault))).toEqual({ Gus: 2, Hana: 2, Marco: 7, Nia: 3, Pavel: 2 })
    for (const grant of vault.grants) {
      expect(grant.routes.length).toBeGreaterThan(0)
      expect(grant.routes.every(route => route.scope === grant.scope && route.names.at(-1) === 'Vault')).toBe(true)
    }
    const carried = await room(site, 'Vault', 'all', runOn(site))
    expect(masksOf(carried).get('Ivan')).toBe(2)
  })

  it('sizes the relation, which outgrows the document', async () => {
    const narrowed = await relation(site, 'matching', runOn(site))
    const carried = await relation(site, 'all', runOn(site))
    expect(narrowed.run.error ?? carried.run.error).toBeUndefined()
    expect(narrowed.pairs).toBeGreaterThan(site.site.people.length)
    expect(narrowed.triples).toBeGreaterThanOrEqual(narrowed.pairs)
    expect(carried.triples).toBeGreaterThan(narrowed.triples)
    expect(narrowed.jsonBytes).toBeGreaterThan(site.bytes)
  })

  it('answers for a campus too', async () => {
    const small = await keycards(campus(3, { buildings: 6, people: 400 }))
    const sized = await relation(small, 'matching', runOn(small))
    expect(sized.run.error).toBeUndefined()
    expect(sized.pairs).toBeGreaterThan(400)
  })

  it('serves the page and its API', async () => {
    const server = await startKeycards(sites(() => Promise.resolve(site)))
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('plan.js', server.url))).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ name: 'Northgate', places: site.site.places })
      expect((await fetch(new URL('api/person?who=Ada', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/room?name=Lobby&cross=all', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/relation', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/person?who=Ada&cross=some', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/start?site=moon', server.url))).status).toBe(400)
    } finally {
      await server.close()
    }
  })
})
