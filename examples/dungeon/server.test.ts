import { describe, expect, it } from 'vitest'

import { HEROES, dungeon, explore, opened, startDungeon } from './server.ts'

import type { Opened, Runner } from './server.ts'

const runOn = (found: Opened): Runner => (plan, params) => found.engine.run(plan, { params })

describe('the dungeon', () => {
  it('generates the same valid dungeon from one seed', async () => {
    const size = { levels: 8, width: 7 }
    expect(dungeon(1, size).text).toBe(dungeon(1, size).text)
    expect(dungeon(2, size).text).not.toBe(dungeon(1, size).text)
    await expect(opened(dungeon(1, size))).resolves.toMatchObject({ bytes: expect.any(Number) })
  })

  it('gives heroes with more keys at least the routes and rooms of those with fewer', async () => {
    const found = await opened(dungeon(1, { levels: 8, width: 7 }))
    const explored = await Promise.all(HEROES.map(hero => explore(found, hero.name, undefined, runOn(found))))
    for (let at = 1; at < explored.length; at++) {
      const fewer = explored[at - 1]
      const more = explored[at]
      if (fewer === undefined || more === undefined) {
        throw new Error('A hero went unexplored')
      }
      expect(BigInt(more.routes)).toBeGreaterThanOrEqual(BigInt(fewer.routes))
      expect(more.reached.length).toBeGreaterThanOrEqual(fewer.reached.length)
      expect(more.refused).toEqual([])
    }
    for (const { route } of explored) {
      if (route.length) {
        expect(route[0]).toBe(found.dungeon.entrance)
        expect(route.at(-1)).toBe(found.dungeon.treasure)
      }
    }
  })

  it('loses exactly the rooms a caved-in room alone leads to', async () => {
    const found = await opened(dungeon(1, { levels: 8, width: 7 }))
    const { entrance } = found.dungeon
    const all = await explore(found, 'Wren', undefined, runOn(found))
    const caved = await explore(found, 'Wren', entrance, runOn(found))
    expect(caved.dropped).toEqual(all.reached.filter(room => room !== entrance))
  })

  it('never counts a room the hero only stands at the door of as lost', async () => {
    const found = await opened(dungeon(1, { levels: 8, width: 7 }))
    const { reached } = await explore(found, 'Wren', undefined, runOn(found))
    for (const room of found.dungeon.rooms.keys()) {
      const { dropped } = await explore(found, 'Wren', room, runOn(found))
      expect(dropped.filter(lost => !reached.includes(lost))).toEqual([])
    }
  })

  it('serves the page, the map and explorations', async () => {
    const server = await startDungeon()
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('map.js', server.url))).status).toBe(200)
      expect(await (await fetch(new URL('api/start', server.url))).json()).toMatchObject({ heroes: HEROES })
      expect(await (await fetch(new URL('api/explore?hero=Quill&place=3', server.url))).json()).toMatchObject({ hero: 'Quill', place: 3 })
      expect((await fetch(new URL('api/explore?hero=Nobody', server.url))).status).toBe(400)
      expect((await fetch(new URL('api/explore?hero=Wren&place=99999', server.url))).status).toBe(400)
    } finally {
      await server.close()
    }
  })
})
