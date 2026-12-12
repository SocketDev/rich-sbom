// Generated from cyclonedx-overlays.json by `pnpm run generate`.

import { graphRegistryDeclaration, graphTypeDeclaration } from '../overlay/overlay-type-declarations.js'

import type { GraphDeclaredValue, GraphRegistryValues } from '../overlay/overlay-type-declarations.js'

const CYCLONE_DX_COMPONENT_TYPE = graphTypeDeclaration({ type: 'enum', values: ['application', 'framework', 'library', 'container', 'platform', 'operating-system', 'device', 'device-driver', 'firmware', 'file', 'machine-learning-model', 'data', 'cryptographic-asset'] })

export type CycloneDXComponentType = GraphDeclaredValue<typeof CYCLONE_DX_COMPONENT_TYPE>

export const CYCLONE_DX_COMPONENT_TYPE_VALUES = CYCLONE_DX_COMPONENT_TYPE.values

const CYCLONE_DX_COMPONENT_SCOPE = graphTypeDeclaration({ type: 'enum', values: ['required', 'optional', 'excluded'] })

export type CycloneDXComponentScope = GraphDeclaredValue<typeof CYCLONE_DX_COMPONENT_SCOPE>

export const CYCLONE_DX_COMPONENT_SCOPE_VALUES = CYCLONE_DX_COMPONENT_SCOPE.values

const CYCLONE_DX_HASH_ALG = graphTypeDeclaration({ type: 'enum', values: ['MD5', 'SHA-1', 'SHA-256', 'SHA-384', 'SHA-512', 'SHA3-256', 'SHA3-384', 'SHA3-512', 'BLAKE2b-256', 'BLAKE2b-384', 'BLAKE2b-512', 'BLAKE3', 'Streebog-256', 'Streebog-512'] })

export type CycloneDXHashAlg = GraphDeclaredValue<typeof CYCLONE_DX_HASH_ALG>

export const CYCLONE_DX_HASH_ALG_VALUES = CYCLONE_DX_HASH_ALG.values

const CYCLONE_DX_HASH = graphTypeDeclaration({
  type: 'object',
  properties: {
    alg: { type: 'ref', name: 'hashAlg', value: CYCLONE_DX_HASH_ALG },
    content: {
      type: 'union',
      alternatives: {
        hex: { type: 'hex' },
        string: { type: 'string' },
      },
    },
  },
  required: ['alg', 'content'],
})

export type CycloneDXHash = GraphDeclaredValue<typeof CYCLONE_DX_HASH>

const CYCLONE_DX_EXTERNAL_REFERENCE_TYPE = graphTypeDeclaration({ type: 'enum', values: ['vcs', 'issue-tracker', 'website', 'advisories', 'bom', 'mailing-list', 'social', 'chat', 'documentation', 'support', 'source-distribution', 'distribution', 'distribution-intake', 'license', 'build-meta', 'build-system', 'release-notes', 'security-contact', 'model-card', 'log', 'configuration', 'evidence', 'formulation', 'attestation', 'threat-model', 'adversary-model', 'risk-assessment', 'vulnerability-assertion', 'exploitability-statement', 'pentest-report', 'static-analysis-report', 'dynamic-analysis-report', 'runtime-analysis-report', 'component-analysis-report', 'maturity-report', 'certification-report', 'codified-infrastructure', 'quality-metrics', 'poam', 'electronic-signature', 'digital-signature', 'rfc-9116', 'patent', 'patent-family', 'patent-assertion', 'citation', 'other'] })

export type CycloneDXExternalReferenceType = GraphDeclaredValue<typeof CYCLONE_DX_EXTERNAL_REFERENCE_TYPE>

export const CYCLONE_DX_EXTERNAL_REFERENCE_TYPE_VALUES = CYCLONE_DX_EXTERNAL_REFERENCE_TYPE.values

const CYCLONE_DX_PROPERTY = graphTypeDeclaration({
  type: 'object',
  properties: {
    name: { type: 'string' },
    value: { type: 'string' },
  },
})

export type CycloneDXProperty = GraphDeclaredValue<typeof CYCLONE_DX_PROPERTY>

const CYCLONE_DX_EXTERNAL_REFERENCE = graphTypeDeclaration({
  type: 'object',
  properties: {
    url: { type: 'string' },
    comment: { type: 'string' },
    type: { type: 'ref', name: 'externalReferenceType', value: CYCLONE_DX_EXTERNAL_REFERENCE_TYPE },
    hashes: { type: 'list', items: { type: 'ref', name: 'hash', value: CYCLONE_DX_HASH } },
    properties: { type: 'list', items: { type: 'ref', name: 'property', value: CYCLONE_DX_PROPERTY } },
  },
  required: ['url', 'type'],
})

export type CycloneDXExternalReference = GraphDeclaredValue<typeof CYCLONE_DX_EXTERNAL_REFERENCE>

const CYCLONE_DX_ORGANIZATIONAL_CONTACT = graphTypeDeclaration({
  type: 'object',
  properties: {
    'bom-ref': { type: 'string' },
    name: { type: 'string' },
    email: { type: 'string' },
    phone: { type: 'string' },
  },
})

export type CycloneDXOrganizationalContact = GraphDeclaredValue<typeof CYCLONE_DX_ORGANIZATIONAL_CONTACT>

const CYCLONE_DX_POSTAL_ADDRESS = graphTypeDeclaration({
  type: 'object',
  properties: {
    'bom-ref': { type: 'string' },
    country: { type: 'string' },
    region: { type: 'string' },
    locality: { type: 'string' },
    postOfficeBoxNumber: { type: 'string' },
    postalCode: { type: 'string' },
    streetAddress: { type: 'string' },
  },
})

export type CycloneDXPostalAddress = GraphDeclaredValue<typeof CYCLONE_DX_POSTAL_ADDRESS>

const CYCLONE_DX_ORGANIZATIONAL_ENTITY = graphTypeDeclaration({
  type: 'object',
  properties: {
    'bom-ref': { type: 'string' },
    name: { type: 'string' },
    address: { type: 'ref', name: 'postalAddress', value: CYCLONE_DX_POSTAL_ADDRESS },
    url: { type: 'list', items: { type: 'string' } },
    contact: { type: 'list', items: { type: 'ref', name: 'organizationalContact', value: CYCLONE_DX_ORGANIZATIONAL_CONTACT } },
  },
})

export type CycloneDXOrganizationalEntity = GraphDeclaredValue<typeof CYCLONE_DX_ORGANIZATIONAL_ENTITY>

export const CYCLONEDX_OVERLAY_DECLARATIONS = graphRegistryDeclaration({
  'cyclonedx.bom': {
    subject: 'producer',
    repeatable: false,
    written: true,
    value: { type: 'map', values: { type: 'json' } },
  },
  'cyclonedx.type': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'componentType', value: CYCLONE_DX_COMPONENT_TYPE },
  },
  'cyclonedx.mime-type': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.supplier': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'organizationalEntity', value: CYCLONE_DX_ORGANIZATIONAL_ENTITY },
  },
  'cyclonedx.manufacturer': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'organizationalEntity', value: CYCLONE_DX_ORGANIZATIONAL_ENTITY },
  },
  'cyclonedx.authors': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'ref', name: 'organizationalContact', value: CYCLONE_DX_ORGANIZATIONAL_CONTACT } },
  },
  'cyclonedx.author': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.publisher': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.group': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.name': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.version': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.versionRange': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.isExternal': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'boolean' },
  },
  'cyclonedx.description': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.scope': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'componentScope', value: CYCLONE_DX_COMPONENT_SCOPE },
  },
  'cyclonedx.hashes': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'ref', name: 'hash', value: CYCLONE_DX_HASH } },
  },
  'cyclonedx.licenses': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.copyright': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.patentAssertions': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.cpe': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.purl': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.omniborId': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'cyclonedx.swhid': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'cyclonedx.swid': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.modified': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'boolean' },
  },
  'cyclonedx.pedigree': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.externalReferences': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'ref', name: 'externalReference', value: CYCLONE_DX_EXTERNAL_REFERENCE } },
  },
  'cyclonedx.evidence': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.releaseNotes': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.modelCard': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.data': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.cryptoProperties': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.properties': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'ref', name: 'property', value: CYCLONE_DX_PROPERTY } },
  },
  'cyclonedx.tags': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'cyclonedx.signature': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'json' },
  },
  'cyclonedx.purlIsRef': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
  'cyclonedx.parent': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'string' },
  },
  'cyclonedx.provides': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'list', items: { type: 'string' } },
  },
  'cyclonedx.entry': {
    subject: 'producerPackage',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
})

export type CycloneDXOverlayValues = GraphRegistryValues<typeof CYCLONEDX_OVERLAY_DECLARATIONS>
