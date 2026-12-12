import type {
  GraphPathTrie,
  GraphRecordBlock,
  GraphSpec,
  GraphSubjectLevel,
} from '../../src/graph/graph-spec.js'

function tries(list: readonly GraphPathTrie[], depth = 0): unknown[] {
  return list.flatMap(({ slot, leaf, below }) => [{ depth, slot, leaf }, ...tries(below, depth + 1)])
}

function level(at: GraphSubjectLevel): unknown {
  switch (at.type) {
    case 'block':
      return { type: 'block', kind: at.kind }
    case 'slot':
      return { type: 'slot', slot: at.slot, kind: at.kind }
    case 'walk':
      return { type: 'walk', walk: at.walk.name, kind: at.kind }
    case 'union':
      return {
        type: 'union',
        parts: at.parts.map(part => ({ ...part, walk: part.walk.name })),
        kind: at.kind,
      }
    case 'reach':
      return {
        type: 'reach',
        roots: tries(at.roots),
        step: at.step,
        collect: tries(at.collect),
        reached: at.reached,
        kind: at.kind,
      }
  }
}

function recordBlock({ name, key, keys }: GraphRecordBlock) {
  return { name, key, keys: Object.fromEntries(keys) }
}

/** The parts of `NativeSpec.compiled` a `GraphSpec` holds, as it writes them. */
export function describeGraphSpec(spec: GraphSpec): Record<string, unknown> {
  const { rebinding } = spec
  return {
    name: spec.name,
    version: spec.version,
    inputTypeMember: spec.inputTypeMember,
    rules: spec.rules,
    kinds: spec.kinds.map(kind => ({
      index: kind.index,
      name: kind.name,
      block: kind.block,
      blockKey: kind.blockKey,
      keys: Object.fromEntries(kind.keys),
      strings: kind.strings.map(({ name, key, optional, host }) => ({ name, key, optional, host })),
      flagNames: kind.flagNames,
      identity: kind.identity,
      roles: kind.roles,
      arities: kind.arities,
      forms: kind.forms.map(form => ({
        index: form.index,
        name: form.name,
        slots: form.slots.map(({ role, name, key, arity, required, target, targetKind }) => ({
          role,
          name,
          key,
          arity,
          required,
          target,
          targetKind,
        })),
        flags: form.flags,
        parse: form.parse,
        required: form.required,
        allowed: [...form.allowed],
      })),
      defaultForm: kind.defaultForm.index,
      discriminators: kind.discriminators,
      inputMembers: kind.inputMembers,
    })),
    blocks: spec.blocks,
    declarations: recordBlock(spec.declarations),
    chunks: recordBlock(spec.chunks),
    overlays: recordBlock(spec.overlays),
    walks: [...spec.walks.values()].map(walk => ({
      name: walk.name,
      from: walk.from,
      roots: walk.roots,
      step: walk.step,
      node: walk.node,
      rewrite: walk.rewrite ?? null,
    })),
    subjects: [...spec.subjects.values()].map(subject => ({
      name: subject.name,
      levels: subject.levels.map(level),
      kinds: subject.kinds,
      keys: subject.keys,
    })),
    rebinding: rebinding
      ? {
          match: [...rebinding.match].map(([kind, match]) =>
            'position' in match
              ? { kind, position: true }
              : { kind, identity: match.identity, via: match.via ?? null },
          ),
          via: [...rebinding.via].map(([kind, slot]) => ({ kind, slot })),
          prefixes: [...rebinding.prefixes],
        }
      : null,
    extensions: spec.extensions.map(({ name, rule, params }) => ({
      name,
      rule,
      params: [...params].map(([param, value]) => ({ name: param, value })),
    })),
  }
}
