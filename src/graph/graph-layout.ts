import { GRAPH_HEADER_MEMBERS, graphKindAt } from './graph-spec.js'

import type { GraphBreak, GraphSpec } from './graph-spec.js'

/**
 * A micrograph's records by block (§3). Node records are numbered across the
 * node blocks in the spec's order, from 0: a node's position is its block's
 * start and its index in the block.
 */
export type GraphLayout = {
  readonly spec: GraphSpec
  readonly nodes: readonly unknown[]
  // By kind: the position of its block's first record, and its record count.
  readonly starts: readonly number[]
  readonly counts: readonly number[]
  readonly declarations: readonly unknown[]
  readonly chunks: readonly unknown[]
  readonly overlays: readonly unknown[]
}

function isObject(value: unknown): value is { readonly [name: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A record as a writer gives it: its block's key and its canonical JSON. */
export type GraphWrittenRecord = { readonly block: string; readonly text: string }

/** The blocks' keys in the order §3 writes them: node blocks, declarations, chunks, overlays. */
export function graphBlockKeys(spec: GraphSpec): string[] {
  return [
    ...spec.blocks.map(kind => graphKindAt(spec, kind).blockKey),
    spec.declarations.key,
    spec.chunks.key,
    spec.overlays.key,
  ]
}

export function graphLayout(spec: GraphSpec, doc: unknown): GraphLayout | GraphBreak {
  const { header, version: versionRule, blocks: blocksRule } = spec.rules
  if (!isObject(doc)) {
    return { rule: header, detail: 'the document is no JSON object' }
  }
  if (doc['spec'] !== spec.name) {
    return { rule: header, detail: `the document's spec is not ${spec.name}` }
  }
  if (!('version' in doc)) {
    return { rule: versionRule, detail: 'the document has no version' }
  }
  const version = doc['version']
  if (version !== spec.version) {
    return {
      rule: versionRule,
      detail:
        typeof version === 'number'
          ? `no reader for version ${version}`
          : `the document's version is ${jsonTypeOf(version)}, not a number`,
    }
  }
  const keys = graphBlockKeys(spec)
  const order = [...GRAPH_HEADER_MEMBERS, ...keys]
  let next = 0
  for (const member of Object.keys(doc)) {
    const at = order.indexOf(member)
    if (at < 0) {
      continue
    }
    if (at < next) {
      return { rule: blocksRule, detail: `${member} is out of its place` }
    }
    next = at + 1
  }
  const blocks = new Map<string, readonly unknown[]>()
  for (const key of keys) {
    const block = doc[key]
    if (block === undefined) {
      continue
    }
    if (!Array.isArray(block)) {
      return { rule: blocksRule, detail: `block ${key} is no list of records` }
    }
    const records: readonly unknown[] = block
    if (records.length === 0) {
      return { rule: blocksRule, detail: `block ${key} is empty` }
    }
    blocks.set(key, records)
  }
  // A block left out has no records (§3).
  const records = (key: string): readonly unknown[] => blocks.get(key) ?? []
  const starts: number[] = spec.kinds.map(() => 0)
  const counts: number[] = spec.kinds.map(() => 0)
  const nodes: unknown[] = []
  for (const kind of spec.blocks) {
    const block = records(graphKindAt(spec, kind).blockKey)
    starts[kind] = nodes.length
    counts[kind] = block.length
    for (const record of block) {
      nodes.push(record)
    }
  }
  return {
    spec,
    nodes,
    starts,
    counts,
    declarations: records(spec.declarations.key),
    chunks: records(spec.chunks.key),
    overlays: records(spec.overlays.key),
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null || value === undefined) {
    return `${value}`
  }
  if (Array.isArray(value)) {
    return 'an array'
  }
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}
