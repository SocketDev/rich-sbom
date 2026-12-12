import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { isObject } from '../../src/format/document.js'
import { macrographText, microSBOMMacrograph } from '../../src/format/macrograph.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { MICRO_SBOM_OVERLAYS } from '../../src/overlay/overlay-registry.js'
import { GRAPH_MAX_VALUE_DEPTH } from '../../src/overlay/overlay-records.js'
import { GraphOverlayError } from '../../src/overlay/overlay-forms.js'
import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'
import {
  FAILUREACCESS,
  app,
  GUAVA,
  MODULE_A,
  dep,
  identity,
  mutualModules,
  newStore,
  pkg,
  reactor,
  unresolvedDep,
  replaced,
} from '../helpers/test-utils.js'

import type { MicroSBOMMacrograph } from '../../src/format/macrograph.js'
import type {
  MicroSBOMOverlayValues,
  GraphOverlayRegistry,
} from '../../src/overlay/overlay-registry.js'
import type { MicroSBOMStore } from '../../src/store/store.js'

type Advisory = { id: string }

type HostValues = MicroSBOMOverlayValues & {
  'example.advisory': Advisory
  'example.affects': Advisory
  'example.dev': true
  'example.notes': string
  'example.paths': string
}

const HOST: GraphOverlayRegistry<HostValues> = {
  ...MICRO_SBOM_OVERLAYS,
  'example.advisory': { shared: true, value: { type: 'json' } },
  'example.affects': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'example.advisory', value: { type: 'json' } },
  },
  'example.dev': {
    subject: 'group',
    repeatable: false,
    value: { type: 'json' },
  },
  'example.notes': {
    subject: 'producerPackage',
    repeatable: false,
    value: { type: 'json' },
  },
  'example.paths': { subject: 'use', repeatable: true, value: { type: 'string' } },
}

type AnyValues = MicroSBOMOverlayValues & { 'example.any': unknown }

const ANY: GraphOverlayRegistry<AnyValues> = {
  ...MICRO_SBOM_OVERLAYS,
  'example.any': {
    subject: 'producer',
    repeatable: false,
    value: { type: 'json' },
  },
}

function macrographOf(store: MicroSBOMStore<string>): Promise<MicroSBOMMacrograph> {
  return microSBOMMacrograph(new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS))
}

describe('microSBOMMacrograph', () => {
  it('writes each node in place and numbers each workspace its own dependencies', async () => {
    expect(await macrographOf(reactor(newStore()).store)).toEqual({
      spec: 'micro-sbom',
      encoding: 'macrograph',
      version: 1,
      producers: [
        {
          tool: 'maven',
          source: 'pom.xml',
          workspaces: [
            {
              root: 'org.example:parent',
              members: [
                { key: 'org.example:parent' },
                {
                  key: 'org.example:a',
                  package: { id: MODULE_A },
                  dependencyGroups: [
                    { name: 'main', direct: [1] },
                    { name: 'test', direct: [1] },
                  ],
                },
                {
                  key: 'org.example:b',
                  dependencyGroups: [{ name: 'main', direct: [1, 2] }],
                },
              ],
              dependencies: [
                { package: { id: FAILUREACCESS } },
                { package: { id: GUAVA }, dependsOn: [0] },
                { member: 'org.example:a' },
              ],
            },
          ],
        },
      ],
    })
  })

  it('writes a workspace under every producer that has it', async () => {
    const store = newStore()
    const { workspace } = reactor(store)
    store.add({
      kind: 'producer',
      tool: 'maven',
      source: 'other/pom.xml',
      workspaces: [workspace],
    })
    const { producers } = await macrographOf(store)
    expect(producers.map(({ source }) => source)).toEqual([
      'other/pom.xml',
      'pom.xml',
    ])
    expect(producers[0]?.workspaces).toEqual(producers[1]?.workspaces)
  })

  it('writes a replacement by the workspace numbers of its dependencies', async () => {
    const [producer] = (await macrographOf(replaced(newStore()).store)).producers
    expect(producer?.workspaces).toEqual([
      {
        root: 'app',
        members: [
          { key: 'app', dependencyGroups: [{ name: 'main', direct: [2] }] },
          {
            key: 'lib',
            dependencyGroups: [
              {
                name: 'main',
                direct: [2],
                replacements: [{ from: 1, to: 4 }],
              },
            ],
          },
        ],
        dependencies: [
          { package: { id: 'pkg:maven/x/c@1' } },
          { package: { id: 'pkg:maven/x/b' }, dependsOn: [0] },
          { package: { id: 'pkg:maven/x/a' }, dependsOn: [1] },
          { package: { id: 'pkg:maven/x/c@2' } },
          { package: { id: 'pkg:maven/x/b' }, dependsOn: [3] },
        ],
      },
    ])
  })

  it('writes a cycle of module dependencies by member keys', async () => {
    const { store } = await mutualModules(newStore(), '.')
    const [workspace] = (await macrographOf(store)).producers[0]?.workspaces ?? []
    expect(workspace).toEqual({
      root: 'a',
      members: [
        { key: 'a', dependencyGroups: [{ name: 'main', direct: [0] }] },
        { key: 'b', dependencyGroups: [{ name: 'main', direct: [1] }] },
      ],
      dependencies: [{ member: 'b' }, { member: 'a' }],
    })
  })

  it('writes an unresolved dependency apart from a resolved one', async () => {
    const store = newStore()
    const k = store.add(pkg('k'))
    app(store, [store.add(dep(k))], {
      test: [store.add(unresolvedDep(k))],
    })
    const [written] = (await macrographOf(store)).producers[0]?.workspaces ?? []
    expect(written?.dependencies).toEqual([
      { package: { id: 'k' } },
      { package: { id: 'k' }, unresolved: true },
    ])
  })

  it('writes the flags of a dependency beside what it lists, and of a group', async () => {
    const store = newStore()
    const k = store.add(dep(store.add(pkg('k'))))
    const more = store.add({ kind: 'dependency', package: store.add(pkg('m')), unresolved: true, incomplete: true, dependsOn: [k] })
    const main = store.add({ kind: 'dependencyGroup', name: 'main', unresolved: true, direct: [more] })
    const member = store.add({ kind: 'member', key: 'app', dependencyGroups: [main] })
    const workspace = store.add({ kind: 'workspace', root: member, members: [member] })
    store.add({ kind: 'producer', tool: 't', workspaces: [workspace] })
    const macrograph = await macrographOf(store)
    const [written] = macrograph.producers[0]?.workspaces ?? []
    expect(written?.dependencies).toEqual([
      { package: { id: 'k' } },
      { package: { id: 'm' }, unresolved: true, incomplete: true, dependsOn: [0] },
    ])
    expect(written?.members[0]?.dependencyGroups).toEqual([{ name: 'main', unresolved: true, direct: [1] }])
    expect(macrographText(macrograph)).toContain('{ "name": "main", "unresolved": true, "direct": [1] }')
  })

  it('writes a cycle of package dependencies by their numbers', async () => {
    const store = newStore()
    const x = store.add(pkg('x'))
    const y = store.add(pkg('y'))
    const batch = store.batch()
    const onX = batch.reserve()
    const onY = batch.reserve()
    batch.define(onX, dep(x, onY))
    batch.define(onY, dep(y, onX))
    app(batch, [onX])
    await batch.commit()
    const [written] = (await macrographOf(store)).producers[0]?.workspaces ?? []
    expect(written?.dependencies).toEqual([
      { package: { id: 'x' }, dependsOn: [1] },
      { package: { id: 'y' }, dependsOn: [0] },
    ])
    expect(written?.members[0]?.dependencyGroups).toEqual([
      { name: 'main', direct: [0] },
    ])
  })

  it('writes each value on the object of its subject', async () => {
    const nodes = replaced(newStore())
    const { store, producer, workspace, lib, libMain, bOnC2, a, c2 } = nodes
    const overlays = new MicroSBOMOverlays(store, HOST)
    overlays.set('producer', [producer], { name: 'example-tool' })
    overlays.set('environment', [producer, workspace], { runtime: '1' })
    overlays.set('definedAt', [producer, workspace, lib], { file: 'lib/b' })
    overlays.set('definedAt', [producer, workspace, lib], { file: 'lib/a' })
    overlays.set('example.dev', [producer, workspace, lib, libMain], true)
    const use = [producer, workspace, lib, libMain, bOnC2]
    overlays.set('example.paths', use, 'z')
    overlays.set('example.paths', use, 'y')
    overlays.set('writtenAt', [producer, workspace, lib, bOnC2], {
      file: 'lock',
      start: 1,
    })
    overlays.set('example.notes', [producer, c2], 'pinned')
    overlays.set('example.affects', [a], { id: 'EX-1' })
    const macrograph = await microSBOMMacrograph(overlays)
    const [written] = macrograph.producers
    const [writtenWorkspace] = written?.workspaces ?? []
    expect(written?.overlays).toEqual({ producer: { name: 'example-tool' } })
    const packages = (writtenWorkspace?.dependencies ?? []).flatMap(dependency =>
      'package' in dependency ? [dependency.package] : [],
    )
    expect(packages.filter(({ overlays }) => overlays)).toEqual([
      { id: 'pkg:maven/x/c@2', overlays: { example: { notes: 'pinned' } } },
    ])
    expect(macrograph.packages).toEqual([
      {
        package: { id: 'pkg:maven/x/a' },
        overlays: { example: { affects: [{ id: 'EX-1' }] } },
      },
    ])
    expect(writtenWorkspace?.overlays).toEqual({
      environment: { runtime: '1' },
    })
    expect(writtenWorkspace?.members[1]).toEqual({
      key: 'lib',
      dependencyGroups: [
        {
          name: 'main',
          direct: [2],
          replacements: [{ from: 1, to: 4 }],
          overlays: { example: { dev: true } },
          uses: [
            { dependency: 4, overlays: { example: { paths: ['y', 'z'] } } },
          ],
        },
      ],
      overlays: { definedAt: [{ file: 'lib/a' }, { file: 'lib/b' }] },
      dependencies: [
        {
          dependency: 4,
          overlays: { writtenAt: [{ file: 'lock', start: 1 }] },
        },
      ],
    })
  })

  it('leaves out the values of an overlay that is not written', async () => {
    const registry: GraphOverlayRegistry<
      MicroSBOMOverlayValues & { 'example.hidden': string }
    > = {
      ...MICRO_SBOM_OVERLAYS,
      'example.hidden': {
        subject: 'package',
        repeatable: false,
        value: { type: 'json' },
        written: false,
      },
    }
    const { store } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, registry)
    const [first = -1] = (await store.numbering()).table('package')
    overlays.set('example.hidden', [first], 'kept in memory')
    const macrograph = await microSBOMMacrograph(overlays)
    expect(overlays.get('example.hidden', [first])).toBe('kept in memory')
    expect(macrograph.packages).toBeUndefined()
    expect(macrographText(macrograph)).not.toContain('kept in memory')
  })

  it('writes a shared value in full in every value that holds it', async () => {
    const { store, a, b, c1 } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, HOST)
    for (const node of [a, b, c1]) {
      overlays.set('example.affects', [node], { id: 'EX-1' })
    }
    overlays.set('example.affects', [b], { id: 'EX-2' })
    const doc = await overlays.document()
    expect((doc.o ?? []).filter(record => record.n === 'example.advisory')).toEqual([
      expect.objectContaining({ e: [{ id: 'EX-1' }, { id: 'EX-2' }], u: 2 }),
    ])
    const loaded = await MicroSBOMOverlays.load(doc, identity, HOST)
    expect((await microSBOMMacrograph(loaded)).packages).toEqual([
      {
        package: { id: 'pkg:maven/x/a' },
        overlays: { example: { affects: [{ id: 'EX-1' }] } },
      },
      {
        package: { id: 'pkg:maven/x/b' },
        overlays: { example: { affects: [{ id: 'EX-1' }, { id: 'EX-2' }] } },
      },
      {
        package: { id: 'pkg:maven/x/c@1' },
        overlays: { example: { affects: [{ id: 'EX-1' }] } },
      },
    ])
  })

  it('writes a loaded document as the store that wrote it', async () => {
    const { store, producer, workspace } = reactor(newStore())
    const overlays = new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS)
    overlays.set('environment', [producer, workspace], { runtime: '1' })
    const loaded = await MicroSBOMOverlays.load(
      await overlays.document(),
      identity,
      MICRO_SBOM_OVERLAYS,
    )
    expect(await microSBOMMacrograph(loaded)).toEqual(
      await microSBOMMacrograph(overlays),
    )
  })

  it('refuses a value of a subject the document does not have', async () => {
    const { store, producer, workspace, app, appMain, bOnC2 } = replaced(
      newStore(),
    )
    const overlays = new MicroSBOMOverlays(store, HOST)
    const use = [producer, workspace, app, appMain, bOnC2]
    overlays.set('example.paths', use, 'x')
    await expect(microSBOMMacrograph(overlays)).rejects.toThrow(
      /example.paths has 1 values for subjects the document has no use for/,
    )
  })
})

describe('the spec', () => {
  it('gives §10 the macrograph its micrograph has', async () => {
    const spec = readFileSync(
      new URL('../../docs/micro-sbom.md', import.meta.url),
      'utf8',
    )
    const example = spec.slice(spec.indexOf('## 10. Example'))
    const [document, expected] = [...example.matchAll(/```json\n(.*?)```/gs)].map(
      ([, text]) => text ?? '',
    )
    const overlays = await MicroSBOMOverlays.load(
      JSON.parse(document ?? ''),
      identity,
      MICRO_SBOM_OVERLAYS,
    )
    expect(macrographText(await microSBOMMacrograph(overlays))).toBe(expected)
  })
})

describe('macrographText', () => {
  it('writes values with their members in code-unit order', async () => {
    const { store, producer, workspace, app } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, {
      ...MICRO_SBOM_OVERLAYS,
      '9': { subject: 'producer', repeatable: false, value: { type: 'json' } },
      '10': { subject: 'producer', repeatable: false, value: { type: 'json' } },
    })
    overlays.set('9', [producer], 'nine')
    overlays.set('10', [producer], 'ten')
    overlays.set('environment', [producer, workspace], { zeta: '1', alpha: '2' })
    overlays.set('definedAt', [producer, workspace, app], {
      start: 1,
      file: 'app',
    })
    const text = macrographText(await microSBOMMacrograph(overlays))
    expect(text).toContain('"overlays": { "10": "ten", "9": "nine" }')
    expect(text).toContain('{ "environment": { "alpha": "2", "zeta": "1" } }')
    expect(text).toContain('[{ "file": "app", "start": 1 }]')
    const loaded = await MicroSBOMOverlays.load(
      await overlays.document(),
      identity,
      overlays.registry,
    )
    expect(macrographText(await microSBOMMacrograph(loaded))).toBe(text)
  })

  it('writes overlays named like object members', async () => {
    const { store, producer } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, {
      ...MICRO_SBOM_OVERLAYS,
      ['__proto__']: {
        subject: 'producer',
        repeatable: false,
        value: { type: 'json' },
      },
      constructor: { subject: 'producer', repeatable: false, value: { type: 'json' } },
    })
    overlays.set('__proto__', [producer], 'prototype')
    overlays.set('constructor', [producer], 'made')
    const macrograph = await microSBOMMacrograph(overlays)
    const written = macrograph.producers[0]?.overlays ?? {}
    expect(Object.entries(written)).toEqual([
      ['__proto__', 'prototype'],
      ['constructor', 'made'],
    ])
    expect(macrographText(macrograph)).toContain(
      '"overlays": { "__proto__": "prototype", "constructor": "made" }',
    )
  })

  it('groups overlays in namespaces named like object members', async () => {
    const { store, producer } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, {
      ...MICRO_SBOM_OVERLAYS,
      '__proto__.a': { subject: 'producer', repeatable: false, value: { type: 'json' } },
      'toString.b': { subject: 'producer', repeatable: false, value: { type: 'json' } },
    })
    overlays.set('__proto__.a', [producer], 'x')
    overlays.set('toString.b', [producer], 'y')
    const written = (await microSBOMMacrograph(overlays)).producers[0]?.overlays ?? {}
    expect(Object.entries(written)).toEqual([
      ['__proto__', { a: 'x' }],
      ['toString', { b: 'y' }],
    ])
    expect(Object.getPrototypeOf(written)).toBe(Object.prototype)
  })

  it('refuses a registry naming an overlay as the namespace of another', async () => {
    const { store, producer, workspace } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, {
      ...MICRO_SBOM_OVERLAYS,
      'producer.notes': { subject: 'workspace', repeatable: false, value: { type: 'json' } },
    })
    overlays.set('producer.notes', [producer, workspace], 'y')
    await expect(microSBOMMacrograph(overlays)).rejects.toThrow(
      /Overlay producer is named as the namespace of producer.notes/,
    )
  })

  it('writes a value as deep as values nest, and refuses a deeper one', async () => {
    const { store, producer } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, ANY)
    const nested = (depth: number) => {
      let deep: unknown = 1
      for (let level = 0; level < depth; level++) {
        deep = level % 2 ? { a: deep } : [deep]
      }
      return deep
    }
    overlays.set('example.any', [producer], nested(GRAPH_MAX_VALUE_DEPTH))
    const text = macrographText(await microSBOMMacrograph(overlays))
    const parsed: MicroSBOMMacrograph = JSON.parse(text)
    const example = parsed.producers[0]?.overlays?.['example']
    let read = isObject(example) ? example['any'] : undefined
    for (let level = 0; level < GRAPH_MAX_VALUE_DEPTH; level++) {
      read = Array.isArray(read) ? read[0] : isObject(read) ? read['a'] : read
    }
    expect(read).toBe(1)
    expect(() => overlays.set('example.any', [producer], nested(GRAPH_MAX_VALUE_DEPTH + 1))).toThrow(
      new GraphOverlayError('O3', 'example.any', `has a value nesting deeper than ${GRAPH_MAX_VALUE_DEPTH}`),
    )
  })

  it('lays out a macrograph as deep as the limit, and refuses one deeper', () => {
    // The root, producers, a producer and its overlays hold the value.
    const nested = (depth: number): MicroSBOMMacrograph => {
      let deep: unknown = 1
      for (let level = 4; level < depth; level++) {
        deep = [deep]
      }
      const producers = [{ tool: 'example', workspaces: [], overlays: { deep } }]
      return { spec: 'micro-sbom', encoding: 'macrograph', version: 1, producers }
    }
    expect(() => macrographText(nested(GRAPH_MAX_DEPTH))).not.toThrow()
    expect(() => macrographText(nested(GRAPH_MAX_DEPTH + 1))).toThrow(
      new TypeError(`A macrograph nests deeper than ${GRAPH_MAX_DEPTH}`),
    )
  })

  it('writes an empty list or object as one, however deep', async () => {
    const { store, producer } = replaced(newStore())
    const overlays = new MicroSBOMOverlays(store, ANY)
    let deep: unknown = { list: [], object: {} }
    for (let level = 0; level < 40; level++) {
      deep = { a: deep }
    }
    overlays.set('example.any', [producer], deep)
    const text = macrographText(await microSBOMMacrograph(overlays))
    expect(text).toMatch(/"list": \[\]/)
    expect(text).toMatch(/"object": \{\}/)
  })

  it('counts the comma after a value in its line', () => {
    const id = 'a'.repeat(41)
    const lines = macrographText({
      spec: 'micro-sbom',
      encoding: 'macrograph',
      version: 1,
      producers: [
        {
          tool: 'example',
          workspaces: [
            {
              root: 'app',
              members: [{ key: 'app' }],
              dependencies: [{ package: { id } }, { package: { id: 'b' } }],
            },
          ],
        },
      ],
    }).split('\n')
    expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(80)
  })

  it('writes each object and list on one line where it fits', () => {
    const text = macrographText({
      spec: 'micro-sbom',
      encoding: 'macrograph',
      version: 1,
      producers: [
        {
          tool: 'example',
          workspaces: [
            {
              root: 'app',
              members: [
                { key: 'app', dependencyGroups: [{ name: 'main', direct: [0] }] },
              ],
              dependencies: [{ package: { id: 'a'.repeat(80) } }],
            },
          ],
        },
      ],
    })
    expect(text).toBe(
      [
        '{',
        '  "spec": "micro-sbom",',
        '  "encoding": "macrograph",',
        '  "version": 1,',
        '  "producers": [',
        '    {',
        '      "tool": "example",',
        '      "workspaces": [',
        '        {',
        '          "root": "app",',
        '          "members": [',
        '            {',
        '              "key": "app",',
        '              "dependencyGroups": [{ "name": "main", "direct": [0] }]',
        '            }',
        '          ],',
        '          "dependencies": [',
        '            {',
        '              "package": {',
        `                "id": "${'a'.repeat(80)}"`,
        '              }',
        '            }',
        '          ]',
        '        }',
        '      ]',
        '    }',
        '  ]',
        '}',
        '',
      ].join('\n'),
    )
    expect(JSON.parse(text)).toBeTruthy()
  })
})
