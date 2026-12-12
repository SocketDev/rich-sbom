import { lastAtMost } from '../util/arrays.js'
import { MICRO_SBOM_SPEC, isMicroSBOMKind } from '../format/document.js'
import { shouldYieldEventLoop, yieldEventLoop } from '../util/yield.js'
import { GraphBudgetError } from '../graph/graph-errors.js'

import type { MicroSBOMKind } from '../format/document.js'
import type {
  GraphPathTrie,
  GraphSpec,
  GraphSubject,
  GraphSubjectLevel,
  GraphWalk,
} from '../graph/graph-spec.js'
import type {
  GraphOverlayNumbering,
  GraphOverlayStore,
} from './overlay.js'
import type { MicroSBOMSubjectKind } from '../format/micro-sbom.generated.js'

const SPEC = MICRO_SBOM_SPEC

function subjectKinds(name: MicroSBOMSubjectKind): readonly MicroSBOMKind[] {
  const subject = SPEC.subjects.get(name)
  if (!subject) {
    throw new Error(`The spec has no subject kind ${name}`)
  }
  return subject.kinds.map(kind => {
    if (!isMicroSBOMKind(kind)) {
      throw new Error(`The spec has a kind ${kind} the types do not name`)
    }
    return kind
  })
}

export const MICRO_SBOM_SUBJECT_PATHS: {
  readonly [Kind in MicroSBOMSubjectKind]: readonly MicroSBOMKind[]
} = {
  producer: subjectKinds('producer'),
  workspace: subjectKinds('workspace'),
  member: subjectKinds('member'),
  group: subjectKinds('group'),
  use: subjectKinds('use'),
  memberDependency: subjectKinds('memberDependency'),
  package: subjectKinds('package'),
  producerPackage: subjectKinds('producerPackage'),
}

/**
 * A document's nodes by position. A set slot's targets ascend; every other
 * list is in document order. `block` gives one array per kind.
 */
export type GraphSubjectGraph = {
  readonly size: number
  block(kind: number): readonly number[]
  kindOf(position: number): number
  targets(position: number, slot: number): ArrayLike<number>
  rewrites(position: number, walk: GraphWalk): ReadonlyMap<number, number>
}

/** Numbered as `chunks` would write it, without writing it. */
export function storeSubjectGraph(
  store: Pick<GraphOverlayStore, 'spec' | 'kindIndexOf' | 'targetsOf'>,
  numbering: Pick<GraphOverlayNumbering, 'end' | 'nodeAt' | 'position' | 'tableOf'>,
): GraphSubjectGraph {
  const node = (position: number) => {
    const found = numbering.nodeAt(position)
    if (found === undefined) {
      throw new Error(`The store numbers no node at ${position}`)
    }
    return found
  }
  const blocks = store.spec.kinds.map(kind =>
    numbering.tableOf(kind.index).map(found => numbering.position(found)),
  )
  const lists = store.spec.kinds.map(kind =>
    kind.roles.map(() => new Map<number, number[]>()),
  )
  const rewrites = new Map<string, Map<number, ReadonlyMap<number, number>>>()
  const one = (of: number, slot: number) => {
    const target = store.targetsOf(of, slot)[0]
    if (target === undefined) {
      throw new Error(`Node ${of} has no edge in slot ${slot}`)
    }
    return target
  }
  return {
    size: numbering.end,
    block: kind => blocks[kind] ?? [],
    kindOf: position => {
      const found = numbering.nodeAt(position)
      return found === undefined ? -1 : store.kindIndexOf(found)
    },
    targets: (position, slot) => {
      const of = node(position)
      const kind = store.kindIndexOf(of)
      const memo = lists[kind]?.[slot]
      let found = memo?.get(position)
      if (!found) {
        found = Array.from(store.targetsOf(of, slot), target =>
          numbering.position(target),
        )
        if (store.spec.kinds[kind]?.arities[slot] === 'set') {
          found.sort((x, y) => x - y)
        }
        memo?.set(position, found)
      }
      return found
    },
    rewrites: (position, { name, rewrite }) => {
      const byPosition = memoIn(rewrites, name)
      let found = byPosition.get(position)
      if (!found) {
        found = new Map(
          rewrite
            ? Array.from(
                store.targetsOf(node(position), rewrite.slot),
                pair => [
                  numbering.position(one(pair, rewrite.from)),
                  numbering.position(one(pair, rewrite.to)),
                ],
              )
            : [],
        )
        byPosition.set(position, found)
      }
      return found
    },
  }
}

/**
 * Counts the dependencies read to list distinct trees: each group's walk,
 * each member's dependencies in its workspace, each producer's packages.
 */
export class GraphTreeMeter {
  used = 0

  constructor(readonly limit = Infinity) {}

  charge(reads: number): void {
    this.used += reads
    if (this.used > this.limit) {
      throw new GraphBudgetError('treeBudget', this.limit)
    }
  }
}

type List = readonly number[]

type Union = Extract<GraphSubjectLevel, { type: 'union' }>

type Reach = Extract<GraphSubjectLevel, { type: 'reach' }>

const NONE: ReadonlyMap<number, number> = new Map()

// Counts past this cannot be told apart, so they compare as Infinity.
function sum(x: number, y: number): number {
  const total = x + y
  return total > Number.MAX_SAFE_INTEGER ? Infinity : total
}

function subjectOf(spec: GraphSpec, kind: string): GraphSubject {
  const subject = spec.subjects.get(kind)
  if (!subject) {
    throw new Error(`No subject kind ${kind}`)
  }
  return subject
}

export function memoIn<K, V>(
  memos: Map<K, Map<number, V>>,
  key: K,
): Map<number, V> {
  let memo = memos.get(key)
  if (!memo) {
    memo = new Map()
    memos.set(key, memo)
  }
  return memo
}

type WalkFrame = { children: ArrayLike<number>; next: number; end: number }

// Walks from many roots reread the same nodes; one flat copy of their
// targets keeps those reads close together.
class StepTargets {
  private readonly start: Float64Array
  private readonly end: Float64Array
  private flat = new Float64Array(0)
  private used = 0

  constructor(
    private readonly graph: GraphSubjectGraph,
    private readonly step: number,
  ) {
    this.start = new Float64Array(graph.size).fill(-1)
    this.end = new Float64Array(graph.size)
  }

  frame(node: number): WalkFrame {
    const start = this.start[node]
    const end = this.end[node]
    if (start === undefined || end === undefined) {
      const children = this.graph.targets(node, this.step)
      return { children, next: 0, end: children.length }
    }
    if (start === -1) {
      return this.copy(node)
    }
    return { children: this.flat, next: start, end }
  }

  private copy(node: number): WalkFrame {
    const targets = this.graph.targets(node, this.step)
    const from = this.used
    const to = from + targets.length
    if (to > this.flat.length) {
      const grown = new Float64Array(Math.max(to, 2 * this.flat.length))
      grown.set(this.flat)
      this.flat = grown
    }
    for (let at = 0; at < targets.length; at++) {
      this.flat[from + at] = targets[at] ?? -1
    }
    this.used = to
    this.start[node] = from
    this.end[node] = to
    return { children: this.flat, next: from, end: to }
  }
}

/**
 * Lists each distinct tree once and counts subjects from the lists, so a
 * group many members share is walked once whatever its subjects number.
 */
export class GraphSubjectIndex {
  // By a level's list expression, then by the position it starts from.
  private readonly lists = new Map<string, Map<number, List>>()
  private readonly unionLists = new Map<
    string,
    Map<number, Map<number, List>>
  >()
  private readonly walks = new Map<string, Map<number, List>>()
  private readonly unions = new Map<string, List>()
  private readonly sums = new Map<string, Map<number, Float64Array>[]>()
  private readonly indices = new WeakMap<List, Map<number, number>>()
  // Lookups in walk order ask for one list's index in turn.
  private lastList: List | undefined
  private lastIndex = new Map<number, number>()
  private readonly marks: Uint32Array[] = []
  private turn = 0
  private readonly steps = new Map<number, StepTargets>()

  constructor(
    private readonly graph: GraphSubjectGraph,
    readonly meter = new GraphTreeMeter(),
    private readonly spec: GraphSpec,
  ) {}

  private levels(kind: string): readonly GraphSubjectLevel[] {
    return subjectOf(this.spec, kind).levels
  }

  /**
   * How many subjects `scope` covers, or undefined when no subject path
   * starts with it.
   */
  async count(
    kind: string,
    scope: readonly number[],
  ): Promise<number | undefined> {
    const depth = this.levels(kind).length
    if (scope.length > depth) {
      return undefined
    }
    for (let level = 0; level < scope.length; level++) {
      const list = await this.list(kind, level, scope)
      if (!this.indexIn(list).has(scope[level] ?? -1)) {
        return undefined
      }
    }
    return this.total(kind, scope.length, scope)
  }

  /** `path` is reused: it is valid during its visit only. */
  async forEach(
    kind: string,
    visit: (path: readonly number[]) => void,
  ): Promise<number> {
    const depth = this.levels(kind).length
    const path: number[] = []
    let count = 0
    const descend = async (level: number): Promise<void> => {
      for (const node of await this.list(kind, level, path)) {
        if (shouldYieldEventLoop()) {
          await yieldEventLoop()
        }
        path[level] = node
        if (level + 1 === depth) {
          count++
          visit(path)
        } else {
          await descend(level + 1)
        }
      }
    }
    await descend(0)
    path.length = depth
    return count
  }

  /**
   * The position, among the subjects under `scope`, of the first subject
   * under `path`, which starts with `scope`; -1 for none. `scope` must be
   * counted.
   */
  offset(
    kind: string,
    scope: readonly number[],
    path: readonly number[],
  ): number {
    const depth = this.levels(kind).length
    let offset = 0
    for (let level = scope.length; level < path.length; level++) {
      const at = this.indexIn(this.listed(kind, level, path)).get(
        path[level] ?? -1,
      )
      if (at === undefined) {
        return -1
      }
      offset +=
        level + 1 === depth ? at : (this.summed(kind, level, path)[at] ?? 0)
    }
    return offset
  }

  /** The path of the subject at `position` under a counted `scope`. */
  pathAt(
    kind: string,
    scope: readonly number[],
    position: number,
  ): number[] {
    const depth = this.levels(kind).length
    const path = [...scope]
    let left = position
    for (let level = scope.length; level < depth; level++) {
      const list = this.listed(kind, level, path)
      let at = left
      if (level + 1 < depth) {
        const sums = this.summed(kind, level, path)
        at = lastAtMost(sums, left)
        left -= sums[at] ?? 0
      }
      const node = list[at]
      if (node === undefined) {
        throw new Error(`No ${kind} at ${position} under [${scope.join()}]`)
      }
      path.push(node)
    }
    return path
  }

  /** Where each of a counted `path`'s positions falls among its siblings. */
  ranks(kind: string, path: readonly number[]): number[] {
    return path.map(
      (node, level) =>
        this.indexIn(this.listed(kind, level, path)).get(node) ?? -1,
    )
  }

  /** The last positions of the subjects whose path is `prefix` and one more. */
  children(kind: string, prefix: readonly number[]): List {
    return this.listed(kind, prefix.length, prefix)
  }

  /** The positions one level below `prefix`, listed on first use. */
  listBelow(kind: string, prefix: readonly number[]): Promise<List> {
    return this.list(kind, prefix.length, prefix)
  }

  childIndex(
    kind: string,
    prefix: readonly number[],
  ): ReadonlyMap<number, number> {
    return this.indexIn(this.children(kind, prefix))
  }

  private async total(
    kind: string,
    level: number,
    prefix: readonly number[],
  ): Promise<number> {
    const depth = this.levels(kind).length
    if (level === depth) {
      return 1
    }
    if (level + 1 === depth) {
      return (await this.list(kind, level, prefix)).length
    }
    const sums = await this.sumsOf(kind, level, prefix)
    return sums[sums.length - 1] ?? 0
  }

  // Under a prefix, the subjects before each child; keyed by the prefix's
  // last position, which alone fixes them.
  private async sumsOf(
    kind: string,
    level: number,
    prefix: readonly number[],
  ): Promise<Float64Array> {
    const memo = this.sumsMemo(kind, level)
    const key = prefix[level - 1] ?? -1
    const known = memo.get(key)
    if (known) {
      return known
    }
    const list = await this.list(kind, level, prefix)
    const sums = new Float64Array(list.length + 1)
    const below = prefix.slice(0, level)
    for (const [at, node] of list.entries()) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      below[level] = node
      sums[at + 1] = sum(
        sums[at] ?? 0,
        await this.total(kind, level + 1, below),
      )
    }
    memo.set(key, sums)
    return sums
  }

  private summed(
    kind: string,
    level: number,
    prefix: readonly number[],
  ): Float64Array {
    const sums = this.sumsMemo(kind, level).get(prefix[level - 1] ?? -1)
    if (!sums) {
      throw new Error(`[${prefix.slice(0, level).join()}] is not counted`)
    }
    return sums
  }

  private sumsMemo(
    kind: string,
    level: number,
  ): Map<number, Float64Array> {
    let byLevel = this.sums.get(kind)
    if (!byLevel) {
      byLevel = []
      this.sums.set(kind, byLevel)
    }
    let memo = byLevel[level]
    if (!memo) {
      memo = new Map()
      byLevel[level] = memo
    }
    return memo
  }

  private indexIn(list: List): Map<number, number> {
    if (list === this.lastList) {
      return this.lastIndex
    }
    let index = this.indices.get(list)
    if (!index) {
      index = new Map()
      for (let at = 0; at < list.length; at++) {
        index.set(list[at] ?? -1, at)
      }
      this.indices.set(list, index)
    }
    this.lastList = list
    this.lastIndex = index
    return index
  }

  // A list below the top is kept by the prefix's last position, which alone
  // fixes it, but a union's, which the level above fixes too.
  private memoOf(
    kind: string,
    level: number,
    prefix: readonly number[],
  ): Map<number, List> {
    const spec = this.levels(kind)[level]
    if (spec?.type === 'walk') {
      return memoIn(this.walks, spec.walk.name)
    }
    const key = subjectOf(this.spec, kind).keys[level] ?? ''
    if (spec?.type === 'union') {
      return memoIn(memoIn(this.unionLists, key), prefix[level - 2] ?? -1)
    }
    return memoIn(this.lists, key)
  }

  private async list(
    kind: string,
    level: number,
    prefix: readonly number[],
  ): Promise<List> {
    const spec = this.levels(kind)[level]
    if (!spec) {
      throw new Error(`${kind} has no level ${level}`)
    }
    if (spec.type === 'block') {
      return this.graph.block(spec.kind)
    }
    const key = prefix[level - 1] ?? -1
    if (spec.type === 'walk') {
      return this.walkOf(key, spec.walk)
    }
    const memo = this.memoOf(kind, level, prefix)
    let list = memo.get(key)
    if (!list) {
      switch (spec.type) {
        case 'slot':
          list = Array.from(this.graph.targets(key, spec.slot))
          break
        case 'union':
          list = await this.union(spec, prefix[level - 2] ?? -1, key)
          break
        case 'reach':
          list = await this.reach(spec, key)
          break
      }
      memo.set(key, list)
    }
    return list
  }

  private listed(kind: string, level: number, prefix: readonly number[]): List {
    const spec = this.levels(kind)[level]
    if (spec?.type === 'block') {
      return this.graph.block(spec.kind)
    }
    const list = this.memoOf(kind, level, prefix).get(prefix[level - 1] ?? -1)
    if (!list) {
      throw new Error(`[${prefix.slice(0, level).join()}] is not counted`)
    }
    return list
  }

  private async walkOf(node: number, walk: GraphWalk): Promise<List> {
    const memo = memoIn(this.walks, walk.name)
    let found = memo.get(node)
    if (!found) {
      found = await this.walk(
        this.graph.targets(node, walk.roots),
        walk.rewrite ? this.graph.rewrites(node, walk) : NONE,
        walk.step,
      )
      memo.set(node, found)
    }
    return found
  }

  // Parents that list the same nodes in every part share their union.
  private async union(spec: Union, above: number, node: number): Promise<List> {
    const keys: string[] = [`${above}`]
    for (const part of spec.parts) {
      if ('each' in part) {
        const each = Array.from(this.graph.targets(node, part.each))
        keys.push(`${part.walk.name}:${each.join()}`)
      } else {
        keys.push(part.walk.name)
      }
    }
    const key = keys.join('|')
    const known = this.unions.get(key)
    if (known) {
      return known
    }
    const lists: List[] = []
    for (const part of spec.parts) {
      if ('each' in part) {
        for (const each of Array.from(this.graph.targets(node, part.each))) {
          lists.push(await this.walkOf(each, part.walk))
        }
      } else {
        lists.push(await this.walkOf(above, part.walk))
      }
    }
    const union = await this.marked(async listed => {
      const union: number[] = []
      for (const list of lists) {
        this.meter.charge(list.length)
        for (const dependency of list) {
          if (shouldYieldEventLoop()) {
            await yieldEventLoop()
          }
          if (listed.mark(dependency)) {
            union.push(dependency)
          }
        }
      }
      return union
    })
    this.unions.set(key, union)
    return union
  }

  // Each walk marks what it reached with a turn of its own, in an array
  // no walk running beside it uses.
  private async marked<T>(
    use: (marks: { mark(node: number): boolean }) => Promise<T>,
  ): Promise<T> {
    const marks = this.marks.pop() ?? new Uint32Array(this.graph.size)
    const turn = ++this.turn
    try {
      return await use({
        mark: node => {
          if (marks[node] === turn) {
            return false
          }
          marks[node] = turn
          return true
        },
      })
    } finally {
      this.marks.push(marks)
    }
  }

  private stepTargets(step: number): StepTargets {
    let targets = this.steps.get(step)
    if (!targets) {
      targets = new StepTargets(this.graph, step)
      this.steps.set(step, targets)
    }
    return targets
  }

  private walk(
    roots: ArrayLike<number>,
    replaced: ReadonlyMap<number, number>,
    step: number,
  ): Promise<List> {
    const targets = this.stepTargets(step)
    return this.marked(async seen => {
      const listed: number[] = []
      const stack: WalkFrame[] = []
      const reach = (dependency: number) => {
        this.meter.charge(1)
        if (seen.mark(dependency)) {
          listed.push(dependency)
          stack.push(targets.frame(dependency))
        }
      }
      for (const dependency of Array.from(roots)) {
        reach(dependency)
        for (let top = stack.at(-1); top; top = stack.at(-1)) {
          if (shouldYieldEventLoop()) {
            await yieldEventLoop()
          }
          if (top.next === top.end) {
            stack.pop()
            continue
          }
          const child = top.children[top.next++] ?? -1
          reach(replaced.get(child) ?? child)
        }
      }
      return listed
    })
  }

  private eachLeaf(
    from: number,
    tries: readonly GraphPathTrie[],
    visit: (targets: ArrayLike<number>) => void,
  ): void {
    for (const { slot, leaf, below } of tries) {
      const targets = this.graph.targets(from, slot)
      if (leaf) {
        visit(targets)
      }
      if (below.length) {
        for (const target of Array.from(targets)) {
          this.eachLeaf(target, below, visit)
        }
      }
    }
  }

  private reach(spec: Reach, from: number): Promise<List> {
    const graph = this.graph
    return this.marked(async reached => {
      const found = new Set<number>()
      const pending: number[] = []
      const reach = (nodes: ArrayLike<number>) => {
        this.meter.charge(nodes.length)
        for (const node of Array.from(nodes)) {
          if (reached.mark(node)) {
            pending.push(node)
          }
        }
      }
      this.eachLeaf(from, spec.roots, reach)
      this.eachLeaf(from, spec.collect, nodes => {
        for (const node of Array.from(nodes)) {
          found.add(node)
        }
      })
      for (let node = pending.pop(); node !== undefined;) {
        if (shouldYieldEventLoop()) {
          await yieldEventLoop()
        }
        for (const target of Array.from(graph.targets(node, spec.reached))) {
          if (graph.kindOf(target) === spec.kind) {
            found.add(target)
          }
        }
        reach(graph.targets(node, spec.step))
        node = pending.pop()
      }
      return [...found].sort((x, y) => x - y)
    })
  }
}

/** `path` is reused: it is valid during its visit only. */
export function forEachMicroSBOMSubject(
  graph: GraphSubjectGraph,
  kind: MicroSBOMSubjectKind,
  visit: (path: readonly number[]) => void,
): Promise<number> {
  return forEachGraphSubject(SPEC, graph, kind, visit)
}

export function forEachGraphSubject(
  spec: GraphSpec,
  graph: GraphSubjectGraph,
  kind: string,
  visit: (path: readonly number[]) => void,
): Promise<number> {
  return new GraphSubjectIndex(graph, new GraphTreeMeter(), spec).forEach(
    kind,
    visit,
  )
}

export type MicroSBOMSubjectGraph = GraphSubjectGraph

export {
  GraphBudgetError as MicroSBOMBudgetError,
  GraphTreeMeter as MicroSBOMTreeMeter,
}

export class MicroSBOMSubjectIndex extends GraphSubjectIndex {
  constructor(graph: GraphSubjectGraph, meter = new GraphTreeMeter()) {
    super(graph, meter, MICRO_SBOM_SPEC)
  }
}
