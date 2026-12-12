import { request } from 'node:http'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { validateMicroSBOM } from '@socketsecurity/micrograph/validate'

import { DEVELOPMENT, REGISTRY, indexDocument, startExplorer, syntheticDocument } from './server.js'

type Timing = { readonly ok: boolean }

type Overview = {
  readonly development: boolean
  readonly packages: readonly { readonly id: string; readonly devOnly: boolean }[]
  readonly startup: readonly Timing[]
}

type Hover = {
  readonly dependents: readonly number[]
  readonly bringsIn: readonly number[]
  readonly dropped: readonly number[]
  readonly timings: readonly Timing[]
}

type Line = { readonly query?: string; readonly timings?: readonly Timing[] }

type Search = { readonly packages: readonly number[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isTimings(value: unknown): value is Timing[] {
  return Array.isArray(value) && value.every(timing => isRecord(timing) && typeof timing['ok'] === 'boolean')
}

function isNumbers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(item => typeof item === 'number')
}

function isOverview(value: unknown): value is Overview {
  return (
    isRecord(value) &&
    typeof value['development'] === 'boolean' &&
    Array.isArray(value['packages']) &&
    value['packages'].every(pkg => isRecord(pkg) && typeof pkg['id'] === 'string' && typeof pkg['devOnly'] === 'boolean') &&
    isTimings(value['startup'])
  )
}

function isHover(value: unknown): value is Hover {
  return (
    isRecord(value) &&
    isNumbers(value['dependents']) &&
    isNumbers(value['bringsIn']) &&
    isNumbers(value['dropped']) &&
    isTimings(value['timings'])
  )
}

function isLine(value: unknown): value is Line {
  return (
    isRecord(value) &&
    (value['query'] === undefined || typeof value['query'] === 'string') &&
    (value['timings'] === undefined || isTimings(value['timings']))
  )
}

function isSearch(value: unknown): value is Search {
  return isRecord(value) && isNumbers(value['packages'])
}

describe('interactive example', () => {
  let text = ''
  let explorer: { url: string; close(): Promise<void> }

  beforeAll(async () => {
    text = await syntheticDocument(7, 1)
    explorer = await startExplorer({ document: new TextEncoder().encode(text), source: 'test' })
  })

  afterAll(() => explorer.close())

  const fetched = async (path: string): Promise<Response> => {
    const res = await fetch(new URL(path, explorer.url))
    if (!res.ok) {
      throw new Error(`${path}: ${res.status} ${await res.text()}`)
    }
    return res
  }
  const get = async (path: string): Promise<unknown> => (await fetched(path)).json()

  it('writes a well-formed monorepo of thousands of packages that declares its development overlay', async () => {
    expect(await validateMicroSBOM(text, REGISTRY)).toEqual([])
    const index = await indexDocument(new TextEncoder().encode(text), JSON.parse(text))
    expect(index.packages.length).toBeGreaterThan(1000)
    expect(index.nodes.filter(node => node.kind === 'member').length).toBeGreaterThan(10)
    expect(index.declares.has(DEVELOPMENT)).toBe(true)
  })

  it('answers every query the page asks', async () => {
    const overview = await get('/api/overview')
    if (!isOverview(overview)) {
      throw new Error('No overview')
    }
    expect(overview.development).toBe(true)
    expect(overview.startup.every(timing => timing.ok)).toBe(true)
    expect(overview.packages.some(pkg => pkg.devOnly)).toBe(true)

    const production = overview.packages.findIndex(pkg => !pkg.devOnly)
    const id = overview.packages[production]?.id
    if (id === undefined) {
      throw new Error('No production package')
    }
    const hover = await get(`/api/hover?p=${production}`)
    if (!isHover(hover)) {
      throw new Error('No hover answer')
    }
    expect(hover.timings.every(timing => timing.ok)).toBe(true)

    const lines = (await (await fetched(`/api/focus?p=${production}`)).text())
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
    if (!lines.every(isLine)) {
      throw new Error('A focus line of another shape')
    }
    expect(lines.flatMap(line => (line.query ? [line.query] : []))).toEqual([
      'bringsIn',
      'dropped',
      'directDependents',
      'introducedBy',
      'members',
      'prodGroups',
      'devGroups',
      'explain',
      'why',
    ])
    expect(lines.every(line => line.timings?.every(timing => timing.ok) ?? true)).toBe(true)

    const found = await get(`/api/search?q=${encodeURIComponent(id)}`)
    if (!isSearch(found)) {
      throw new Error('No search answer')
    }
    expect(found.packages).toContain(production)
  })

  it('drops out only packages that the excluded one brings in', async () => {
    let dropping = false
    for (let pkg = 0; pkg < 200 && !dropping; pkg++) {
      const hover = await get(`/api/hover?p=${pkg}`)
      if (!isHover(hover)) {
        throw new Error('No hover answer')
      }
      expect(hover.timings.every(timing => timing.ok)).toBe(true)
      const bringsIn = new Set(hover.bringsIn)
      expect(hover.dropped.filter(node => !bringsIn.has(node))).toEqual([])
      dropping = hover.dropped.length > 0
    }
    expect(dropping).toBe(true)
  })

  it('refuses unknown packages and other host names', async () => {
    for (const path of ['/api/hover', '/api/hover?p=99999999', '/api/focus?p=-1']) {
      expect((await fetch(new URL(path, explorer.url))).status).toBe(404)
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(new URL('/api/overview', explorer.url), { headers: { host: 'rebound.test' } }, res => {
        res.resume()
        resolve(res.statusCode)
      })
        .on('error', reject)
        .end()
    })
    expect(status).toBe(403)
  })
})
