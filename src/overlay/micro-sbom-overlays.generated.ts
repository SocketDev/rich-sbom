// Generated from micro-sbom-overlays.json by `pnpm run generate`.

import { graphRegistryDeclaration, graphTypeDeclaration } from './overlay-type-declarations.js'

import type { GraphDeclaredValue, GraphRegistryValues } from './overlay-type-declarations.js'

const MICRO_SBOM_GENERATED_BY = graphTypeDeclaration({
  type: 'object',
  properties: {
    name: { type: 'string' },
    version: { type: 'string' },
  },
  required: ['name'],
})

export type MicroSBOMGeneratedBy = GraphDeclaredValue<typeof MICRO_SBOM_GENERATED_BY>

const MICRO_SBOM_LOCATION = graphTypeDeclaration({
  type: 'object',
  properties: {
    file: { type: 'string' },
    start: { type: 'natural' },
    end: { type: 'natural' },
  },
  required: ['file'],
})

// `file` is relative to the producer's input.
export type MicroSBOMLocation = GraphDeclaredValue<typeof MICRO_SBOM_LOCATION>

export const MICRO_SBOM_OVERLAY_DECLARATIONS = graphRegistryDeclaration({
  producer: {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'generatedBy', value: MICRO_SBOM_GENERATED_BY },
  },
  environment: {
    subject: 'workspace',
    repeatable: false,
    written: true,
    value: { type: 'map', values: { type: 'string' } },
  },
  definedAt: {
    subject: 'member',
    repeatable: true,
    written: true,
    value: { type: 'ref', name: 'location', value: MICRO_SBOM_LOCATION },
  },
  declarations: {
    subject: 'memberDependency',
    repeatable: true,
    written: true,
    value: { type: 'ref', name: 'location', value: MICRO_SBOM_LOCATION },
  },
  writtenAt: {
    subject: 'memberDependency',
    repeatable: true,
    written: true,
    value: { type: 'ref', name: 'location', value: MICRO_SBOM_LOCATION },
  },
})

export type MicroSBOMOverlayValues = GraphRegistryValues<typeof MICRO_SBOM_OVERLAY_DECLARATIONS>
