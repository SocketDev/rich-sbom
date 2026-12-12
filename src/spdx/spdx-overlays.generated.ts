// Generated from spdx-overlays.json by `pnpm run generate`.

import { graphRegistryDeclaration, graphTypeDeclaration } from '../overlay/overlay-type-declarations.js'

import type { GraphDeclaredValue, GraphRegistryValues } from '../overlay/overlay-type-declarations.js'

const SPDX_PRIMARY_PACKAGE_PURPOSE = graphTypeDeclaration({ type: 'enum', values: ['OTHER', 'INSTALL', 'ARCHIVE', 'FIRMWARE', 'APPLICATION', 'FRAMEWORK', 'LIBRARY', 'CONTAINER', 'SOURCE', 'DEVICE', 'OPERATING-SYSTEM', 'FILE'] })

export type SPDXPrimaryPackagePurpose = GraphDeclaredValue<typeof SPDX_PRIMARY_PACKAGE_PURPOSE>

export const SPDX_PRIMARY_PACKAGE_PURPOSE_VALUES = SPDX_PRIMARY_PACKAGE_PURPOSE.values

export const SPDX_OVERLAY_DECLARATIONS = graphRegistryDeclaration({
  'spdx.document': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: { type: 'map', values: { type: 'json' } },
  },
  'spdx.relationships': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'json' } },
  },
  'spdx.annotations': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'spdx.attributionTexts': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'spdx.builtDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.checksums': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'spdx.comment': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.copyrightText': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.description': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.downloadLocation': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.externalRefs': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'spdx.filesAnalyzed': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'boolean' },
  },
  'spdx.hasFiles': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'spdx.homepage': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.licenseComments': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.licenseConcluded': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.licenseDeclared': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.licenseInfoFromFiles': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'spdx.name': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.originator': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.packageFileName': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.packageVerificationCode': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'spdx.primaryPackagePurpose': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'primaryPackagePurpose', value: SPDX_PRIMARY_PACKAGE_PURPOSE },
  },
  'spdx.releaseDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.sourceInfo': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.summary': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.supplier': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.validUntilDate': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.versionInfo': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'spdx.dependencies': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'json' } },
  },
})

export type SPDXOverlayValues = GraphRegistryValues<typeof SPDX_OVERLAY_DECLARATIONS>
