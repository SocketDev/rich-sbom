import { describe, expect, it } from 'vitest'

import { macrographText, microSBOMMacrograph } from '../../src/format/macrograph.js'
import { exportMicroSBOM } from '../../src/format/micro-sbom-export.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { EXPORT_EXAMPLES } from '../helpers/test-export-reference.js'
import {
  GENERATED_REGISTRY,
  exportedText,
  generatedDocuments,
  twoProducers,
  withValues,
} from '../helpers/test-generated-values.js'
import { identity } from '../helpers/test-utils.js'

import type { MicroSBOMExportOptions } from '../../src/format/micro-sbom-export.js'
import type { GeneratedValues } from '../helpers/test-generated-values.js'

async function text(
  overlays: MicroSBOMOverlays<string, GeneratedValues>,
  options: MicroSBOMExportOptions,
): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of exportMicroSBOM(overlays, options)) {
    if (options.size !== undefined) {
      expect(chunk.length).toBeLessThanOrEqual(options.size)
    }
    chunks.push(chunk)
  }
  return chunks.join('')
}

async function micrographText(
  overlays: MicroSBOMOverlays<string, GeneratedValues>,
): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of overlays.chunks()) {
    chunks.push(chunk)
  }
  return chunks.join('')
}

async function expectWhole(
  overlays: MicroSBOMOverlays<string, GeneratedValues>,
): Promise<void> {
  const macrograph = macrographText(await microSBOMMacrograph(overlays))
  expect(await text(overlays, { encoding: 'macrograph' })).toBe(macrograph)
  expect(await text(overlays, { encoding: 'macrograph', size: 7 })).toBe(
    macrograph,
  )
  expect(await text(overlays, { encoding: 'micrograph', size: 7 })).toBe(
    await micrographText(overlays),
  )
}

describe('exportMicroSBOM', () => {
  it('streams the macrograph it writes whole, on the examples', async () => {
    for (const build of Object.values(EXPORT_EXAMPLES)) {
      const built = await build()
      await expectWhole(
        await MicroSBOMOverlays.load(
          JSON.stringify(await built.document()),
          identity,
          GENERATED_REGISTRY,
        ),
      )
    }
  })

  it('streams the macrograph it writes whole, on generated documents', async () => {
    const docs = await generatedDocuments(20)
    for (const [at, doc] of docs.entries()) {
      await expectWhole(await withValues(doc, at + 1))
    }
  })

  it('streams two producers sharing a workspace', async () => {
    const [doc = []] = await generatedDocuments(1)
    const composed = await twoProducers(doc, 1)
    expect(
      (await microSBOMMacrograph(composed)).producers.length,
    ).toBeGreaterThan(1)
    await expectWhole(composed)
  })

  it('refuses a chunk that cannot hold a surrogate pair', async () => {
    const [doc = []] = await generatedDocuments(1)
    const overlays = await withValues(doc, 1)
    for (const encoding of ['micrograph', 'macrograph'] as const) {
      await expect(
        exportMicroSBOM(overlays, { encoding, size: 1 }).next(),
      ).rejects.toThrow(RangeError)
    }
  })
})
