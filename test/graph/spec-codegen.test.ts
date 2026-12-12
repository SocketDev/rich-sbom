import { describe, expect, it } from 'vitest'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { compileGraphSpec, compileOverlaySet } from '../../src/graph/graph-spec.js'
import microSBOMOverlays from '../../src/overlay/micro-sbom-overlays.json' with { type: 'json' }
import socketOverlays from '../../src/socket/socket-overlays.json' with { type: 'json' }
import cycloneDXOverlays from '../../src/cyclonedx/cyclonedx-overlays.json' with { type: 'json' }
import spdxOverlays from '../../src/spdx/spdx-overlays.json' with { type: 'json' }
import { graphTypesSource, overlayTypesSource } from '../../src/graph/spec-codegen.js'
import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import atlasOverlays from '../helpers/test-atlas-overlays.json' with { type: 'json' }

const SUBJECTS = [...MICRO_SBOM_SPEC.subjects.keys()]

// `pnpm run generate` rewrites the files.
describe('the generated files', () => {
  it('have the graph spec’s types', async () => {
    await expect(
      graphTypesSource(MICRO_SBOM_SPEC, 'micro-sbom-spec.json', {
        prefix: 'MicroSBOM',
        subjectKinds: 'MICRO_SBOM_SUBJECT_KINDS',
        folder: 'format',
      }),
    ).toMatchFileSnapshot('../../src/format/micro-sbom.generated.ts')
  })

  it('have MicroSBOM’s overlays', async () => {
    await expect(
      overlayTypesSource(
        compileOverlaySet(microSBOMOverlays, SUBJECTS),
        'micro-sbom-overlays.json',
        {
          prefix: 'MicroSBOM',
          values: 'MicroSBOMOverlayValues',
          declarations: 'MICRO_SBOM_OVERLAY_DECLARATIONS',
          folder: 'overlay',
        },
      ),
    ).toMatchFileSnapshot('../../src/overlay/micro-sbom-overlays.generated.ts')
  })

  it('have the overlays several hosts exchange', async () => {
    await expect(
      overlayTypesSource(
        compileOverlaySet(socketOverlays, SUBJECTS),
        'socket-overlays.json',
        {
          prefix: '',
          values: 'SocketOverlayValues',
          declarations: 'SOCKET_OVERLAY_DECLARATIONS',
          folder: 'socket',
        },
      ),
    ).toMatchFileSnapshot('../../src/socket/socket-overlays.generated.ts')
  })

  it('have the CycloneDX overlays', async () => {
    await expect(
      overlayTypesSource(
        compileOverlaySet(cycloneDXOverlays, SUBJECTS),
        'cyclonedx-overlays.json',
        {
          prefix: 'CycloneDX',
          values: 'CycloneDXOverlayValues',
          declarations: 'CYCLONEDX_OVERLAY_DECLARATIONS',
          folder: 'cyclonedx',
        },
      ),
    ).toMatchFileSnapshot('../../src/cyclonedx/cyclonedx-overlays.generated.ts')
  })

  it('have the SPDX overlays', async () => {
    await expect(
      overlayTypesSource(
        compileOverlaySet(spdxOverlays, SUBJECTS),
        'spdx-overlays.json',
        {
          prefix: 'SPDX',
          values: 'SPDXOverlayValues',
          declarations: 'SPDX_OVERLAY_DECLARATIONS',
          folder: 'spdx',
        },
      ),
    ).toMatchFileSnapshot('../../src/spdx/spdx-overlays.generated.ts')
  })

  it('have the types of a spec of another format', async () => {
    await expect(
      graphTypesSource(compileGraphSpec(atlasJson), 'test-atlas-spec.json', {
        prefix: 'Atlas',
        subjectKinds: 'ATLAS_SUBJECT_KINDS',
        folder: '../test/helpers',
      }),
    ).toMatchFileSnapshot('../helpers/test-atlas.generated.ts')
  })

  it('have the overlays of a spec of another format', async () => {
    await expect(
      overlayTypesSource(
        compileOverlaySet(atlasOverlays, [
          ...compileGraphSpec(atlasJson).subjects.keys(),
        ]),
        'test-atlas-overlays.json',
        {
          prefix: 'Atlas',
          values: 'AtlasOverlayValues',
          declarations: 'ATLAS_OVERLAY_DECLARATIONS',
          folder: '../test/helpers',
        },
      ),
    ).toMatchFileSnapshot('../helpers/test-atlas-overlays.generated.ts')
  })

  it('keep a member named __proto__ a member', () => {
    const set = compileOverlaySet(
      {
        overlays: [
          {
            name: 'example.x',
            subject: 'package',
            repeatable: false,
            value: { type: 'object', properties: { ['__proto__']: { type: 'string' } } },
          },
        ],
      },
      SUBJECTS,
    )
    const names = { prefix: 'Example', values: 'ExampleOverlayValues', declarations: 'EXAMPLE_OVERLAY_DECLARATIONS', folder: '../example' }
    expect(overlayTypesSource(set, 'example.json', names)).toContain(`['__proto__']: { type: 'string' }`)
  })
})
