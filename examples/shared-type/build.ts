import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import {
  MICRO_SBOM_OVERLAYS,
  defineGraphOverlayRegistry,
} from '@socketsecurity/micrograph/overlay-registry'
import { MicroSBOMStore } from '@socketsecurity/micrograph/store'

import type { GraphValueType } from '@socketsecurity/micrograph/graph-spec'
import type {
  MicroSBOMOverlayValues,
  GraphOverlayRegistry,
} from '@socketsecurity/micrograph/overlay-registry'

type Advisory = { id: string; summary: string }

type Values = MicroSBOMOverlayValues & {
  'example.advisory': Advisory
  'example.affects': Advisory
}

const ADVISORY: GraphValueType = {
  type: 'object',
  properties: new Map<string, GraphValueType>([
    ['id', { type: 'string' }],
    ['summary', { type: 'string' }],
  ]),
  required: ['id', 'summary'],
}

const REGISTRY: GraphOverlayRegistry<Values> = defineGraphOverlayRegistry<Values>({
  ...MICRO_SBOM_OVERLAYS,
  'example.advisory': { shared: true, value: ADVISORY },
  'example.affects': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'example.advisory', value: ADVISORY },
  },
})

const FLAW_IN_ALPHA_1 = { id: 'EX-1', summary: 'A flaw in alpha before 1.2' }
const FLAW_IN_BETA = { id: 'EX-2', summary: 'A flaw in beta 2' }

export async function build() {
  const store = new MicroSBOMStore((id: string) => id)
  const alpha10 = store.add({ kind: 'package', id: 'alpha@1.0.0' })
  const alpha11 = store.add({ kind: 'package', id: 'alpha@1.1.0' })
  const beta = store.add({ kind: 'package', id: 'beta@2.0.0' })
  const usesAlpha10 = store.add({ kind: 'dependency', package: alpha10 })
  const usesAlpha11 = store.add({ kind: 'dependency', package: alpha11 })
  const usesBeta = store.add({
    kind: 'dependency',
    package: beta,
    dependsOn: [usesAlpha10],
  })
  const main = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesAlpha11, usesBeta],
  })
  const project = store.add({
    kind: 'member',
    key: '.',
    dependencyGroups: [main],
  })
  const workspace = store.add({
    kind: 'workspace',
    root: project,
    members: [project],
  })
  store.add({ kind: 'producer', tool: 'example-tool', workspaces: [workspace] })
  const overlays = new MicroSBOMOverlays(store, REGISTRY)
  overlays.set('example.affects', [alpha10], FLAW_IN_ALPHA_1)
  overlays.set('example.affects', [alpha11], FLAW_IN_ALPHA_1)
  overlays.set('example.affects', [beta], FLAW_IN_BETA)
  return overlays
}
