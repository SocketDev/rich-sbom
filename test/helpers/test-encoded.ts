import { isObject } from '../../src/format/document.js'

import type { GraphSpec } from '../../src/graph/graph-spec.js'

type Records = Readonly<Record<string, unknown>>[]

/** The declaration, chunk and overlay records a store's overlays write, keyed as written. */
export async function encodedOverlays(overlays: {
  readonly store: { readonly spec: GraphSpec }
  document(): Promise<unknown>
}): Promise<{ declarations: Records; chunks: Records; overlays: Records }> {
  const doc = await overlays.document()
  const { spec } = overlays.store
  const block = (key: string): Records => {
    const records = isObject(doc) ? doc[key] : undefined
    return Array.isArray(records) ? records.filter(isObject) : []
  }
  return {
    declarations: block(spec.declarations.key),
    chunks: block(spec.chunks.key),
    overlays: block(spec.overlays.key),
  }
}
