import { describe, expect, it } from 'vitest'

import { PRESETS, startGauges } from './server.ts'

describe('the gauges page', () => {
  it('serves the page, its presets and runs under the limits asked', async () => {
    const server = await startGauges()
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('gauges.js', server.url))).status).toBe(200)
      expect(await (await fetch(new URL('api/start', server.url))).json()).toMatchObject({ rows: [60, 120, 240], presets: PRESETS.map(({ name }) => ({ name, limits: expect.any(Object) })) })
      const run = (query: string) => fetch(new URL(`api/run?${query}`, server.url))
      expect(await (await run('query=count&rows=60&budget=10000000&time=1000&memory=33554432')).json()).toMatchObject({ stats: { steps: expect.any(Number) } })
      expect(await (await run('query=count&rows=60&budget=1000&time=1000&memory=33554432')).json()).toMatchObject({ error: { kind: 'steps' } })
      expect((await run('query=nope&rows=60&budget=1000&time=1000&memory=33554432')).status).toBe(400)
      expect((await run('query=count&rows=61&budget=1000&time=1000&memory=33554432')).status).toBe(400)
      expect((await run('query=count&rows=60&budget=0&time=1000&memory=33554432')).status).toBe(400)
    } finally {
      await server.close()
    }
  })
})
