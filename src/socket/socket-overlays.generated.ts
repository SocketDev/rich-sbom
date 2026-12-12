// Generated from socket-overlays.json by `pnpm run generate`.

import { graphRegistryDeclaration, graphTypeDeclaration } from '../overlay/overlay-type-declarations.js'

import type { GraphDeclaredValue, GraphRegistryValues } from '../overlay/overlay-type-declarations.js'

const MAVEN_SCOPE = graphTypeDeclaration({ type: 'enum', values: ['compile', 'provided', 'runtime', 'test', 'system'] })

export type MavenScope = GraphDeclaredValue<typeof MAVEN_SCOPE>

export const MAVEN_SCOPE_VALUES = MAVEN_SCOPE.values

export const SOCKET_OVERLAY_DECLARATIONS = graphRegistryDeclaration({
  'maven.scope': {
    subject: 'use',
    repeatable: false,
    written: true,
    value: { type: 'ref', name: 'mavenScope', value: MAVEN_SCOPE },
  },
  'socket.dev': {
    subject: 'use',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
  'socket.tooling': {
    subject: 'use',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
  'socket.unknown': {
    subject: 'package',
    repeatable: false,
    written: true,
    value: { type: 'true' },
  },
})

export type SocketOverlayValues = GraphRegistryValues<typeof SOCKET_OVERLAY_DECLARATIONS>
