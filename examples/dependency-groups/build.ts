import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { MICRO_SBOM_OVERLAYS } from '@socketsecurity/micrograph/overlay-registry'
import { MicroSBOMStore } from '@socketsecurity/micrograph/store'

import type {
  MicroSBOMOverlayValues,
  GraphOverlayRegistry,
} from '@socketsecurity/micrograph/overlay-registry'

type Values = MicroSBOMOverlayValues & { 'example.optional': true }

const REGISTRY: GraphOverlayRegistry<Values> = {
  ...MICRO_SBOM_OVERLAYS,
  'example.optional': {
    subject: 'use',
    repeatable: false,
    value: { type: 'true' },
  },
}

export async function build() {
  const store = new MicroSBOMStore((id: string) => id)
  const alpha = store.add({ kind: 'package', id: 'alpha@1.0.0' })
  const checker = store.add({ kind: 'package', id: 'checker@4.0.0' })
  const usesAlpha = store.add({ kind: 'dependency', package: alpha })
  const usesChecker = store.add({
    kind: 'dependency',
    package: checker,
    dependsOn: [usesAlpha],
  })
  const main = store.add({
    kind: 'dependencyGroup',
    name: 'main',
    direct: [usesAlpha],
  })
  const test = store.add({
    kind: 'dependencyGroup',
    name: 'test',
    direct: [usesChecker],
  })
  const project = store.add({
    kind: 'member',
    key: '.',
    dependencyGroups: [main, test],
  })
  const workspace = store.add({
    kind: 'workspace',
    root: project,
    members: [project],
  })
  const producer = store.add({
    kind: 'producer',
    tool: 'example-tool',
    workspaces: [workspace],
  })
  const overlays = new MicroSBOMOverlays(store, REGISTRY)
  overlays.set(
    'example.optional',
    [producer, workspace, project, test, usesAlpha],
    true,
  )
  return overlays
}
