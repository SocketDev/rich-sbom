// Generated from micro-sbom-overlays.json by `pnpm run generate`.

import { compileOverlaySet, graphOverlayType } from '../graph/graph-spec.js'
import { MICRO_SBOM_SUBJECT_KINDS } from '../format/micro-sbom.generated.js'
import json from './micro-sbom-overlays.json' with { type: 'json' }

import type { GraphOverlaySpec } from './overlay-registry.js'

export type MicroSBOMGeneratedBy = { name: string; version?: string }

// `file` is relative to the producer's input.
export type MicroSBOMLocation = { file: string; start?: number; end?: number }

export type MicroSBOMOverlayValues = {
  producer: MicroSBOMGeneratedBy
  environment: Readonly<Record<string, string>>
  definedAt: MicroSBOMLocation
  declarations: MicroSBOMLocation
  writtenAt: MicroSBOMLocation
}

const SET = compileOverlaySet(json, MICRO_SBOM_SUBJECT_KINDS)

export const MICRO_SBOM_OVERLAY_SPECS: {
  readonly producer: GraphOverlaySpec<MicroSBOMOverlayValues['producer']> & {
    readonly subject: 'producer'
  }
  readonly environment: GraphOverlaySpec<MicroSBOMOverlayValues['environment']> & {
    readonly subject: 'workspace'
  }
  readonly definedAt: GraphOverlaySpec<MicroSBOMOverlayValues['definedAt']> & {
    readonly subject: 'member'
  }
  readonly declarations: GraphOverlaySpec<MicroSBOMOverlayValues['declarations']> & {
    readonly subject: 'memberDependency'
  }
  readonly writtenAt: GraphOverlaySpec<MicroSBOMOverlayValues['writtenAt']> & {
    readonly subject: 'memberDependency'
  }
} = {
  producer: {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'producer'),
  },
  environment: {
    subject: 'workspace',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'environment'),
  },
  definedAt: {
    subject: 'member',
    repeatable: true,
    written: true,
    value: graphOverlayType(SET, 'definedAt'),
  },
  declarations: {
    subject: 'memberDependency',
    repeatable: true,
    written: true,
    value: graphOverlayType(SET, 'declarations'),
  },
  writtenAt: {
    subject: 'memberDependency',
    repeatable: true,
    written: true,
    value: graphOverlayType(SET, 'writtenAt'),
  },
}
