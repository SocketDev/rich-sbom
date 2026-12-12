import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import { MICRO_SBOM_SUBJECT_KINDS } from '../../src/format/micro-sbom.generated.js'
import { compileOverlaySet, graphSharedType, graphValueCheck } from '../../src/graph/graph-spec.js'
import { MICRO_SBOM_OVERLAYS, defineGraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'
import { ATLAS, ATLAS_HOPS, ATLAS_REACH } from './test-atlas-docs.js'
import { microSBOMSpecAcyclic, microSBOMSpecExtended, microSBOMSpecReadingDirect, microSBOMSpecWithout } from './test-domain.js'
import { canonicalJson } from '../../src/util/canonical-json.js'

import type { GraphSpec, GraphValueType } from '../../src/graph/graph-spec.js'
import type { GraphOverlayDeclaration, GraphOverlayRegistry } from '../../src/overlay/overlay-registry.js'

/** `MICROGRAPH_CORPUS` reads another corpus, such as a larger one the generator wrote. */
const CORPUS_DIR =
  process.env['MICROGRAPH_CORPUS'] ?? fileURLToPath(new URL('../../corpus/', import.meta.url))

export type CorpusFrom = 'docs' | 'reference' | 'construction' | 'snapshot'

export const CORPUS_SPECS: Readonly<Record<string, () => GraphSpec>> = {
  'micro-sbom': () => MICRO_SBOM_SPEC,
  'micro-sbom-without-uses': () => microSBOMSpecWithout('uses'),
  'micro-sbom-without-unreached': () => microSBOMSpecWithout('unreached'),
  'micro-sbom-without-workspace': () => microSBOMSpecWithout('workspace'),
  'micro-sbom-without-reads': () => microSBOMSpecWithout('reads'),
  'micro-sbom-reading-direct': microSBOMSpecReadingDirect,
  'micro-sbom-acyclic': microSBOMSpecAcyclic,
  'micro-sbom-extended': microSBOMSpecExtended,
  atlas: () => ATLAS,
  'atlas-reach': () => ATLAS_REACH,
  'atlas-with-hops': () => ATLAS_HOPS,
}

export function corpusSpec(name: string): GraphSpec {
  const spec = Object.hasOwn(CORPUS_SPECS, name) ? CORPUS_SPECS[name] : undefined
  if (!spec) {
    throw new Error(`The corpus has no spec ${name}`)
  }
  return spec()
}

/** The corpus registries' overlay sets, which every corpus the generator writes copies. */
export const CORPUS_REGISTRY_DIR = fileURLToPath(new URL('../../corpus/registries/', import.meta.url))

function overlaySetRegistry(file: string): GraphOverlayRegistry<Record<string, unknown>> {
  const json: unknown = JSON.parse(readFileSync(join(CORPUS_REGISTRY_DIR, `${file}.json`), 'utf8'))
  const set = compileOverlaySet(json, MICRO_SBOM_SUBJECT_KINDS)
  const registry: Record<string, GraphOverlayDeclaration<unknown>> = { ...MICRO_SBOM_OVERLAYS }
  const checked = (type: GraphValueType) => {
    const check = graphValueCheck(type)
    return (value: unknown): value is unknown => check(value)
  }
  for (const name of set.shared) {
    const value = graphSharedType(set, name)
    registry[name] = { shared: true, value, isValue: checked(value) }
  }
  for (const { name, subject, repeatable, value, written } of set.overlays) {
    registry[name] = { subject, repeatable, value, written, isValue: checked(value) }
  }
  return defineGraphOverlayRegistry(registry)
}

export type CorpusRegistryName = 'micro-sbom' | 'test' | 'example' | 'chunks'

export const CORPUS_REGISTRIES: Readonly<Record<CorpusRegistryName, GraphOverlayRegistry<Record<string, unknown>>>> = {
  'micro-sbom': defineGraphOverlayRegistry(MICRO_SBOM_OVERLAYS),
  test: overlaySetRegistry('test'),
  example: overlaySetRegistry('example'),
  chunks: overlaySetRegistry('chunks'),
}

export function isCorpusRegistryName(name: unknown): name is CorpusRegistryName {
  return typeof name === 'string' && Object.hasOwn(CORPUS_REGISTRIES, name)
}

export function readCorpus(path: string): string {
  return readFileSync(join(CORPUS_DIR, path), 'utf8')
}

export function corpusFiles(directory: string, extension: '.json' | '.jsonl'): string[] {
  return readdirSync(join(CORPUS_DIR, directory))
    .filter(name => name.endsWith(extension))
    .sort()
}

export function corpusLines(path: string): unknown[] {
  return readCorpus(path)
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line))
}

/** A document as text, one record per line, as the examples lay it out. */
export function documentLines(doc: unknown): string {
  if (!isObject(doc)) {
    throw new TypeError('The document is no object')
  }
  const members = Object.entries(doc).map(([key, value]) =>
    Array.isArray(value)
      ? `  ${JSON.stringify(key)}: [\n${value.map(record => `    ${canonicalJson(record)}`).join(',\n')}\n  ]`
      : `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
  )
  return `{\n${members.join(',\n')}\n}\n`
}

/** A document's text as its writer writes it. */
export function compactDocument(text: string): string {
  const doc: unknown = JSON.parse(text)
  if (!isObject(doc)) {
    throw new TypeError('The document is no object')
  }
  const members = Object.entries(doc).map(([key, value]) =>
    `${JSON.stringify(key)}:${Array.isArray(value) ? `[${value.map(record => canonicalJson(record)).join(',')}]` : JSON.stringify(value)}`,
  )
  return `{${members.join(',')}}`
}

export function field(value: unknown, name: string): unknown {
  return isObject(value) ? value[name] : undefined
}

export function text(value: unknown, name: string): string {
  const found = field(value, name)
  if (typeof found !== 'string') {
    throw new Error(`No string ${name} in ${JSON.stringify(value)}`)
  }
  return found
}

export function texts(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`Not a list of strings: ${JSON.stringify(value)}`)
  }
  return value
}

export function positions(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'number')) {
    throw new Error(`Not a list of positions: ${JSON.stringify(value)}`)
  }
  return value
}

export type CorpusHostOverlay = {
  readonly kind: string
  readonly values: readonly (readonly [path: readonly number[], text: string])[]
}

export function corpusHostOverlays(value: unknown): Map<string, CorpusHostOverlay> {
  if (!isObject(value)) {
    throw new Error('A host file is an object')
  }
  return new Map(
    Object.entries(value).map(([name, overlay]) => {
      const values = field(overlay, 'values')
      if (!Array.isArray(values)) {
        throw new Error(`Overlay ${name} has no values`)
      }
      return [
        name,
        {
          kind: text(overlay, 'kind'),
          values: values.map(pair => {
            if (!Array.isArray(pair) || typeof pair[1] !== 'string') {
              throw new Error(`Overlay ${name} has a value that is no [path, text]`)
            }
            return [positions(pair[0]), pair[1]] as const
          }),
        },
      ]
    }),
  )
}
