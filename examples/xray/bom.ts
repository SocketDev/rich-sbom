import type { CycloneDXJsonObject } from '@socketsecurity/micrograph/cyclonedx-bom'

export type Ecosystem = 'golang' | 'npm' | 'maven'

export type BomShape = { readonly ecosystem: Ecosystem; readonly components: number; readonly dependsOn: number }

export const SHAPES: readonly BomShape[] = [
  { ecosystem: 'golang', components: 200, dependsOn: 3.2 },
  { ecosystem: 'npm', components: 1300, dependsOn: 1.6 },
  { ecosystem: 'maven', components: 5000, dependsOn: 3.7 },
]

export const SEED = 7

const SYLLABLES = ['lum', 'vex', 'tor', 'quil', 'bram', 'zen', 'kor', 'fyn', 'ard', 'mel', 'ost', 'pry', 'sil', 'dra', 'wen', 'gal', 'nim', 'cor', 'tal', 'rho', 'ves', 'ul', 'bex', 'ryn']
const ROLES = ['core', 'utils', 'parser', 'http', 'codec', 'cli', 'config', 'stream', 'cache', 'log', 'test', 'types', 'pool', 'auth', 'retry', 'yaml', 'json', 'grpc']
const LICENCES: readonly [id: string, weight: number][] = [
  ['MIT', 45],
  ['Apache-2.0', 25],
  ['BSD-3-Clause', 10],
  ['ISC', 9],
  ['BSD-2-Clause', 4],
  ['MPL-2.0', 2],
]
const LICENCE_WEIGHT = LICENCES.reduce((sum, [, weight]) => sum + weight, 0)
const UNLICENSED = 0.05

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Package = { readonly group: string; readonly name: string; readonly version: string; readonly licence: string | undefined; readonly description: string }

/** A seeded, synthetic CycloneDX 1.6 BOM of an application and its dependency graph. */
export function syntheticBom(shape: BomShape, seed = SEED): CycloneDXJsonObject {
  const next = mulberry32(seed * 7919 + shape.components)
  const pick = <T>(list: readonly T[]): T => {
    const item = list[Math.floor(next() * list.length)]
    if (item === undefined) {
      throw new Error('Picked from an empty list')
    }
    return item
  }
  const hex = (length: number) => Array.from({ length }, () => Math.floor(next() * 16).toString(16)).join('')
  const word = () => pick(SYLLABLES) + pick(SYLLABLES)
  const licence = (): string | undefined => {
    if (next() < UNLICENSED) {
      return undefined
    }
    let target = next() * LICENCE_WEIGHT
    return (LICENCES.find(([, weight]) => (target -= weight) < 0) ?? LICENCES[0])?.[0]
  }
  const groups = Array.from({ length: Math.max(4, Math.round(shape.components / 25)) }, word)
  const seen = new Set<string>()
  const packages: Package[] = []
  while (packages.length < shape.components) {
    const group = shape.ecosystem === 'npm' && next() < 0.7 ? '' : pick(groups)
    const name = `${word()}-${pick(ROLES)}`
    if (seen.has(`${group}/${name}`)) {
      continue
    }
    seen.add(`${group}/${name}`)
    const version = `${Math.floor(next() * 5)}.${Math.floor(next() * 30)}.${Math.floor(next() * 12)}`
    packages.push({ group, name, version, licence: licence(), description: `The ${pick(ROLES)} of ${name}` })
  }
  const app: Package = { group: shape.ecosystem === 'npm' ? '' : pick(groups), name: `${word()}-app`, version: '1.0.0', licence: 'Apache-2.0', description: 'The application' }
  const appRef = refOf(shape.ecosystem, app)
  const refs = packages.map(pkg => (shape.ecosystem === 'npm' ? `${app.name}@${app.version}|${npmName(pkg)}@${pkg.version}` : refOf(shape.ecosystem, pkg)))
  const dependsOn = graph(shape, next)
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: `urn:uuid:${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`,
    version: 1,
    metadata: {
      lifecycles: [{ phase: 'build' }],
      tools: { components: [{ type: 'application', name: 'example-bom-generator', version: '1.0.0' }] },
      component: { type: 'application', 'bom-ref': appRef, ...fields(shape.ecosystem, app, hex) },
    },
    components: packages.map((pkg, at) => ({ type: 'library', 'bom-ref': refs[at] ?? '', ...fields(shape.ecosystem, pkg, hex) })),
    dependencies: [
      { ref: appRef, dependsOn: (dependsOn.get(-1) ?? []).map(at => refs[at] ?? '') },
      ...refs.map((ref, at) => ({ ref, dependsOn: (dependsOn.get(at) ?? []).map(to => refs[to] ?? '') })),
    ],
  }
}

function purlOf(ecosystem: Ecosystem, { group, name, version }: Package): string {
  switch (ecosystem) {
    case 'golang':
      return `pkg:golang/${group}.example/${name}@v${version}`
    case 'npm':
      return `pkg:npm/${group ? `%40${group}/` : ''}${name}@${version}`
    case 'maven':
      return `pkg:maven/org.${group}/${name}@${version}?type=jar`
  }
}

function npmName({ group, name }: Package): string {
  return group ? `@${group}/${name}` : name
}

function refOf(ecosystem: Ecosystem, pkg: Package): string {
  return ecosystem === 'golang' ? `${purlOf(ecosystem, pkg)}?type=module` : purlOf(ecosystem, pkg)
}

function fields(ecosystem: Ecosystem, pkg: Package, hex: (length: number) => string): CycloneDXJsonObject {
  const licenses = pkg.licence === undefined ? {} : { licenses: [{ license: ecosystem === 'maven' ? { id: pkg.licence, url: `https://licenses.example/${pkg.licence}` } : { id: pkg.licence } }] }
  const site = `https://${pkg.group || pkg.name}.example`
  switch (ecosystem) {
    case 'golang':
      return {
        name: `${pkg.group}.example/${pkg.name}`,
        version: `v${pkg.version}`,
        scope: 'required',
        hashes: [{ alg: 'SHA-256', content: hex(64) }],
        ...licenses,
        purl: `${purlOf(ecosystem, pkg)}?type=module&goos=linux&goarch=amd64`,
        externalReferences: [{ type: 'vcs', url: `https://vcs.example/${pkg.group}/${pkg.name}` }],
      }
    case 'npm':
      return {
        name: pkg.name,
        ...(pkg.group ? { group: `@${pkg.group}` } : {}),
        version: pkg.version,
        author: `The ${pkg.group || pkg.name} authors`,
        description: pkg.description,
        ...licenses,
        purl: purlOf(ecosystem, pkg),
        externalReferences: [
          {
            type: 'distribution',
            url: `https://registry.example/${pkg.group ? `@${pkg.group}/` : ''}${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`,
            hashes: [{ alg: 'SHA-512', content: hex(128) }],
            comment: 'as resolved',
          },
          { type: 'vcs', url: `git+https://vcs.example/${pkg.group || pkg.name}/${pkg.name}.git` },
          { type: 'issue-tracker', url: `https://vcs.example/${pkg.group || pkg.name}/${pkg.name}/issues` },
          { type: 'website', url: `${site}/${pkg.name}#readme` },
        ],
        properties: [{ name: 'cdx:npm:package:path', value: `node_modules/${npmName(pkg)}` }],
      }
    case 'maven':
      return {
        publisher: `The ${pkg.group} project`,
        group: `org.${pkg.group}`,
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        hashes: [
          { alg: 'MD5', content: hex(32) },
          { alg: 'SHA-1', content: hex(40) },
          { alg: 'SHA-256', content: hex(64) },
          { alg: 'SHA-512', content: hex(128) },
        ],
        ...licenses,
        purl: purlOf(ecosystem, pkg),
        externalReferences: [
          { type: 'website', url: `${site}/${pkg.name}` },
          { type: 'issue-tracker', url: `https://issues.example/${pkg.group}` },
          { type: 'vcs', url: `https://vcs.example/${pkg.group}/${pkg.name}` },
        ],
      }
  }
}

// Each package depends on later ones: some near, making long chains, most
// skewed to the end, where shared leaves collect many dependents. -1 is the app.
function graph(shape: BomShape, next: () => number): Map<number, number[]> {
  const n = shape.components
  const out = new Map<number, Set<number>>()
  const add = (from: number, to: number) => out.set(from, (out.get(from) ?? new Set()).add(to))
  const direct = Math.max(3, Math.round(n * 0.04))
  for (let at = 0; at < direct; at++) {
    add(-1, at)
  }
  const leaves = Math.round(n * 0.9)
  for (let from = 0; from < leaves; from++) {
    const many = Math.floor(shape.dependsOn * 2 * next())
    for (let k = 0; k < many; k++) {
      const span = n - 1 - from
      const to = next() < 0.3 ? from + 1 + Math.floor(next() * Math.min(span, 20)) : n - 1 - Math.floor(span * next() ** 3)
      add(from, to)
    }
  }
  const depended = new Set([...out.values()].flatMap(set => [...set]))
  for (let at = direct; at < n; at++) {
    if (!depended.has(at)) {
      add(Math.max(0, at - 1 - Math.floor(next() * 30)), at)
    }
  }
  return new Map([...out].map(([from, to]) => [from, [...to].sort((a, b) => a - b)]))
}
