import { defineMicroSBOMRegistry } from '../overlay/overlay-registry.js'
import { CYCLONEDX_OVERLAY_DECLARATIONS } from './cyclonedx-overlays.generated.js'

import type { GraphOverlayRegistry } from '../overlay/overlay-registry.js'
import type { CycloneDXOverlayValues } from './cyclonedx-overlays.generated.js'

export type {
  CycloneDXComponentScope,
  CycloneDXComponentType,
  CycloneDXExternalReference,
  CycloneDXExternalReferenceType,
  CycloneDXHash,
  CycloneDXHashAlg,
  CycloneDXOrganizationalContact,
  CycloneDXOrganizationalEntity,
  CycloneDXOverlayValues,
  CycloneDXPostalAddress,
  CycloneDXProperty,
} from './cyclonedx-overlays.generated.js'
export { CYCLONEDX_OVERLAY_DECLARATIONS }

export const CYCLONEDX_OVERLAYS: GraphOverlayRegistry<CycloneDXOverlayValues> =
  defineMicroSBOMRegistry(CYCLONEDX_OVERLAY_DECLARATIONS)

/** A component's members, in the schemas' order. */
export const CYCLONEDX_COMPONENT_ORDER = [
  'type',
  'mime-type',
  'bom-ref',
  'supplier',
  'manufacturer',
  'authors',
  'author',
  'publisher',
  'group',
  'name',
  'version',
  'versionRange',
  'isExternal',
  'description',
  'scope',
  'hashes',
  'licenses',
  'copyright',
  'patentAssertions',
  'cpe',
  'purl',
  'omniborId',
  'swhid',
  'swid',
  'modified',
  'pedigree',
  'externalReferences',
  'components',
  'evidence',
  'releaseNotes',
  'modelCard',
  'data',
  'cryptoProperties',
  'properties',
  'tags',
  'signature',
] as const

// The core holds these two; every other member has an overlay.
export type CycloneDXComponentMember = Exclude<
  (typeof CYCLONEDX_COMPONENT_ORDER)[number],
  'bom-ref' | 'components'
>

export type CycloneDXComponentOverlay = `cyclonedx.${CycloneDXComponentMember}`

function isComponentMember(name: string): name is CycloneDXComponentMember {
  return name !== 'bom-ref' && name !== 'components'
}

export const CYCLONEDX_COMPONENT_MEMBERS: readonly CycloneDXComponentMember[] =
  CYCLONEDX_COMPONENT_ORDER.filter(isComponentMember)

const MEMBERS: ReadonlyMap<string, CycloneDXComponentMember> = new Map(
  CYCLONEDX_COMPONENT_MEMBERS.map(member => [member, member]),
)

export function cycloneDXComponentMember(
  name: string,
): CycloneDXComponentMember | undefined {
  return MEMBERS.get(name)
}

export function cycloneDXComponentOverlay(
  member: CycloneDXComponentMember,
): CycloneDXComponentOverlay {
  return `cyclonedx.${member}`
}
