import { describe, expect, it } from 'vitest'

import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import { GraphBuilder } from '../../src/graph/graph-builder.js'
import { rebindGraphOverlays } from '../../src/graph/graph-rebind.js'
import { compileGraphSpec } from '../../src/graph/graph-spec.js'
import { GraphRecordError } from '../../src/graph/graph-errors.js'
import { GraphOverlays } from '../../src/overlay/overlay.js'
import { GraphTreeMeter } from '../../src/overlay/subject-index.js'
import { defineGraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import { ATLAS_OVERLAY_DECLARATIONS } from '../helpers/test-atlas-overlays.generated.js'
import { ATLAS_KIND_NAMES, atlasNodeInputOf } from '../helpers/test-atlas.generated.js'
import { ATLAS_BUILT_INS } from '../helpers/test-atlas-docs.js'

import type { GraphBuilderSpec } from '../../src/graph/graph-builder.js'
import type { AtlasOverlayValues } from '../helpers/test-atlas-overlays.generated.js'
import type { AtlasKind, AtlasNodeInput } from '../helpers/test-atlas.generated.js'

const ATLAS = compileGraphSpec(atlasJson)
const ATLAS_OVERLAYS = defineGraphOverlayRegistry(ATLAS_OVERLAY_DECLARATIONS)

function builderOf(spec = ATLAS) {
  const bound: GraphBuilderSpec<AtlasKind, AtlasNodeInput<string>> = {
    spec,
    kinds: ATLAS_KIND_NAMES,
    inputOf: atlasNodeInputOf,
    refuse: (rule, message) => new GraphRecordError(rule, message),
  }
  return new GraphBuilder(bound, (node: AtlasNodeInput<string>) => node)
}

type Built = {
  overlays: GraphOverlays<ReturnType<typeof builderOf>, AtlasOverlayValues>
  map: number
  north: number
  south: number
  main: number
  detoured: number
  stops: ReadonlyMap<string, number>
}

// Route main runs A to B and C; route detoured runs A too, reading C as D.
// With `cutB`, A no longer runs to B.
function build(cutB: boolean, spec = ATLAS): Built {
  const store = builderOf(spec)
  const place = (code: string) => store.add({ of: 'place', code })
  const stops = new Map<string, number>()
  const at = (code: string) => stopIn(stops, code)
  for (const code of ['B', 'C', 'D']) {
    stops.set(code, store.add({ of: 'stop', place: place(code) }))
  }
  const next = ['B', 'C'].filter(code => !cutB || code !== 'B').map(at)
  stops.set('A', store.add({ of: 'stop', place: place('A'), next }))
  const starts = [at('A')]
  const main = store.add({ of: 'route', label: 'main', starts })
  const detour = store.add({
    of: 'detour',
    skip: at('C'),
    take: at('D'),
  })
  const detoured = store.add({
    of: 'route',
    label: 'detoured',
    starts,
    detours: [detour],
  })
  const north = store.add({ of: 'region', name: 'north', routes: [main] })
  const south = store.add({
    of: 'region',
    name: 'south',
    routes: [main, detoured],
  })
  const map = store.add({ of: 'map', title: 't', regions: [north, south] })
  return {
    overlays: new GraphOverlays(store, ATLAS_OVERLAYS, ATLAS_BUILT_INS),
    map,
    north,
    south,
    main,
    detoured,
    stops,
  }
}

function stop(built: Built, code: string): number {
  return stopIn(built.stops, code)
}

function stopIn(stops: ReadonlyMap<string, number>, code: string): number {
  const found = stops.get(code)
  if (found === undefined) {
    throw new Error(`No stop ${code}`)
  }
  return found
}

describe('rebindGraphOverlays', () => {
  it('rebinds each subject level as the spec matches it', async () => {
    const old = build(false)
    const now = build(true)
    const legs = (built: Built, route: number, region: number) =>
      (code: string) => [built.map, region, route, stop(built, code)]
    const oldNorth = legs(old, old.main, old.north)
    const oldDetoured = legs(old, old.detoured, old.south)
    old.overlays.set('atlas.toll', oldNorth('A'), 1)
    old.overlays.set('atlas.toll', oldNorth('B'), 2)
    old.overlays.set('atlas.toll', oldNorth('C'), 3)
    old.overlays.set('atlas.toll', oldDetoured('D'), 4)
    old.overlays.set('atlas.scenic', [old.map, old.south, old.detoured], true)
    old.overlays.set('atlas.open', [old.map, old.north], 'winter')
    const numbering = await old.overlays.store.numbering()
    const cut = new Map([
      [numbering.position(old.map), [numbering.position(stop(old, 'B'))]],
    ])

    expect(await rebindGraphOverlays(old.overlays, now.overlays, cut)).toEqual({
      ambiguous: 0,
      dropped: [],
    })

    const nowNorth = legs(now, now.main, now.north)
    const nowDetoured = legs(now, now.detoured, now.south)
    expect(now.overlays.get('atlas.toll', nowNorth('A'))).toBe(1)
    expect(now.overlays.get('atlas.toll', nowNorth('C'))).toBe(3)
    expect(now.overlays.get('atlas.toll', nowDetoured('D'))).toBe(4)
    expect(now.overlays.size('atlas.toll')).toBe(3)
    expect(
      now.overlays.get('atlas.scenic', [now.map, now.south, now.detoured]),
    ).toBe(true)
    expect(now.overlays.all('atlas.open', [now.map, now.north])).toEqual([
      'winter',
    ])
  })

  it('charges the detours a walk reads', async () => {
    const built = () => {
      const store = builderOf()
      const stopAt = (code: string) =>
        store.add({ of: 'stop', place: store.add({ of: 'place', code }) })
      const start = stopAt('A')
      const detours = ['B', 'C', 'D', 'E', 'F'].map(code =>
        store.add({
          of: 'detour',
          skip: stopAt(code),
          take: stopAt(`${code}2`),
        }),
      )
      const route = store.add({
        of: 'route',
        label: 'main',
        starts: [start],
        detours,
      })
      const region = store.add({ of: 'region', name: 'north', routes: [route] })
      const map = store.add({ of: 'map', title: 't', regions: [region] })
      const overlays = new GraphOverlays(store, ATLAS_OVERLAYS, ATLAS_BUILT_INS)
      overlays.set('atlas.toll', [map, region, route, start], 1)
      return overlays
    }
    const meter = new GraphTreeMeter()
    await rebindGraphOverlays(built(), built(), new Map(), { meter })
    expect(meter.used).toBeGreaterThanOrEqual(2 * 2 * 5)
  })

  it('binds no walk node whose reading the cut leaves changed', async () => {
    const old = build(false)
    const now = build(true)
    old.overlays.set(
      'atlas.toll',
      [old.map, old.north, old.main, stop(old, 'A')],
      1,
    )
    await rebindGraphOverlays(old.overlays, now.overlays, new Map())
    expect(now.overlays.size('atlas.toll')).toBe(0)
  })

  it('binds no node whose key two new nodes share', async () => {
    const built = () => {
      const store = builderOf()
      const region = (name: string, code: string) => {
        const place = store.add({ of: 'place', code })
        const starts = [store.add({ of: 'stop', place })]
        const route = store.add({ of: 'route', label: 'main', starts })
        return store.add({ of: 'region', name, routes: [route] })
      }
      const regions = [
        region('north', 'A'),
        region('north', 'B'),
        region('south', 'C'),
      ]
      const map = store.add({ of: 'map', title: 't', regions })
      return { overlays: new GraphOverlays(store, ATLAS_OVERLAYS, ATLAS_BUILT_INS), map, regions }
    }
    const old = built()
    const now = built()
    const [northA = -1, northB = -1, south = -1] = old.regions
    old.overlays.set('atlas.open', [old.map, northA], 'summer')
    old.overlays.set('atlas.open', [old.map, northB], 'winter')
    old.overlays.set('atlas.open', [old.map, south], 'winter')

    expect(
      await rebindGraphOverlays(old.overlays, now.overlays, new Map()),
    ).toEqual({ ambiguous: 2, dropped: [] })

    expect(now.overlays.size('atlas.open')).toBe(1)
    expect(
      now.overlays.all('atlas.open', [now.map, now.regions[2] ?? -1]),
    ).toEqual(['winter'])
  })

  it('refuses a cut beneath a node no subject path passes', async () => {
    const old = build(false)
    const numbering = await old.overlays.store.numbering()
    const b = numbering.position(stop(old, 'B'))
    await expect(
      rebindGraphOverlays(
        old.overlays,
        build(true).overlays,
        new Map([[b, [b]]]),
      ),
    ).rejects.toThrow(`Position ${b} is no node subject paths pass`)
  })

  it('refuses a spec with no rebinding', async () => {
    const { rebinding, ...rest } = atlasJson
    expect(rebinding).toBeDefined()
    const plain = compileGraphSpec(rest)
    const old = build(false, plain)
    await expect(
      rebindGraphOverlays(old.overlays, build(true, plain).overlays, new Map()),
    ).rejects.toThrow('The atlas spec declares no rebinding')
  })
})
