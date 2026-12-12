import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { graphValueBytes } from '../../src/graph/graph-builder.js'
import { graphExtensionProblems } from '../../src/graph/graph-validate.js'
import { engine } from '../../src/engine/engine.js'
import { engineCall } from '../../src/graph/graph-errors.js'
import { flatLists, listStarts, splitLists } from '../../src/util/arrays.js'
import { field, positions, text } from './test-corpus.js'

import type { CorpusFrom } from './test-corpus.js'
import type { GraphProblem } from '../../src/graph/graph-validate.js'
import type { NativeLockfileWorkspace } from '../../src/query/graph-query-native.js'

export type ContentsMemberInput = {
  readonly contents: readonly number[]
  readonly children: readonly (readonly number[])[]
  readonly groups: readonly (readonly number[])[]
  readonly declarations?: readonly number[]
  readonly asked?: readonly number[]
}

export type LockfileEncodingJson = {
  readonly members: { groups: number[]; declarations: number[][]; uses: number[][] }[]
  readonly contents: number[]
  readonly dependsOn: number[][]
  readonly dependencyOf: number[]
  readonly groups: { direct: number[]; replacements: [number, number][] }[]
  readonly unreached: number[]
}

/** An encoder case: contents are a label shifted left by `flags` bits, labels ordered as numbers. */
export type LockfileCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly flags: number
  readonly members: readonly ContentsMemberInput[]
  readonly expected: LockfileEncodingJson
}

export type LockfileDeclared = {
  readonly name: string
  readonly subject: string
  readonly paths: readonly (readonly number[])[]
}

export type LockfileFormCase = {
  readonly name: string
  readonly from: CorpusFrom
  readonly document: unknown
  readonly declared?: LockfileDeclared
  readonly expected: readonly GraphProblem[]
}

export async function lockfileEncoding(flags: number, members: readonly ContentsMemberInput[]): Promise<LockfileEncodingJson> {
  const workspace = new ContentsWorkspace(flags)
  const added = []
  for (const member of members) {
    added.push(await workspace.addMember(contentsGraph(member.contents, member.children), member.groups, member.declarations, member.asked))
  }
  const encoding = await workspace.finish()
  return {
    members: added.map(({ groups, declarations, uses }) => ({ groups, declarations, uses })),
    contents: Array.from(encoding.contents),
    dependsOn: encoding.dependsOn.map(targets => Array.from(targets)),
    dependencyOf: Array.from(encoding.dependencyOf),
    groups: encoding.groups.map(({ direct, replacements }) => ({ direct, replacements })),
    unreached: encoding.unreached,
  }
}

export async function lockfileFormProblems(document: unknown, declared: LockfileDeclared | undefined): Promise<GraphProblem[]> {
  const overlays = declared ? [{ name: declared.name, subject: declared.subject, paths: Int32Array.from(declared.paths.flat()) }] : []
  return (await graphExtensionProblems(MICRO_SBOM_SPEC, await graphValueBytes(document), overlays)).problems
}

function lists(value: unknown): number[][] {
  if (!Array.isArray(value)) {
    throw new Error(`Not a list of lists: ${JSON.stringify(value)}`)
  }
  return value.map(positions)
}

function optionalPositions(value: unknown, name: string): number[] | undefined {
  const found = field(value, name)
  return found === undefined ? undefined : positions(found)
}

export function lockfileMembersOf(value: unknown): ContentsMemberInput[] {
  const members = field(value, 'members')
  if (!Array.isArray(members)) {
    throw new Error(`No members in ${JSON.stringify(value)}`)
  }
  return members.map(member => {
    const declarations = optionalPositions(member, 'declarations')
    const asked = optionalPositions(member, 'asked')
    return {
      contents: positions(field(member, 'contents')),
      children: lists(field(member, 'children')),
      groups: lists(field(member, 'groups')),
      ...(declarations && { declarations }),
      ...(asked && { asked }),
    }
  })
}

export function lockfileDeclaredOf(value: unknown): LockfileDeclared | undefined {
  const declared = field(value, 'declared')
  return declared === undefined
    ? undefined
    : { name: text(declared, 'name'), subject: text(declared, 'subject'), paths: lists(field(declared, 'paths')) }
}

export type ContentsGraph = {
  readonly contents: Int32Array
  readonly childStart: Uint32Array
  readonly children: Uint32Array
}

export function contentsGraph(contents: readonly number[], children: readonly (readonly number[])[]): ContentsGraph {
  const childStart = listStarts(children)
  return { contents: Int32Array.from(contents), childStart, children: flatLists(children, childStart) }
}

export type ContentsMember = {
  readonly groups: number[]
  readonly declarations: number[][]
  // -1 where the group's tree does not reach the position.
  readonly uses: number[][]
}

export type ContentsEncoding = {
  readonly contents: Int32Array
  readonly dependsOn: Uint32Array[]
  readonly dependencyOf: Int32Array
  readonly groups: {
    readonly direct: number[]
    // Sorted by from.
    readonly replacements: [number, number][]
  }[]
  readonly unreached: number[]
}

/**
 * The engine's encoder on contents alone, for the encoding corpus. A content is a label shifted
 * left by `flagBits`, plus a bit per flag; labels rank as numbers.
 */
export class ContentsWorkspace {
  private readonly encoder: NativeLockfileWorkspace
  private readonly labels = new Set<number>()

  constructor(private readonly flagBits: number) {
    this.encoder = new (engine().NativeLockfileWorkspace)(flagBits)
  }

  async addMember(
    graph: ContentsGraph,
    groupDirects: readonly (readonly number[])[],
    declarations: readonly number[] = [],
    asked: readonly number[] = [],
  ): Promise<ContentsMember> {
    for (const content of graph.contents) {
      this.labels.add(content >> this.flagBits)
    }
    const added = await engineCall(() => this.encoder.addMember(
      graph.contents,
      graph.childStart,
      graph.children,
      listStarts(groupDirects),
      flatLists(groupDirects),
      Uint32Array.from(declarations),
      Uint32Array.from(asked),
    ))
    return {
      groups: Array.from(added.groups),
      declarations: splitLists(added.declarationStarts, added.declarations),
      uses: Array.from(added.groups, (_, group) => Array.from(added.uses.subarray(group * asked.length, (group + 1) * asked.length))),
    }
  }

  async finish(): Promise<ContentsEncoding> {
    const labels = [...this.labels].sort((a, b) => a - b)
    const rank = new Uint32Array(labels.reduce((size, label) => Math.max(size, label + 1), 0))
    for (const [at, label] of labels.entries()) {
      rank[label] = at
    }
    const encoding = await engineCall(() => this.encoder.finish(rank))
    const replacements = splitLists(encoding.replacementStarts, encoding.replacements)
    return {
      contents: encoding.contents,
      dependsOn: Array.from({ length: encoding.dependsOnStarts.length - 1 }, (_, at) =>
        encoding.dependsOn.subarray(encoding.dependsOnStarts[at], encoding.dependsOnStarts[at + 1]),
      ),
      dependencyOf: encoding.dependencyOf,
      groups: splitLists(encoding.directStarts, encoding.direct).map((direct, group) => ({
        direct,
        replacements: Array.from({ length: (replacements[group]?.length ?? 0) / 2 }, (_, at): [number, number] => [
          replacements[group]?.[2 * at] ?? -1,
          replacements[group]?.[2 * at + 1] ?? -1,
        ]),
      })),
      unreached: Array.from(encoding.unreached),
    }
  }
}
