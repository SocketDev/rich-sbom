import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants } from 'node:zlib'

import { isJsonObject } from '@socketsecurity/micrograph/canonical-json'
import { exportCycloneDX } from '@socketsecurity/micrograph/cyclonedx-export'
import { CYCLONEDX_OVERLAY_DECLARATIONS } from '@socketsecurity/micrograph/cyclonedx-overlays'
import { addCycloneDX, cycloneDXPurl } from '@socketsecurity/micrograph/cyclonedx-read'
import { microSBOMMacrograph } from '@socketsecurity/micrograph/macrograph'
import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { MICRO_SBOM_OVERLAY_DECLARATIONS, defineGraphOverlayRegistry } from '@socketsecurity/micrograph/overlay-registry'
import { exportSPDX } from '@socketsecurity/micrograph/spdx-export'
import { SPDX_OVERLAY_DECLARATIONS } from '@socketsecurity/micrograph/spdx-overlays'
import { addSPDX } from '@socketsecurity/micrograph/spdx-read'
import { MicroSBOMStore } from '@socketsecurity/micrograph/store'

import type { ExecFileSyncOptions } from 'node:child_process'
import type { CycloneDXExportOptions } from '@socketsecurity/micrograph/cyclonedx-export'
import type { GraphOverlayValues } from '@socketsecurity/micrograph/overlay-registry'
import type { SPDXExportOptions } from '@socketsecurity/micrograph/spdx-export'

type Values = GraphOverlayValues<typeof SIZES_REGISTRY>
export type SizesOverlays = MicroSBOMOverlays<string, Values>
type Pinned = { readonly url: string; readonly sha256: string }
export type SizesFormat = 'cyclonedx' | 'spdx'
export type SizesJson = readonly [SizesFormat, unknown]

type SizesInput = Pinned & {
  readonly name: string
  readonly format: SizesFormat
  readonly generator: string
}

const SIZES_INPUTS: readonly SizesInput[] = [
  {
    name: 'minikube 1.23.1',
    format: 'cyclonedx',
    generator: 'cyclonedx-gomod, a development build',
    url: 'https://raw.githubusercontent.com/CycloneDX/cyclonedx-gomod/d304d8972498c45eaa8c3ba4eb2fc7946f56a0ab/examples/mod_minikube-v1.23.1.bom.json',
    sha256: 'a6fe943bd71f02152437aa650a339dd3a6cabbd08b6844bbd04be46a46877053',
  },
  {
    name: 'juice-shop 14.1.1',
    format: 'cyclonedx',
    generator: 'cyclonedx-npm 3.1.0',
    url: 'https://raw.githubusercontent.com/CycloneDX/cyclonedx-node-npm/06fa12e65ddfaea6fc17ebaf99ce0a99e412e8e4/demo/juice-shop/example-results/flat/bom.1.6.json',
    sha256: '09f08e03366114a8e1a64781bec34379b93c293acddcbeb3a41c4004cc5a8ce3',
  },
  {
    name: 'camel 4.25.0-SNAPSHOT',
    format: 'cyclonedx',
    generator: 'cyclonedx-maven-plugin 2.9.3',
    url: 'https://raw.githubusercontent.com/apache/camel/53a79d98d8f97af2990b85b53a983da2fc9f6c1a/camel-sbom/camel-sbom.json',
    sha256: '7ec1132dbac81035e731808e3ad2a6115ad34046d9b34d06de47c67a22b7e980',
  },
  {
    name: 'spdx-gradle-plugin 0.14.0',
    format: 'spdx',
    generator: 'spdx-gradle-plugin',
    url: 'https://raw.githubusercontent.com/spdx/spdx-gradle-plugin/209e21f5ba0ea15b0b260f71b18d86c5ce554949/example.spdx.json',
    sha256: 'be5c874cde78bf651510165405d2b85256c3aec3dedb5e7a6cafd4c5d105b585',
  },
]

const CYCLONEDX_CLI_VERSION = '0.33.1'
// By platform, each release asset's name suffix and SHA-256.
const CYCLONEDX_CLI: { readonly [platform: string]: readonly [string, string] } = {
  'darwin-arm64': ['osx-arm64', '750c148780154833f6401f9067d08c5a4c31567b6ee3c26c062c3a95c62d741c'],
  'darwin-x64': ['osx-x64', '0ea92306fc7d7c30ed112a7463781a200585a3bf1cdaf77229181c5aabd1d4b6'],
  'linux-arm64': ['linux-arm64', 'b2e9fdf9665ef49868a2ec012171c6e785dcd69745bc5869e53e4f4bfb096a5f'],
  'linux-x64': ['linux-x64', 'bfc8b2538da86fe239bc53658bbb63c1c8c510a293c1e6891aa5bea5d3c58746'],
}

const SPDX_TOOLS_JAVA_VERSION = '2.0.7'
const SPDX_TOOLS_JAVA: Pinned = {
  url: `https://repo1.maven.org/maven2/org/spdx/tools-java/${SPDX_TOOLS_JAVA_VERSION}/tools-java-${SPDX_TOOLS_JAVA_VERSION}-jar-with-dependencies.jar`,
  sha256: 'bf99a8b2ffbea238c1451c6b4be568870f18b4aac93d0dbff755f2b0b7ce43f3',
}

export const SIZES_REGISTRY = defineGraphOverlayRegistry({
  ...MICRO_SBOM_OVERLAY_DECLARATIONS,
  ...CYCLONEDX_OVERLAY_DECLARATIONS,
  ...SPDX_OVERLAY_DECLARATIONS,
})

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

// A cross-format export carries a package's name, version and purl.
function cycloneDXOptions(overlays: SizesOverlays): CycloneDXExportOptions {
  return {
    package: ({ node, producer, id }) => {
      const subject = [producer, node]
      const externalRefs = overlays.get('spdx.externalRefs', subject)
      const refs = Array.isArray(externalRefs) ? externalRefs : []
      const purl = refs
        .filter(isJsonObject)
        .filter(ref => ref['referenceType'] === 'purl')
        .map(ref => text(ref['referenceLocator']))
        .find(locator => locator !== undefined)
      const version = overlays.get('spdx.versionInfo', subject)
      return {
        type: 'library',
        name: overlays.get('spdx.name', subject) ?? id,
        ...(version === undefined ? {} : { version }),
        ...(purl === undefined ? {} : { purl }),
      }
    },
    member: ({ key }) => ({ type: 'application', name: key }),
  }
}

function spdxOptions(overlays: SizesOverlays, name: string): SPDXExportOptions {
  return {
    document: () => ({
      name,
      documentNamespace: `urn:micrograph-sizes:${encodeURIComponent(name)}`,
      creationInfo: { created: '2000-01-01T00:00:00Z', creators: ['Tool: micrograph'] },
    }),
    package: ({ node, producer, id }) => {
      const version = overlays.get('cyclonedx.version', [producer, node])
      const purl = cycloneDXPurl(overlays, [producer, node], id)
      return {
        SPDXID: `SPDXRef-${node}`,
        name: overlays.get('cyclonedx.name', [producer, node]) ?? id,
        ...(version === undefined ? {} : { versionInfo: version }),
        ...(purl === undefined
          ? {}
          : { externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: purl }] }),
      }
    },
    member: ({ node, key }) => ({ SPDXID: `SPDXRef-${node}`, name: key }),
  }
}

type Written = {
  readonly micrograph: string
  readonly macrograph: string
  readonly cycloneDX: string
  readonly cycloneDXVersion: string
  readonly spdx: string
}

/** An input's overlays as built, and its producer. */
export async function sizesBuilt([format, json]: SizesJson): Promise<{ overlays: SizesOverlays; producer: number }> {
  const overlays: SizesOverlays = new MicroSBOMOverlays(new MicroSBOMStore((id: string) => id), SIZES_REGISTRY)
  const producer = await (format === 'spdx' ? addSPDX(overlays, json) : addCycloneDX(overlays, json))
  return { overlays, producer }
}

export async function sizesMicrograph(overlays: SizesOverlays): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of overlays.chunks()) {
    chunks.push(chunk)
  }
  return chunks.join('')
}

async function written(name: string, format: SizesFormat, json: unknown): Promise<Written> {
  const { overlays, producer } = await sizesBuilt([format, json])
  const boms = await exportCycloneDX(overlays, producer, cycloneDXOptions(overlays))
  const documents = await exportSPDX(overlays, producer, spdxOptions(overlays, name))
  if (boms.length !== 1 || documents.length !== 1) {
    throw new Error(`${name} exports as ${boms.length} BOMs and ${documents.length} SPDX documents, not one`)
  }
  const [bom] = boms
  const [document] = documents
  const cycloneDXVersion = text(bom?.['specVersion'])
  if (cycloneDXVersion === undefined) {
    throw new Error(`${name}: the CycloneDX export has no specVersion`)
  }
  return {
    micrograph: await sizesMicrograph(overlays),
    macrograph: JSON.stringify(await microSBOMMacrograph(overlays)),
    cycloneDX: JSON.stringify(bom),
    cycloneDXVersion,
    spdx: JSON.stringify(document),
  }
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function short(data: string): string {
  return sha256(data).slice(0, 16)
}

// The table's inputs that live in this repository: this file, and the writers' output on fixtures.
export async function sizesFingerprint(fixtures: readonly (readonly [SizesFormat, unknown])[]): Promise<string> {
  const hashes = [sha256(readFileSync(fileURLToPath(import.meta.url)))]
  for (const [format, json] of fixtures) {
    const forms = await written(format, format, json)
    hashes.push(...[forms.micrograph, forms.macrograph, forms.cycloneDX, forms.spdx].map(sha256))
  }
  return short(hashes.join('\n'))
}

async function download(cache: string, file: string, { url, sha256: expected }: Pinned): Promise<string> {
  const path = join(cache, file)
  if (!existsSync(path) || sha256(readFileSync(path)) !== expected) {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`${url}: HTTP ${response.status}`)
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (sha256(bytes) !== expected) {
      throw new Error(`${url}: SHA-256 ${sha256(bytes)}, not ${expected}`)
    }
    writeFileSync(path, bytes)
    chmodSync(path, 0o755)
  }
  return path
}

async function inputJson(cache: string, input: SizesInput, at: number): Promise<unknown> {
  return JSON.parse(readFileSync(await download(cache, `input-${at}.json`, input), 'utf8'))
}

/** The table's inputs, each fetched once into `cache`. */
export async function sizesInputs(cache: string): Promise<SizesJson[]> {
  mkdirSync(cache, { recursive: true })
  const inputs: SizesJson[] = []
  for (const [at, input] of SIZES_INPUTS.entries()) {
    inputs.push([input.format, await inputJson(cache, input, at)])
  }
  return inputs
}

const QUIET: ExecFileSyncOptions = { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 30 }

type Size = { readonly raw: number; readonly brotli: number }
type Row = { readonly input: SizesInput; readonly sizes: readonly Size[] }

function sizeOf(bytes: Buffer): Size {
  return {
    raw: bytes.length,
    brotli: brotliCompressSync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }).length,
  }
}

async function rowOf(cache: string, tools: { cli: string; jar: string }, input: SizesInput, at: number): Promise<Row> {
  const forms = await written(input.name, input.format, await inputJson(cache, input, at))
  const cdxJson = join(cache, `out-${at}.cdx.json`)
  const cdxXml = join(cache, `out-${at}.cdx.xml`)
  const spdxJson = join(cache, `out-${at}.spdx.json`)
  const tagValue = join(cache, `out-${at}.spdx`)
  rmSync(cdxXml, { force: true })
  rmSync(tagValue, { force: true })
  writeFileSync(cdxJson, forms.cycloneDX)
  writeFileSync(spdxJson, forms.spdx)
  execFileSync(tools.cli, [
    'convert',
    '--input-file', cdxJson,
    '--input-format', 'json',
    '--output-file', cdxXml,
    '--output-format', 'xml',
    '--output-version', `v${forms.cycloneDXVersion.replace('.', '_')}`,
  ], QUIET)
  execFileSync('java', ['-jar', tools.jar, 'Convert', spdxJson, tagValue], QUIET)
  return {
    input,
    sizes: [
      Buffer.from(forms.micrograph),
      Buffer.from(forms.macrograph),
      Buffer.from(forms.cycloneDX),
      readFileSync(cdxXml),
      Buffer.from(forms.spdx),
      readFileSync(tagValue),
    ].map(sizeOf),
  }
}

const COLUMNS: readonly { readonly title: string; readonly format?: SizesFormat }[] = [
  { title: 'micrograph' },
  { title: 'macrograph' },
  { title: 'CycloneDX JSON', format: 'cyclonedx' },
  { title: 'CycloneDX XML', format: 'cyclonedx' },
  { title: 'SPDX JSON', format: 'spdx' },
  { title: 'SPDX tag-value', format: 'spdx' },
]

function kB(bytes: number): string {
  const kilobytes = (bytes / 1e3).toFixed(1)
  return Number(kilobytes) >= 1000 ? `${(bytes / 1e6).toFixed(2)} MB` : `${kilobytes} kB`
}

function tableOf(rows: readonly Row[]): string {
  return [
    `| Input | ${COLUMNS.map(({ title }) => title).join(' | ')} |`,
    `|---|${COLUMNS.map(() => '---:').join('|')}|`,
    ...rows.map(({ input, sizes }) =>
      `| [${input.name}](${input.url}) (${input.generator}) | ${sizes
        .map(({ raw, brotli }, at) => {
          const cell = `${kB(raw)} / ${kB(brotli)}`
          const format = COLUMNS[at]?.format
          return format !== undefined && format !== input.format ? `*${cell}*` : cell
        })
        .join(' | ')} |`,
    ),
    '',
    `Raw / brotli quality 11. JSON without whitespace; XML by cyclonedx-cli ${CYCLONEDX_CLI_VERSION}, tag-value by SPDX tools-java ${SPDX_TOOLS_JAVA_VERSION}; italic: the other format, carrying each package's name, version and purl.`,
  ].join('\n')
}

// The second hash is the table's own, so an edit by hand shows.
const MARKED = /<!-- sizes ([0-9a-f]{16}) ([0-9a-f]{16}) -->\n([^]*?)<!-- \/sizes -->/

export function readmeSizes(readme: string): { fingerprint: string; edited: boolean } | undefined {
  const [, fingerprint, table, body] = MARKED.exec(readme) ?? []
  if (fingerprint === undefined || table === undefined || body === undefined) {
    return undefined
  }
  return { fingerprint, edited: short(body) !== table }
}

export async function writeSizes(readme: string, cache: string, fingerprint: string): Promise<void> {
  mkdirSync(cache, { recursive: true })
  const platform = `${process.platform}-${process.arch}`
  const pinned = CYCLONEDX_CLI[platform]
  if (pinned === undefined) {
    throw new Error(`No cyclonedx-cli build is pinned for ${platform}`)
  }
  const [suffix, cliSha256] = pinned
  const cliUrl = `https://github.com/CycloneDX/cyclonedx-cli/releases/download/v${CYCLONEDX_CLI_VERSION}/cyclonedx-${suffix}`
  const tools = {
    cli: await download(cache, `cyclonedx-${CYCLONEDX_CLI_VERSION}`, { url: cliUrl, sha256: cliSha256 }),
    jar: await download(cache, `tools-java-${SPDX_TOOLS_JAVA_VERSION}.jar`, SPDX_TOOLS_JAVA),
  }
  const rows: Row[] = []
  for (const [at, input] of SIZES_INPUTS.entries()) {
    rows.push(await rowOf(cache, tools, input, at))
  }
  const current = readFileSync(readme, 'utf8')
  if (!MARKED.test(current)) {
    throw new Error(`${readme} has no sizes markers`)
  }
  const body = `${tableOf(rows)}\n`
  writeFileSync(readme, current.replace(MARKED, () => `<!-- sizes ${fingerprint} ${short(body)} -->\n${body}<!-- /sizes -->`))
}
