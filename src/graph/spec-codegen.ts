import { posix } from 'node:path'

import { graphMemberKey } from './graph-spec.js'

import type {
  GraphForm,
  GraphKind,
  GraphOverlaySet,
  GraphSlot,
  GraphSpec,
  GraphValueType,
} from './graph-spec.js'

export type GraphTypeNames = {
  // Prefixes every generated name.
  readonly prefix: string
  // Of the `const` listing the subject kinds.
  readonly subjectKinds: string
  // The generated file's folder, relative to `src/`.
  readonly folder: string
}

export type OverlayTypeNames = {
  readonly prefix: string
  readonly values: string
  readonly declarations: string
  readonly folder: string
}

function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function constant(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase()
}

function quoted(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function key(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : quoted(name)
}

// `__proto__:` in an object literal sets the prototype; a computed key makes it a member.
function literalKey(name: string): string {
  return name === '__proto__' ? `[${quoted(name)}]` : key(name)
}

function constantOf(constants: ReadonlyMap<string, string>, name: string): string {
  const constant = constants.get(name)
  if (constant === undefined) {
    throw new Error(`No named type ${name} is declared`)
  }
  return constant
}

function access(name: string): string {
  return key(name) === name ? `.${name}` : `[${quoted(name)}]`
}

function union(members: readonly string[], indent = ''): string {
  if (members.length === 0) {
    return 'never'
  }
  return members.length === 1
    ? (members[0] ?? 'never')
    : members.map(member => `\n${indent}  | ${member}`).join('')
}

function header(source: string): string {
  return `// Generated from ${source} by \`pnpm run generate\`.\n`
}

// `named` gives each member as the type writes it: by name, or by key.
function formFields(
  kind: GraphKind,
  form: GraphForm,
  hostType: string,
  named: (member: string) => string = member => member,
): string[] {
  const member = (name: string) => key(named(name))
  const fields = kind.strings.map(
    field =>
      `${member(field.name)}${field.optional ? '?' : ''}: ${field.host ? hostType : 'string'}`,
  )
  const present = (slot: GraphSlot) => form.allowed.has(slot.name)
  for (const slot of form.slots.filter(present)) {
    const optional = slot.required ? '' : '?'
    const type =
      slot.arity === 'one' || slot.arity === 'optional' ? 'number' : 'number[]'
    fields.push(`${member(slot.name)}${optional}: ${type}`)
  }
  kind.flagNames.forEach((flag, at) => {
    if (form.flags[at]) {
      fields.push(`${member(flag)}: true`)
    }
  })
  kind.flagNames.forEach((flag, at) => {
    if (!form.flags[at]) {
      fields.push(`${member(flag)}?: never`)
    }
  })
  const absent = new Set(
    form.slots.filter(slot => !present(slot)).map(slot => slot.name),
  )
  for (const other of kind.forms) {
    for (const slot of other.slots) {
      if (other.allowed.has(slot.name) && !form.allowed.has(slot.name)) {
        absent.add(slot.name)
      }
    }
  }
  for (const name of absent) {
    fields.push(`${member(name)}?: never`)
  }
  return fields
}

// Each written form of a scoped overlay record (§8 Forms), by member name.
const OVERLAY_FORMS: readonly (readonly (readonly [string, string, boolean])[])[] = [
  [
    ['values', 'unknown[] | number', true],
    ['column', 'string | number', true],
    ['lengths', 'number[] | number', false],
  ],
  [
    ['at', 'number[] | number', true],
    ['entries', 'unknown[] | number', true],
  ],
  [['entries', 'unknown[] | number', true]],
  [
    ['at', 'number[] | number', true],
    ['values', 'unknown[] | number', true],
    ['column', 'string | number', true],
  ],
]

function unscopedTypesSource(spec: GraphSpec, prefix: string): string {
  const keyOf = (keys: ReadonlyMap<string, string>, name: string) =>
    key(graphMemberKey(keys, name))
  const declaration = spec.declarations.keys
  const chunk = spec.chunks.keys
  const overlay = spec.overlays.keys
  const forms = OVERLAY_FORMS.map(form =>
    inlineObject(
      form.map(([name, type, required]) => `${keyOf(overlay, name)}${required ? '' : '?'}: ${type}`),
    ),
  )
  return (
    `export type ${prefix}Declaration = ${objectType(
      [
        `${keyOf(declaration, 'name')}: string`,
        `${keyOf(declaration, 'subject')}?: string`,
        `${keyOf(declaration, 'repeatable')}?: true`,
        `${keyOf(declaration, 'shared')}?: true`,
        `${keyOf(declaration, 'value')}: unknown`,
        `${keyOf(declaration, 'uses')}?: number[]`,
      ],
      '',
    )}

` +
    `export type ${prefix}Chunk = ${objectType(
      [
        `${keyOf(chunk, 'name')}: string`,
        `${keyOf(chunk, 'declaration')}?: number`,
        `${keyOf(chunk, 'value')}: unknown`,
      ],
      '',
    )}

` +
    `export type ${prefix}OverlayRecord = ${objectType(
      [
        `${keyOf(overlay, 'name')}: string`,
        `${keyOf(overlay, 'declaration')}?: number`,
        `${keyOf(overlay, 'scope')}: number[]`,
        `${keyOf(overlay, 'subjects')}: number`,
      ],
      '',
    )} & (${union(forms)}
)
`
  )
}

function documentTypeSource(spec: GraphSpec, prefix: string): string {
  const blocks = spec.blocks.flatMap(block => spec.kinds[block] ?? [])
  return `export type ${prefix} = ${objectType(
    [
      `spec: ${quoted(spec.name)}`,
      `version: ${spec.version}`,
      ...blocks.map(kind => `${key(kind.blockKey)}?: ${prefix}${pascal(kind.name)}[]`),
      `${key(spec.declarations.key)}?: ${prefix}Declaration[]`,
      `${key(spec.chunks.key)}?: ${prefix}Chunk[]`,
      `${key(spec.overlays.key)}?: ${prefix}OverlayRecord[]`,
    ],
    '',
  )}
`
}

function objectType(fields: readonly string[], indent: string): string {
  return `{\n${fields.map(field => `${indent}  ${field}\n`).join('')}${indent}}`
}

function inlineObject(fields: readonly string[]): string {
  return `{ ${fields.join('; ')} }`
}

function recordTypeName(prefix: string, kind: GraphKind, form: GraphForm) {
  return kind.forms.length === 1
    ? `${prefix}${pascal(kind.name)}`
    : `${prefix}${pascal(form.name)}${pascal(kind.name)}`
}

function nameMap(
  prefix: string,
  name: string,
  spec: GraphSpec,
  names: (kind: GraphKind) => readonly string[],
): string {
  const lines = spec.kinds.map(
    kind =>
      `  ${key(kind.name)}: ${names(kind).map(quoted).join(' | ') || 'never'}\n`,
  )
  return `export type ${prefix}${name} = {\n${lines.join('')}}\n`
}

function present(form: GraphForm): GraphSlot[] {
  return form.slots.filter(slot => form.allowed.has(slot.name))
}

// Members in the order the input types list them.
function inputMembers(
  kind: GraphKind,
  form: GraphForm,
  value: (member: string, read: string) => string,
  read: {
    string(column: number): string
    optionalString(column: number): string
    one(slot: number): string
    optional(slot: number): string
    list(slot: number): string
  },
): { locals: string[]; members: string[] } {
  const locals: string[] = []
  const members: string[] = []
  const optional = (local: string, member: string, source: string) => {
    locals.push(`const ${local} = ${source}`)
    members.push(
      `...(${local} === undefined ? {} : { ${key(member)}: ${value(member, local)} })`,
    )
  }
  kind.strings.forEach((field, column) => {
    if (field.optional) {
      optional(`string${column}`, field.name, read.optionalString(column))
    } else {
      members.push(`${key(field.name)}: ${value(field.name, read.string(column))}`)
    }
  })
  for (const slot of present(form)) {
    const at = form.slots.indexOf(slot)
    if (slot.arity === 'optional') {
      optional(`slot${at}`, slot.name, read.optional(at))
    } else {
      const source = slot.arity === 'one' ? read.one(at) : read.list(at)
      members.push(`${key(slot.name)}: ${value(slot.name, source)}`)
    }
  }
  kind.flagNames.forEach((flag, at) => {
    if (form.flags[at]) {
      members.push(`${key(flag)}: true`)
    }
  })
  return { locals, members }
}

function formReturn(
  member: string,
  kind: GraphKind,
  form: GraphForm,
  indent: string,
  value: (member: string, read: string) => string,
  read: Parameters<typeof inputMembers>[3],
): string {
  const { locals, members } = inputMembers(kind, form, value, read)
  return [
    ...locals.map(local => `${indent}${local}\n`),
    `${indent}return {\n`,
    `${indent}  ${key(member)}: ${quoted(kind.name)},\n`,
    ...members.map(member => `${indent}  ${member},\n`),
    `${indent}}\n`,
  ].join('')
}

const RECORD_READ = {
  string: (column: number) => `read.string(${column})`,
  optionalString: (column: number) => `read.optionalString(${column})`,
  one: (slot: number) => `read.one(${slot})`,
  optional: (slot: number) => `read.optional(${slot})`,
  list: (slot: number) => `read.list(${slot})`,
}

function inputOfSource(spec: GraphSpec, prefix: string): string {
  const same = (_: string, read: string) => read
  const cases = spec.kinds.map(kind => {
    if (kind.forms.length === 1) {
      return `    case ${quoted(kind.name)}: {\n${formReturn(spec.inputTypeMember, kind, kind.defaultForm, '      ', same, RECORD_READ)}    }\n`
    }
    const forms = kind.forms
      .map(
        form =>
          `        case ${quoted(form.name)}: {\n${formReturn(spec.inputTypeMember, kind, form, '          ', same, RECORD_READ)}        }\n`,
      )
      .join('')
    return `    case ${quoted(kind.name)}:\n      switch (read.form) {\n${forms}      }\n      break\n`
  })
  return (
    `export function ${lowerFirst(prefix)}NodeInputOf(\n  read: GraphRecordReader,\n): ${prefix}NodeInput<string> {\n` +
    `  switch (read.kind) {\n${cases.join('')}  }\n` +
    `  throw new Error(\`No ${prefix} record of kind \${read.kind} and form \${read.form}\`)\n}\n`
  )
}

function withHostSource(spec: GraphSpec, prefix: string): string {
  const hosted = spec.kinds.filter(kind =>
    kind.strings.some(field => field.host),
  )
  const branches = hosted.map(kind => {
    if (kind.forms.length !== 1) {
      throw new Error(`Kind ${kind.name} has host values in more than one form`)
    }
    const hostField = (member: string) =>
      kind.strings.some(field => field.host && field.name === member)
    const value = (member: string, read: string) =>
      hostField(member) ? `host(${read})` : read
    const read = {
      string: (column: number) => `node.${kind.strings[column]?.name}`,
      optionalString: (column: number) => `node.${kind.strings[column]?.name}`,
      one: (slot: number) => `node.${kind.defaultForm.slots[slot]?.name}`,
      optional: (slot: number) => `node.${kind.defaultForm.slots[slot]?.name}`,
      list: (slot: number) => `node.${kind.defaultForm.slots[slot]?.name}`,
    }
    return `  if (node${access(spec.inputTypeMember)} === ${quoted(kind.name)}) {\n${formReturn(spec.inputTypeMember, kind, kind.defaultForm, '    ', value, read)}  }\n`
  })
  return (
    `export function ${lowerFirst(prefix)}NodeWithHost<P, Q>(\n  node: ${prefix}NodeInput<P>,\n  host: (value: P) => Q,\n): ${prefix}NodeInput<Q> {\n` +
    `${branches.join('')}  return node\n}\n`
  )
}

function moduleFrom(at: string, folder: string, module: string): string {
  const path = posix.relative(posix.join('/src', at), posix.join('/src', folder, `${module}.js`))
  return path.startsWith('../') ? path : `./${path}`
}

function lowerFirst(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1)
}

/** The record, builder input, kind, edge and subject types of a graph spec. */
export function graphTypesSource(
  spec: GraphSpec,
  source: string,
  names: GraphTypeNames,
): string {
  const { prefix } = names
  const kindNames = spec.kinds.map(kind => kind.name)
  const blockKinds = spec.blocks.flatMap(block => spec.kinds[block] ?? [])
  const parts: string[] = [
    header(source),
    `import type { GraphRecordReader } from '${moduleFrom(names.folder, 'graph', 'graph-records')}'\n`,
  ]
  parts.push(
    `export type ${prefix}Kind =${union(kindNames.map(quoted))}\n`,
    `export const ${constant(prefix)}_KIND_NAMES: readonly ${prefix}Kind[] = [\n${kindNames.map(name => `  ${quoted(name)},\n`).join('')}]\n`,
  )
  for (const kind of blockKinds) {
    for (const form of kind.forms) {
      const fields = formFields(kind, form, 'string', member => graphMemberKey(kind.keys, member))
      parts.push(
        `export type ${recordTypeName(prefix, kind, form)} = ${objectType(fields, '')}\n`,
      )
    }
    if (kind.forms.length > 1) {
      parts.push(
        `export type ${prefix}${pascal(kind.name)} =${union(kind.forms.map(form => recordTypeName(prefix, kind, form)))}\n`,
      )
    }
  }
  parts.push(
    `export type ${prefix}Node =${union(blockKinds.map(kind => `${prefix}${pascal(kind.name)}`))}\n`,
    unscopedTypesSource(spec, prefix),
    documentTypeSource(spec, prefix),
  )
  const inputs = spec.kinds.flatMap(kind =>
    kind.forms.map(form =>
      inlineObject([
        `${key(spec.inputTypeMember)}: ${quoted(kind.name)}`,
        ...formFields(kind, form, 'P'),
      ]),
    ),
  )
  parts.push(`export type ${prefix}NodeInput<P> =${union(inputs)}\n`)
  parts.push(
    nameMap(prefix, 'SlotNames', spec, kind =>
      kind.defaultForm.slots.map(slot => slot.name),
    ),
    nameMap(prefix, 'Roles', spec, kind => kind.roles),
  )
  const subjects = [...spec.subjects.keys()]
  parts.push(
    `export type ${prefix}SubjectKind =${union(subjects.map(quoted))}\n`,
    `export const ${names.subjectKinds}: readonly ${prefix}SubjectKind[] = [\n${subjects.map(name => `  ${quoted(name)},\n`).join('')}]\n`,
  )
  parts.push(inputOfSource(spec, prefix), withHostSource(spec, prefix))
  return parts.join('\n')
}

function declarationSource(type: GraphValueType, constants: ReadonlyMap<string, string>, indent: string): string {
  const inner = `${indent}  `
  const members = (entries: Iterable<readonly [string, GraphValueType]>) =>
    `{\n${[...entries].map(([name, member]) => `${inner}  ${literalKey(name)}: ${declarationSource(member, constants, `${inner}  `)},\n`).join('')}${inner}}`
  switch (type.type) {
    case 'ref':
    case 'shared':
      return `{ type: ${quoted(type.type)}, name: ${quoted(type.name)}, value: ${constantOf(constants, type.name)} }`
    case 'enum':
      return `{ type: 'enum', values: [${type.values.map(quoted).join(', ')}] }`
    case 'map':
      return `{ type: 'map', values: ${declarationSource(type.values, constants, indent)} }`
    case 'list':
      return `{ type: 'list', items: ${declarationSource(type.items, constants, indent)} }`
    case 'union':
      return `{\n${inner}type: 'union',\n${inner}alternatives: ${members(type.alternatives)},\n${indent}}`
    case 'object':
      return `{\n${inner}type: 'object',\n${inner}properties: ${members(type.properties)},\n${type.required.length ? `${inner}required: [${type.required.map(quoted).join(', ')}],\n` : ''}${indent}}`
    default:
      return `{ type: ${quoted(type.type)} }`
  }
}

function inUseOrder(set: GraphOverlaySet): GraphOverlaySet['types'] {
  const byName = new Map(set.types.map(type => [type.name, type]))
  const ordered: GraphOverlaySet['types'][number][] = []
  const placed = new Set<string>()
  const place = (type: GraphValueType) => {
    switch (type.type) {
      case 'ref':
      case 'shared': {
        const named = byName.get(type.name)
        if (named && !placed.has(named.name)) {
          placed.add(named.name)
          place(named.value)
          ordered.push(named)
        }
        break
      }
      case 'map':
        place(type.values)
        break
      case 'list':
        place(type.items)
        break
      case 'union':
        type.alternatives.forEach(place)
        break
      case 'object':
        type.properties.forEach(place)
        break
    }
  }
  for (const type of set.types) {
    place({ type: 'ref', name: type.name, value: type.value })
  }
  return ordered
}

/** An overlay set's registry declaration and the value types it declares. */
export function overlayTypesSource(
  set: GraphOverlaySet,
  source: string,
  names: OverlayTypeNames,
): string {
  const { prefix, values, declarations } = names
  const registryModule = moduleFrom(names.folder, 'overlay', 'overlay-type-declarations')
  const types = inUseOrder(set)
  const constants = new Map(types.map(type => [type.name, constant(prefix + pascal(type.name))]))
  const parts: string[] = [
    header(source),
    [
      `import { ${types.length ? 'graphRegistryDeclaration, graphTypeDeclaration' : 'graphRegistryDeclaration'} } from '${registryModule}'`,
      '',
      `import type { ${types.length ? 'GraphDeclaredValue, GraphRegistryValues' : 'GraphRegistryValues'} } from '${registryModule}'`,
      '',
    ].join('\n'),
  ]
  for (const type of types) {
    const name = constantOf(constants, type.name)
    const comment = type.description ? `// ${type.description}\n` : ''
    parts.push(
      `const ${name} = graphTypeDeclaration(${declarationSource(type.value, constants, '')})\n`,
      `${comment}export type ${prefix}${pascal(type.name)} = GraphDeclaredValue<typeof ${name}>\n`,
    )
    if (type.value.type === 'enum') {
      parts.push(`export const ${name}_VALUES = ${name}.values\n`)
    }
  }
  const entries = [
    ...set.overlays.map(overlay =>
      [
        `  ${literalKey(overlay.name)}: {`,
        `    subject: ${quoted(overlay.subject)},`,
        `    repeatable: ${overlay.repeatable},`,
        `    written: ${overlay.written},`,
        `    value: ${declarationSource(overlay.value, constants, '    ')},`,
        '  },',
        '',
      ].join('\n'),
    ),
    ...set.shared.map(name =>
      [`  ${literalKey(name)}: {`, '    shared: true,', `    value: ${constantOf(constants, name)},`, '  },', ''].join('\n'),
    ),
  ]
  parts.push(
    `export const ${declarations} = graphRegistryDeclaration({\n${entries.join('')}})\n`,
    `export type ${values} = GraphRegistryValues<typeof ${declarations}>\n`,
  )
  return parts.join('\n')
}
