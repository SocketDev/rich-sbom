import { describe, expect, it } from 'vitest'

import {
  macrographText,
  microSBOMMacrograph,
} from '@socketsecurity/micrograph/macrograph'
import { MICRO_SBOM_SPEC } from '@socketsecurity/micrograph/document'
import { MicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'
import { exportMicroSBOM } from '@socketsecurity/micrograph/micro-sbom-export'
import { importMicroSBOM } from '@socketsecurity/micrograph/micro-sbom-import'
import { validateMicroSBOM } from '@socketsecurity/micrograph/validate'

import { build as composition } from './composition/build.js'
import { build as cycle } from './cycle/build.js'
import { build as dependencyGroups } from './dependency-groups/build.js'
import { build as replacement } from './replacement/build.js'
import { build as sharedType } from './shared-type/build.js'
import { build as singleProject } from './single-project/build.js'
import { build as workspaceModules } from './workspace-modules/build.js'

// One record per line, so a record's index is its line number less its block's first.
async function micrographText<P, Values>(
  overlays: MicroSBOMOverlays<P, Values>,
): Promise<string> {
  const doc = await overlays.document()
  const blocks: string[] = []
  for (const [block, records] of Object.entries(doc)) {
    if (Array.isArray(records) && records.length > 0) {
      const lines: unknown[] = records
      blocks.push(`  ${JSON.stringify(block)}: [\n${lines.map(record => `    ${JSON.stringify(record)}`).join(',\n')}\n  ]`)
    }
  }
  const header = [
    `  "spec": ${JSON.stringify(MICRO_SBOM_SPEC.name)}`,
    `  "version": ${MICRO_SBOM_SPEC.version}`,
  ]
  return `{\n${[...header, ...blocks].join(',\n')}\n}\n`
}

// `pnpm run examples` rewrites the files.
async function matches<Values>(
  name: string,
  overlays: MicroSBOMOverlays<string, Values>,
): Promise<void> {
  const micrograph = await micrographText(overlays)
  const macrograph = macrographText(await microSBOMMacrograph(overlays))
  await expect(micrograph).toMatchFileSnapshot(`./${name}/micrograph.json`)
  await expect(macrograph).toMatchFileSnapshot(`./${name}/macrograph.json`)
  const streamed: string[] = []
  const chunks = exportMicroSBOM(overlays, { encoding: 'macrograph', size: 5 })
  for await (const chunk of chunks) {
    streamed.push(chunk)
  }
  expect(streamed.join('')).toBe(macrograph)
  const doc: unknown = JSON.parse(micrograph)
  expect(await validateMicroSBOM(micrograph, overlays.registry)).toEqual([])
  const loaded = await MicroSBOMOverlays.load(
    doc,
    (id: string) => id,
    overlays.registry,
  )
  expect(macrographText(await microSBOMMacrograph(loaded))).toBe(macrograph)
  const imported = await importMicroSBOM(macrograph, (id: string) => id, overlays.registry)
  expect(await micrographText(imported)).toBe(micrograph)
}

function example<Values>(
  name: string,
  build: () => Promise<MicroSBOMOverlays<string, Values>>,
): void {
  it(name, async () => {
    await matches(name, await build())
  })
}

describe('the examples', () => {
  example('single-project', singleProject)
  example('workspace-modules', workspaceModules)
  example('dependency-groups', dependencyGroups)
  example('replacement', replacement)
  example('cycle', cycle)
  example('shared-type', sharedType)
  example('composition', composition)
})
