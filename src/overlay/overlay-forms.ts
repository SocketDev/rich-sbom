export type GraphOverlayRule = 'O1' | 'O2' | 'O3' | 'O4'

export class GraphOverlayError extends Error {
  constructor(
    readonly rule: GraphOverlayRule,
    readonly overlay: string,
    readonly detail: string,
  ) {
    super(`${rule}: overlay ${overlay} ${detail}`)
  }
}

export type MicroSBOMOverlayRule = GraphOverlayRule

export { GraphOverlayError as MicroSBOMOverlayError }
