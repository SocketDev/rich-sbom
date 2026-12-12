import { defineMicroSBOMRegistry } from '../overlay/overlay-registry.js'
import {
  MAVEN_SCOPE_VALUES,
  SOCKET_OVERLAY_DECLARATIONS,
} from './socket-overlays.generated.js'

import type { GraphOverlayRegistry } from '../overlay/overlay-registry.js'
import type {
  MavenScope,
  SocketOverlayValues,
} from './socket-overlays.generated.js'

export type {
  MavenScope,
  SocketOverlayValues,
} from './socket-overlays.generated.js'
export { SOCKET_OVERLAY_DECLARATIONS }

export const SOCKET_OVERLAYS: GraphOverlayRegistry<SocketOverlayValues> =
  defineMicroSBOMRegistry(SOCKET_OVERLAY_DECLARATIONS)

export const MAVEN_SCOPES: readonly MavenScope[] = MAVEN_SCOPE_VALUES

/** The overlays marking packages Socket has no data for, for a query engine's unresolved overlays. */
export const SOCKET_UNRESOLVED_OVERLAYS: readonly (keyof SocketOverlayValues)[] = ['socket.unknown']
