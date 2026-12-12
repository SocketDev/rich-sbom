import { MicroSBOMOverlays } from '../src/overlay/overlay.js'
import {
  MICRO_SBOM_OVERLAYS,
  MICRO_SBOM_OVERLAY_DECLARATIONS,
} from '../src/overlay/overlay-registry.js'
import { SOCKET_OVERLAYS, SOCKET_OVERLAY_DECLARATIONS } from '../src/socket/socket-overlays.js'
import { MicroSBOMStore } from '../src/store/store.js'

const store = new MicroSBOMStore((id: string) => id)
const format = new MicroSBOMOverlays(store, MICRO_SBOM_OVERLAYS)
const socket = new MicroSBOMOverlays(store, SOCKET_OVERLAYS)

format.set('producer', [0], { name: 'tool', version: '1' })
format.set('definedAt', [0, 1, 2], { file: 'pom.xml', start: 3 })
socket.set('maven.scope', [0, 1, 2, 3, 4], 'test')
const use: 'use' = SOCKET_OVERLAY_DECLARATIONS['socket.dev'].subject
const producer: 'producer' = MICRO_SBOM_OVERLAY_DECLARATIONS.producer.subject

format.set('producer', [0], { version: '1' }) // error TS2741
format.set('definedAt', [0, 1, 2], { file: 'pom.xml', line: 3 }) // error TS2353
format.set('environment', [0, 1], { PATH: 1 }) // error TS2322
format.set('socket.dev', [0, 1, 2, 3, 4], true) // error TS2345
socket.set('socket.dev', [0, 1, 2, 3, 4], false) // error TS2345
socket.set('maven.scope', [0, 1, 2, 3, 4], 'compiled') // error TS2345
const member: 'member' = MICRO_SBOM_OVERLAY_DECLARATIONS.producer.subject // error TS2322
const pkg: 'package' = SOCKET_OVERLAY_DECLARATIONS['maven.scope'].subject // error TS2322

void [use, producer, member, pkg]
