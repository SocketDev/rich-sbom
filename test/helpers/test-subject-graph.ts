import { graphDocumentRecords } from '../../src/graph/graph-builder.js'
import { memoIn } from '../../src/overlay/subject-index.js'
import { documentOf } from './test-record-list.js'

import type { GraphSpec } from '../../src/graph/graph-spec.js'
import type { GraphSubjectGraph } from '../../src/overlay/subject-index.js'

/** The subject graph of a document's records as read, whatever rules it breaks past its records'. */
export async function recordSubjectGraph(spec: GraphSpec, doc: unknown): Promise<GraphSubjectGraph> {
  const nodes = await graphDocumentRecords(spec, JSON.stringify(documentOf(spec, doc)), (_, message) => new Error(message), record => record)
  const at = (position: number) => {
    const node = nodes[position]
    if (!node) {
      throw new Error(`The document has no node at ${position}`)
    }
    return node
  }
  const blocks = spec.kinds.map(kind => nodes.flatMap((node, position) => (node.kind.index === kind.index ? [position] : [])))
  const rewrites = new Map<string, Map<number, ReadonlyMap<number, number>>>()
  return {
    size: nodes.length,
    block: kind => blocks[kind] ?? [],
    kindOf: position => nodes[position]?.kind.index ?? -1,
    targets: (position, slot) => at(position).lists[slot] ?? [],
    rewrites: (position, { name, rewrite }) => {
      const byPosition = memoIn(rewrites, name)
      let found = byPosition.get(position)
      if (!found) {
        found = new Map(
          (rewrite ? (at(position).lists[rewrite.slot] ?? []) : []).map(pair => [
            at(pair).lists[rewrite?.from ?? 0]?.[0] ?? -1,
            at(pair).lists[rewrite?.to ?? 0]?.[0] ?? -1,
          ]),
        )
        byPosition.set(position, found)
      }
      return found
    },
  }
}
