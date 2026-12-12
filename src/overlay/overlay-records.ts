import { GraphOverlayError } from './overlay-forms.js'
import { nestsDeeperThan } from '../util/i-json.js'

export const GRAPH_ITEM_FLOOR = 10_000_000
// Past the floor, a document resolving more items per JSON value it holds
// than this is refused, as a chunk tree's exponential reach is.
export const GRAPH_ITEMS_PER_VALUE = 256

/** The deepest an overlay value nests as read (§8): within `GRAPH_MAX_DEPTH` in either encoding. */
export const GRAPH_MAX_VALUE_DEPTH = 48

/** The default `itemBudget` of a document, by the JSON values it holds. */
export function graphItemBudget(doc: unknown): number {
  return Math.max(GRAPH_ITEM_FLOOR, GRAPH_ITEMS_PER_VALUE * jsonValues(doc))
}

function jsonValues(value: unknown): number {
  let values = 0
  const pending = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    values++
    if (typeof next === 'object' && next !== null) {
      for (const member of Array.isArray(next) ? next : Object.values(next)) {
        pending.push(member)
      }
    }
  }
  return values
}

/** Refuses a value a host states, as read: a repeatable overlay's is the list of those stated. */
export function graphDeepValueError(
  name: string,
  { repeatable }: { readonly repeatable: boolean },
  value: unknown,
): GraphOverlayError | undefined {
  const deepest = GRAPH_MAX_VALUE_DEPTH - (repeatable ? 1 : 0)
  return nestsDeeperThan(value, deepest)
    ? new GraphOverlayError('O3', name, `has a value nesting deeper than ${GRAPH_MAX_VALUE_DEPTH}`)
    : undefined
}
