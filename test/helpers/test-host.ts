import {
  MICRO_SBOM_OVERLAY_DECLARATIONS,
  defineGraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'

import type { GraphOverlayValues } from '../../src/overlay/overlay-registry.js'

const ADVISORY = { type: 'json' } as const

export const HOST = defineGraphOverlayRegistry({
  ...MICRO_SBOM_OVERLAY_DECLARATIONS,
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

export type HostValues = GraphOverlayValues<typeof HOST>
