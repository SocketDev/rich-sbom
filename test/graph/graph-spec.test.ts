import { describe, expect, it } from 'vitest'

import microSBOMJson from '../../src/format/micro-sbom-spec.json' with { type: 'json' }
import atlasJson from '../helpers/test-atlas-spec.json' with { type: 'json' }
import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'
import { laidOut } from '../helpers/test-record-list.js'
import { valueCoreProblems } from '../helpers/test-corpus-core.js'
import { isRecord } from '../helpers/test-spec-corpus.js'
import {
  GraphSpecError,
  compileGraphSpec,
  compileOverlaySet,
  graphValueCheck,
} from '../../src/graph/graph-spec.js'
import type { GraphOverlaySet } from '../../src/graph/graph-spec.js'

function overlayCheck(set: GraphOverlaySet, name: string): (value: unknown) => boolean {
  const overlay = set.overlays.find(candidate => candidate.name === name)
  if (!overlay) {
    throw new Error(`The overlay set has no overlay ${name}`)
  }
  return graphValueCheck(overlay.value)
}

type Lift = { readonly from: string; readonly to: string; readonly form: string; readonly slot?: number }

// The parts of the engine's description no `GraphSpec` holds.
type Described = { readonly domain: unknown; readonly lifts: readonly Lift[] }

function described(json: unknown): Described {
  return JSON.parse(compileGraphSpec(json).native.compiled())
}

function domainOf(json: unknown): Record<string, unknown> {
  const { domain } = described(json)
  return isRecord(domain) ? domain : {}
}

describe('a spec', () => {
  it('names builder inputs by its own member', () => {
    expect(compileGraphSpec(atlasJson).inputTypeMember).toBe('of')
  })

  it('compiles the JSON its value writes', () => {
    let deep: unknown = []
    for (let depth = 2; depth < GRAPH_MAX_DEPTH; depth++) {
      deep = [deep]
    }
    const spec = { ...atlasJson, unread: deep, later: () => 0 }
    expect(described(spec)).toEqual(described(atlasJson))
    expect(() => compileGraphSpec({ ...spec, unread: [deep] })).toThrow(
      new GraphSpecError(`Spec text: nests deeper than ${GRAPH_MAX_DEPTH}`),
    )
    expect(() => compileGraphSpec({ ...atlasJson, unread: 1n })).toThrow(new GraphSpecError('Spec root: is no JSON'))
    expect(() => compileGraphSpec(undefined)).toThrow(new GraphSpecError('Spec root: is no object'))
  })

  it('refuses a type member a kind also has', () => {
    for (const name of ['inputTypeMember']) {
      for (const [member, kind] of [
        ['label', 'route'],
        ['next', 'stop'],
        ['unmapped', 'stop'],
      ]) {
        expect(() => compileGraphSpec({ ...atlasJson, [name]: member })).toThrow(
          new GraphSpecError(`Spec ${name}: is a member of ${kind}`),
        )
      }
    }
  })
})

type MicroSBOMJson = typeof microSBOMJson

function microSBOMWith(edit: (json: MicroSBOMJson) => void): MicroSBOMJson {
  const json = structuredClone(microSBOMJson)
  edit(json)
  return json
}

function unresolvedForm(json: MicroSBOMJson) {
  const form = json.kinds
    .find(kind => kind.name === 'dependency')
    ?.forms?.find(candidate => candidate.name === 'unresolved')
  if (!form) {
    throw new Error('No unresolved dependency form')
  }
  return form
}

function reachLevel(json: MicroSBOMJson) {
  const level = json.subjects.producerPackage[1]
  if (!level || !('reach' in level)) {
    throw new Error('No reach level')
  }
  return level.reach
}

function refuses(refusals: [string, unknown, string][]) {
  it.each(refusals)('refuses %s', (_, json, detail) => {
    expect(() => compileGraphSpec(json)).toThrow(
      new GraphSpecError(`Spec ${detail}`),
    )
  })
}

describe('a spec naming what it does not have', () => {
  refuses([
    [
      'a flag',
      microSBOMWith(json => {
        unresolvedForm(json).flags = ['unresolvd']
      }),
      'kind dependency.unresolved.flags: names no flag unresolvd',
    ],
    [
      'a walk flag',
      microSBOMWith(json => {
        Object.assign(json.walks.unreached, { incomplete: 'missing' })
      }),
      'walks.unreached.incomplete: names no flag of dependency or workspace',
    ],
    [
      'an absent slot',
      microSBOMWith(json => {
        Object.assign(unresolvedForm(json), { absent: ['dependsOnn'] })
      }),
      'kind dependency.unresolved.absent: names no slot dependsOnn',
    ],
    [
      "a form's member",
      {
        ...atlasJson,
        kinds: atlasJson.kinds.map(kind => ({
          ...kind,
          forms: kind.forms?.map(form => ({
            ...form,
            members: {
              ...form.members,
              stop: { name: 'stop', target: 'stop' },
            },
          })),
        })),
      },
      'kind stop.visit.members: names no slot stop',
    ],
    [
      "an edge's form",
      microSBOMWith(json => {
        json.cycles.through[1] = {
          kind: 'dependency',
          slot: 'subject',
          form: 'modul',
        }
      }),
      'cycles.through[1].form: names no form modul',
    ],
    [
      'a within',
      microSBOMWith(json => {
        json.references.forward[1] = {
          kind: 'dependency',
          slot: 'dependsOn',
          within: 'cylce',
        }
      }),
      'references.forward[1].within: is no cycle',
    ],
    [
      "a reached node's form",
      microSBOMWith(json => {
        json.reachedWithin.node.form = 'modul'
      }),
      'reachedWithin.node.form: names no form modul',
    ],
  ])
})

describe('a spec letting records name later ones', () => {
  const dependsOn = { kind: 'dependency', slot: 'dependsOn' }
  const fromModule = { ...dependsOn, form: 'module' }
  const module = { kind: 'dependency', slot: 'subject', form: 'module' }
  const forward = (edges: unknown[]) => ({
    ...microSBOMJson,
    references: { rule: 'W10', forward: edges },
  })
  refuses([
    [
      'an edge within a cycle of one form',
      forward([{ ...fromModule, within: 'cycle' }]),
      'references.forward[0].form: limits an edge within a cycle to one form',
    ],
    [
      'an edge listed twice',
      forward([{ ...dependsOn, within: 'cycle' }, dependsOn]),
      'references.forward[1]: overlaps references.forward[0]',
    ],
    [
      "an edge of every form after one of a form's",
      forward([fromModule, dependsOn]),
      'references.forward[1]: overlaps references.forward[0]',
    ],
    [
      'an edge to another kind',
      forward([module]),
      'references.forward[0]: is an edge to another kind',
    ],
  ])

  it('accepts one edge per form', () => {
    expect(() =>
      compileGraphSpec(
        forward([fromModule, { ...dependsOn, form: 'package' }]),
      ),
    ).not.toThrow()
  })
})

describe('a spec whose paths meet the wrong kinds', () => {
  refuses([
    [
      'a union part walking from what its slot lists not',
      microSBOMWith(json => {
        json.subjects.memberDependency[3] = {
          union: [{ each: 'dependencyGroups', walk: 'unreached' }],
        }
      }),
      'subjects.memberDependency[3].union[0]: walks from no dependencyGroup',
    ],
    [
      'a union part walking from what its level holds not',
      microSBOMWith(json => {
        json.subjects.memberDependency[3] = {
          union: [
            { each: 'dependencyGroups', walk: 'group' },
            { level: 1, walk: 'group' },
          ],
        }
      }),
      'subjects.memberDependency[3].union[1]: walks from no workspace',
    ],
    [
      'reach roots ending at two kinds',
      microSBOMWith(json => {
        reachLevel(json).roots.push(['workspaces', 'members'])
      }),
      'subjects.producerPackage[1].roots: end at more than one kind',
    ],
    [
      'collecting no package',
      microSBOMWith(json => {
        reachLevel(json).collect[0] = ['workspaces', 'members']
      }),
      'subjects.producerPackage[1].collect: end at no package',
    ],
    [
      'collecting no package from what it reaches',
      microSBOMWith(json => {
        reachLevel(json).collect[1] = ['reached', 'dependsOn']
      }),
      'subjects.producerPackage[1].collect: leads to no package',
    ],
    [
      'numbering roots ending at no dependency',
      microSBOMWith(json => {
        json.numbering.roots = [['workspaces', 'members']]
      }),
      'numbering.roots: end at no dependency',
    ],
    [
      'numbering with no roots',
      microSBOMWith(json => {
        json.numbering.roots = []
      }),
      'numbering.roots: is empty',
    ],
    [
      'reached roots ending at no dependency',
      microSBOMWith(json => {
        json.reachedWithin.roots = [['members', 'package']]
      }),
      'reachedWithin.roots: end at no dependency',
    ],
    [
      'a reached node naming no member',
      microSBOMWith(json => {
        json.reachedWithin.target = 'dependsOn'
      }),
      'reachedWithin.target: leads to no member',
    ],
    [
      'a crossing through no member',
      microSBOMWith(json => {
        json.walks.group.cross.via = 'dependsOn'
      }),
      'walks.group.cross.via: leads to no member',
    ],
    [
      'a subject stepping to two kinds',
      microSBOMWith(json => {
        json.subjects.use[5] = { slot: 'subject' }
      }),
      'subjects.use[5]: steps through subject of dependency to more than one kind',
    ],
    [
      'a walk stepping to another kind',
      microSBOMWith(json => {
        json.walks.unreached.step = 'subject'
      }),
      'walks.unreached.step: steps through subject of dependency to more than one kind',
    ],
  ])
})

describe('the domain binding', () => {
  it('reads the walk, package kind and naming slot', () => {
    const spec = compileGraphSpec(microSBOMJson)
    const dependency = spec.kindIndex.get('dependency')
    expect(described(microSBOMJson).domain).toEqual({
      walk: 'group',
      package: spec.kindIndex.get('package'),
      dependencies: { kind: dependency, slot: spec.kinds[dependency ?? -1]?.roles.indexOf('subject') },
      uses: 'use',
      unreached: 'unreached',
      workspace: 'workspace',
      reads: 'memberDependency',
    })
    expect(described(atlasJson).domain).toBeNull()
  })

  it('binds a domain with none of the fields only some operators read', () => {
    const bare = microSBOMWith(json => {
      for (const field of ['uses', 'unreached', 'workspace', 'reads']) {
        Reflect.deleteProperty(json.domain, field)
      }
    })
    expect(described(bare).domain).toEqual({
      ...domainOf(microSBOMJson),
      uses: null,
      unreached: null,
      workspace: null,
      reads: null,
    })
  })

  refuses([
    [
      'a domain over no walk',
      microSBOMWith(json => {
        json.domain.walk = 'groups'
      }),
      'domain.walk: names no walk groups',
    ],
    [
      'a domain over no package kind',
      microSBOMWith(json => {
        json.domain.package = 'packages'
      }),
      'domain.package: names no kind packages',
    ],
    [
      'dependencies the walk does not visit',
      microSBOMWith(json => {
        json.domain.dependencies.kind = 'member'
      }),
      'domain.dependencies.kind: is not the node kind of walk group',
    ],
    [
      'dependencies naming by no slot',
      microSBOMWith(json => {
        json.domain.dependencies.slot = 'names'
      }),
      'domain.dependencies.slot: names no slot names of dependency',
    ],
    [
      'dependencies naming no package',
      microSBOMWith(json => {
        json.domain.dependencies.slot = 'dependsOn'
      }),
      'domain.dependencies.slot: leads to no package',
    ],
    [
      'uses of no subject kind',
      microSBOMWith(json => {
        json.domain.uses = 'usage'
      }),
      'domain.uses: names no subject kind usage',
    ],
    [
      'uses ending in no walk',
      microSBOMWith(json => {
        json.domain.uses = 'group'
      }),
      'domain.uses: ends in no walk group',
    ],
    [
      'unreached readings of no walk',
      microSBOMWith(json => {
        json.domain.unreached = 'unread'
      }),
      'domain.unreached: names no walk unread',
    ],
    [
      'unreached readings over another kind',
      microSBOMWith(json => {
        const member = json.kinds.find(kind => kind.name === 'member')
        if (!member) {
          throw new Error('No member kind')
        }
        Object.assign(member, {
          slots: [...member.slots, { role: 'next', arity: 'set', target: 'member' }],
          keys: { ...member.keys, next: 'n' },
        })
        Object.assign(json.walks, { members: { from: 'workspace', roots: 'members', step: 'next' } })
        json.domain.unreached = 'members'
      }),
      'domain.unreached: is not a walk over dependency',
    ],
    [
      'reads ending in no dependency',
      microSBOMWith(json => {
        json.domain.reads = 'member'
      }),
      'domain.reads: ends in no dependency',
    ],
    [
      'reads below no workspace',
      microSBOMWith(json => {
        json.domain.workspace = 'group'
      }),
      'domain.reads: lies below no group',
    ],
    [
      'reads that are the workspaces themselves',
      microSBOMWith(json => {
        json.domain.workspace = 'memberDependency'
      }),
      'domain.reads: lies below no memberDependency',
    ],
  ])
})

describe('lifts', () => {
  const lifting = (from: string, to: string, form: string) =>
    microSBOMWith(json => {
      json.lifts = [{ from, to, form }]
    })

  it('reads what a reach or name lift follows', () => {
    const spec = compileGraphSpec(microSBOMJson)
    const subject = spec.kinds.find(kind => kind.name === 'dependency')?.roles.indexOf('subject')
    expect(subject).toBeGreaterThanOrEqual(0)
    const lift = (to: string) => described(microSBOMJson).lifts.find(each => each.from === 'use' && each.to === to)
    expect(lift('package')).toEqual({ from: 'use', to: 'package', form: 'name', slot: subject })
    expect(lift('producerPackage')).toEqual({ from: 'use', to: 'producerPackage', form: 'reach' })
    const unlifted = { ...microSBOMJson, lifts: undefined, domain: { ...microSBOMJson.domain, workspace: undefined, reads: undefined } }
    expect(described(unlifted).lifts).toEqual([])
  })

  const walkRoots = [
    ['regions', 'routes', 'starts'],
    ['regions', 'routes', 'detours', 'take'],
  ]
  const reachOver = (roots: string[][], step: string) => [
    { block: 'map' },
    { reach: { roots, step, collect: [['reached', 'at']], kind: 'place' } },
  ]
  const reaching = (step: string) => ({
    ...atlasJson,
    kinds: atlasJson.kinds.map(kind =>
      kind.name === 'stop'
        ? {
            ...kind,
            slots: [...kind.slots, { role: 'shortcut', arity: 'set', target: 'stop' }],
            keys: { ...kind.keys, shortcut: 'h' },
          }
        : kind,
    ),
    subjects: { ...atlasJson.subjects, mapPlace: reachOver(walkRoots, step) },
    lifts: [{ from: 'leg', to: 'mapPlace', form: 'reach' }],
  })

  it('lifts by a reach over the walk', () => {
    expect(described(reaching('next')).lifts).toEqual([{ from: 'leg', to: 'mapPlace', form: 'reach' }])
  })

  it('lifts across a union level the two kinds share', () => {
    const { lifts } = described(
      microSBOMWith(json => {
        Object.assign(json.subjects, { dependencyNext: [...json.subjects.memberDependency, { slot: 'dependsOn' }] })
        json.lifts.push({ from: 'dependencyNext', to: 'memberDependency', form: 'end' })
      }),
    )
    expect(lifts.at(-1)).toEqual({ from: 'dependencyNext', to: 'memberDependency', form: 'end' })
  })

  it('lifts across a reach level the two kinds share, whatever order it lists its paths in', () => {
    const reach = (roots: string[][]) => ({ reach: { roots, step: 'next', collect: [['reached', 'at']], kind: 'region' } })
    const { lifts } = described({
      ...atlasJson,
      subjects: {
        ...atlasJson.subjects,
        reachedRegion: [{ block: 'map' }, reach(walkRoots)],
        reachedRoute: [{ block: 'map' }, reach([...walkRoots].reverse()), { slot: 'routes' }],
      },
      lifts: [{ from: 'reachedRoute', to: 'reachedRegion', form: 'end' }],
    })
    expect(lifts).toEqual([{ from: 'reachedRoute', to: 'reachedRegion', form: 'end' }])
  })

  refuses([
    ['an end lift past one level', lifting('use', 'member', 'end'), 'lifts[0]: cannot lift use to member by end'],
    ['a level lift with no slot to skip', lifting('group', 'member', 'level'), 'lifts[0]: cannot lift group to member by level'],
    ['a reach lift to no reach', lifting('use', 'group', 'reach'), 'lifts[0]: cannot lift use to group by reach'],
    ['a name lift with no slot to name by', lifting('group', 'package', 'name'), 'lifts[0]: cannot lift group to package by name'],
    ['a lift to itself', lifting('use', 'use', 'end'), 'lifts[0]: cannot lift use to use by end'],
    ['a lift from no subject kind', lifting('usage', 'group', 'end'), 'lifts[0].from: names no subject kind usage'],
    ['a lift of no form', lifting('use', 'group', 'up'), 'lifts[0].form: is no lift form'],
    ['a reach by another step', reaching('shortcut'), 'lifts[0]: cannot lift leg to mapPlace by reach'],
    [
      'a reach missing a walk root',
      microSBOMWith(json => {
        reachLevel(json).roots.splice(1, 1)
      }),
      `lifts[${microSBOMJson.lifts.findIndex(lift => lift.to === 'producerPackage')}]: cannot lift use to producerPackage by reach`,
    ],
    [
      'a lift declared twice',
      microSBOMWith(json => {
        json.lifts.push({ from: 'use', to: 'group', form: 'end' })
      }),
      `lifts[${microSBOMJson.lifts.length}]: lifts use to group again`,
    ],
    [
      'two shortest chains between two kinds',
      {
        ...atlasJson,
        subjects: { ...atlasJson.subjects, east: reachOver(walkRoots, 'next'), west: reachOver(walkRoots, 'next') },
        lifts: ['east', 'west'].flatMap(via => [
          { from: 'leg', to: via, form: 'reach' },
          { from: via, to: 'map', form: 'end' },
        ]),
      },
      'lifts: join leg to map by 2 shortest chains',
    ],
  ])
})

describe('distinctByUnlessAlike', () => {
  const labelled = compileGraphSpec({
    ...microSBOMJson,
    kinds: microSBOMJson.kinds.map(kind =>
      kind.name === 'dependencyGroup'
        ? {
            ...kind,
            identity: [
              ...kind.identity,
              { name: 'label', type: 'string', optional: true },
            ],
            keys: { ...kind.keys, label: 'l' },
          }
        : kind,
    ),
  })
  const doc = (label: string | undefined) => [
    { type: 'package', id: 'a' },
    { type: 'dependency', package: 0 },
    { type: 'dependencyGroup', name: 'main', direct: [1] },
    {
      type: 'dependencyGroup',
      name: 'main',
      direct: [1],
      ...(label === undefined ? {} : { label }),
    },
    { type: 'member', key: 'app', dependencyGroups: [2, 3] },
    { type: 'workspace', root: 4, members: [4] },
    { type: 'producer', tool: 'example', workspaces: [5] },
  ]
  const rules = async (label: string | undefined) =>
    (await valueCoreProblems(labelled, laidOut(labelled, doc(label)))).map(
      ({ rule, block, at }) => `${rule}@${block} ${at}`,
    )

  it('names apart targets that differ in any identity field', async () => {
    expect(await rules('x')).toEqual(['W3d@member 0'])
  })

  it('reports alike targets under W8 as well', async () => {
    expect(await rules(undefined)).toEqual(['W3d@member 0', 'W8@dependencyGroup 1'])
  })
})

describe('an overlay set', () => {
  const set = compileOverlaySet(
    {
      overlays: [
        { name: 'flag', value: { type: 'boolean' } },
        { name: 'names', value: { type: 'list', items: { type: 'string' } } },
        { name: 'raw', value: { type: 'json' } },
      ].map(overlay => ({
        ...overlay,
        subject: 'package',
        repeatable: false,
        written: true,
      })),
    },
    ['package'],
  )

  it('checks booleans, lists of a type, and any JSON value', () => {
    const flag = overlayCheck(set, 'flag')
    expect([true, false].map(flag)).toEqual([true, true])
    expect([0, 'true', null].map(flag)).toEqual([false, false, false])
    const names = overlayCheck(set, 'names')
    expect([[], ['a', 'b']].map(names)).toEqual([true, true])
    const holed: string[] = []
    holed[1] = 'a'
    expect([['a', 1], 'a', { 0: 'a' }, holed].map(names)).toEqual([false, false, false, false])
    const raw = overlayCheck(set, 'raw')
    expect([null, 1, 'a', [{ b: [false] }]].map(raw)).toEqual([true, true, true, true])
    expect([undefined, Number.NaN, new Map()].map(raw)).toEqual([false, false, false])
  })

  it('checks objects by their own members, and enums', () => {
    const typed = compileOverlaySet(
      {
        overlays: [
          {
            name: 'x',
            subject: 'package',
            value: {
              type: 'object',
              properties: {
                constructor: { type: 'string' },
                kind: { type: 'enum', values: ['a', 'b'] },
              },
              required: ['constructor'],
            },
          },
        ],
      },
      ['package'],
    )
    const x = overlayCheck(typed, 'x')
    expect([{ constructor: 'c' }, { constructor: 'c', kind: 'b' }].map(x)).toEqual([
      true,
      true,
    ])
    expect(
      [{}, { constructor: 'c', kind: 'c' }, { constructor: 'c', other: 1 }].map(x),
    ).toEqual([false, false, false])
    const optional = compileOverlaySet(
      {
        overlays: [
          {
            name: 'y',
            subject: 'package',
            value: {
              type: 'object',
              properties: { constructor: { type: 'string' } },
              required: [],
            },
          },
        ],
      },
      ['package'],
    )
    expect(overlayCheck(optional, 'y')({})).toBe(true)
    expect(overlayCheck(optional, 'y')({ constructor: undefined })).toBe(false)
  })

  it('refuses a required member it has no property for', () => {
    expect(() =>
      compileOverlaySet(
        {
          overlays: [
            {
              name: 'x',
              subject: 'package',
              value: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['nam'],
              },
            },
          ],
        },
        ['package'],
      ),
    ).toThrow(
      new GraphSpecError('Spec overlay x.value.required: names no property nam'),
    )
  })

  const declaring = (shared: unknown, name = 'cited') =>
    compileOverlaySet(
      {
        types: { advisory: { type: 'object', properties: { id: { type: 'string' } } } },
        shared,
        overlays: [{ name, subject: 'package', repeatable: true, value: { ref: 'advisory' } }],
      },
      ['package'],
    )

  it('types a reference to a shared type apart from a named one', () => {
    expect(declaring(['advisory']).overlays[0]?.value).toMatchObject({ type: 'shared', name: 'advisory' })
    expect(declaring([]).overlays[0]?.value).toMatchObject({ type: 'ref', name: 'advisory' })
    expect(declaring(undefined).shared).toEqual([])
  })

  it.each([
    ['a shared type it does not declare', ['notice'], 'cited', 'Spec shared: names no type notice'],
    ['an overlay named as a shared type', ['advisory'], 'advisory', 'Spec overlay advisory: is named as a shared type'],
    ['a / in an overlay name', [], 'a/b', 'Spec overlay a/b: has a / in its name'],
  ])('refuses %s', (_, shared, name, message) => {
    expect(() => declaring(shared, name)).toThrow(new GraphSpecError(message))
  })

  it('refuses union alternatives out of code-unit order', () => {
    expect(() =>
      compileOverlaySet(
        {
          overlays: [
            {
              name: 'x',
              subject: 'package',
              repeatable: true,
              value: { type: 'union', alternatives: { text: { type: 'string' }, hex: { type: 'hex' } } },
            },
          ],
        },
        ['package'],
      ),
    ).toThrow(new GraphSpecError('Spec overlay x.value.alternatives: are not in code-unit order'))
  })

  it.each([
    ['the set', { overlays: [], version: 1 }, 'Spec overlay set: has a member version it does not know'],
    [
      'an overlay',
      { overlays: [{ name: 'x', subject: 'package', value: { type: 'true' }, merge: 'agree' }] },
      'Spec overlay x: has a member merge it does not know',
    ],
    [
      'a named type',
      { types: { T: { type: 'string', items: { type: 'string' } } }, overlays: [] },
      'Spec type T: has a member items it does not know',
    ],
    [
      'a ref',
      { overlays: [{ name: 'x', subject: 'package', value: { ref: 'T', description: 'a' } }] },
      'Spec overlay x.value: has a member description it does not know',
    ],
    [
      'an unknown kind',
      { overlays: [{ name: 'x', subject: 'package', value: { type: 'later', items: { type: 'string' } } }] },
      'Spec overlay x.value: has no value type',
    ],
  ])('refuses a member %s does not have', (_, set, message) => {
    expect(() => compileOverlaySet(set, ['package'])).toThrow(new GraphSpecError(message))
  })

  it('reads a named type with a description', () => {
    const set = compileOverlaySet({ types: { T: { type: 'string', description: 'a text' } }, overlays: [] }, ['package'])
    expect(set.types).toEqual([{ name: 'T', description: 'a text', value: { type: 'string' } }])
  })

  it('refuses a / in a shared type name', () => {
    expect(() =>
      compileOverlaySet({ types: { 'a/b': { type: 'string' } }, shared: ['a/b'], overlays: [] }, ['package']),
    ).toThrow(new GraphSpecError('Spec shared a/b: has a / in its name'))
  })

  it('refuses a list with no item type', () => {
    expect(() =>
      compileOverlaySet(
        {
          overlays: [
            {
              name: 'names',
              subject: 'package',
              repeatable: false,
              written: true,
              value: { type: 'list' },
            },
          ],
        },
        ['package'],
      ),
    ).toThrow(GraphSpecError)
  })
})
