import { canonicalJson } from '../util/canonical-json.js'
import {
  GraphSubjectIndex,
  GraphTreeMeter,
  memoIn,
  storeSubjectGraph,
} from '../overlay/subject-index.js'
import { RankableEdges, rankInOrder } from '../util/refine-in-order.js'
import { shouldYieldEventLoop, yieldEventLoop } from '../util/yield.js'

import type {
  GraphMatch,
  GraphRebinding,
  GraphSpec,
  GraphSubject,
  GraphSubjectLevel,
  GraphWalk,
} from './graph-spec.js'
import { addUnknownParts } from './graph-builder.js'
import type { GraphRewriteOptions, GraphUnknownPart } from './graph-builder.js'
import type {
  GraphOverlayLoadOptions,
  GraphOverlayNumbering,
  GraphOverlayStore,
  GraphOverlays,
} from '../overlay/overlay.js'

/** A store rebinding reads: its nodes' identity and flags too. */
export type GraphRebindStore = GraphOverlayStore & {
  identity(node: number, name: string): string | undefined
  flagsOf(node: number): string[]
}

// Positions in `from`'s document: walk nodes cut out beneath a node that
// subject paths pass through, by that node's position.
export type GraphCut = ReadonlyMap<number, readonly number[]>

export type GraphRebound = {
  // Nodes left unbound, with what lies below them, because two new nodes
  // read alike to them, each once per tree, or because their key is shared
  // by two new nodes, not exactly one of them with their skeleton.
  ambiguous: number
  // What `from` read around and `to` does not get (E8).
  dropped: GraphUnknownPart[]
}

/**
 * `to`'s store must be `from`'s graph with `cut` cut out. Each subject level
 * is matched as the spec declares: blocks, slots and collected nodes by the
 * rebinding's match of their kind, walks by alike readings side by side.
 */
export async function rebindGraphOverlays<
  S extends GraphRebindStore,
  T extends GraphRebindStore,
  Values,
>(
  from: GraphOverlays<S, Values>,
  to: GraphOverlays<T, Values>,
  cut: GraphCut,
  { treeBudget, meter, dropUnknown = false }: GraphOverlayLoadOptions & GraphRewriteOptions = {},
): Promise<GraphRebound> {
  const { spec } = from.store
  if (to.store.spec !== spec) {
    throw new Error(
      `Overlays of ${spec.name} rebind to no store of ${to.store.spec.name}`,
    )
  }
  const { rebinding } = spec
  if (!rebinding) {
    throw new Error(`The ${spec.name} spec declares no rebinding`)
  }
  const dropped = from.dropping({ dropUnknown })
  const readings = new Map<string, number>()
  const charged = meter ?? new GraphTreeMeter(treeBudget)
  const before = await bindingSide(from.store, rebinding, readings, charged)
  const after = await bindingSide(to.store, rebinding, readings, charged)
  const cutOf = cutNodes(rebinding, before, cut)
  const named = Array.from(from.keys, name => {
    const scoped = from.overlaySpec(name)
    const subject = spec.subjects.get(scoped.subject)
    if (!subject) {
      throw new Error(
        `The ${spec.name} spec has no subject kind ${scoped.subject}`,
      )
    }
    return { name, into: to.owners.adopt(from.ownerOf(name)).key, subject }
  })
  const plan = new Pairing(spec, rebinding, before, after, cutOf)
  for (const subject of new Set(named.map(({ subject }) => subject))) {
    await plan.pair(subject)
  }
  const ambiguous = (await plan.readTrees()) + plan.shared
  for (const { name, into, subject } of named) {
    for await (const path of from.subjects(name)) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      const targets = plan.rebound(subject, path)
      if (!targets) {
        continue
      }
      const values = from.valuesOf(name, path)
      for (const target of targets) {
        for (const value of values) {
          to.stateOf(into, target, value)
        }
      }
    }
  }
  addUnknownParts(to.store.dropped, dropped)
  return { ambiguous, dropped }
}

function cutNodes(
  { via, prefixes }: GraphRebinding,
  side: BindingSide,
  cut: GraphCut,
): Map<number, Set<number>> {
  const cutOf = new Map<number, Set<number>>()
  for (const [position, positions] of cut) {
    const beneath = side.numbering.node(position)
    if (!prefixes.has(side.store.kindIndexOf(beneath))) {
      throw new Error(`Position ${position} is no node subject paths pass`)
    }
    const nodes = new Set<number>()
    for (const at of positions) {
      const node = side.numbering.node(at)
      if (!via.has(side.store.kindIndexOf(node))) {
        throw new Error(`Position ${at} is no node a walk of the spec reads`)
      }
      nodes.add(node)
    }
    cutOf.set(beneath, nodes)
  }
  return cutOf
}

type Trees = {
  roots: readonly number[]
  replaced: ReadonlyMap<number, number>
}

type TreePair = {
  walk: GraphWalk
  old: Trees
  now: Trees
  cut: ReadonlySet<number>
  bound?: Map<number, number>
}

// One subject level's pairs: each old path prefix, by its key, with its new
// node and the cuts its nodes carry.
type Prefix = {
  key: string
  old: number
  now: number
  cut: ReadonlySet<number>
}

function prefixKey(above: string | undefined, node: number): string {
  return above === undefined ? `${node}` : `${above},${node}`
}

function treeKey(walk: GraphWalk, start: string): string {
  return `${walk.name}|${start}`
}

const NOTHING_CUT: ReadonlySet<number> = new Set()
const NOTHING_REPLACED: ReadonlyMap<number, number> = new Map()

class Pairing {
  // Keyed by path prefix, not node: a shared node may rebind differently in
  // each context.
  private readonly nodes = new Map<string, number>()
  private readonly prefixes = new Map<string, Prefix[][]>()
  private readonly trees = new Map<string, TreePair>()
  // A pair depends on its walk, starts and cut alone, so subject paths
  // sharing those share it.
  private readonly pairs = new Map<string, TreePair>()
  private readonly cutIds = new Map<ReadonlySet<number>, number>()
  // Merged cuts by the cut above and the node, so prefixes alike in both
  // share one set.
  private readonly mergedCuts = new Map<
    ReadonlySet<number>,
    Map<number, ReadonlySet<number>>
  >()
  private readonly byKind = new Map<number, Map<number, number>>()
  private readonly sharedKeys = new Set<string>()
  private skeletons: Promise<AlikeReadings> | undefined
  private each:
    | { key: string; bound: ReadonlyMap<number, readonly number[]> }
    | undefined

  constructor(
    private readonly spec: GraphSpec,
    private readonly rebinding: GraphRebinding,
    private readonly before: BindingSide,
    private readonly after: BindingSide,
    private readonly cutOf: ReadonlyMap<number, ReadonlySet<number>>,
  ) {}

  async pair(subject: GraphSubject): Promise<void> {
    let chains: Prefix[][] = [[]]
    for (const [depth, level] of subject.levels.entries()) {
      const key = subject.keys.slice(0, depth + 1).join('/')
      const known = this.prefixes.get(key)
      if (known) {
        chains = known
        continue
      }
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      if (level.type !== 'block' && level.type !== 'slot') {
        if (depth !== subject.levels.length - 1) {
          throw new Error(
            `A ${level.type} level ends subject ${subject.name}'s paths`,
          )
        }
      }
      chains = await this.pairLevel(subject, level, chains)
      this.prefixes.set(key, chains)
    }
  }

  get shared(): number {
    return this.sharedKeys.size
  }

  private async pairLevel(
    subject: GraphSubject,
    level: GraphSubjectLevel,
    chains: readonly Prefix[][],
  ): Promise<Prefix[][]> {
    const next: Prefix[][] = []
    switch (level.type) {
      case 'block': {
        const matched = await this.matchKind(level.kind)
        for (const old of this.before.numbering.tableOf(level.kind)) {
          const now = matched.get(old)
          if (now !== undefined) {
            next.push([this.prefixOf(undefined, old, now)])
          }
        }
        return next
      }
      case 'slot':
        for (const chain of chains) {
          const parent = chain.at(-1)
          if (!parent) {
            throw new Error('A slot level has no level above it')
          }
          for (const [old, now] of await this.matchSlot(parent, level)) {
            next.push([...chain, this.prefixOf(parent, old, now)])
          }
        }
        return next
      case 'walk':
        for (const chain of chains) {
          const parent = chain.at(-1)
          if (parent) {
            this.treeAt(level.walk, parent)
          }
        }
        return [...chains]
      case 'union':
        for (const chain of chains) {
          const parent = chain.at(-1)
          if (!parent) {
            throw new Error('A union level has no level above it')
          }
          for (const part of level.parts) {
            if ('each' in part) {
              const slot = { slot: part.each, kind: part.walk.from }
              for (const [old, now] of await this.matchSlot(parent, slot)) {
                this.treeAt(part.walk, this.prefixOf(parent, old, now))
              }
            } else {
              const above = chain[part.level]
              if (!above) {
                throw new Error(`A union names no level ${part.level}`)
              }
              this.treeAt(part.walk, above)
            }
          }
        }
        return [...chains]
      case 'reach':
        for (const chain of chains) {
          const parent = chain.at(-1)
          if (!parent) {
            throw new Error('A reach level has no level above it')
          }
          const olds = await this.before.below(
            subject.name,
            chain.map(({ old }) => old),
          )
          const nows = await this.after.below(
            subject.name,
            chain.map(({ now }) => now),
          )
          const pairs = await this.pairByKey(olds, nows, parent.key)
          for (const [old, now] of pairs) {
            next.push([...chain, this.prefixOf(parent, old, now)])
          }
        }
        return next
    }
  }

  private prefixOf(
    parent: Prefix | undefined,
    old: number,
    now: number,
  ): Prefix {
    const key = prefixKey(parent?.key, old)
    this.nodes.set(key, now)
    const own = this.cutOf.get(old)
    let cut = parent?.cut ?? NOTHING_CUT
    if (own && cut.size) {
      const merged = memoIn(this.mergedCuts, cut)
      const known = merged.get(old)
      cut = known ?? new Set([...cut, ...own])
      merged.set(old, cut)
    } else if (own) {
      cut = own
    }
    return { key, old, now, cut }
  }

  private async matchSlot(
    parent: Prefix,
    { slot, kind }: { slot: number; kind: number },
  ): Promise<[number, number][]> {
    const olds = this.before.targets(parent.old, slot)
    const nows = this.after.targets(parent.now, slot)
    const match = matchOf(this.spec, kind)
    const pairs: [number, number][] = []
    if ('position' in match) {
      for (const [at, old] of olds.entries()) {
        const now = nows[at]
        if (now !== undefined) {
          pairs.push([old, now])
        }
      }
      return pairs
    }
    return this.pairByKey(olds, nows, parent.key)
  }

  private async pairByKey(
    olds: readonly number[],
    nows: readonly number[],
    above: string | undefined,
  ): Promise<[number, number][]> {
    // A key's one new node, or -1 where two share it.
    const byKey = new Map<string, number>()
    for (const now of nows) {
      const key = this.after.keyOf(now)
      byKey.set(key, byKey.has(key) ? -1 : now)
    }
    // Of a shared key, each skeleton's one new node, or -1.
    let bySkeleton: Map<string, number> | undefined
    const pairs: [number, number][] = []
    for (const old of olds) {
      const key = this.before.keyOf(old)
      let now = byKey.get(key)
      if (now === -1) {
        this.skeletons ??= skeletonClasses(
          this.spec,
          this.rebinding,
          this.before,
          this.after,
        )
        const { oldClass, nowClass } = await this.skeletons
        if (!bySkeleton) {
          bySkeleton = new Map()
          for (const candidate of nows) {
            const shared = this.after.keyOf(candidate)
            if (byKey.get(shared) === -1) {
              const skeleton = `${nowClass(candidate)} ${shared}`
              bySkeleton.set(
                skeleton,
                bySkeleton.has(skeleton) ? -1 : candidate,
              )
            }
          }
        }
        now = bySkeleton.get(`${oldClass(old)} ${key}`) ?? -1
      }
      if (now === -1) {
        this.sharedKeys.add(prefixKey(above, old))
      } else if (now !== undefined) {
        pairs.push([old, now])
      }
    }
    return pairs
  }

  private async matchKind(kind: number): Promise<Map<number, number>> {
    let matched = this.byKind.get(kind)
    if (!matched) {
      matched = new Map(
        await this.pairByKey(
          this.before.numbering.tableOf(kind),
          this.after.numbering.tableOf(kind),
          undefined,
        ),
      )
      this.byKind.set(kind, matched)
    }
    return matched
  }

  private treeAt(walk: GraphWalk, start: Prefix): void {
    const key = treeKey(walk, start.key)
    if (this.trees.has(key)) {
      return
    }
    const cut = this.cutId(start.cut)
    const shared = `${walk.name}|${start.old}|${start.now}|${cut}`
    let pair = this.pairs.get(shared)
    if (!pair) {
      pair = {
        walk,
        old: this.before.trees(walk, start.old),
        now: this.after.trees(walk, start.now),
        cut: start.cut,
      }
      this.pairs.set(shared, pair)
    }
    this.trees.set(key, pair)
  }

  private cutId(cut: ReadonlySet<number>): number {
    let id = this.cutIds.get(cut)
    if (id === undefined) {
      id = this.cutIds.size
      this.cutIds.set(cut, id)
    }
    return id
  }

  // Trees read with no replacements share one refinement per walk and cut:
  // classes over a larger graph closed under its edges are the same.
  async readTrees(): Promise<number> {
    const plain = new Map<string, TreePair[]>()
    const replaced: TreePair[] = []
    for (const tree of this.pairs.values()) {
      if (tree.old.replaced.size || tree.now.replaced.size) {
        replaced.push(tree)
        continue
      }
      const key = `${tree.walk.node}:${tree.walk.step}:${this.cutId(tree.cut)}`
      const group = plain.get(key) ?? []
      group.push(tree)
      plain.set(key, group)
    }
    const unbound = new Map<TreePair, number>()
    for (const group of plain.values()) {
      const [first] = group
      if (!first) {
        continue
      }
      const readings = await alikeReadings(
        first.walk,
        this.before,
        {
          roots: group.flatMap(tree => tree.old.roots),
          replaced: NOTHING_REPLACED,
        },
        this.after,
        {
          roots: group.flatMap(tree => tree.now.roots),
          replaced: NOTHING_REPLACED,
        },
        first.cut,
      )
      for (const tree of group) {
        unbound.set(tree, await this.readTree(tree, readings))
      }
    }
    for (const tree of replaced) {
      const readings = await alikeReadings(
        tree.walk,
        this.before,
        tree.old,
        this.after,
        tree.now,
        tree.cut,
      )
      unbound.set(tree, await this.readTree(tree, readings))
    }
    let ambiguous = 0
    for (const tree of this.trees.values()) {
      ambiguous += unbound.get(tree) ?? 0
    }
    return ambiguous
  }

  private async readTree(
    tree: TreePair,
    readings: AlikeReadings,
  ): Promise<number> {
    const read = await sideBySide(
      tree.walk,
      this.before,
      tree.old,
      this.after,
      tree.now,
      tree.cut,
      readings,
    )
    tree.bound = read.bound
    return read.ambiguous
  }

  /** The new paths a subject's old path stands for, or none it keeps. */
  rebound(
    subject: GraphSubject,
    path: readonly number[],
  ): number[][] | undefined {
    const mapped: number[] = []
    let key = ''
    let last: number[] | undefined
    const keys: string[] = []
    for (const [depth, level] of subject.levels.entries()) {
      const node = path[depth]
      if (node === undefined) {
        return undefined
      }
      const above = key
      key = prefixKey(depth ? key : undefined, node)
      keys.push(key)
      let now: number | undefined
      switch (level.type) {
        case 'block':
        case 'slot':
        case 'reach':
          now = this.nodes.get(key)
          break
        case 'walk':
          now = this.trees.get(treeKey(level.walk, above))?.bound?.get(node)
          break
        case 'union': {
          last = this.unionBound(level, keys, above, path[depth - 1], node)
          now = last[0]
          break
        }
      }
      if (now === undefined) {
        return undefined
      }
      mapped.push(now)
    }
    const prefix = mapped.slice(0, -1)
    return (last ?? [mapped.at(-1) ?? -1]).map(target => [...prefix, target])
  }

  private unionBound(
    level: Extract<GraphSubjectLevel, { type: 'union' }>,
    keys: readonly string[],
    above: string,
    parent: number | undefined,
    node: number,
  ): number[] {
    for (const part of level.parts) {
      const bound: number[] = []
      if ('each' in part) {
        if (parent === undefined || !this.nodes.has(above)) {
          return []
        }
        bound.push(...(this.eachBound(part, above, parent).get(node) ?? []))
      } else {
        const now = this.trees
          .get(treeKey(part.walk, keys[part.level] ?? ''))
          ?.bound?.get(node)
        if (now !== undefined) {
          bound.push(now)
        }
      }
      if (bound.length) {
        return bound
      }
    }
    return []
  }

  // Loaded subject paths come grouped by prefix, so one is kept at a time.
  private eachBound(
    part: { readonly each: number; readonly walk: GraphWalk },
    above: string,
    parent: number,
  ): ReadonlyMap<number, readonly number[]> {
    const key = `${part.each}:${treeKey(part.walk, above)}`
    if (this.each?.key === key) {
      return this.each.bound
    }
    const bound = new Map<number, number[]>()
    for (const old of this.before.targets(parent, part.each)) {
      const tree = this.trees.get(treeKey(part.walk, prefixKey(above, old)))
      for (const [node, now] of tree?.bound ?? []) {
        const nows = bound.get(node)
        if (!nows) {
          bound.set(node, [now])
        } else if (!nows.includes(now)) {
          nows.push(now)
        }
      }
    }
    this.each = { key, bound }
    return bound
  }
}

function matchOf(spec: GraphSpec, kind: number): GraphMatch {
  const match = spec.rebinding?.match.get(kind)
  if (!match) {
    throw new Error(`The spec matches no ${spec.kinds[kind]?.name} when rebinding`)
  }
  return match
}

// `readings` numbers what readings stand for by identity, shared by both
// sides.
async function bindingSide(
  store: GraphRebindStore,
  rebinding: GraphRebinding,
  readings: Map<string, number>,
  meter: GraphTreeMeter,
) {
  const { spec } = store
  const numbering: GraphOverlayNumbering = await store.documentNumbering()
  const targets = (node: number, slot: number) =>
    Array.from(store.targetsOf(node, slot))
  const one = (node: number, slot: number) => {
    const target = store.targetsOf(node, slot)[0]
    if (target === undefined) {
      throw new Error(`Node ${node} has no edge in slot ${slot}`)
    }
    return target
  }
  const keys = new Map<number, string>()
  // Identity fields as the spec matches them; an absent one is null.
  const keyOf = (node: number): string => {
    const known = keys.get(node)
    if (known !== undefined) {
      return known
    }
    const kind = store.kindIndexOf(node)
    const match = matchOf(spec, kind)
    if ('position' in match) {
      throw new Error(`A ${spec.kinds[kind]?.name} is matched by position`)
    }
    const of = match.via === undefined ? node : one(node, match.via)
    const fields = spec.kinds[store.kindIndexOf(of)]?.strings ?? []
    const values = match.identity.map(
      column => store.identity(of, fields[column]?.name ?? '') ?? null,
    )
    const key =
      values.length === 1 && typeof values[0] === 'string'
        ? values[0]
        : canonicalJson(values)
    keys.set(node, key)
    return key
  }
  let index: GraphSubjectIndex | undefined
  // A walk node's targets are copied once, however many trees reach it; each
  // walk over them is charged.
  const steps = new Map<number, Map<number, readonly number[]>>()
  const readingOf = new Map<number, number>()
  return {
    store,
    numbering,
    targets,
    keyOf,
    below: async (subject: string, path: readonly number[]) => {
      index ??= new GraphSubjectIndex(
        storeSubjectGraph(store, numbering),
        meter,
        spec,
      )
      const listed = await index.listBelow(
        subject,
        path.map(node => numbering.position(node)),
      )
      return listed.map(at => numbering.node(at))
    },
    trees: (walk: GraphWalk, start: number): Trees => {
      const { rewrite } = walk
      const roots = targets(start, walk.roots)
      meter.charge(roots.length)
      if (!rewrite) {
        return { roots, replaced: NOTHING_REPLACED }
      }
      const pairs = targets(start, rewrite.slot)
      meter.charge(2 * pairs.length)
      return {
        roots,
        replaced: new Map(
          pairs.map(pair => [one(pair, rewrite.from), one(pair, rewrite.to)]),
        ),
      }
    },
    step: (node: number, step: number) => {
      const byNode = memoIn(steps, step)
      let found = byNode.get(node)
      if (!found) {
        found = targets(node, step)
        byNode.set(node, found)
      }
      meter.charge(found.length)
      return found
    },
    readingOf: (node: number) => {
      let found = readingOf.get(node)
      if (found === undefined) {
        const via = rebinding.via.get(store.kindIndexOf(node))
        if (via === undefined) {
          throw new Error(`Rebinding reads no ${store.kindOf(node)}`)
        }
        const subject = one(node, via)
        const kind = store.kindIndexOf(subject)
        const flags = store.flagsOf(node).join()
        const key = `${kind}:${flags}:${keyOf(subject)}`
        found = readings.get(key) ?? readings.size
        readings.set(key, found)
        readingOf.set(node, found)
      }
      return found
    },
  }
}

type BindingSide = Awaited<ReturnType<typeof bindingSide>>

// Edges go through the trees' replacements; roots are read as they are.
function readerOf({ replaced }: Trees): (node: number) => number {
  return node => replaced.get(node) ?? node
}

async function sideBySide(
  walk: GraphWalk,
  before: BindingSide,
  old: Trees,
  after: BindingSide,
  now: Trees,
  cut: ReadonlySet<number>,
  { oldClass, nowClass }: AlikeReadings,
): Promise<{ bound: Map<number, number>; ambiguous: number }> {
  const bound = new Map<number, number>()
  const pairs: [number, number][] = []
  const readOld = readerOf(old)
  const readNow = readerOf(now)
  // A class's one new node, or -1 where it has two.
  const byClass = new Map<number, number>()
  const ambiguous = new Set<number>()
  const match = (
    oldNodes: readonly number[],
    nowNodes: readonly number[],
    oldRead: (node: number) => number,
    nowRead: (node: number) => number,
  ) => {
    byClass.clear()
    for (const node of nowNodes) {
      const read = nowRead(node)
      const found = nowClass(read)
      const known = byClass.get(found)
      byClass.set(found, known === undefined || known === read ? read : -1)
    }
    for (const node of oldNodes) {
      const read = oldRead(node)
      if (cut.has(read)) {
        continue
      }
      const counterpart = byClass.get(oldClass(read))
      if (counterpart === -1) {
        ambiguous.add(read)
      } else if (counterpart !== undefined) {
        pairs.push([read, counterpart])
      }
    }
  }
  const identity = (node: number) => node
  match(old.roots, now.roots, identity, identity)
  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    if (shouldYieldEventLoop()) {
      await yieldEventLoop()
    }
    const [oldNode, nowNode] = pair
    const known = bound.get(oldNode)
    if (known !== undefined) {
      if (known !== nowNode) {
        throw new Error(
          `${before.store.kindOf(oldNode)} ${oldNode} is two nodes after the cut`,
        )
      }
      continue
    }
    bound.set(oldNode, nowNode)
    match(
      before.step(oldNode, walk.step),
      after.step(nowNode, walk.step),
      readOld,
      readNow,
    )
  }
  let unbound = 0
  for (const read of ambiguous) {
    if (!bound.has(read)) {
      unbound++
    }
  }
  return { bound, ambiguous: unbound }
}

type AlikeReadings = {
  oldClass: (node: number) => number
  nowClass: (node: number) => number
}

// Readings are alike by the identity rule over both sides' trees at once,
// the old trees with the cut left out.
async function alikeReadings(
  walk: GraphWalk,
  before: BindingSide,
  old: Trees,
  after: BindingSide,
  now: Trees,
  cut: ReadonlySet<number>,
): Promise<AlikeReadings> {
  const readingOf: number[] = []
  const edges = new RankableEdges()
  const indexed = async (
    side: BindingSide,
    { roots }: Trees,
    read: (node: number) => number,
    skip: ReadonlySet<number>,
  ) => {
    const base = readingOf.length
    const index = new Map<number, number>()
    const order: number[] = []
    const visit = (node: number) => {
      let at = index.get(node)
      if (at === undefined) {
        at = base + order.length
        index.set(node, at)
        order.push(node)
      }
      return at
    }
    for (const root of roots) {
      if (!skip.has(root)) {
        visit(root)
      }
    }
    for (const node of order) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      for (const child of side.step(node, walk.step)) {
        const target = read(child)
        if (!skip.has(target)) {
          edges.target(visit(target))
        }
      }
      edges.endList(false)
      edges.endNode()
      readingOf.push(side.readingOf(node))
    }
    return readIndex(index)
  }
  const oldIndex = await indexed(before, old, readerOf(old), cut)
  const nowIndex = await indexed(after, now, readerOf(now), NOTHING_CUT)
  return classesOfBoth(readingOf, edges, oldIndex, nowIndex)
}

async function classesOfBoth(
  labelOf: readonly number[],
  edges: RankableEdges,
  oldIndex: (node: number) => number,
  nowIndex: (node: number) => number,
): Promise<AlikeReadings> {
  const classes = await rankInOrder({
    size: labelOf.length,
    compareFirst: (a, b) => (labelOf[a] ?? -1) - (labelOf[b] ?? -1),
    ...edges.arrays(),
  })
  return {
    oldClass: node => classes[oldIndex(node)] ?? -1,
    nowClass: node => classes[nowIndex(node)] ?? -1,
  }
}

// A node's skeleton is the identity fields of it and all below it that the
// rebinding matches by identity or position, which no cut changes.
async function skeletonClasses(
  spec: GraphSpec,
  { match }: GraphRebinding,
  before: BindingSide,
  after: BindingSide,
): Promise<AlikeReadings> {
  const slotsOf = spec.kinds.map(kind =>
    kind.roles.flatMap((_, slot) =>
      kind.forms.every(form => match.has(form.slots[slot]?.targetKind ?? -1))
        ? [slot]
        : [],
    ),
  )
  const labels = new Map<string, number>()
  const labelOf: number[] = []
  const edges = new RankableEdges()
  const indexed = async ({ store, numbering, targets }: BindingSide) => {
    const nodes = Array.from(match.keys(), kind => numbering.tableOf(kind))
    const index = new Map<number, number>()
    for (const node of nodes.flat()) {
      index.set(node, labelOf.length + index.size)
    }
    const at = readIndex(index)
    for (const node of index.keys()) {
      if (shouldYieldEventLoop()) {
        await yieldEventLoop()
      }
      const kind = spec.kinds[store.kindIndexOf(node)]
      if (!kind) {
        throw new Error(`No kind of node ${node}`)
      }
      for (const slot of slotsOf[kind.index] ?? []) {
        edges.list(kind.arities[slot] !== 'set', targets(node, slot).map(at))
      }
      edges.endNode()
      const flags = store.flagsOf(node)
      const fields = kind.identity.map(field =>
        'string' in field
          ? (store.identity(node, kind.strings[field.string]?.name ?? '') ??
            null)
          : flags.includes(kind.flagNames[field.flag] ?? ''),
      )
      const label = canonicalJson([kind.index, fields])
      const known = labels.get(label) ?? labels.size
      labels.set(label, known)
      labelOf.push(known)
    }
    return at
  }
  const oldIndex = await indexed(before)
  const nowIndex = await indexed(after)
  return classesOfBoth(labelOf, edges, oldIndex, nowIndex)
}

function readIndex(index: ReadonlyMap<number, number>) {
  return (node: number) => {
    const at = index.get(node)
    if (at === undefined) {
      throw new Error(`Node ${node} is not read`)
    }
    return at
  }
}
