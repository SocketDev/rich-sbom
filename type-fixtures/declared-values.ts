import { defineGraphOverlayRegistry } from '../src/overlay/overlay-registry.js'
import { graphTypeDeclaration } from '../src/overlay/overlay-type-declarations.js'

import type { GraphOverlayValues } from '../src/overlay/overlay-registry.js'
import type { GraphDeclaredValue, GraphTypeDeclaration } from '../src/overlay/overlay-type-declarations.js'
import type { JsonValue } from '../src/util/canonical-json.js'

type Exactly<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false

const ADVISORY = graphTypeDeclaration({
  type: 'object',
  properties: { id: { type: 'string' }, note: { type: 'string' } },
  required: ['id'],
})

const REGISTRY = defineGraphOverlayRegistry({
  'x.string': { subject: 'package', repeatable: false, value: { type: 'string' } },
  'x.hex': { subject: 'package', repeatable: false, value: { type: 'hex' } },
  'x.natural': { subject: 'package', repeatable: false, value: { type: 'natural' } },
  'x.true': { subject: 'package', repeatable: false, value: { type: 'true' } },
  'x.boolean': { subject: 'package', repeatable: false, value: { type: 'boolean' } },
  'x.json': { subject: 'package', repeatable: false, value: { type: 'json' } },
  'x.enum': { subject: 'package', repeatable: false, value: { type: 'enum', values: ['a', 'b'] } },
  'x.map': { subject: 'package', repeatable: false, value: { type: 'map', values: { type: 'natural' } } },
  'x.list': { subject: 'package', repeatable: false, value: { type: 'list', items: { type: 'string' } } },
  'x.union': {
    subject: 'package',
    repeatable: true,
    value: { type: 'union', alternatives: { count: { type: 'natural' }, text: { type: 'string' } } },
  },
  'x.object': { subject: 'package', repeatable: false, value: ADVISORY },
  'x.ref': { subject: 'package', repeatable: false, value: { type: 'ref', name: 'advisory', value: ADVISORY } },
  'x.advisory': { shared: true, value: ADVISORY },
  'x.shared': {
    subject: 'package',
    repeatable: true,
    value: { type: 'shared', name: 'x.advisory', value: ADVISORY },
  },
})

type Values = GraphOverlayValues<typeof REGISTRY>
type Advisory = { readonly id: string; readonly note?: string }

export const exactly: [
  Exactly<Values['x.string'], string>,
  Exactly<Values['x.hex'], string>,
  Exactly<Values['x.natural'], number>,
  Exactly<Values['x.true'], true>,
  Exactly<Values['x.boolean'], boolean>,
  Exactly<Values['x.json'], JsonValue>,
  Exactly<Values['x.enum'], 'a' | 'b'>,
  Exactly<Values['x.map'], Readonly<Record<string, number>>>,
  Exactly<Values['x.list'], readonly string[]>,
  Exactly<Values['x.union'], number | string>,
  Exactly<Values['x.object'], Advisory>,
  Exactly<Values['x.ref'], Advisory>,
  Exactly<Values['x.advisory'], Advisory>,
  Exactly<Values['x.shared'], Advisory>,
  Exactly<GraphDeclaredValue<typeof ADVISORY>, Advisory>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]

export const required: Values['x.object'] = { id: 'EX-1' }
export const optional: Values['x.object'] = { id: 'EX-1', note: 'a note' }
export const missing: Values['x.object'] = { note: 'a note' } // error TS2741
export const extra: Values['x.object'] = { id: 'EX-1', line: 3 } // error TS2353
export const undefinedMember: Values['x.object'] = { id: 'EX-1', note: undefined } // error TS2375
export const notInEnum: Values['x.enum'] = 'c' // error TS2322
export const wrongMapValue: Values['x.map'] = { a: 'one' } // error TS2322
export const notTrue: Values['x.true'] = false // error TS2322

const WIDENED: GraphTypeDeclaration = { type: 'string' }
export const widenedString: GraphDeclaredValue<typeof WIDENED> = 'a'
export const widenedNatural: GraphDeclaredValue<typeof WIDENED> = 1
