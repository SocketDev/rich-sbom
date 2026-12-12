import { beforeAll, describe, expect, it } from 'vitest'

import { CYCLONEDX_FULL } from '../../test/helpers/test-cyclonedx.ts'
import { lit, packageAt, spannedJson, startXray, xray } from './server.ts'

import type { Xray } from './server.ts'

let found: Xray

beforeAll(async () => {
  found = await xray(CYCLONEDX_FULL)
})

function slice(text: string, start: number, end: number): string {
  return Buffer.from(text).subarray(start, end).toString()
}

describe('byte x-ray', () => {
  it('spans each value at its UTF-8 bytes', () => {
    const value = { a: ['é', { 'b"': 1.5 }], c: null }
    const text0 = JSON.stringify(value)
    const spans: [string, string][] = []
    const text = spannedJson(value, (path, start, end) => spans.push([path.join('.'), slice(text0, start, end)]))
    expect(text).toBe(text0)
    expect(spans).toContainEqual(['a.0', '"é"'])
    expect(spans).toContainEqual(['a.1', '{"b\\"":1.5}'])
    expect(spans).toContainEqual(['', text0])
  })

  it('writes the BOM back from the micrograph', () => {
    expect(JSON.parse(found.bomText)).toMatchObject({ bomFormat: 'CycloneDX' })
    expect(found.bom.bytes).toBe(Buffer.byteLength(found.bomText))
    expect(found.micro.packageIds.length).toBeGreaterThan(1)
  })

  it('lights the records and BOM entries that say why each package is here', async () => {
    let longest = 0
    for (const [pkg, id] of found.micro.packageIds.entries()) {
      const answer = await lit(found, pkg)
      expect(answer.ok).toBe(true)
      expect(answer.id).toBe(id)
      if (answer.paths === 0) {
        continue
      }
      longest = Math.max(longest, answer.along.length)
      expect(answer.along.at(-1)).toBe(id)
      for (const [start, end] of answer.micro) {
        expect(slice(found.microText, start, end)).toMatch(/^\{.*\}$/)
      }
      const record = answer.micro.find(([start, end]) => slice(found.microText, start, end) === JSON.stringify({ i: id }))
      const ref = answer.bom.find(([start, end]) => slice(found.bomText, start, end) === `"bom-ref":${JSON.stringify(id)}`)
      expect(record).toBeDefined()
      expect(ref).toBeDefined()
      expect(answer.microBytes).toBeGreaterThan(0)
      expect(packageAt(found, 'micro', record?.[0] ?? -1, record?.[1] ?? -1)).toBe(pkg)
      expect(packageAt(found, 'bom', ref?.[0] ?? -1, ref?.[1] ?? -1)).toBe(pkg)
    }
    expect(longest).toBeGreaterThan(1)
  })

  it('serves the page, the start and a why', async () => {
    const server = await startXray(found)
    try {
      expect((await fetch(server.url)).status).toBe(200)
      expect((await fetch(new URL('app.js', server.url))).status).toBe(200)
      const start: unknown = await (await fetch(new URL('api/start', server.url))).json()
      expect(start).toMatchObject({ packages: found.micro.packageIds })
      expect((await fetch(new URL('api/why?package=0', server.url))).status).toBe(200)
      expect((await fetch(new URL('api/why?package=x', server.url))).status).toBe(400)
      const hovered: unknown = await (await fetch(new URL(`api/why?side=bom&from=0&to=${found.bom.bytes}`, server.url))).json()
      expect(hovered).toMatchObject({ ok: true })
      expect((await fetch(new URL('api/why?side=micro&from=0', server.url))).status).toBe(400)
      expect((await fetch(new URL(`api/why?package=${found.micro.packageIds.length}`, server.url))).status).toBe(400)
      const sizes: unknown = await (await fetch(new URL('api/brotli', server.url))).json()
      expect(sizes).toMatchObject({ micro: expect.any(Number), bom: expect.any(Number) })
    } finally {
      await server.close()
    }
  })
})
