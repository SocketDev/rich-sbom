import atlasJson from './test-atlas-spec.json' with { type: 'json' }
import { GraphBuilder } from '../../src/graph/graph-builder.js'
import { GraphRecordError } from '../../src/graph/graph-errors.js'
import { GraphOverlays } from '../../src/overlay/overlay.js'
import { defineGraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import { laidOut } from './test-record-list.js'
import { compiledSpec } from './test-spec-source.js'
import { ATLAS_OVERLAY_DECLARATIONS } from './test-atlas-overlays.generated.js'
import { ATLAS_KIND_NAMES, atlasNodeInputOf } from './test-atlas.generated.js'

import type { GraphSpec } from '../../src/graph/graph-spec.js'
import type { GraphOverlayDeclaration } from '../../src/overlay/overlay-registry.js'
import type { AtlasOverlayValues } from './test-atlas-overlays.generated.js'
import type { AtlasNodeInput } from './test-atlas.generated.js'

export const ATLAS = compiledSpec(atlasJson)

export const FAR_STEPS = 300
export const WIDE_STEPS = 20

function reachAfter(steps: number) {
  const path = ['regions', 'routes', 'starts', ...Array.from({ length: steps }, () => 'next')]
  return [{ block: 'map' }, { reach: { roots: [path], step: 'next', collect: [['reached', 'at']], kind: 'place' } }]
}

/** The atlas with places reached after a long and after a branching run of stops. */
export const ATLAS_REACH = compiledSpec({
  ...atlasJson,
  subjects: { ...atlasJson.subjects, farPlace: reachAfter(FAR_STEPS), widePlace: reachAfter(WIDE_STEPS) },
})
/** The atlas with hops, whose stop kind is at two levels. */
export const ATLAS_HOPS = compiledSpec({
  ...atlasJson,
  subjects: { ...atlasJson.subjects, hop: [{ block: 'stop' }, { slot: 'next' }] },
})
export const ATLAS_OVERLAYS = defineGraphOverlayRegistry(ATLAS_OVERLAY_DECLARATIONS)
export const ATLAS_BUILT_INS: ReadonlyMap<string, GraphOverlayDeclaration<unknown>> = new Map()

export type AtlasStore = ReturnType<typeof atlasStore>

export type AtlasOverlays = GraphOverlays<AtlasStore, AtlasOverlayValues>

/** A builder of atlas nodes, under the atlas spec or one extending it. */
export function atlasStore(spec: GraphSpec = ATLAS) {
  return new GraphBuilder(
    {
      spec,
      kinds: ATLAS_KIND_NAMES,
      inputOf: atlasNodeInputOf,
      refuse: (rule, message) => new GraphRecordError(rule, message),
    },
    (node: AtlasNodeInput<string>) => node,
  )
}

/** A builder holding a written atlas document, numbered as it is. */
export async function loadedAtlas(doc: unknown): Promise<AtlasStore> {
  const store = atlasStore()
  await store.loadWritten(JSON.stringify(doc))
  return store
}

// Two routes of one region from A through B; the second detours from B to
// a stop at C, past which nothing is mapped.
export function atlasList(): Record<string, unknown>[] {
  return [
    { type: 'place', code: 'A' },
    { type: 'place', code: 'B' },
    { type: 'place', code: 'C' },
    { type: 'stop', place: 2, unmapped: true },
    { type: 'stop', place: 1, next: [3] },
    { type: 'stop', place: 0, next: [4] },
    { type: 'stop', place: 2 },
    { type: 'detour', skip: 4, take: 6 },
    { type: 'route', label: 'main', starts: [5] },
    { type: 'route', label: 'alt', starts: [5], detours: [7] },
    { type: 'region', name: 'north', routes: [8, 9] },
    { type: 'map', title: 't', regions: [10] },
  ]
}

/** `atlasList` laid out, its record at `at` replaced. */
export function changedAtlas(at: number, record: Record<string, unknown>): Record<string, unknown> {
  const list = atlasList()
  list[at] = record
  return laidOut(ATLAS, list)
}

// Region north has routes main and alt from A through B, alt detouring at
// B to C, past which nothing is mapped. Region south's route transfers into
// north, then reaches D.
export function atlas(): unknown[] {
  return [
    { type: 'place', code: 'A' },
    { type: 'place', code: 'B' },
    { type: 'place', code: 'C' },
    { type: 'place', code: 'D' },
    { type: 'stop', place: 2, unmapped: true },
    { type: 'stop', place: 3 },
    { type: 'stop', place: 1, next: [5] },
    { type: 'stop', place: 0, next: [6] },
    { type: 'stop', region: 13, next: [5] },
    { type: 'detour', skip: 6, take: 4 },
    { type: 'route', label: 'main', starts: [7] },
    { type: 'route', label: 'alt', starts: [7], detours: [9] },
    { type: 'route', label: 'main', starts: [8] },
    { type: 'region', name: 'north', routes: [10, 11] },
    { type: 'region', name: 'south', routes: [12] },
    { type: 'map', title: 't', regions: [13, 14] },
  ]
}

export function atlasRandom(seed: number): (below: number) => number {
  let state = seed
  return below => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

// Random walks with detours. With cycles unless `ordered`, which writes a
// document: each record names only earlier ones, and a map reaches all.
export function randomAtlas(seed: number, ordered = false): unknown[] {
  const random = atlasRandom(seed)
  const doc: unknown[] = []
  const places = 4
  for (let at = 0; at < places; at++) {
    doc.push({ type: 'place', code: `p${at}` })
  }
  const firstStop = doc.length
  const stops = 12 + random(12)
  for (let at = 0; at < stops; at++) {
    const next = new Set<number>(ordered && at ? [firstStop + at - 1] : [])
    const reach = ordered ? at : stops
    for (let edge = reach ? random(4) : 0; edge > 0; edge--) {
      next.add(firstStop + random(reach))
    }
    doc.push({
      type: 'stop',
      place: ordered && at < places ? at : random(places),
      ...(next.size ? { next: [...next].sort((a, b) => a - b) } : {}),
    })
  }
  const firstDetour = doc.length
  for (let at = 0; at < 4; at++) {
    doc.push({
      type: 'detour',
      skip: firstStop + 2 * at,
      take: firstStop + 2 * at + 1 + random(stops - 2 * at - 1),
    })
  }
  const firstRoute = doc.length
  const routes = 6
  for (let at = 0; at < routes; at++) {
    const detours = new Set<number>(ordered && at < 4 ? [firstDetour + at] : [])
    for (let pick = ordered ? 0 : random(3); pick > 0; pick--) {
      detours.add(firstDetour + random(4))
    }
    doc.push({
      type: 'route',
      label: `r${at}`,
      starts: [firstStop + (ordered && !at ? stops - 1 : random(stops))],
      ...(detours.size ? { detours: [...detours].sort((a, b) => a - b) } : {}),
    })
  }
  const region = doc.push({
    type: 'region',
    name: 'all',
    routes: Array.from({ length: routes }, (_, at) => firstRoute + at),
  })
  doc.push({ type: 'map', title: 't', regions: [region - 1] })
  return doc
}

/** Overlays the host set on `doc`, written into it and read back. */
export async function atlasOverlaid(
  list: readonly unknown[],
  set: (overlays: AtlasOverlays) => void,
): Promise<{ written: unknown; overlays: AtlasOverlays }> {
  const overlays = new GraphOverlays(
    await loadedAtlas(laidOut(ATLAS, list)),
    ATLAS_OVERLAYS,
    ATLAS_BUILT_INS,
  )
  set(overlays)
  const written = await overlays.document()
  return {
    written,
    overlays: await GraphOverlays.read(await loadedAtlas(written), JSON.stringify(written), ATLAS_OVERLAYS, ATLAS_BUILT_INS),
  }
}
