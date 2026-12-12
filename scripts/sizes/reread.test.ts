import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MicroSBOMOverlays, composeMicroSBOMOverlays } from '@socketsecurity/micrograph/overlay'

import { CYCLONEDX_FULL } from '../../test/helpers/test-cyclonedx.js'
import { SPDX_FULL } from '../../test/helpers/test-spdx.js'
import { identity } from '../../test/helpers/test-utils.js'
import { SIZES_REGISTRY, sizesBuilt, sizesInputs, sizesMicrograph } from './sizes.js'

import type { SizesJson, SizesOverlays } from './sizes.js'

const CACHE = fileURLToPath(new URL('../../.sizes', import.meta.url))

const composed = async (...parts: SizesOverlays[]) =>
  sizesMicrograph(await composeMicroSBOMOverlays(SIZES_REGISTRY, identity, parts))

async function rereads(inputs: readonly SizesJson[]): Promise<void> {
  let previous: { overlays: SizesOverlays; loaded: SizesOverlays } | undefined
  for (const input of inputs) {
    const { overlays } = await sizesBuilt(input)
    const text = await sizesMicrograph(overlays)
    const doc: unknown[] = JSON.parse(text)
    const loaded: SizesOverlays = await MicroSBOMOverlays.load(doc, identity, SIZES_REGISTRY)
    expect(await sizesMicrograph(loaded)).toBe(text)
    expect(await composed(loaded, overlays)).toBe(text)
    if (previous) {
      expect(await composed(previous.loaded, loaded)).toBe(await composed(previous.overlays, overlays))
    }
    previous = { overlays, loaded }
  }
}

describe('a micrograph read back', () => {
  it('writes and merges the fixtures as they were built', async () => {
    await rereads([
      ['cyclonedx', CYCLONEDX_FULL],
      ['spdx', SPDX_FULL],
    ])
  })

  it.runIf(process.env['MICROGRAPH_SIZES'] === '1')(
    'writes and merges the README inputs as they were built',
    async () => {
      await rereads(await sizesInputs(CACHE))
    },
    1_800_000,
  )
})
