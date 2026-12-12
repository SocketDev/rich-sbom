// Generated from cyclonedx-overlays.json by `pnpm run generate`.

import { compileOverlaySet, graphOverlayType } from '../graph/graph-spec.js'
import { MICRO_SBOM_SUBJECT_KINDS } from '../format/micro-sbom.generated.js'
import json from './cyclonedx-overlays.json' with { type: 'json' }

import type { GraphOverlaySpec } from '../overlay/overlay-registry.js'
import type { JsonValue } from '../util/canonical-json.js'

export type CycloneDXComponentType =
  | 'application'
  | 'framework'
  | 'library'
  | 'container'
  | 'platform'
  | 'operating-system'
  | 'device'
  | 'device-driver'
  | 'firmware'
  | 'file'
  | 'machine-learning-model'
  | 'data'
  | 'cryptographic-asset'

export const CYCLONE_DX_COMPONENT_TYPE_VALUES: readonly CycloneDXComponentType[] = [
  'application',
  'framework',
  'library',
  'container',
  'platform',
  'operating-system',
  'device',
  'device-driver',
  'firmware',
  'file',
  'machine-learning-model',
  'data',
  'cryptographic-asset',
]

export type CycloneDXComponentScope =
  | 'required'
  | 'optional'
  | 'excluded'

export const CYCLONE_DX_COMPONENT_SCOPE_VALUES: readonly CycloneDXComponentScope[] = [
  'required',
  'optional',
  'excluded',
]

export type CycloneDXHashAlg =
  | 'MD5'
  | 'SHA-1'
  | 'SHA-256'
  | 'SHA-384'
  | 'SHA-512'
  | 'SHA3-256'
  | 'SHA3-384'
  | 'SHA3-512'
  | 'BLAKE2b-256'
  | 'BLAKE2b-384'
  | 'BLAKE2b-512'
  | 'BLAKE3'
  | 'Streebog-256'
  | 'Streebog-512'

export const CYCLONE_DX_HASH_ALG_VALUES: readonly CycloneDXHashAlg[] = [
  'MD5',
  'SHA-1',
  'SHA-256',
  'SHA-384',
  'SHA-512',
  'SHA3-256',
  'SHA3-384',
  'SHA3-512',
  'BLAKE2b-256',
  'BLAKE2b-384',
  'BLAKE2b-512',
  'BLAKE3',
  'Streebog-256',
  'Streebog-512',
]

export type CycloneDXHash = { alg: CycloneDXHashAlg; content: string }

export type CycloneDXExternalReferenceType =
  | 'vcs'
  | 'issue-tracker'
  | 'website'
  | 'advisories'
  | 'bom'
  | 'mailing-list'
  | 'social'
  | 'chat'
  | 'documentation'
  | 'support'
  | 'source-distribution'
  | 'distribution'
  | 'distribution-intake'
  | 'license'
  | 'build-meta'
  | 'build-system'
  | 'release-notes'
  | 'security-contact'
  | 'model-card'
  | 'log'
  | 'configuration'
  | 'evidence'
  | 'formulation'
  | 'attestation'
  | 'threat-model'
  | 'adversary-model'
  | 'risk-assessment'
  | 'vulnerability-assertion'
  | 'exploitability-statement'
  | 'pentest-report'
  | 'static-analysis-report'
  | 'dynamic-analysis-report'
  | 'runtime-analysis-report'
  | 'component-analysis-report'
  | 'maturity-report'
  | 'certification-report'
  | 'codified-infrastructure'
  | 'quality-metrics'
  | 'poam'
  | 'electronic-signature'
  | 'digital-signature'
  | 'rfc-9116'
  | 'patent'
  | 'patent-family'
  | 'patent-assertion'
  | 'citation'
  | 'other'

export const CYCLONE_DX_EXTERNAL_REFERENCE_TYPE_VALUES: readonly CycloneDXExternalReferenceType[] = [
  'vcs',
  'issue-tracker',
  'website',
  'advisories',
  'bom',
  'mailing-list',
  'social',
  'chat',
  'documentation',
  'support',
  'source-distribution',
  'distribution',
  'distribution-intake',
  'license',
  'build-meta',
  'build-system',
  'release-notes',
  'security-contact',
  'model-card',
  'log',
  'configuration',
  'evidence',
  'formulation',
  'attestation',
  'threat-model',
  'adversary-model',
  'risk-assessment',
  'vulnerability-assertion',
  'exploitability-statement',
  'pentest-report',
  'static-analysis-report',
  'dynamic-analysis-report',
  'runtime-analysis-report',
  'component-analysis-report',
  'maturity-report',
  'certification-report',
  'codified-infrastructure',
  'quality-metrics',
  'poam',
  'electronic-signature',
  'digital-signature',
  'rfc-9116',
  'patent',
  'patent-family',
  'patent-assertion',
  'citation',
  'other',
]

export type CycloneDXProperty = { name?: string; value?: string }

export type CycloneDXExternalReference = { url: string; comment?: string; type: CycloneDXExternalReferenceType; hashes?: readonly (CycloneDXHash)[]; properties?: readonly (CycloneDXProperty)[] }

export type CycloneDXOrganizationalContact = { 'bom-ref'?: string; name?: string; email?: string; phone?: string }

export type CycloneDXPostalAddress = { 'bom-ref'?: string; country?: string; region?: string; locality?: string; postOfficeBoxNumber?: string; postalCode?: string; streetAddress?: string }

export type CycloneDXOrganizationalEntity = { 'bom-ref'?: string; name?: string; address?: CycloneDXPostalAddress; url?: readonly (string)[]; contact?: readonly (CycloneDXOrganizationalContact)[] }

export type CycloneDXOverlayValues = {
  'cyclonedx.bom': Readonly<Record<string, JsonValue>>
  'cyclonedx.type': CycloneDXComponentType
  'cyclonedx.mime-type': string
  'cyclonedx.supplier': CycloneDXOrganizationalEntity
  'cyclonedx.manufacturer': CycloneDXOrganizationalEntity
  'cyclonedx.authors': readonly (CycloneDXOrganizationalContact)[]
  'cyclonedx.author': string
  'cyclonedx.publisher': string
  'cyclonedx.group': string
  'cyclonedx.name': string
  'cyclonedx.version': string
  'cyclonedx.versionRange': string
  'cyclonedx.isExternal': boolean
  'cyclonedx.description': string
  'cyclonedx.scope': CycloneDXComponentScope
  'cyclonedx.hashes': readonly (CycloneDXHash)[]
  'cyclonedx.licenses': JsonValue
  'cyclonedx.copyright': string
  'cyclonedx.patentAssertions': JsonValue
  'cyclonedx.cpe': string
  'cyclonedx.purl': string
  'cyclonedx.omniborId': readonly (string)[]
  'cyclonedx.swhid': readonly (string)[]
  'cyclonedx.swid': JsonValue
  'cyclonedx.modified': boolean
  'cyclonedx.pedigree': JsonValue
  'cyclonedx.externalReferences': readonly (CycloneDXExternalReference)[]
  'cyclonedx.evidence': JsonValue
  'cyclonedx.releaseNotes': JsonValue
  'cyclonedx.modelCard': JsonValue
  'cyclonedx.data': JsonValue
  'cyclonedx.cryptoProperties': JsonValue
  'cyclonedx.properties': readonly (CycloneDXProperty)[]
  'cyclonedx.tags': readonly (string)[]
  'cyclonedx.signature': JsonValue
  'cyclonedx.purlIsRef': true
  'cyclonedx.parent': string
  'cyclonedx.provides': readonly (string)[]
  'cyclonedx.entry': true
}

const SET = compileOverlaySet(json, MICRO_SBOM_SUBJECT_KINDS)

export const CYCLONEDX_OVERLAY_SPECS: {
  readonly 'cyclonedx.bom': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.bom']> & {
    readonly subject: 'producer'
  }
  readonly 'cyclonedx.type': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.type']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.mime-type': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.mime-type']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.supplier': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.supplier']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.manufacturer': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.manufacturer']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.authors': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.authors']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.author': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.author']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.publisher': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.publisher']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.group': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.group']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.name': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.name']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.version': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.version']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.versionRange': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.versionRange']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.isExternal': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.isExternal']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.description': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.description']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.scope': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.scope']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.hashes': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.hashes']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.licenses': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.licenses']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.copyright': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.copyright']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.patentAssertions': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.patentAssertions']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.cpe': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.cpe']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.purl': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.purl']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.omniborId': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.omniborId']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.swhid': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.swhid']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.swid': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.swid']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.modified': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.modified']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.pedigree': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.pedigree']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.externalReferences': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.externalReferences']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.evidence': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.evidence']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.releaseNotes': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.releaseNotes']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.modelCard': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.modelCard']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.data': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.data']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.cryptoProperties': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.cryptoProperties']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.properties': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.properties']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.tags': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.tags']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.signature': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.signature']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.purlIsRef': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.purlIsRef']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.parent': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.parent']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.provides': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.provides']> & {
    readonly subject: 'producerPackage'
  }
  readonly 'cyclonedx.entry': GraphOverlaySpec<CycloneDXOverlayValues['cyclonedx.entry']> & {
    readonly subject: 'producerPackage'
  }
} = {
  'cyclonedx.bom': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.bom'),
  },
  'cyclonedx.type': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.type'),
  },
  'cyclonedx.mime-type': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.mime-type'),
  },
  'cyclonedx.supplier': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.supplier'),
  },
  'cyclonedx.manufacturer': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.manufacturer'),
  },
  'cyclonedx.authors': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.authors'),
  },
  'cyclonedx.author': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.author'),
  },
  'cyclonedx.publisher': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.publisher'),
  },
  'cyclonedx.group': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.group'),
  },
  'cyclonedx.name': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.name'),
  },
  'cyclonedx.version': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.version'),
  },
  'cyclonedx.versionRange': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.versionRange'),
  },
  'cyclonedx.isExternal': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.isExternal'),
  },
  'cyclonedx.description': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.description'),
  },
  'cyclonedx.scope': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.scope'),
  },
  'cyclonedx.hashes': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.hashes'),
  },
  'cyclonedx.licenses': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.licenses'),
  },
  'cyclonedx.copyright': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.copyright'),
  },
  'cyclonedx.patentAssertions': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.patentAssertions'),
  },
  'cyclonedx.cpe': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.cpe'),
  },
  'cyclonedx.purl': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.purl'),
  },
  'cyclonedx.omniborId': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.omniborId'),
  },
  'cyclonedx.swhid': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.swhid'),
  },
  'cyclonedx.swid': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.swid'),
  },
  'cyclonedx.modified': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.modified'),
  },
  'cyclonedx.pedigree': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.pedigree'),
  },
  'cyclonedx.externalReferences': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.externalReferences'),
  },
  'cyclonedx.evidence': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.evidence'),
  },
  'cyclonedx.releaseNotes': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.releaseNotes'),
  },
  'cyclonedx.modelCard': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.modelCard'),
  },
  'cyclonedx.data': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.data'),
  },
  'cyclonedx.cryptoProperties': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.cryptoProperties'),
  },
  'cyclonedx.properties': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.properties'),
  },
  'cyclonedx.tags': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.tags'),
  },
  'cyclonedx.signature': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.signature'),
  },
  'cyclonedx.purlIsRef': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.purlIsRef'),
  },
  'cyclonedx.parent': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.parent'),
  },
  'cyclonedx.provides': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.provides'),
  },
  'cyclonedx.entry': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: graphOverlayType(SET, 'cyclonedx.entry'),
  },
}
