import { request } from 'node:http'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { TILE_DOCUMENT_BYTES, TILE_LIMITS } from './demo.ts'
import { DEMOS, Scheduler, TILE_DEFER_MS, TILE_SHARE_MS, startGallery } from './server.ts'

import type { Demo, TileAsk } from './demo.ts'
import type { Gallery } from './server.ts'

type Ticked = { readonly frame: unknown; readonly ms: number; readonly queries: number; readonly refused: readonly string[] }

function isTicked(value: unknown): value is Ticked {
  return typeof value === 'object' && value !== null && 'frame' in value && 'ms' in value && 'queries' in value && 'refused' in value
}

function stub(id: string, overrides: Partial<Demo> = {}, released: number[] = []): Demo {
  let views = 0
  return {
    id,
    title: `Stub ${id}`,
    everyMs: 1000,
    tile: async () => ({ setup: { id }, bytes: 10, tick: async (ask: TileAsk) => ({ limits: ask.limits }) }),
    view: async ran => {
      const view = ++views
      return {
        route: async (_request, response, path) => {
          ran({ stats: { ms: 1, steps: 1, held: 1, built: 0 } })
          response.writeHead(200, { 'content-type': 'text/plain' }).end(`${path} ${view}`)
        },
        release: () => {
          released.push(view)
        },
      }
    },
    ...overrides,
  }
}

describe('the gallery with every demo', () => {
  let gallery: Gallery

  beforeAll(async () => {
    gallery = await startGallery(DEMOS)
  })

  afterAll(() => gallery.close())

  it('lists every demo and imports its tile module', async () => {
    const page = await (await fetch(new URL('demos', gallery.url))).text()
    for (const demo of DEMOS) {
      expect(page).toContain(`/files/${demo.id}/tile.js`)
      expect((await fetch(new URL(`files/${demo.id}/tile.js`, gallery.url))).status).toBe(200)
    }
    expect((await fetch(new URL(`demos/${DEMOS[0]?.id ?? ''}`, gallery.url))).status).toBe(200)
  })

  // Asks again while deferred, as the page does.
  async function answered(path: string): Promise<unknown> {
    for (;;) {
      const response = await fetch(new URL(path, gallery.url))
      expect(response.status).toBe(200)
      const answer: unknown = await response.json()
      if (typeof answer !== 'object' || answer === null || !('deferred' in answer)) {
        return answer
      }
    }
  }

  async function tickedOnce(demo: Demo): Promise<void> {
    const answer = await answered(`gallery/api/setup/${demo.id}`)
    if (typeof answer === 'object' && answer !== null && 'missing' in answer) {
      return
    }
    const ticked = await answered(`gallery/api/tick/${demo.id}`)
    expect(isTicked(ticked)).toBe(true)
    if (isTicked(ticked)) {
      expect(ticked.queries).toBeGreaterThan(0)
      // A 20 ms wall-clock limit may refuse on a loaded runner; steps and memory never may.
      expect(ticked.refused.filter(kind => kind !== 'time')).toEqual([])
    }
  }

  // Every tile asks at once, as on the page; each one's setup and tick may each wait out a deferral.
  it('ticks every tile within the tile limits', { timeout: DEMOS.length * 2 * TILE_DEFER_MS }, async () => {
    await Promise.all(DEMOS.map(tickedOnce))
    const meter: unknown = await (await fetch(new URL('gallery/api/meter', gallery.url))).json()
    expect(meter).toMatchObject({ share: { ms: TILE_SHARE_MS }, open: null })
  })

  it('serves each full view at its mount', async () => {
    for (const demo of DEMOS) {
      const response = await fetch(new URL(`d/${demo.id}/`, gallery.url))
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('<html')
    }
  })
})

describe('the gallery', () => {
  it('refuses other hosts and files outside a demo', async () => {
    const gallery = await startGallery([stub('a')])
    try {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        request(new URL('demos', gallery.url), { headers: { host: 'rebound.test' } }, response => {
          response.resume()
          resolve(response.statusCode)
        })
          .on('error', reject)
          .end()
      })
      expect(status).toBe(403)
      expect((await fetch(new URL('files/a/..%2Fserver.ts', gallery.url))).status).toBe(404)
      expect((await fetch(new URL('files/a/server.ts', gallery.url))).status).toBe(404)
      expect((await fetch(new URL('files/b/tile.js', gallery.url))).status).toBe(404)
    } finally {
      await gallery.close()
    }
  })

  it('hands tiles their limits and refuses a tile document past the cap', async () => {
    const big = stub('big', { tile: async () => ({ setup: {}, bytes: TILE_DOCUMENT_BYTES + 1, tick: async () => ({}) }) })
    const gallery = await startGallery([stub('a'), big])
    try {
      const ticked: unknown = await (await fetch(new URL('gallery/api/tick/a', gallery.url))).json()
      expect(ticked).toMatchObject({ frame: { limits: TILE_LIMITS }, queries: 0 })
      expect((await fetch(new URL('gallery/api/setup/big', gallery.url))).status).toBe(400)
      const missing = stub('c', { tile: async () => ({ missing: 'node examples/c/fetch.ts' }) })
      const other = await startGallery([missing])
      try {
        expect(await (await fetch(new URL('gallery/api/setup/c', other.url))).json()).toEqual({ missing: 'node examples/c/fetch.ts' })
        expect(await (await fetch(new URL('gallery/api/tick/c', other.url))).json()).toEqual({ missing: 'node examples/c/fetch.ts' })
      } finally {
        await other.close()
      }
    } finally {
      await gallery.close()
    }
  })

  it('meters full views and releases one once it closes and is idle', async () => {
    const released: number[] = []
    const gallery = await startGallery([stub('a', {}, released), stub('b')])
    const view = (id: string) => fetch(new URL('gallery/api/view', gallery.url), { method: 'POST', body: id })
    try {
      expect(await (await fetch(new URL('d/a/x', gallery.url))).text()).toBe('/x 1')
      expect(await (await fetch(new URL('gallery/api/meter', gallery.url))).json()).toMatchObject({ view: { queriesPerSecond: 0.2 } })
      await view('a')
      await view('b')
      expect(released).toEqual([1])
      expect(await (await fetch(new URL('d/a/x', gallery.url))).text()).toBe('/x 2')
      expect(released).toEqual([1, 2])
      await view('a')
      expect(await (await fetch(new URL('d/a/x', gallery.url))).text()).toBe('/x 3')
      expect(released).toEqual([1, 2])
      expect((await fetch(new URL('demos/', gallery.url))).status).toBe(200)
      expect((await view('nope')).status).toBe(400)
      expect((await fetch(new URL('d/a', gallery.url), { redirect: 'manual' })).status).toBe(308)
    } finally {
      await gallery.close()
    }
  })

  it('waits for a running request before releasing its view', async () => {
    const released: number[] = []
    let finish = (): void => undefined
    const slow = stub('a', {
      view: async () => ({
        route: (_request, response) =>
          new Promise<void>(resolve => {
            finish = () => {
              response.writeHead(200).end('done')
              resolve()
            }
          }),
        release: () => {
          released.push(1)
        },
      }),
    })
    const gallery = await startGallery([slow])
    try {
      await fetch(new URL('gallery/api/view', gallery.url), { method: 'POST', body: 'a' })
      const running = fetch(new URL('d/a/x', gallery.url))
      await new Promise(resolve => setTimeout(resolve, 50))
      await fetch(new URL('gallery/api/view', gallery.url), { method: 'POST', body: '' })
      expect(released).toEqual([])
      finish()
      expect(await (await running).text()).toBe('done')
      expect(released).toEqual([1])
    } finally {
      await gallery.close()
    }
  })

  it('refuses posts from other pages', async () => {
    const gallery = await startGallery([stub('a')])
    const post = (site: string) => fetch(new URL('gallery/api/view', gallery.url), { method: 'POST', body: 'a', headers: { 'sec-fetch-site': site } })
    try {
      expect((await post('cross-site')).status).toBe(403)
      expect((await post('same-site')).status).toBe(403)
      expect((await post('same-origin')).status).toBe(200)
    } finally {
      await gallery.close()
    }
  })
})

describe('the scheduler', () => {
  it('holds tiles back past their share of wall time', async () => {
    const scheduler = new Scheduler()
    await scheduler.turn(() => new Promise(resolve => setTimeout(resolve, TILE_SHARE_MS + 10)))
    expect(scheduler.spentMs()).toBeGreaterThanOrEqual(TILE_SHARE_MS)
    const asked = performance.now()
    expect(await scheduler.turn(async () => 'ran')).toBe('ran')
    expect(performance.now() - asked).toBeGreaterThan(500)
  })

  it('answers a turn queued behind a long one as deferred', async () => {
    const scheduler = new Scheduler()
    let finish = (): void => undefined
    const long = scheduler.turn(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
    )
    expect(await scheduler.turn(async () => 'ran')).toBeUndefined()
    finish()
    await long
  })

  it('does not hold tiles back for an uncharged turn', async () => {
    const scheduler = new Scheduler()
    await scheduler.turn(() => new Promise(resolve => setTimeout(resolve, TILE_SHARE_MS + 10)), false)
    expect(scheduler.spentMs()).toBe(0)
    expect(await scheduler.turn(async () => 'ran')).toBe('ran')
  })

  it('runs nothing beside a full view', async () => {
    const scheduler = new Scheduler()
    scheduler.viewsBusy = 1
    expect(await scheduler.turn(async () => 'ran')).toBeUndefined()
  })
})
