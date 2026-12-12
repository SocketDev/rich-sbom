// Generated from test-atlas-overlays.json by `pnpm run generate`.

import {
  compileOverlaySet,
  graphOverlayType,
  graphSharedType,
} from '../../src/graph/graph-spec.js'
import { ATLAS_SUBJECT_KINDS } from './test-atlas.generated.js'
import json from './test-atlas-overlays.json' with { type: 'json' }

import type { GraphSharedSpec, GraphOverlaySpec } from '../../src/overlay/overlay-registry.js'

export type AtlasSeason =
  | 'summer'
  | 'winter'

export const ATLAS_SEASON_VALUES: readonly AtlasSeason[] = [
  'summer',
  'winter',
]

export type AtlasLandmark = { name: string; tags?: readonly (string)[] }

export type AtlasOverlayValues = {
  'atlas.scenic': true
  'atlas.toll': number
  'atlas.open': AtlasSeason
  'atlas.closed': true
  'atlas.landmarks': AtlasLandmark
  landmark: AtlasLandmark
}

const SET = compileOverlaySet(json, ATLAS_SUBJECT_KINDS)

export const ATLAS_OVERLAY_SPECS: {
  readonly 'atlas.scenic': GraphOverlaySpec<AtlasOverlayValues['atlas.scenic']> & {
    readonly subject: 'route'
  }
  readonly 'atlas.toll': GraphOverlaySpec<AtlasOverlayValues['atlas.toll']> & {
    readonly subject: 'leg'
  }
  readonly 'atlas.open': GraphOverlaySpec<AtlasOverlayValues['atlas.open']> & {
    readonly subject: 'region'
  }
  readonly 'atlas.closed': GraphOverlaySpec<AtlasOverlayValues['atlas.closed']> & {
    readonly subject: 'place'
  }
  readonly 'atlas.landmarks': GraphOverlaySpec<AtlasOverlayValues['atlas.landmarks']> & {
    readonly subject: 'place'
  }
  readonly landmark: GraphSharedSpec<AtlasOverlayValues['landmark']>
} = {
  'atlas.scenic': {
    subject: 'route',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'atlas.scenic'),
  },
  'atlas.toll': {
    subject: 'leg',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'atlas.toll'),
  },
  'atlas.open': {
    subject: 'region',
    repeatable: true,
    written: true,
    value: graphOverlayType(SET, 'atlas.open'),
  },
  'atlas.closed': {
    subject: 'place',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'atlas.closed'),
  },
  'atlas.landmarks': {
    subject: 'place',
    repeatable: true,
    written: true,
    value: graphOverlayType(SET, 'atlas.landmarks'),
  },
  landmark: {
    shared: true,
    value: graphSharedType(SET, 'landmark'),
  },
}
