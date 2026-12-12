// Generated from test-atlas-overlays.json by `pnpm run generate`.

import { graphRegistryDeclaration, graphTypeDeclaration } from '../../src/overlay/overlay-type-declarations.js'

import type { GraphDeclaredValue, GraphRegistryValues } from '../../src/overlay/overlay-type-declarations.js'

const ATLAS_SEASON = graphTypeDeclaration({ type: 'enum', values: ['summer', 'winter'] })

export type AtlasSeason = GraphDeclaredValue<typeof ATLAS_SEASON>

export const ATLAS_SEASON_VALUES = ATLAS_SEASON.values

const ATLAS_LANDMARK = graphTypeDeclaration({
  type: 'object',
  properties: {
    name: { type: 'string' },
    tags: { type: 'list', items: { type: 'string' } },
  },
  required: ['name'],
})

export type AtlasLandmark = GraphDeclaredValue<typeof ATLAS_LANDMARK>

export const ATLAS_OVERLAY_DECLARATIONS = graphRegistryDeclaration({
  'atlas.scenic': {
    subject: 'route',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
  'atlas.toll': {
    subject: 'leg',
    repeatable: false,
    written: true,
    value: { type: 'natural' },
  },
  'atlas.open': {
    subject: 'region',
    repeatable: true,
    written: true,
    value: { type: 'ref', name: 'season', value: ATLAS_SEASON },
  },
  'atlas.closed': {
    subject: 'place',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
  'atlas.landmarks': {
    subject: 'place',
    repeatable: true,
    written: true,
    value: { type: 'shared', name: 'landmark', value: ATLAS_LANDMARK },
  },
  landmark: {
    shared: true,
    value: ATLAS_LANDMARK,
  },
})

export type AtlasOverlayValues = GraphRegistryValues<typeof ATLAS_OVERLAY_DECLARATIONS>
