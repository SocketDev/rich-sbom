import { canonicalJson } from '../../src/util/canonical-json.js'
import { MICRO_SBOM_SPEC, isObject } from '../../src/format/document.js'
import {
  GraphOverlayError,
  MicroSBOMOverlays,
  composeMicroSBOMOverlays,
} from '../../src/overlay/overlay.js'
import { readGraphOverlayForm } from '../../src/overlay/overlay-forms.js'
import {
  MicroSBOMRecordError,
  MicroSBOMStore,
  composeMicroSBOMs,
} from '../../src/store/store.js'
import { LockfileWorkspace, lockfileGraph } from '../../src/lockfile/lockfile.js'
import { identity, push } from './test-utils.js'
import { HOST } from './test-host.js'
import { declaredIn } from './test-declarations.js'
import { laidOut } from './test-record-list.js'
import { microSBOMValidation, validateMicroSBOM } from '../../src/format/validate.js'
import { GraphTextError } from '../../src/graph/graph-errors.js'

import type { LockfileSubject } from '../../src/lockfile/lockfile.js'
import type { HostValues } from './test-host.js'

function name(prefix: string, at: number): string {
  return `${prefix}${String(at).padStart(8, '0')}`
}

// One producer, workspace and member, whose group's direct dependencies are
// these; optionally a note on every use of the group, in one run.
function oneMember(
  doc: unknown[],
  direct: readonly number[],
  notedUses = 0,
): void {
  const group = push(doc, { type: 'dependencyGroup', name: 'main', direct })
  const member = push(doc, {
    type: 'member',
    key: 'member',
    dependencyGroups: [group],
  })
  const workspace = push(doc, {
    type: 'workspace',
    root: member,
    members: [member],
  })
  const producer = push(doc, {
    type: 'producer',
    tool: 'example',
    workspaces: [workspace],
  })
  if (notedUses) {
    push(doc, {
      type: 'overlay',
      name: 'example.note',
      scope: [producer, workspace, member, group],
      subjects: notedUses,
      values: ['noted'],
      column: '0',
      lengths: [notedUses],
    })
  }
}

function packages(doc: unknown[], count: number, prefix = 'pkg-'): number {
  const first = doc.length
  for (let at = 0; at < count; at++) {
    doc.push({ type: 'package', id: name(prefix, at) })
  }
  return first
}

const SHAPES = {
  // Each dependency brings in the one before it.
  chain(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    for (let at = 0; at < n; at++) {
      doc.push(
        at
          ? {
              type: 'dependency',
              package: first + at,
              dependsOn: [doc.length - 1],
            }
          : { type: 'dependency', package: first },
      )
    }
    oneMember(doc, [doc.length - 1], n)
    return doc
  },
  // One dependsOn cycle over two packages, which shares down to two nodes.
  ring(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, 2)
    const start = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependency',
        package: first + (at % 2),
        dependsOn: [start + ((at + 1) % n)],
      })
    }
    oneMember(doc, [start])
    return doc
  },
  // Two dependencies per layer, each bringing in both of the layer below:
  // 2^n paths, 2n uses.
  layers(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, 2 * n)
    const start = doc.length
    for (let layer = 0; layer < n; layer++) {
      for (let side = 0; side < 2; side++) {
        const below = start + 2 * (layer - 1)
        doc.push(
          layer
            ? {
                type: 'dependency',
                package: first + 2 * layer + side,
                dependsOn: [below, below + 1],
              }
            : { type: 'dependency', package: first + side },
        )
      }
    }
    oneMember(doc, [doc.length - 2, doc.length - 1], 2 * n)
    return doc
  },
  // Two n-cliques of dependencies over the same packages, the second also
  // bringing in the first: both share down to one clique.
  cliqueIntoClique(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    const inner = Array.from({ length: n }, (_, at) => first + n + at)
    const outer = Array.from({ length: n }, (_, at) => first + 2 * n + at)
    for (let at = 0; at < n; at++) {
      doc.push({ type: 'dependency', package: first + at, dependsOn: inner })
    }
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependency',
        package: first + at,
        dependsOn: [inner[0] ?? 0, ...outer],
      })
    }
    oneMember(doc, [inner[0] ?? 0, outer[0] ?? 0])
    return doc
  },
  // n workspaces sharing one member, whose group's tree is a chain of n
  // dependencies down to a module dependency on that member, and one more
  // workspace without it.
  sharedMember(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    // After the module dependency, the chain and the group.
    const shared = first + n + 1 + n + 1
    doc.push({ type: 'dependency', member: shared })
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependency',
        package: first + at,
        dependsOn: [doc.length - 1],
      })
    }
    const group = push(doc, {
      type: 'dependencyGroup',
      name: 'main',
      direct: [doc.length - 1],
    })
    push(doc, { type: 'member', key: 'shared', dependencyGroups: [group] })
    const own = doc.length
    for (let at = 0; at <= n; at++) {
      doc.push({ type: 'member', key: name('member-', at) })
    }
    const workspaces = doc.length
    for (let at = 0; at <= n; at++) {
      doc.push({
        type: 'workspace',
        root: own + at,
        members: at < n ? [shared, own + at] : [own + at],
      })
    }
    doc.push({
      type: 'producer',
      tool: 'example',
      workspaces: Array.from({ length: n + 1 }, (_, at) => workspaces + at),
    })
    return doc
  },
  // A chain of n dependencies, each also on a module dependency on a member of
  // its own, all in one workspace, and one more workspace without them.
  distinctModules(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    // After the module dependencies, the chain and the group.
    const members = first + 3 * n + 1
    for (let at = 0; at < n; at++) {
      doc.push({ type: 'dependency', member: members + at })
    }
    for (let at = n - 1; at >= 0; at--) {
      const next = doc.length - 1
      doc.push({
        type: 'dependency',
        package: first + at,
        dependsOn: at < n - 1 ? [first + n + at, next] : [first + n + at],
      })
    }
    const group = push(doc, {
      type: 'dependencyGroup',
      name: 'main',
      direct: [doc.length - 1],
    })
    for (let at = 0; at <= n; at++) {
      doc.push({
        type: 'member',
        key: name('member-', at),
        ...(at === 0 ? { dependencyGroups: [group] } : {}),
      })
    }
    const workspaces = push(doc, {
      type: 'workspace',
      root: members,
      members: Array.from({ length: n }, (_, at) => members + at),
    })
    push(doc, { type: 'workspace', root: members + n, members: [members + n] })
    doc.push({
      type: 'producer',
      tool: 'example',
      workspaces: [workspaces, workspaces + 1],
    })
    return doc
  },
  // n workspaces, each with a member of its own and one they share, whose
  // groups all lead to a chain of n dependencies down to a module dependency
  // on the shared member, and one more workspace without it.
  sharedTree(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    // After the module dependency, the chain and the groups.
    const shared = first + n + 1 + n + n
    doc.push({ type: 'dependency', member: shared })
    for (let at = n - 1; at >= 0; at--) {
      doc.push({
        type: 'dependency',
        package: first + at,
        dependsOn: [doc.length - 1],
      })
    }
    const head = doc.length - 1
    const groups = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependencyGroup',
        name: name('group-', at),
        direct: [head],
      })
    }
    doc.push({ type: 'member', key: 'shared' }, { type: 'member', key: 'lone' })
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'member',
        key: name('member-', at),
        dependencyGroups: [groups + at],
      })
    }
    const workspaces = push(doc, {
      type: 'workspace',
      root: shared + 1,
      members: [shared + 1],
    })
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'workspace',
        root: shared + 2 + at,
        members: [shared, shared + 2 + at],
      })
    }
    doc.push({
      type: 'producer',
      tool: 'example',
      workspaces: Array.from({ length: n + 1 }, (_, at) => workspaces + at),
    })
    return doc
  },
  // n workspaces, each a member with a main group on a dependency of its own
  // and a dev group on that dependency's child, and one leaf they all share.
  projects(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, 2 * n + 1)
    const leaf = push(doc, { type: 'dependency', package: first + 2 * n })
    for (let at = 0; at < n; at++) {
      const child = push(doc, {
        type: 'dependency',
        package: first + 2 * at + 1,
        dependsOn: [leaf],
      })
      doc.push({
        type: 'dependency',
        package: first + 2 * at,
        dependsOn: [child],
      })
    }
    const groups = doc.length
    for (let at = 0; at < n; at++) {
      const head = leaf + 2 * at + 2
      doc.push(
        { type: 'dependencyGroup', name: 'dev', direct: [head - 1] },
        { type: 'dependencyGroup', name: 'main', direct: [head] },
      )
    }
    const members = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'member',
        key: name('member-', at),
        dependencyGroups: [groups + 2 * at + 1, groups + 2 * at],
      })
    }
    const workspaces = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'workspace',
        root: members + at,
        members: [members + at],
      })
    }
    doc.push({
      type: 'producer',
      tool: 'example',
      workspaces: Array.from({ length: n }, (_, at) => workspaces + at),
    })
    return doc
  },
  // n members, each labelled with one shared item of `chars` characters.
  sharedItem(n: number, chars = 0): unknown[] {
    const doc: unknown[] = []
    const group = push(doc, { type: 'dependencyGroup', name: 'main' })
    const first = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'member',
        key: name('member-', at),
        dependencyGroups: [group],
      })
    }
    const workspace = push(doc, {
      type: 'workspace',
      root: first,
      members: Array.from({ length: n }, (_, at) => first + at),
    })
    const producer = push(doc, {
      type: 'producer',
      tool: 'example',
      workspaces: [workspace],
    })
    doc.push({
      type: 'overlay',
      name: 'example.advisory',
      scope: [],
      subjects: 1,
      entries: [{ summary: 'x'.repeat(chars) }],
    })
    doc.push({
      type: 'overlay',
      name: 'example.label',
      scope: [producer, workspace],
      subjects: n,
      values: [0],
      column: '0',
      lengths: [n],
    })
    return doc
  },
  // n members sharing one group of a chain of n dependencies, a note on each
  // of their n² uses.
  sharedGroup(n: number): unknown[] {
    const doc: unknown[] = []
    const first = packages(doc, n)
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependency',
        package: first + at,
        ...(at ? { dependsOn: [doc.length - 1] } : {}),
      })
    }
    const group = push(doc, {
      type: 'dependencyGroup',
      name: 'main',
      direct: [doc.length - 1],
    })
    notedMembers(doc, n, () => [group], n * n)
    return doc
  },
  // n members, each with a group of its own over one chain of n dependencies,
  // where the group replaces the chain's end with a dependency of its own: n
  // distinct trees of n + 2 uses.
  distinctReplacements(n: number): unknown[] {
    const doc: unknown[] = []
    const end = packages(doc, 1, 'end-')
    const ends = packages(doc, n, 'own-')
    const chain = packages(doc, n)
    const own = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({ type: 'dependency', package: ends + at })
    }
    const usual = push(doc, { type: 'dependency', package: end })
    const replaced = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({ type: 'dependency', package: end, dependsOn: [own + at] })
    }
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependency',
        package: chain + at,
        dependsOn: [at ? doc.length - 1 : usual],
      })
    }
    const top = doc.length - 1
    const replacements = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({ type: 'replacement', from: usual, to: replaced + at })
    }
    const groups = doc.length
    for (let at = 0; at < n; at++) {
      doc.push({
        type: 'dependencyGroup',
        name: 'main',
        direct: [top],
        replacements: [replacements + at],
      })
    }
    notedMembers(doc, n, at => [groups + at], n * (n + 2))
    return doc
  },
} as const satisfies Record<string, (n: number, chars?: number) => unknown[]>

// n members of one workspace, and a note on every use, in one run.
function notedMembers(
  doc: unknown[],
  n: number,
  groupsOf: (member: number) => number[],
  uses: number,
): void {
  const first = doc.length
  for (let at = 0; at < n; at++) {
    doc.push({
      type: 'member',
      key: name('member-', at),
      dependencyGroups: groupsOf(at),
    })
  }
  const workspace = push(doc, {
    type: 'workspace',
    root: first,
    members: Array.from({ length: n }, (_, at) => first + at),
  })
  push(doc, { type: 'producer', tool: 'example', workspaces: [workspace] })
  doc.push({
    type: 'overlay',
    name: 'example.note',
    scope: [],
    subjects: uses,
    values: ['noted'],
    column: '0',
    lengths: [uses],
  })
}

function isShape(shape: unknown): shape is keyof typeof SHAPES {
  return typeof shape === 'string' && Object.hasOwn(SHAPES, shape)
}

function numberAt(input: unknown, key: string): number | undefined {
  const value = isObject(input) ? input[key] : undefined
  return typeof value === 'number' ? value : undefined
}

async function composed(input: unknown, dropUnknown: boolean) {
  const listed = isObject(input) ? input['docs'] : undefined
  const docs = Array.isArray(listed)
    ? listed.map(documentOf)
    : Array.from({ length: numberAt(input, 'times') ?? 2 }, () =>
        documentOf(input),
      )
  const parts: MicroSBOMOverlays<string, HostValues>[] = []
  for (const doc of docs) {
    parts.push(await MicroSBOMOverlays.load(doc, identity, HOST))
  }
  const whole = await composeMicroSBOMOverlays(HOST, identity, parts, { dropUnknown })
  const written = await text(whole)
  const problems =
    isObject(input) && input['check'] === false
      ? undefined
      : await validateMicroSBOM(written, HOST)
  return {
    nodes: whole.store.size,
    rules: problems && rulesOf(problems),
    text: written.length < 4096 ? written : undefined,
    ...(dropUnknown ? { dropped: whole.dropped } : {}),
  }
}

// A document as JSON text, a shape to build, or the input itself.
function documentOf(input: unknown): unknown {
  if (Array.isArray(input)) {
    return laidOut(MICRO_SBOM_SPEC, input)
  }
  const text = isObject(input) ? input['text'] : undefined
  if (typeof text === 'string') {
    return JSON.parse(text)
  }
  const shape = isObject(input) ? input['shape'] : undefined
  if (!isShape(shape)) {
    throw new TypeError('No document to read')
  }
  return laidOut(
    MICRO_SBOM_SPEC,
    declaredIn(HOST, SHAPES[shape](numberAt(input, 'n') ?? 1, numberAt(input, 'chars'))),
  )
}

function textOf(input: unknown): string {
  const text = isObject(input) ? input['text'] : undefined
  return typeof text === 'string' ? text : JSON.stringify(documentOf(input))
}

function rulesOf(problems: readonly { rule: string }[]): string[] {
  return [...new Set(problems.map(({ rule }) => rule))]
}

async function text(written: {
  chunks(): AsyncIterable<string>
}): Promise<string> {
  const parts: string[] = []
  for await (const chunk of written.chunks()) {
    parts.push(chunk)
  }
  return parts.join('')
}

export type Random = () => number

export function random(seed: number): Random {
  let state = seed >>> 0 || 1
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 2 ** 32
  }
}

export function below(next: Random, n: number): number {
  return Math.floor(next() * n)
}

// A producer of random cyclic graphs, through the builder.
function located(
  store: MicroSBOMStore<string>,
  next: Random,
  node: (ref: number) => number,
  producer: number,
  workspace: number,
  members: readonly number[],
): MicroSBOMOverlays<string, HostValues> {
  const overlays = new MicroSBOMOverlays(store, HOST)
  overlays.set('producer', [node(producer)], { name: 'example' })
  for (const member of members) {
    if (next() < 0.7) {
      overlays.set(
        'definedAt',
        [node(producer), node(workspace), node(member)],
        { file: `f${below(next, 3)}` },
      )
    }
  }
  return overlays
}

// Records any graph, mostly not in lockfile form, as a host that skips the
// lockfile encoder would.
async function randomRecords(
  next: Random,
): Promise<MicroSBOMOverlays<string, HostValues>> {
  const store = new MicroSBOMStore(identity)
  const batch = store.batch()
  const pick = (n: number) => below(next, n)
  const packageCount = 1 + pick(4)
  const dependencyCount = 1 + pick(8)
  const memberCount = 1 + pick(3)
  const pkgs = Array.from({ length: packageCount }, (_, at) =>
    batch.add({ kind: 'package', id: `p${at}` }),
  )
  const members = Array.from({ length: memberCount }, () => batch.reserve())
  const dependencies = Array.from({ length: dependencyCount }, () =>
    batch.reserve(),
  )
  const anyDependency = () => dependencies[pick(dependencyCount)] ?? 0
  for (const dependency of dependencies) {
    const dependsOn = Array.from({ length: pick(3) }, anyDependency)
    batch.define(
      dependency,
      next() < 0.2
        ? {
            kind: 'dependency',
            member: members[pick(memberCount)] ?? 0,
            dependsOn,
          }
        : {
            kind: 'dependency',
            package: pkgs[pick(packageCount)] ?? 0,
            dependsOn,
          },
    )
  }
  for (const [at, member] of members.entries()) {
    const groups = Array.from({ length: pick(3) }, (_, index) =>
      batch.add({
        kind: 'dependencyGroup',
        name: `g${index}`,
        direct: Array.from({ length: 1 + pick(2) }, anyDependency),
      }),
    )
    batch.define(member, {
      kind: 'member',
      key: `m${at}`,
      dependencyGroups: groups,
    })
  }
  const workspace = batch.add({
    kind: 'workspace',
    root: members[0] ?? 0,
    members,
    unreached: next() < 0.5 ? [anyDependency()] : [],
  })
  const producer = batch.add({
    kind: 'producer',
    tool: 'example',
    source: `s${pick(2)}`,
    workspaces: [workspace],
  })
  const node = await batch.commit()
  return located(store, next, node, producer, workspace, members)
}

async function randomLockfile(
  next: Random,
): Promise<MicroSBOMOverlays<string, HostValues>> {
  const store = new MicroSBOMStore(identity)
  const pick = (n: number) => below(next, n)
  const packageCount = 1 + pick(4)
  const memberCount = 1 + pick(3)
  const packages = store.batch()
  const refs = Array.from({ length: packageCount }, (_, at) =>
    packages.add({ kind: 'package', id: `p${at}` }),
  )
  const packageNode = await packages.commit()
  const pkgs = refs.map(packageNode)
  const encoder = new LockfileWorkspace(store)
  const declared: { member: number; ids: number[] }[] = []
  for (let member = 0; member < memberCount; member++) {
    const size = 1 + pick(8)
    const subjects = Array.from({ length: size }, (): LockfileSubject => {
      const roll = next()
      return roll < 0.2
        ? { member: `m${pick(memberCount)}` }
        : {
            package: pkgs[pick(packageCount)] ?? 0,
            ...(roll < 0.25
              ? { unresolved: true }
              : roll < 0.3
                ? { unresolved: true, incomplete: true }
                : {}),
          }
    })
    const children = subjects.map(() =>
      Array.from({ length: pick(3) }, () => pick(size)),
    )
    // A member's groups have names of their own (W3d).
    const groups = Array.from({ length: pick(3) }, (_, index) => ({
      name: `g${index}`,
      direct: Array.from({ length: 1 + pick(2) }, () => pick(size)),
    }))
    const declarations = next() < 0.5 ? [pick(size)] : []
    const added = await encoder.addMember(
      { key: `m${member}`, groups },
      lockfileGraph(subjects, children),
      declarations,
    )
    for (const ids of added.declarations) {
      declared.push({ member, ids })
    }
  }
  const lockfile = await encoder.commit('m0')
  const batch = store.batch()
  const producer = batch.add({
    kind: 'producer',
    tool: 'example',
    source: `s${pick(2)}`,
    workspaces: [lockfile.workspace],
  })
  const node = await batch.commit()
  const { members, workspace } = lockfile
  const overlays = located(store, next, node, producer, workspace, members)
  for (const { member, ids } of declared) {
    for (const id of ids) {
      overlays.set(
        'declarations',
        [
          node(producer),
          workspace,
          members[member] ?? 0,
          lockfile.dependency(id),
        ],
        { file: `f${member}` },
      )
    }
  }
  return overlays
}

const HOSTILE_VALUES: readonly unknown[] = [
  -1,
  0,
  1,
  2,
  1.5,
  1e300,
  2 ** 31,
  2 ** 32,
  'x',
  null,
  [],
  [0],
  [-1],
  {},
  JSON.parse('{"__proto__":1}'),
  '\ud800',
  true,
]

const SPEC = MICRO_SBOM_SPEC
const kindKey = (kind: string, member: string) =>
  SPEC.kinds[SPEC.kindIndex.get(kind) ?? -1]?.keys.get(member) ?? member
const FORM_MEMBERS = [
  ...['scope', 'subjects', 'at', 'values', 'column', 'lengths', 'entries'].map(
    member => SPEC.overlays.keys.get(member) ?? member,
  ),
  kindKey('dependency', 'dependsOn'),
  kindKey('dependency', 'member'),
  kindKey('dependency', 'package'),
  kindKey('workspace', 'unreached'),
  SPEC.chunks.keys.get('value') ?? 'value',
]

// Each record of `doc`'s blocks, as its block and its index there.
function recordsOf(doc: { [member: string]: unknown }): [unknown[], number][] {
  return Object.values(doc).flatMap(block =>
    Array.isArray(block) ? block.map((_, at): [unknown[], number] => [block, at]) : [],
  )
}

function mutate(next: Random, doc: { [member: string]: unknown }): void {
  const records = recordsOf(doc)
  const [block, at] = records[below(next, records.length)] ?? [[], 0]
  const record = block[at]
  if (!isObject(record)) {
    return
  }
  const keys = Object.keys(record)
  const key =
    next() < 0.15
      ? (FORM_MEMBERS[below(next, FORM_MEMBERS.length)] ?? 'n')
      : (keys[below(next, keys.length)] ?? 'n')
  const value = record[key]
  const roll = next()
  const hostile = () => HOSTILE_VALUES[below(next, HOSTILE_VALUES.length)]
  if (Array.isArray(value) && value.length && roll < 0.5) {
    const changed: unknown[] = [...value]
    changed[below(next, changed.length)] =
      next() < 0.5 ? hostile() : below(next, block.length + 2)
    record[key] = changed
  } else if (roll < 0.6) {
    delete record[key]
  } else if (roll < 0.8) {
    record[key] = hostile()
  } else if (typeof value === 'number') {
    record[key] = below(next, block.length + 2)
  }
  if (next() < 0.1) {
    const [otherBlock, other] = records[below(next, records.length)] ?? [block, at]
    block[at] = otherBlock[other]
    otherBlock[other] = record
  }
}

const OVERLAY_RULES = new Set(['O1', 'O2', 'O3', 'O4'])

export function ruleOf(error: unknown): string | undefined {
  return error instanceof MicroSBOMRecordError ||
    error instanceof GraphOverlayError
    ? error.rule
    : undefined
}

function describeError(error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : typeof error
  const message = error instanceof Error ? error.message : String(error)
  return `${kind}: ${message.replace(/(?<![A-Z\d])-?\d+(\.\d+)?(e\+\d+)?/g, 'N')}`
}

export const SCENARIOS = {
  async validate(input: unknown) {
    const problems = await validateMicroSBOM(textOf(input), HOST, {
      lockfileForm: !(isObject(input) && input['lockfileForm'] === false),
    })
    return { rules: rulesOf(problems) }
  },
  async load(input: unknown) {
    const { store } = await MicroSBOMStore.load(documentOf(input), identity)
    return { size: store.size }
  },
  async addDocument(input: unknown) {
    const store = new MicroSBOMStore(identity)
    await store.addDocument(documentOf(input))
    return { size: store.size }
  },
  async loadOverlays(input: unknown) {
    const overlays = await MicroSBOMOverlays.load(
      documentOf(input),
      identity,
      HOST,
      { treeBudget: numberAt(input, 'treeBudget') ?? Infinity },
    )
    return { size: overlays.store.size, names: overlays.names }
  },
  // Composes the loaded documents, or one with itself `times` times, and
  // checks what it writes unless `check` is false.
  async compose(input: unknown) {
    return composed(input, false)
  },
  // As `compose`, dropping what the reader does not know (E8).
  async composeDropping(input: unknown) {
    return composed(input, true)
  },
  async canonical(input: unknown) {
    return { chars: canonicalJson(documentOf(input)).length }
  },
  async readForm(input: unknown) {
    const form = isObject(input) ? input['form'] : undefined
    const subjects = numberAt(input, 'subjects') ?? 0
    const positions = isObject(input) ? input['positions'] : undefined
    if (!isObject(form) || !Array.isArray(positions)) {
      throw new TypeError('No form to read')
    }
    const valueAt = await readGraphOverlayForm('example', form, subjects)
    const asked: unknown[] = positions
    return asked.map(position =>
      typeof position === 'number' ? (valueAt(position) ?? null) : null,
    )
  },
  // The builder's documents validate, but for W13 where the host skips the
  // lockfile encoder, survive loading, and compose commutatively and
  // idempotently.
  async builderProperties(input: unknown) {
    const next = random(numberAt(input, 'seed') ?? 1)
    const failures: string[] = []
    for (let run = numberAt(input, 'runs') ?? 1; run > 0; run--) {
      // Composition carries a graph not in lockfile form as it is (§4).
      const inLockfileForm = run % 2 === 0
      const generate = inLockfileForm ? randomLockfile : randomRecords
      const carried = (rules: string[]) =>
        inLockfileForm ? rules : rules.filter(rule => rule !== 'W13')
      const a = await generate(next)
      const b = await generate(next)
      const textA = await text(a)
      const docA: unknown = JSON.parse(textA)
      const rules = carried(rulesOf(await validateMicroSBOM(textA, HOST)))
      if (rules.length) {
        failures.push(`written document breaks ${rules.join()}`)
        continue
      }
      const loaded = await MicroSBOMOverlays.load(docA, identity, HOST)
      const compose = (...parts: MicroSBOMOverlays<string, HostValues>[]) =>
        composeMicroSBOMOverlays(HOST, identity, parts).then(composed =>
          text(composed),
        )
      if ((await compose(loaded)) !== textA) {
        failures.push('loading and writing again changes the document')
      }
      const ab = await compose(a, b)
      if (ab !== (await compose(b, a))) {
        failures.push('composition is not commutative')
      }
      if ((await compose(a, loaded, a)) !== textA) {
        failures.push('composing a document with itself changes it')
      }
      const composedRules = carried(
        rulesOf(await validateMicroSBOM(ab, HOST)),
      )
      if (composedRules.length) {
        failures.push(`a composed document breaks ${composedRules.join()}`)
      }
      const stores = await composeMicroSBOMs(identity, [a.store, b.store])
      if (
        (await text(stores)) !==
        (await text(await composeMicroSBOMs(identity, [b.store, a.store])))
      ) {
        failures.push('store composition is not commutative')
      }
    }
    return failures
  },
  // Readers refuse a broken document with a typed error naming a rule, never
  // a valid one, and always one that breaks an overlay rule, and one that is
  // not I-JSON with a GraphTextError. Composition, dropping what the reader
  // does not know, carries a W13 break (§4).
  async readerMutations(input: unknown) {
    const next = random(numberAt(input, 'seed') ?? 1)
    const odd = new Map<string, number>()
    const note = (where: string, error: unknown) => {
      const key = `${where} ${describeError(error)}`
      odd.set(key, (odd.get(key) ?? 0) + 1)
    }
    let refused = 0
    let loaded = 0
    for (let run = numberAt(input, 'runs') ?? 1; run > 0; run--) {
      const generate = run % 2 === 0 ? randomLockfile : randomRecords
      const doc: { [member: string]: unknown } = JSON.parse(await text(await generate(next)))
      for (let times = 1 + below(next, 3); times > 0; times--) {
        mutate(next, doc)
      }
      const validation = await microSBOMValidation(JSON.stringify(doc), HOST).catch(
        (error: unknown) => {
          if (error instanceof GraphTextError) {
            return undefined
          }
          throw error
        },
      )
      if (!validation) {
        refused++
        const loadError = await MicroSBOMOverlays.load(doc, identity, HOST).then(
          () => new Error('accepts a document that is not I-JSON'),
          (thrown: unknown) => thrown,
        )
        if (!(loadError instanceof GraphTextError)) {
          note('load', loadError)
        }
        continue
      }
      const rules = rulesOf(validation.problems)
      let overlays: MicroSBOMOverlays<string, HostValues> | undefined
      try {
        overlays = await MicroSBOMOverlays.load(doc, identity, HOST)
        loaded++
        const broken = rules.filter(rule => OVERLAY_RULES.has(rule))
        if (broken.length) {
          note(
            'load',
            new Error(`accepts a document breaking ${broken.join()}`),
          )
        }
      } catch (error) {
        refused++
        if (ruleOf(error) === undefined) {
          note('load', error)
        } else if (!rules.length) {
          note('load of a valid document', error)
        }
      }
      // The validator reaches W13 only past the record rules, so a W13 break
      // may hide behind another, or behind members it does not know.
      const carriesW13 = rules.some(rule => !OVERLAY_RULES.has(rule)) || validation.unchecked.length > 0
      if (overlays) {
        try {
          const composed = await composeMicroSBOMOverlays(
            HOST,
            identity,
            [overlays, overlays],
            { dropUnknown: true },
          )
          const after = rulesOf(
            await validateMicroSBOM(await text(composed), HOST),
          ).filter(rule => rule !== 'W13' || !carriesW13)
          if (after.length) {
            note('composition', new Error(`breaks ${after.join()}`))
          }
        } catch (error) {
          note('composition', error)
        }
      }
    }
    return { refused, loaded, odd: [...odd] }
  },
} as const satisfies Record<string, (input: unknown) => Promise<unknown>>

export type ScenarioName = keyof typeof SCENARIOS

export function isScenarioName(name: unknown): name is ScenarioName {
  return typeof name === 'string' && Object.hasOwn(SCENARIOS, name)
}
