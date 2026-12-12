import { defineMicroSBOMRegistry } from '../overlay/overlay-registry.js'
import { SPDX_OVERLAY_DECLARATIONS } from './spdx-overlays.generated.js'

import type { GraphOverlayRegistry } from '../overlay/overlay-registry.js'
import type { SPDXOverlayValues } from './spdx-overlays.generated.js'

export type { SPDXOverlayValues } from './spdx-overlays.generated.js'
export { SPDX_OVERLAY_DECLARATIONS }

export const SPDX_OVERLAYS: GraphOverlayRegistry<SPDXOverlayValues> =
  defineMicroSBOMRegistry(SPDX_OVERLAY_DECLARATIONS)

export const SPDX_PACKAGE_MEMBERS = [
  'SPDXID',
  'annotations',
  'attributionTexts',
  'builtDate',
  'checksums',
  'comment',
  'copyrightText',
  'description',
  'downloadLocation',
  'externalRefs',
  'filesAnalyzed',
  'hasFiles',
  'homepage',
  'licenseComments',
  'licenseConcluded',
  'licenseDeclared',
  'licenseInfoFromFiles',
  'name',
  'originator',
  'packageFileName',
  'packageVerificationCode',
  'primaryPackagePurpose',
  'releaseDate',
  'sourceInfo',
  'summary',
  'supplier',
  'validUntilDate',
  'versionInfo',
] as const

export type SPDXPackageMember = (typeof SPDX_PACKAGE_MEMBERS)[number]

// The core holds `SPDXID`; every other member has an overlay.
export type SPDXPackageValueMember = Exclude<SPDXPackageMember, 'SPDXID'>

type SPDXPackageOverlay = `spdx.${SPDXPackageValueMember}`

function isValueMember(name: SPDXPackageMember): name is SPDXPackageValueMember {
  return name !== 'SPDXID'
}

export const SPDX_PACKAGE_VALUE_MEMBERS: readonly SPDXPackageValueMember[] =
  SPDX_PACKAGE_MEMBERS.filter(isValueMember)

export function spdxPackageOverlay(member: SPDXPackageValueMember): SPDXPackageOverlay {
  return `spdx.${member}`
}
