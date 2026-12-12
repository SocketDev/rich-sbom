// Generated from spdx-overlays.json by `pnpm run generate`.

import { compileOverlaySet, graphOverlayType } from '../graph/graph-spec.js'
import { MICRO_SBOM_SUBJECT_KINDS } from '../format/micro-sbom.generated.js'
import json from './spdx-overlays.json' with { type: 'json' }

import type { GraphOverlaySpec } from '../overlay/overlay-registry.js'
import type { JsonValue } from '../util/canonical-json.js'

export type SPDXPrimaryPackagePurpose =
  | 'OTHER'
  | 'INSTALL'
  | 'ARCHIVE'
  | 'FIRMWARE'
  | 'APPLICATION'
  | 'FRAMEWORK'
  | 'LIBRARY'
  | 'CONTAINER'
  | 'SOURCE'
  | 'DEVICE'
  | 'OPERATING-SYSTEM'
  | 'FILE'

export const SPDX_PRIMARY_PACKAGE_PURPOSE_VALUES: readonly SPDXPrimaryPackagePurpose[] = [
  'OTHER',
  'INSTALL',
  'ARCHIVE',
  'FIRMWARE',
  'APPLICATION',
  'FRAMEWORK',
  'LIBRARY',
  'CONTAINER',
  'SOURCE',
  'DEVICE',
  'OPERATING-SYSTEM',
  'FILE',
]

export type SPDXOverlayValues = {
  'spdx.document': Readonly<Record<string, JsonValue>>
  'spdx.relationships': readonly (JsonValue)[]
  'spdx.annotations': JsonValue
  'spdx.attributionTexts': readonly (string)[]
  'spdx.builtDate': string
  'spdx.checksums': JsonValue
  'spdx.comment': string
  'spdx.copyrightText': string
  'spdx.description': string
  'spdx.downloadLocation': string
  'spdx.externalRefs': JsonValue
  'spdx.filesAnalyzed': boolean
  'spdx.hasFiles': readonly (string)[]
  'spdx.homepage': string
  'spdx.licenseComments': string
  'spdx.licenseConcluded': string
  'spdx.licenseDeclared': string
  'spdx.licenseInfoFromFiles': readonly (string)[]
  'spdx.name': string
  'spdx.originator': string
  'spdx.packageFileName': string
  'spdx.packageVerificationCode': JsonValue
  'spdx.primaryPackagePurpose': SPDXPrimaryPackagePurpose
  'spdx.releaseDate': string
  'spdx.sourceInfo': string
  'spdx.summary': string
  'spdx.supplier': string
  'spdx.validUntilDate': string
  'spdx.versionInfo': string
  'spdx.dependencies': readonly (JsonValue)[]
}

const SET = compileOverlaySet(json, MICRO_SBOM_SUBJECT_KINDS)

export const SPDX_OVERLAY_SPECS: {
  readonly 'spdx.document': GraphOverlaySpec<SPDXOverlayValues['spdx.document']> & {
    readonly subject: 'producer'
  }
  readonly 'spdx.relationships': GraphOverlaySpec<SPDXOverlayValues['spdx.relationships']> & {
    readonly subject: 'producer'
  }
  readonly 'spdx.annotations': GraphOverlaySpec<SPDXOverlayValues['spdx.annotations']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.attributionTexts': GraphOverlaySpec<SPDXOverlayValues['spdx.attributionTexts']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.builtDate': GraphOverlaySpec<SPDXOverlayValues['spdx.builtDate']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.checksums': GraphOverlaySpec<SPDXOverlayValues['spdx.checksums']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.comment': GraphOverlaySpec<SPDXOverlayValues['spdx.comment']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.copyrightText': GraphOverlaySpec<SPDXOverlayValues['spdx.copyrightText']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.description': GraphOverlaySpec<SPDXOverlayValues['spdx.description']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.downloadLocation': GraphOverlaySpec<SPDXOverlayValues['spdx.downloadLocation']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.externalRefs': GraphOverlaySpec<SPDXOverlayValues['spdx.externalRefs']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.filesAnalyzed': GraphOverlaySpec<SPDXOverlayValues['spdx.filesAnalyzed']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.hasFiles': GraphOverlaySpec<SPDXOverlayValues['spdx.hasFiles']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.homepage': GraphOverlaySpec<SPDXOverlayValues['spdx.homepage']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.licenseComments': GraphOverlaySpec<SPDXOverlayValues['spdx.licenseComments']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.licenseConcluded': GraphOverlaySpec<SPDXOverlayValues['spdx.licenseConcluded']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.licenseDeclared': GraphOverlaySpec<SPDXOverlayValues['spdx.licenseDeclared']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.licenseInfoFromFiles': GraphOverlaySpec<SPDXOverlayValues['spdx.licenseInfoFromFiles']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.name': GraphOverlaySpec<SPDXOverlayValues['spdx.name']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.originator': GraphOverlaySpec<SPDXOverlayValues['spdx.originator']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.packageFileName': GraphOverlaySpec<SPDXOverlayValues['spdx.packageFileName']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.packageVerificationCode': GraphOverlaySpec<SPDXOverlayValues['spdx.packageVerificationCode']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.primaryPackagePurpose': GraphOverlaySpec<SPDXOverlayValues['spdx.primaryPackagePurpose']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.releaseDate': GraphOverlaySpec<SPDXOverlayValues['spdx.releaseDate']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.sourceInfo': GraphOverlaySpec<SPDXOverlayValues['spdx.sourceInfo']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.summary': GraphOverlaySpec<SPDXOverlayValues['spdx.summary']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.supplier': GraphOverlaySpec<SPDXOverlayValues['spdx.supplier']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.validUntilDate': GraphOverlaySpec<SPDXOverlayValues['spdx.validUntilDate']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.versionInfo': GraphOverlaySpec<SPDXOverlayValues['spdx.versionInfo']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'spdx.dependencies': GraphOverlaySpec<SPDXOverlayValues['spdx.dependencies']> & {
    readonly subject: 'producerPackage'
  }
} = {
  'spdx.document': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.document'),
  },
  'spdx.relationships': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.relationships'),
  },
  'spdx.annotations': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.annotations'),
  },
  'spdx.attributionTexts': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.attributionTexts'),
  },
  'spdx.builtDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.builtDate'),
  },
  'spdx.checksums': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.checksums'),
  },
  'spdx.comment': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.comment'),
  },
  'spdx.copyrightText': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.copyrightText'),
  },
  'spdx.description': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.description'),
  },
  'spdx.downloadLocation': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.downloadLocation'),
  },
  'spdx.externalRefs': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.externalRefs'),
  },
  'spdx.filesAnalyzed': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.filesAnalyzed'),
  },
  'spdx.hasFiles': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.hasFiles'),
  },
  'spdx.homepage': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.homepage'),
  },
  'spdx.licenseComments': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.licenseComments'),
  },
  'spdx.licenseConcluded': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.licenseConcluded'),
  },
  'spdx.licenseDeclared': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.licenseDeclared'),
  },
  'spdx.licenseInfoFromFiles': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.licenseInfoFromFiles'),
  },
  'spdx.name': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.name'),
  },
  'spdx.originator': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.originator'),
  },
  'spdx.packageFileName': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.packageFileName'),
  },
  'spdx.packageVerificationCode': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.packageVerificationCode'),
  },
  'spdx.primaryPackagePurpose': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.primaryPackagePurpose'),
  },
  'spdx.releaseDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.releaseDate'),
  },
  'spdx.sourceInfo': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.sourceInfo'),
  },
  'spdx.summary': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.summary'),
  },
  'spdx.supplier': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.supplier'),
  },
  'spdx.validUntilDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.validUntilDate'),
  },
  'spdx.versionInfo': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.versionInfo'),
  },
  'spdx.dependencies': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'spdx.dependencies'),
  },
}
