import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { Q } from '../../src/query/graph-query.js'
import { MicroSBOMStore } from '../../src/store/store.js'
import { canonicalJson } from '../../src/util/canonical-json.js'
import { ATLAS, FAR_STEPS, WIDE_STEPS, atlas } from './test-atlas-docs.js'
import { CORPUS_REGISTRIES, CORPUS_REGISTRY_DIR, CORPUS_SPECS, corpusSpec, documentLines } from './test-corpus.js'
import { lockfileDocument } from './test-corpus-documents.js'
import { lockfileCorpusFiles } from './test-corpus-lockfile.js'
import { FAILUREACCESS, example, exampleDoc } from './test-domain.js'
import { type Generated, formatFiles } from './test-corpus-format.js'
import { chainedPaths, referencePaths } from './test-paths-reference.js'
import { corpusCount, referenceAnswer } from './test-query-reference.js'
import { type SubjectKind, type SubjectPath, SUBJECT_KINDS, referenceSubjects } from './test-subjects-reference.js'
import { laidOut, nodeListOf } from './test-record-list.js'
import { dependencyLayers, identity, memberLayers, microSBOMOf, shortBesideLong } from './test-utils.js'
import { fieldsAt, routeWalk } from './test-walk-reference.js'
import { specSource } from './test-spec-source.js'
import { child, engineDescription } from './test-spec-corpus.js'
import { validateMicroSBOM } from '../../src/format/validate.js'

import type {
  GraphCrossingEntry,
  GraphQueryLimits,
  GraphQueryNode,
  NodesExpr,
  QueryExpr,
  GraphQuerySort,
} from '../../src/query/graph-query.js'
import type { CorpusFrom } from './test-corpus.js'
import type { ReferenceHost, ReferenceOverlay, ReferenceParams } from './test-query-reference.js'

type Query = GraphQueryNode | QueryExpr<GraphQuerySort>

type Options = { readonly budget?: number; readonly limits?: GraphQueryLimits; readonly maxChunkBytes?: number }

type Host = { readonly overlays?: string; readonly unresolvedOverlays?: readonly string[] }

type QueryCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly spec: string
  readonly document: string
  readonly host?: Host
  readonly query: GraphQueryNode
  readonly params?: ReferenceParams
  readonly options?: Options
  readonly expected: unknown
}

type Document = {
  readonly name: string
  readonly atlas: boolean
  readonly doc: readonly unknown[]
  // The document written, where `doc` leaves out its overlays.
  readonly written?: unknown
  readonly overlays?: ReadonlyMap<string, ReferenceOverlay>
}

const LIMITS: GraphQueryLimits = { maxDepth: 64, maxNodes: 4096, maxParamValues: 100_000 }

const CROSSINGS = [undefined, 'all', 'matching'] as const

function nodeOf(query: Query): GraphQueryNode {
  return 'node' in query ? query.node : query
}

function crossName(cross: GraphCrossingEntry | undefined): string {
  return cross ?? 'uncrossed'
}

function hostFile(overlays: ReadonlyMap<string, ReferenceOverlay>): string {
  const lines = [...overlays].map(
    ([name, { kind, values }]) =>
      `  ${JSON.stringify(name)}: {"kind": ${JSON.stringify(kind)}, "values": [${values
        .map(([path, value]) => `\n    ${JSON.stringify([path, value])}`)
        .join(',')}${values.length ? '\n  ' : ''}]}`,
  )
  return `{\n${lines.join(',\n')}\n}\n`
}

// RS §10's overlay values on their subjects, as its document states them.
function exampleOverlays(): Map<string, ReferenceOverlay> {
  const value = (path: SubjectPath, json: unknown) => [path, canonicalJson(json)] as const
  return new Map<string, ReferenceOverlay>([
    ['declarations', { kind: 'memberDependency', values: [value([19, 18, 15, 6], { end: 961, file: 'a/pom.xml', start: 812 })] }],
    [
      'definedAt',
      {
        kind: 'member',
        values: [
          value([19, 18, 17], { file: 'pom.xml' }),
          value([19, 18, 15], { file: 'a/pom.xml' }),
          value([19, 18, 16], { file: 'b/pom.xml' }),
        ],
      },
    ],
    ['environment', { kind: 'workspace', values: [value([19, 18], { java: '21.0.3', maven: '3.9.9' })] }],
    ['producer', { kind: 'producer', values: [value([19], { name: 'example-tool', version: '1.0.0' })] }],
    ['writtenAt', { kind: 'memberDependency', values: [] }],
  ])
}

// Values on about two thirds of each kind's subjects, some repeated, and a repeatable overlay with two
// values on some uses; `test.unknown` names a package a host could not resolve, `test.unknownMember` a member.
function testOverlays(doc: readonly unknown[], seed: number): Map<string, ReferenceOverlay> {
  const subjects = referenceSubjects(doc)
  const overlays = new Map<string, ReferenceOverlay>()
  for (const kind of SUBJECT_KINDS) {
    overlays.set(`test.${kind}`, {
      kind,
      values: subjects
        .of(kind)
        .flatMap((path, at) => ((at + seed) % 3 ? [[path, canonicalJson({ at: at % 4, kind })] as const] : [])),
    })
  }
  overlays.set('test.tags', {
    kind: 'use',
    values: subjects
      .of('use')
      .flatMap((path, at) =>
        (at + seed) % 2 ? [] : [[path, canonicalJson('a')] as const, ...(at % 3 ? [] : [[path, canonicalJson('b')] as const])],
      ),
  })
  const unknown = doc.findIndex((_, at) => fieldsAt(doc, at)['type'] === 'package')
  overlays.set('test.unknown', { kind: 'package', values: [[[unknown], canonicalJson(true)]] })
  const member = subjects.of('member').at(-1)
  overlays.set('test.unknownMember', { kind: 'member', values: member ? [[member, canonicalJson(true)]] : [] })
  return overlays
}

type Fields = ReturnType<typeof fieldsAt>

// The builder's document of `doc`'s graph: canonical, unreachable records left out.
async function rebuilt(doc: readonly unknown[]): Promise<unknown[]> {
  const store = new MicroSBOMStore(identity)
  await store.addDocument(JSON.stringify(microSBOMOf(doc)))
  return nodeListOf(MICRO_SBOM_SPEC, await store.document())
}

// RS §10 with b's main group unresolved, a's test group incomplete and failureaccess 1.0.1 unresolved.
function flaggedExample(): unknown[] {
  const doc = exampleDoc()
  const flags = new Map<number, object>([
    [9, { unresolved: true }],
    [13, { unresolved: true }],
    [14, { unresolved: true, incomplete: true }],
  ])
  return doc.map((record, at) => (flags.has(at) ? { ...fieldsAt(doc, at), ...flags.get(at) } : record))
}

// Targets on paths to other targets, a cycle, and members crossing into each other's groups.
function crossedCycles(): unknown[] {
  return [
    { type: 'package', id: 't@1' },
    { type: 'package', id: 'u@1' },
    { type: 'package', id: 'c0@1' },
    { type: 'package', id: 'c1@1' },
    { type: 'package', id: 'p@1' },
    { type: 'dependency', package: 0 },
    { type: 'dependency', package: 1, dependsOn: [5] },
    { type: 'dependency', package: 2, dependsOn: [8, 5] },
    { type: 'dependency', package: 3, dependsOn: [7, 6] },
    { type: 'dependency', package: 4, dependsOn: [6, 7] },
    { type: 'dependency', member: 15 },
    { type: 'dependency', member: 14 },
    { type: 'dependencyGroup', name: 'main', direct: [9, 10] },
    { type: 'dependencyGroup', name: 'main', direct: [7, 9, 11] },
    { type: 'member', key: 'a', dependencyGroups: [12] },
    { type: 'member', key: 'b', dependencyGroups: [13] },
    { type: 'workspace', root: 14, members: [14, 15] },
    { type: 'producer', tool: 't', workspaces: [16] },
  ]
}

// a's test group and c's only group are unresolved and list nothing (W5); b's group reaches an unresolved q.
function emptyGroupDoc(): unknown[] {
  return [
    { type: 'package', id: 'p@1' },
    { type: 'package', id: 'q@1' },
    { type: 'dependency', package: 0 },
    { type: 'dependency', package: 1, unresolved: true },
    { type: 'dependencyGroup', name: 'main', direct: [2] },
    { type: 'dependencyGroup', name: 'test', unresolved: true },
    { type: 'dependencyGroup', name: 'main', direct: [3] },
    { type: 'dependencyGroup', name: 'dev', unresolved: true },
    { type: 'member', key: 'a', dependencyGroups: [4, 5] },
    { type: 'member', key: 'b', dependencyGroups: [6] },
    { type: 'member', key: 'c', dependencyGroups: [7] },
    { type: 'workspace', root: 8, members: [8, 9, 10] },
    { type: 'producer', tool: 't', run: 'r', workspaces: [11] },
  ]
}

class Cases {
  readonly lines: string[] = []
  constructor(
    readonly document: Document,
    readonly spec = 'micro-sbom',
    readonly allowGiveUp = false,
    readonly streamed = false,
  ) {}

  private host(unresolvedOverlays: readonly string[], withoutOverlays: boolean): Host | undefined {
    const overlays = this.document.overlays && !withoutOverlays ? { overlays: this.document.name } : {}
    const marks = unresolvedOverlays.length ? { unresolvedOverlays } : {}
    const host = { ...overlays, ...marks }
    return Object.keys(host).length ? host : undefined
  }

  reference(
    name: string,
    query: Query,
    options: {
      params?: ReferenceParams
      unresolvedOverlays?: readonly string[]
      limits?: GraphQueryLimits
      spec?: string
      rewrite?: Query
    } = {},
  ): void {
    const { params, unresolvedOverlays = [], limits, spec = this.spec, rewrite = query } = options
    const node = nodeOf(rewrite)
    const referenceHost: ReferenceHost = {
      ...(this.document.overlays ? { overlays: this.document.overlays } : {}),
      unresolvedOverlays,
    }
    const reads = domainReads(spec)
    const answer = referenceAnswer(this.document.doc, referenceHost, node, params, (limits ?? LIMITS).maxParamValues, reads)
    if (!answer) {
      if (this.allowGiveUp) {
        return
      }
      throw new Error(`${this.document.name}/${name}: the reference gave up`)
    }
    this.add(name, 'reference', query, answer, {
      ...(params ? { params } : {}),
      ...(limits ? { options: { limits } } : {}),
      unresolvedOverlays,
      spec,
    })
  }

  add(
    name: string,
    from: CorpusFrom,
    query: Query,
    expected: unknown,
    options: {
      params?: ReferenceParams
      options?: Options
      unresolvedOverlays?: readonly string[]
      withoutOverlays?: boolean
      spec?: string
    } = {},
  ): void {
    const host = this.host(options.unresolvedOverlays ?? [], options.withoutOverlays ?? false)
    const line: QueryCase = {
      name: `${this.document.name}/${name}`,
      from,
      spec: options.spec ?? this.spec,
      document: this.document.name,
      ...(host === undefined ? {} : { host }),
      query: nodeOf(query),
      ...(options.params ? { params: options.params } : {}),
      ...(options.options ? { options: options.options } : {}),
      expected,
    }
    this.lines.push(JSON.stringify(line))
    // §6: chunks cut after every item join to the answer, and B7 holds for one that fails.
    if (this.streamed && typeof expected === 'object' && expected !== null && 'ok' in expected) {
      this.lines.push(JSON.stringify({ ...line, name: `${line.name}/streamed`, options: { ...options.options, maxChunkBytes: 0 } }))
    }
  }

  refused(name: string, query: Query, rule: string, options: { spec?: string; withoutOverlays?: boolean; limits?: GraphQueryLimits } = {}): void {
    const { limits, ...rest } = options
    this.add(`refused/${name}`, 'docs', query, { refused: rule }, { ...rest, ...(limits ? { options: { limits } } : {}) })
  }
}

const packages = Q.nodes('package')
const named = (id: string) => Q.named('package', 'id', id)
const dependenciesOf = (packages: NodesExpr) => packages.listers('subject', 'dependency')
const groups = Q.nodes('dependencyGroup')
const members = Q.nodes('member')

function operatorCases(cases: Cases, first: string, second = first): void {
  for (const kind of ['package', 'dependency', 'replacement', 'dependencyGroup', 'member', 'workspace', 'producer']) {
    cases.reference(`nodes/${kind}`, Q.nodes(kind))
  }
  cases.reference('nodes/glob-one', Q.nodes('package', 'id', 'p?@1'))
  cases.reference('nodes/glob-run', Q.nodes('package', 'id', '*1*'))
  cases.reference('nodes/glob-none', Q.nodes('package', 'id', 'nothing*'))
  cases.reference('nodes/exact', named(first))
  cases.reference('nodes/exact-glob-text', named('p?@1'))
  cases.reference('nodes/param-list', Q.named('package', 'id', Q.param('ids')), { params: { ids: [first, second] } })
  cases.reference('nodes/param-one', Q.nodes('dependencyGroup', 'name', Q.param('name')), { params: { name: 't*' } })
  cases.reference('nodes/param-empty', Q.nodes('member', 'key', Q.param('keys')), { params: { keys: [] } })
  cases.reference('follow/direct', groups.follow('direct'))
  cases.reference('follow/subject', Q.nodes('dependency').follow('subject'))
  cases.reference('follow/groups', members.follow('dependencyGroups'))
  cases.reference('listers/subject', dependenciesOf(named(first)))
  cases.reference('listers/members', members.listers('members', 'workspace'))
  cases.reference('listers/direct', dependenciesOf(named(first)).listers('direct', 'dependencyGroup'))
  cases.reference('listers/depends-on', dependenciesOf(named(first)).listers('dependsOn', 'dependency'))
  cases.reference('follow/depends-on', Q.nodes('dependency').follow('dependsOn'))
  cases.reference('set/union', dependenciesOf(named(first)).union(dependenciesOf(named(second))))
  cases.reference('set/intersect', Q.nodes('dependency').intersect(groups.follow('direct')))
  cases.reference('set/except', Q.nodes('dependency').except(groups.follow('direct')))
  cases.reference(
    'let/twice',
    Q.let('d', dependenciesOf(named(first)), d => d.union(d.follow('dependsOn'))),
  )
  cases.reference(
    'let/shadowed',
    Q.let('d', packages, () => Q.let('d', groups, d => d.follow('direct'))),
  )
  for (const depth of [1, 2, undefined]) {
    cases.reference(`steps/${depth ?? 'all'}`, Q.steps('group', groups.follow('direct'), depth))
    cases.reference(`reverse-steps/${depth ?? 'all'}`, Q.reverseSteps('group', dependenciesOf(named(first)), depth))
  }
  cases.reference('steps/unreached', Q.steps('unreached', Q.nodes('workspace').follow('unreached')))

  for (const kind of SUBJECT_KINDS) {
    cases.reference(`subjects/${kind}`, Q.subjects(kind))
  }
  const lifts: readonly (readonly [SubjectKind, SubjectKind])[] = [
    ['use', 'group'],
    ['use', 'member'],
    ['use', 'memberDependency'],
    ['use', 'producerPackage'],
    ['use', 'package'],
    ['memberDependency', 'package'],
    ['memberDependency', 'workspace'],
    ['member', 'package'],
    ['group', 'package'],
    ['producerPackage', 'producer'],
    ['workspace', 'producer'],
  ]
  for (const [from, to] of lifts) {
    cases.reference(`up/${from}-${to}`, Q.subjects(from).where(Q.overlay(`test.${from}`).exists()).up(to))
    cases.reference(`under/${to}-${from}`, Q.subjects(to).where(Q.overlay(`test.${to}`).exists()).under(from))
  }
  for (const [kind, anchor, field] of [['use', 'dependencyGroup', 'name'], ['producerPackage', 'producer', 'tool']] as const) {
    for (const glob of ['t*', 'none*']) {
      cases.reference(`subjects/${kind}/${field}-${glob}`, Q.subjects(kind, field, glob), {
        rewrite: Q.subjects(kind).at(Q.nodes(anchor, field, glob)),
      })
    }
  }
  cases.reference('under/all-but-producer-producerPackage', Q.subjects('producer').except(Q.subjects('producer').at(Q.nodes('producer', 'tool', 't*'))).under('producerPackage'))
  cases.reference('under/all-but-package-use', Q.subjects('package').where(Q.overlay('test.package').exists().not()).under('use'))
  const marked = Q.subjects('use').where(Q.overlay('test.use').exists())
  const unmarked = Q.subjects('use').except(marked)
  const onMember = Q.overlay('test.member').exists().on('member')
  cases.reference('where-via/use-member', Q.subjects('use').where(onMember))
  cases.reference('where-via/use-member-not', Q.subjects('use').where(onMember.not()))
  cases.reference('where-via/all-but-use-member', unmarked.where(onMember))
  cases.reference('where-via/marked-use-member', marked.where(onMember))
  cases.reference('where-via/use-package-not', Q.subjects('use').where(Q.overlay('test.package').exists().on('package').not()))
  cases.reference('where-via/use-package', Q.subjects('use').where(Q.overlay('test.package').exists().on('package')))
  const markedMembersUses = Q.subjects('member').where(Q.overlay('test.member').exists()).under('use')
  cases.reference('where-via/narrow-use-package', markedMembersUses.where(Q.overlay('test.package').exists().on('package')))
  cases.reference('where-via/producerPackage-producer', Q.subjects('producerPackage').where(Q.overlay('test.producer').exists().on('producer')))
  const testGroups = Q.nodes('dependencyGroup', 'name', 't*')
  cases.reference('at/use-group', Q.subjects('use').at(testGroups))
  cases.reference('at/use-member', Q.subjects('use').at(Q.nodes('member', 'key', 'm0')))
  cases.reference('at/use-dependency', Q.subjects('use').at(dependenciesOf(named(first))))
  cases.reference('at/use-two-levels', Q.subjects('use').at(Q.nodes('member', 'key', 'm1').union(dependenciesOf(named(second)))))
  cases.reference('at/use-marked', marked.at(dependenciesOf(named(first)).union(testGroups)))
  cases.reference('at/use-all-but', unmarked.at(dependenciesOf(named(first)).union(testGroups)))
  cases.reference('at/member-dependency', Q.subjects('memberDependency').at(dependenciesOf(named(first))))
  cases.reference('at/producer-package', Q.subjects('producerPackage').at(named(first)))
  cases.reference('at/member-workspace', Q.subjects('member').at(Q.nodes('workspace')))
  cases.reference('direct/use', Q.subjects('use').direct())
  cases.reference('direct/use-marked', marked.direct())
  cases.reference('direct/use-all-but', unmarked.direct())
  cases.reference('ends/use', Q.subjects('use').ends())
  cases.reference('ends/member-dependency', Q.subjects('memberDependency').where(Q.overlay('test.memberDependency').exists()).ends())
  for (const kind of SUBJECT_KINDS) {
    const overlay = Q.overlay(`test.${kind}`)
    cases.reference(`where/${kind}/exists`, Q.subjects(kind).where(overlay.exists()))
    cases.reference(`where/${kind}/absent`, Q.subjects(kind).where(overlay.exists().not()))
    cases.reference(`where/${kind}/eq`, Q.subjects(kind).where(overlay.eq({ kind, at: 1 })))
  }
  cases.reference('where/repeatable/eq', Q.subjects('use').where(Q.overlay('test.tags').eq('b')))
  cases.reference('where/repeatable/not-eq', Q.subjects('use').where(Q.overlay('test.tags').eq('a').not()))
  cases.reference('where/eq/null', Q.subjects('member').where(Q.overlay('test.member').eq(null)))
  cases.reference(
    'set/subjects',
    Q.subjects('use')
      .where(Q.overlay('test.use').exists())
      .except(Q.subjects('use').where(Q.overlay('test.tags').exists()))
      .union(Q.subjects('use').where(Q.overlay('test.tags').eq('b'))),
  )

  for (const cross of CROSSINGS) {
    const relation = Q.paths('group', cross ? groups.union(members) : groups, dependenciesOf(named(first)), cross)
    const label = crossName(cross)
    cases.reference(`paths/${label}/count`, relation.count())
    cases.reference(`paths/${label}/shortest-1`, relation.shortest(1))
    cases.reference(`paths/${label}/shortest-2`, relation.shortest(2))
    cases.reference(`paths/${label}/all`, relation.all())
    cases.reference(`paths/${label}/reaches`, relation.reaches())
    cases.reference(`paths/${label}/graph`, relation.graph())
    cases.reference(`paths/${label}/sources`, relation.sources())
    const other = Q.paths('group', groups, dependenciesOf(named(second)), cross)
    cases.reference(`paths/${label}/count-other`, other.count())
    cases.reference(`paths/${label}/through-targets`, Q.paths('group', groups, Q.nodes('dependency'), cross).count())
    const everySource = cross ? groups.union(members) : groups
    cases.reference(`paths/${label}/every-source-every-target`, Q.paths('group', everySource, Q.nodes('dependency'), cross).count())
    cases.reference(`paths/${label}/all-every-target`, Q.paths('group', everySource, Q.nodes('dependency'), cross).all())
    cases.reference(`paths/${label}/no-targets`, Q.paths('group', groups, dependenciesOf(named('nothing')), cross).count())

    cases.reference(`why/${label}/k1`, Q.why(packages, 1, { ...(cross ? { cross } : {}), total: true }))
    cases.reference(`why/${label}/by-source`, Q.why(packages, 3, { ...(cross ? { cross } : {}), total: true, bySource: true }))
    cases.reference(`why/${label}/groups`, Q.why(named(first), 2, { ...(cross ? { cross } : {}), sources: groups, bySource: true }))
    cases.reference(`introduced-by/${label}`, Q.introducedBy('use', named(first), cross))
    cases.reference(`introduced-by/${label}/all`, Q.introducedBy('use', packages, cross))
    cases.reference(`dependents/${label}`, Q.dependents(named(first), undefined, cross))
    cases.reference(`dependents/${label}/depth-1`, Q.dependents(named(second), 1, cross))
    cases.reference(`dependencies/${label}`, Q.dependencies(named(first), undefined, cross))
    cases.reference(`dependencies/${label}/depth-1`, Q.dependencies(named(second), 1, cross))
    cases.reference(`dependencies/${label}/all`, Q.dependencies(packages, undefined, cross))
    const crossing = cross ? { cross } : {}
    cases.reference(`dropped/${label}`, Q.dropped(named(first), crossing))
    cases.reference(`dropped/${label}/by-source`, Q.dropped(named(second), { ...crossing, bySource: true }))
    cases.reference(`dropped/${label}/groups`, Q.dropped(named(first), { ...crossing, sources: groups, bySource: true }))
    cases.reference(`dropped/${label}/all`, Q.dropped(packages, { ...crossing, bySource: true }))
    cases.reference(
      `explain/${label}`,
      Q.explain(packages, ['test.use', 'test.memberDependency', 'test.member', 'test.group'], cross ? { cross } : {}),
    )
    cases.reference(
      `explain/${label}/groups`,
      Q.explain(named(first), ['test.group', 'test.use'], { ...(cross ? { cross } : {}), sources: groups }),
    )
  }
  cases.reference('why/members-and-groups', Q.why(named(second), 1000, { sources: Q.nodes('member', 'key', 'm0').union(Q.nodes('dependencyGroup', 'name', 'test')), total: true }))
  cases.reference('dependents/depth-2', Q.dependents(packages, 2))
  cases.reference('dependencies/depth-2', Q.dependencies(packages, 2))
  cases.reference('variants/all', Q.variants())
  cases.reference('variants/marked', Q.variants(Q.subjects('workspace').where(Q.overlay('test.workspace').exists())))
  cases.reference('variants/reading-direct/all', Q.variants(), { spec: 'micro-sbom-reading-direct' })
  cases.reference('variants/reading-direct/marked', Q.variants(Q.subjects('workspace').where(Q.overlay('test.workspace').exists())), {
    spec: 'micro-sbom-reading-direct',
  })
  cases.reference('explain/none', Q.explain(named('nothing')))

  const marks = { unresolvedOverlays: ['test.unknown'] }
  cases.reference('marks/reaches', Q.paths('group', groups, dependenciesOf(named(second)), 'all').reaches(), marks)
  cases.reference('marks/why', Q.why(named(second), 1, { total: true }), marks)
  cases.reference('marks/dependents', Q.dependents(named(first)), marks)
  cases.reference('marks/dependencies', Q.dependencies(named(first), undefined, 'all'), marks)
  cases.reference('marks/dropped', Q.dropped(named(first), { cross: 'all', bySource: true }), marks)
  cases.reference('marks/reverse-steps', Q.reverseSteps('group', dependenciesOf(named(first))), marks)
  cases.reference('marks/introduced-by', Q.introducedBy('use', named(first), 'all'), marks)
  cases.reference('marks/subjects-use', Q.subjects('use'), marks)
  cases.reference('marks/member-dependencies', Q.subjects('memberDependency'), marks)
  cases.reference('marks/variants', Q.variants(), marks)
  const memberMarks = { unresolvedOverlays: ['test.unknownMember'] }
  cases.reference('marks/member/reaches', Q.paths('group', groups, dependenciesOf(named(second)), 'all').reaches(), memberMarks)
  cases.reference('marks/member/member-dependencies', Q.subjects('memberDependency'), memberMarks)

  cases.reference('params/missing', Q.named('package', 'id', Q.param('ids')))
  cases.reference('params/too-many', Q.named('package', 'id', Q.param('ids')), {
    params: { ids: [first, second] },
    limits: { ...LIMITS, maxParamValues: 1 },
  })
}

// Query language §10 and RS §10, as the docs state them.
function exampleCases(cases: Cases): void {
  const failureaccess = named(FAILUREACCESS)
  const older = named('pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar')
  cases.add('docs/why', 'docs', Q.why(failureaccess, 3, { cross: 'all', total: true, bySource: true }), {
    ok: true,
    value: {
      sort: 'why',
      listings: JSON.parse(example('query-language.md')),
    },
    problems: [],
  })
  cases.add('docs/introduced-by', 'docs', Q.introducedBy('use', failureaccess, 'all'), {
    ok: true,
    value: { sort: 'subjects', kind: 'use', subjects: [[19, 18, 15, 12, 6], [19, 18, 15, 14, 6], [19, 18, 16, 13, 8]] },
    problems: [],
  })
  cases.add('docs/at', 'docs', Q.subjects('use').at(Q.nodes('dependencyGroup', 'name', 'test')), {
    ok: true,
    value: { sort: 'subjects', kind: 'use', subjects: [[19, 18, 15, 14, 6], [19, 18, 15, 14, 5]] },
    problems: [],
  })
  cases.add('docs/dependents', 'docs', Q.dependents(older), { ok: true, value: { sort: 'nodes', nodes: [2, 3] }, problems: [] })
  cases.add('docs/dependents-depth-1', 'docs', Q.dependents(older, 1), {
    ok: true,
    value: { sort: 'nodes', nodes: [2] },
    problems: [],
  })
  const guava = named('pkg:maven/com.google.guava/guava@33.0.0-jre?type=jar')
  const jimfs = named('pkg:maven/com.google.jimfs/jimfs@1.3.0?type=jar')
  cases.add('docs/dependencies', 'docs', Q.dependencies(jimfs), { ok: true, value: { sort: 'nodes', nodes: [0, 2] }, problems: [] })
  cases.add('docs/dependencies-depth-1', 'docs', Q.dependencies(jimfs, 1), {
    ok: true,
    value: { sort: 'nodes', nodes: [2] },
    problems: [],
  })
  cases.add('docs/dependencies-unrewritten', 'docs', Q.steps('group', dependenciesOf(jimfs)).follow('subject'), {
    ok: true,
    value: { sort: 'nodes', nodes: [1, 2] },
    problems: [],
  })
  cases.add('docs/dependencies-guava', 'docs', Q.dependencies(guava, undefined, 'all'), {
    ok: true,
    value: { sort: 'nodes', nodes: [0, 1] },
    problems: [],
  })
  const droppedItem = (source: number | undefined, nodes: number[], packages: number[]) => ({
    ...(source === undefined ? {} : { source }),
    nodes,
    packages,
    unresolved: [],
    incomplete: [],
  })
  for (const [name, query, listings] of [
    ['guava', Q.dropped(guava, { cross: 'all', bySource: true }), [droppedItem(15, [5], [1]), droppedItem(16, [5, 9], [0, 1])]],
    ['jimfs', Q.dropped(jimfs, { cross: 'all', bySource: true }), [droppedItem(16, [9, 10], [0])]],
    ['jimfs-uncrossed', Q.dropped(jimfs, { bySource: true }), [droppedItem(16, [9, 10], [0, 2])]],
    ['guava-together', Q.dropped(guava, { cross: 'all' }), [droppedItem(undefined, [5, 9], [0, 1])]],
  ] as const) {
    cases.add(`docs/dropped-${name}`, 'docs', query, { ok: true, value: { sort: 'dropped', listings }, problems: [] })
  }
  cases.add('docs/variants', 'docs', Q.variants(), {
    ok: true,
    value: { sort: 'variants', listings: [{ workspace: [19, 18], package: 2, dependencies: [6, 10] }] },
    problems: [],
  })
  const declared = { overlay: 'declarations', subject: [19, 18, 15, 6], value: { end: 961, file: 'a/pom.xml', start: 812 } }
  const definedAt = (member: number, file: string) => ({ overlay: 'definedAt', subject: [19, 18, member], value: { file } })
  const attributions = [
    { state: 1, ...declared },
    { state: 1, ...definedAt(15, 'a/pom.xml') },
    { state: 2, ...definedAt(16, 'b/pom.xml') },
    { state: 4, ...declared },
    { state: 4, ...definedAt(15, 'a/pom.xml') },
  ]
  const states = [[12, 5], [12, 6], [13, 8], [14, 5], [14, 6]]
  for (const [cross, edges] of [
    ['all', [[1, 0], [2, 1], [2, 4], [4, 3]]],
    ['matching', [[1, 0], [2, 1], [4, 3]]],
  ] as const) {
    cases.add(`docs/explain-${cross}`, 'docs', Q.explain(failureaccess, ['declarations', 'definedAt'], { cross }), {
      ok: true,
      value: { sort: 'explain', listings: [{ package: 1, states, edges, attributions }] },
      problems: [],
    })
  }
  cases.reference('why-matching', Q.why(failureaccess, 3, { cross: 'matching', total: true, bySource: true }))
  cases.reference('member-dependencies', Q.subjects('memberDependency'))
  cases.reference('dependencies/jimfs', Q.dependencies(jimfs))
  cases.reference('dependencies/matching', Q.dependencies(packages, undefined, 'matching'))
  cases.reference('dropped/guava', Q.dropped(guava, { cross: 'all', bySource: true }))
  cases.reference('dropped/jimfs-matching', Q.dropped(jimfs, { cross: 'matching' }))
  cases.reference('explain/no-overlays', Q.explain(failureaccess))
  cases.reference('explain/written-at', Q.explain(packages, ['definedAt', 'declarations', 'writtenAt'], { cross: 'all' }))
  cases.reference('paths/count', Q.paths('group', members, dependenciesOf(failureaccess), 'all').count())
  cases.reference('paths/all', Q.paths('group', members, dependenciesOf(packages), 'matching').all())
  cases.reference('where/environment', Q.subjects('workspace').where(Q.overlay('environment').eq({ maven: '3.9.9', java: '21.0.3' })))
  cases.reference('where/declarations', Q.subjects('memberDependency').where(Q.overlay('declarations').exists()).up('package'))

  const id = (value: string) => Q.nodes('package', 'id', value)
  cases.refused('c1/kind', Q.nodes('nope'), 'spec')
  cases.refused('c1/field', Q.nodes('member', 'id', 'x'), 'spec')
  cases.refused('c1/slot', packages.follow('dependsOn'), 'spec')
  cases.refused('c1/subject-kind', Q.subjects('nope'), 'spec')
  cases.refused('c1/subjects-field', Q.subjects('use', 'key', 'm*'), 'spec')
  cases.refused('c1/walk', Q.paths('nope', groups, Q.nodes('dependency')).count(), 'spec')
  cases.refused('c1/up', Q.subjects('package').up('use'), 'spec')
  cases.refused('c1/under', Q.subjects('use').under('package'), 'spec')
  cases.refused('c1/up-same-kind', Q.subjects('use').up('use'), 'spec')
  cases.refused('c1/under-same-kind', Q.subjects('member').under('member'), 'spec')
  cases.refused('c1/direct', Q.subjects('memberDependency').direct(), 'spec')
  cases.refused('c1/where-via', Q.subjects('workspace').where(Q.overlay('definedAt').exists().on('member')), 'spec')
  cases.refused('c1/where-via-same-kind', Q.subjects('member').where(Q.overlay('definedAt').exists().on('member')), 'spec')
  cases.refused('c1/cross', Q.paths('unreached', Q.nodes('workspace'), Q.nodes('dependency'), 'all').count(), 'spec')
  for (const [spec, query] of [
    ['micro-sbom-without-uses', Q.introducedBy('use', packages)],
    ['micro-sbom-without-unreached', Q.dependents(packages)],
    ['micro-sbom-without-workspace', Q.variants()],
    ['micro-sbom-without-reads', Q.variants()],
  ] as const) {
    cases.refused(`c1/${spec}`, query, 'spec', { spec })
  }
  cases.refused('c1/micro-sbom-without-unreached/dependencies', Q.dependencies(packages), 'spec', {
    spec: 'micro-sbom-without-unreached',
  })
  cases.refused('c2/field-only', { op: 'nodes', kind: 'package', field: 'id' }, 'sort')
  cases.refused('c2/match-only', { op: 'nodes', kind: 'package', match: { arg: 'literal', value: 'x' } }, 'sort')
  cases.refused('c2/subjects-field-only', { op: 'subjects', kind: 'use', field: 'name' }, 'sort')
  cases.refused('c2/subjects-match-only', { op: 'subjects', kind: 'use', match: { arg: 'literal', value: 'x' } }, 'sort')
  cases.refused('c2/set-sorts', { op: 'set', operation: 'union', left: packages.node, right: Q.subjects('package').node }, 'sort')
  cases.refused('c2/set-kinds', { op: 'set', operation: 'union', left: Q.subjects('use').node, right: Q.subjects('member').node }, 'sort')
  cases.refused('c2/paths-sources', Q.paths('group', packages, Q.nodes('dependency')).count(), 'sort')
  cases.refused('c2/paths-into-uncrossed', Q.paths('group', members, Q.nodes('dependency')).count(), 'sort')
  cases.refused('c2/paths-targets', Q.paths('group', groups, packages).count(), 'sort')
  cases.refused('c2/why-packages', Q.why(members, 1), 'sort')
  cases.refused('c2/why-sources', Q.why(packages, 1, { sources: Q.nodes('dependency') }), 'sort')
  cases.refused('c2/explain-sources', Q.explain(packages, [], { sources: Q.nodes('dependency') }), 'sort')
  cases.refused('c2/explain-overlay-kind', Q.explain(packages, ['environment']), 'sort')
  cases.refused('c2/introduced-by', Q.introducedBy('use', members), 'sort')
  cases.refused('c2/dependents', Q.dependents(members), 'sort')
  cases.refused('c2/dependencies', Q.dependencies(members), 'sort')
  cases.refused('c2/dropped-packages', Q.dropped(members), 'sort')
  cases.refused('c2/dropped-sources', Q.dropped(packages, { sources: Q.nodes('dependency') }), 'sort')
  cases.refused('c2/variants', Q.variants(Q.subjects('member')), 'sort')
  cases.refused('c2/at-level', Q.subjects('member').at(Q.nodes('dependency')), 'sort')
  cases.refused('c2/at-nodes', { op: 'at', input: Q.subjects('use').node, nodes: Q.subjects('use').node }, 'sort')
  cases.refused('c2/ends', { op: 'ends', input: packages.node }, 'sort')
  cases.refused('c3/where-missing', Q.subjects('member').where(Q.overlay('missing').exists()), 'overlay')
  cases.refused('c3/where-kind', Q.subjects('use').where(Q.overlay('definedAt').exists()), 'overlay')
  cases.refused('c3/explain-missing', Q.explain(packages, ['missing']), 'overlay')
  cases.refused('c3/explain-twice', Q.explain(packages, ['definedAt', 'declarations', 'definedAt']), 'overlay')
  cases.refused('c3/no-overlays', Q.subjects('member').where(Q.overlay('definedAt').exists()), 'overlay', {
    withoutOverlays: true,
  })
  cases.refused('c5/ref', { op: 'ref', name: 'x' }, 'ref')
  cases.refused('c5/ref-outside', packages.union(Q.let('x', members, x => x).withNode({ op: 'ref', name: 'x' })), 'ref')
  cases.refused('c6/shortest-0', Q.paths('group', groups, Q.nodes('dependency')).shortest(0), 'limit')
  cases.refused('c6/why-fraction', Q.why(packages, 1.5), 'limit')
  cases.refused('c6/steps-depth-0', Q.steps('group', Q.nodes('dependency'), 0), 'limit')
  cases.refused('c6/dependents-depth-0', Q.dependents(packages, 0), 'limit')
  cases.refused('c6/dependencies-depth-0', Q.dependencies(packages, 0), 'limit')
  const deep = [id('a'), id('b'), id('c'), id('d')].reduce((all, next) => all.union(next))
  cases.refused('c6/depth', deep, 'limit', { limits: { ...LIMITS, maxDepth: 2 } })
  cases.refused('c6/nodes', deep, 'limit', { limits: { ...LIMITS, maxNodes: 3 } })

  cases.add('build/marks-unknown', 'docs', packages, { refusedAtBuild: 'overlay' }, { unresolvedOverlays: ['missing'] })
  cases.add('build/marks-without-overlays', 'docs', packages, { refusedAtBuild: 'overlay' }, {
    unresolvedOverlays: ['definedAt'],
    withoutOverlays: true,
  })
  cases.add('run/param', 'docs', Q.named('package', 'id', Q.param('id')), {
    ok: false,
    error: { kind: 'query', rule: 'param' },
    problems: [],
  })
}

function domainOnAtlas(cases: Cases): void {
  const places = Q.nodes('place')
  for (const [name, query] of [
    ['introduced-by', Q.introducedBy('leg', places)],
    ['dependents', Q.dependents(places)],
    ['dependencies', Q.dependencies(places)],
    ['dropped', Q.dropped(places)],
    ['why', Q.why(places, 1)],
    ['variants', Q.variants()],
    ['explain', Q.explain(places)],
  ] as const) {
    cases.refused(`c1/no-domain/${name}`, query, 'spec')
  }
  cases.refused('c2/at-two-levels', Q.subjects('hop').at(Q.nodes('stop')), 'sort', { spec: 'atlas-with-hops' })
  cases.refused('c2/subjects-field-two-levels', Q.subjects('hop', 'unmapped', '*'), 'sort', { spec: 'atlas-with-hops' })
  cases.refused('c1/direct-no-walk', Q.subjects('hop').direct(), 'spec', { spec: 'atlas-with-hops' })
  const unmapped = [{ kind: 'unresolved', nodes: [4] }]
  const stops = Q.nodes('stop')
  cases.add('caveat/slot-level', 'docs', Q.subjects('hop'), {
    ok: true,
    value: { sort: 'subjects', kind: 'hop', subjects: [[6, 5], [7, 6], [8, 5]] },
    problems: unmapped,
  }, { spec: 'atlas-with-hops' })
  cases.add('caveat/follow', 'docs', stops.follow('next'), { ok: true, value: { sort: 'nodes', nodes: [5, 6] }, problems: unmapped })
  cases.add('caveat/listers', 'docs', stops.listers('next', 'stop'), {
    ok: true,
    value: { sort: 'nodes', nodes: [6, 7, 8] },
    problems: unmapped,
  })
}

// Shapes the brute force cannot count, by how they are built.
function layerCases(cases: Cases, doc: readonly unknown[], layers: number): void {
  const total = 2n ** BigInt(layers)
  const at = (test: (fields: Fields) => boolean) => doc.findIndex((_, position) => test(fieldsAt(doc, position)))
  const dependencyOf = (id: string) => {
    const pkg = at(fields => fields['id'] === id)
    return at(fields => fields['type'] === 'dependency' && fields['package'] === pkg)
  }
  const group = at(fields => fields['type'] === 'dependencyGroup')
  const listed = [
    ...Array.from({ length: layers }, (_, layer) => {
      const below = layers - 1 - layer
      return Math.min(dependencyOf(`a${below}@1`), dependencyOf(`b${below}@1`))
    }),
    dependencyOf('x@1'),
  ]
  const [target = -1] = listed.slice(-1)
  const count = corpusCount(total)
  const [chained] = chainedPaths([[listed.map(node => [group, node] as const)]])
  const x = named('x@1')
  cases.add('count', 'construction', Q.paths('group', groups, dependenciesOf(x)).count(), {
    ok: true,
    value: { sort: 'count', counts: [{ source: group, target, count }] },
    problems: [],
  })
  // A dependency of layer l, numbered from the top, is reached by 2^l paths.
  const every = [
    ...Array.from({ length: layers }, (_, layer) => {
      const paths = corpusCount(2n ** BigInt(layer))
      const below = layers - 1 - layer
      return [dependencyOf(`a${below}@1`), dependencyOf(`b${below}@1`)].map(node => ({ source: group, target: node, count: paths }))
    }).flat(),
    { source: group, target, count },
  ].sort((a, b) => a.target - b.target)
  cases.add('count-every-target', 'construction', Q.paths('group', groups, Q.nodes('dependency')).count(), {
    ok: true,
    value: { sort: 'count', counts: every },
    problems: [],
  })
  const member = at(fields => fields['type'] === 'member')
  cases.add('count-every-source', 'construction', Q.paths('group', groups.union(members), dependenciesOf(x), 'all').count(), {
    ok: true,
    value: { sort: 'count', counts: [group, member].sort((a, b) => a - b).map(source => ({ source, target, count })) },
    problems: [],
  })
  cases.add('why-total', 'construction', Q.why(x, 1, { total: true }), {
    ok: true,
    value: { sort: 'why', listings: [{ package: at(fields => fields['id'] === 'x@1'), ...chained, total: count }] },
    problems: [],
  })
  cases.add('shortest-1', 'construction', Q.paths('group', groups, dependenciesOf(x)).shortest(1), {
    ok: true,
    value: { sort: 'shortest', listings: [{ source: group, target, ...chained }] },
    problems: [],
  })
}

// Stops 6 and 7 form a cycle; route 11's detour joins its start's two next stops, so it reaches
// stop 7 by two edges; stop 5 crosses into the region, which enters route 11 again.
function parallelAtlas(): unknown[] {
  return [
    { type: 'place', code: 'A' },
    { type: 'place', code: 'B' },
    { type: 'place', code: 'C' },
    { type: 'place', code: 'D' },
    { type: 'stop', place: 1 },
    { type: 'stop', region: 14, next: [4] },
    { type: 'stop', place: 3, next: [4, 7] },
    { type: 'stop', place: 2, next: [5, 6] },
    { type: 'stop', place: 1, next: [6] },
    { type: 'stop', place: 0, next: [7, 8] },
    { type: 'detour', skip: 8, take: 7 },
    { type: 'route', label: 'main', starts: [9], detours: [10] },
    { type: 'route', label: 'main', starts: [6] },
    { type: 'route', label: 'alt', starts: [8, 4] },
    { type: 'region', name: 'north', routes: [11, 12, 13] },
    { type: 'map', title: 't', regions: [14] },
  ]
}

// Counts over many sources and targets at once, from the brute-force search.
function atlasCountCases(cases: Cases): void {
  const doc = cases.document.doc
  const of = (test: (fields: Fields) => boolean) => doc.flatMap((_, at) => (test(fieldsAt(doc, at)) ? [at] : []))
  const stops = of(fields => fields['type'] === 'stop')
  const routes = of(fields => fields['type'] === 'route')
  const regions = of(fields => fields['type'] === 'region')
  const atB = of(fields => fields['type'] === 'stop' && fields['place'] === 1)
  for (const cross of CROSSINGS) {
    const label = crossName(cross)
    const counted = (name: string, sources: NodesExpr, from: readonly number[], targets: NodesExpr, to: readonly number[]) => {
      const paths = referencePaths(routeWalk(doc), from, to, cross, () => false)
      const counts = from.flatMap(source => {
        const found = paths.counts(source, 200_000)
        if (!found) {
          throw new Error(`${cases.document.name}/${name}: the reference gave up`)
        }
        return [...found].sort(([a], [b]) => a - b).map(([target, count]) => ({ source, target, count: corpusCount(count) }))
      })
      cases.add(`count/${label}/${name}`, 'reference', Q.paths('route', sources, targets, cross).count(), {
        ok: true,
        value: { sort: 'count', counts },
        problems: [],
      })
    }
    const sources = cross ? Q.nodes('route').union(Q.nodes('region')) : Q.nodes('route')
    const from = cross ? [...routes, ...regions] : routes
    counted('every-source-every-target', sources, from, Q.nodes('stop'), stops)
    counted('one-source-every-target', Q.nodes('route', 'label', 'alt'), routes.filter(at => fieldsAt(doc, at)['label'] === 'alt'), Q.nodes('stop'), stops)
    counted('every-source-one-place', sources, from, Q.nodes('place', 'code', 'B').listers('at', 'stop'), atB)
  }
}

function budgetCases(cases: Cases, layers: number): void {
  const x = named('x@1')
  const failed = { ok: false, error: { kind: 'steps' }, problems: [] }
  const paths = 2 ** layers
  // B3 checks a listing's bound before listing.
  cases.add('budget/why', 'docs', Q.why(x, paths, { total: true }), failed, { options: { budget: paths } })
  cases.add('budget/shortest', 'docs', Q.paths('group', groups, dependenciesOf(x)).shortest(paths), failed, {
    options: { budget: paths },
  })
}

function atlasRows(layers: number, width: number): { doc: unknown[]; first: number; map: number } {
  const doc: unknown[] = ['A', 'B', 'C', 'D'].map(code => ({ type: 'place', code }))
  const first = doc.length
  for (let layer = 0; layer < layers; layer++) {
    const before = Array.from({ length: width }, (_, at) => first + (layer - 1) * width + at)
    for (let at = 0; at < width; at++) {
      doc.push({ type: 'stop', place: doc.length % 4, ...(layer ? { next: before } : {}) })
    }
  }
  const route = doc.length
  const starts = Array.from({ length: width }, (_, at) => route - width + at)
  doc.push({ type: 'route', label: 'main', starts }, { type: 'region', name: 'north', routes: [route] })
  doc.push({ type: 'map', regions: [route + 1], title: 't' })
  return { doc, first, map: route + 2 }
}

function placesFrom(map: number, stops: readonly number[]) {
  const places = [...new Set(stops.map(stop => stop % 4))].sort((x, y) => x - y)
  return places.map(place => [map, place])
}

function reachCases(document: (name: string, doc: readonly unknown[], atlas: boolean) => Document): string[] {
  const subjects = (kind: string, found: unknown) => ({ ok: true, value: { sort: 'subjects', kind, subjects: found }, problems: [] })
  const far = atlasRows(FAR_STEPS + 3, 1)
  const chain = new Cases(document('atlas-chain', far.doc, true), 'atlas-reach')
  const reached = Array.from({ length: 3 }, (_, at) => far.first + at)
  chain.add('far-place', 'construction', Q.subjects('farPlace'), subjects('farPlace', placesFrom(far.map, reached)))
  const wide = atlasRows(WIDE_STEPS + 1, 2)
  const rows = new Cases(document('atlas-rows', wide.doc, true), 'atlas-reach')
  // Its roots end 2^WIDE_STEPS paths from each start.
  rows.add('budget/wide-place', 'construction', Q.nodes('place').except(Q.subjects('widePlace').ends()), { ok: false, error: { kind: 'steps' }, problems: [] }, {
    options: { budget: 2 ** (WIDE_STEPS / 2) },
  })
  rows.add('wide-place', 'construction', Q.subjects('widePlace'), subjects('widePlace', placesFrom(wide.map, [wide.first, wide.first + 1])))
  return [...chain.lines, ...rows.lines]
}

export const CORPUS_SEEDS = 5

export async function generatedCorpus(scale = 1, seeds = CORPUS_SEEDS): Promise<Map<string, string>> {
  const files: Generated[] = []
  const suites = new Map<string, string[]>()
  const documents: Document[] = []
  const suite = (name: string, lines: readonly string[]) => {
    suites.set(name, [...(suites.get(name) ?? []), ...lines])
  }
  const document = (
    name: string,
    doc: readonly unknown[],
    atlas = false,
    overlays?: ReadonlyMap<string, ReferenceOverlay>,
    written?: unknown,
  ) => {
    const found = { name, atlas, doc, ...(overlays ? { overlays } : {}), ...(written === undefined ? {} : { written }) }
    documents.push(found)
    return found
  }

  const specExample = new Cases(document('spec-example', exampleDoc(), false, exampleOverlays(), JSON.parse(example('micro-sbom.md'))))
  exampleCases(specExample)
  suite('spec-example', specExample.lines)
  const atlasCases = new Cases(document('atlas', atlas(), true), 'atlas')
  domainOnAtlas(atlasCases)
  suite('refusals', atlasCases.lines)
  const parallel = new Cases(document('atlas-parallel', parallelAtlas(), true), 'atlas')
  atlasCountCases(parallel)
  suite('counts', parallel.lines)

  const shape = (
    name: string,
    { doc, written }: { doc: unknown[]; written?: unknown },
    seed: number,
    first: string,
    second?: string,
    streamed = false,
  ) => {
    const cases = new Cases(document(name, doc, false, testOverlays(doc, seed), written), 'micro-sbom', scale > 1, streamed)
    operatorCases(cases, first, second)
    return cases.lines
  }
  suite('shapes', shape('flagged-example', { doc: flaggedExample() }, 0, FAILUREACCESS, 'pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar'))
  suite('shapes', shape('empty-unresolved-group', { doc: await rebuilt(emptyGroupDoc()) }, 0, 'p@1', 'q@1'))
  suite('shapes', shape('member-layers', { doc: await rebuilt(memberLayers(3)) }, 0, 'x@1', undefined, true))
  suite('shapes', shape('short-beside-long', { doc: await rebuilt(shortBesideLong(3, 4)) }, 0, 't0@1', 'c0@1'))
  suite('shapes', shape('crossed-cycles', { doc: await rebuilt(crossedCycles()) }, 0, 't@1', 'u@1'))
  const bigDoc = await rebuilt(dependencyLayers(70))
  const big = new Cases(document('layers-70', bigDoc))
  layerCases(big, bigDoc, 70)
  suite('shapes', big.lines)
  const smallDoc = await rebuilt(dependencyLayers(8))
  const small = new Cases(document('layers-8', smallDoc), 'micro-sbom', false, true)
  layerCases(small, smallDoc, 8)
  budgetCases(small, 8)
  small.reference('all', Q.paths('group', groups, dependenciesOf(named('x@1'))).all())
  suite('shapes', small.lines)
  suite('shapes', reachCases(document))

  for (let seed = 1; seed <= seeds; seed++) {
    suite('generated', shape(`modules-${seed}`, await lockfileDocument(seed, scale, false), seed, 'p0@1', 'p1@1'))
    suite('generated', shape(`workspaces-${seed}`, await lockfileDocument(seed, scale, true), seed, 'p1@1', 'p2@1'))
  }

  for (const [name, spec] of Object.entries(CORPUS_SPECS)) {
    files.push({ path: `specs/${name}.json`, text: `${JSON.stringify(JSON.parse(specSource(spec())), undefined, 2)}\n` })
  }
  for (const { name, atlas: ofAtlas, doc, overlays, written: given } of documents) {
    const written = given ?? laidOut(ofAtlas ? ATLAS : MICRO_SBOM_SPEC, doc)
    if (!ofAtlas) {
      const problems = await validateMicroSBOM(JSON.stringify(written), CORPUS_REGISTRIES['micro-sbom'])
      if (problems.length) {
        throw new Error(`Document ${name} breaks ${problems.map(problem => problem.rule).join(', ')}`)
      }
    }
    files.push({ path: `documents/${name}.json`, text: documentLines(written) })
    if (overlays) {
      files.push({ path: `hosts/${name}.json`, text: hostFile(overlays) })
    }
  }
  for (const [name, lines] of suites) {
    files.push({ path: `queries/${name}.jsonl`, text: `${lines.join('\n')}\n` })
  }
  for (const file of [...(await formatFiles()), ...(await lockfileCorpusFiles())]) {
    files.push(file)
  }
  for (const name of readdirSync(CORPUS_REGISTRY_DIR).filter(file => file.endsWith('.json')).sort()) {
    files.push({ path: `registries/${name}`, text: readFileSync(join(CORPUS_REGISTRY_DIR, name), 'utf8') })
  }
  return new Map(files.map(({ path, text }) => [path, text]))
}

const READS = new Map<string, string | undefined>()

function domainReads(name: string): string | undefined {
  if (!READS.has(name)) {
    const reads = child(child(engineDescription(corpusSpec(name)), 'domain'), 'reads')
    READS.set(name, typeof reads === 'string' ? reads : undefined)
  }
  return READS.get(name)
}
