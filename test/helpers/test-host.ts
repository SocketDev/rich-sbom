import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'

import type {
  GraphOverlayRegistry,
  MicroSBOMOverlayValues,
} from '../../src/overlay/overlay-registry.js'

export type HostValues = MicroSBOMOverlayValues & {
  'example.advisory': Readonly<Record<string, unknown>>
  'example.affects': Readonly<Record<string, unknown>>
  'example.label': Readonly<Record<string, unknown>>
  'example.note': string
}

const ADVISORY = { type: 'json' } as const

export const HOST: GraphOverlayRegistry<HostValues> = defineGraphOverlayRegistry<HostValues>({
  ...MICRO_SBOM_OVERLAYS,
  'example.advisory': { shared: true, value: ADVISORY },
  'example.affects': {
    subject: 'producerPackage',
    repeatable: true,
    value: { type: 'shared', name: 'example.advisory', value: ADVISORY },
  },
  'example.label': {
    subject: 'member',
    repeatable: false,
    value: { type: 'shared', name: 'example.advisory', value: ADVISORY },
  },
  'example.note': { subject: 'use', repeatable: false, value: { type: 'string' } },
})

