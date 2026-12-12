import {
  MICRO_SBOM_KINDS,
  MICRO_SBOM_SPEC,
} from '../format/document.js'
import {
  GraphBuilder,
  graphDocument,
} from '../graph/graph-builder.js'
import { graphLayout, graphLayoutNodes } from '../graph/graph-layout.js'
import { graphRecordReader, parseGraphRecord } from '../graph/graph-records.js'
import {
  microSBOMNodeInputOf,
  microSBOMNodeWithHost,
} from '../format/micro-sbom.generated.js'

import type { MicroSBOM, MicroSBOMKind } from '../format/document.js'
import type {
  GraphBuilderBatch,
  GraphBuilderNumbering,
  GraphBuilderSpec,
  GraphRewriteOptions,
} from '../graph/graph-builder.js'
import type { MicroSBOMNodeInput } from '../format/micro-sbom.generated.js'

export {
  documentChunks,
  documentChunks as microSBOMChunks,
} from '../graph/graph-builder.js'
export type { MicroSBOMNodeInput } from '../format/micro-sbom.generated.js'

type StoredInput = MicroSBOMNodeInput<string>

const SPEC = MICRO_SBOM_SPEC

const RECORD_RULES = [
  'E3',
  'E5',
  'E8',
  'W0',
  'W1',
  'W2',
  'W3',
  'W3b',
  'W3c',
  'W3d',
  'W4',
  'W5',
  'W8',
  'W10',
  'W11',
  'W12',
  'W14',
] as const

export type MicroSBOMRecordRule = (typeof RECORD_RULES)[number]

export class MicroSBOMRecordError extends Error {
  constructor(
    readonly rule: MicroSBOMRecordRule,
    message: string,
  ) {
    super(message)
  }
}

function refusal(rule: string, message: string): MicroSBOMRecordError {
  const known = RECORD_RULES.find(name => name === rule)
  if (known === undefined) {
    throw new Error(`The spec names a rule ${rule} the types do not`)
  }
  return new MicroSBOMRecordError(known, message)
}

function refuse(rule: string, message: string): never {
  throw refusal(rule, message)
}

const MICRO_SBOM_BUILDER: GraphBuilderSpec<MicroSBOMKind, StoredInput> = {
  spec: SPEC,
  kinds: MICRO_SBOM_KINDS,
  inputOf: microSBOMNodeInputOf,
  refuse: refusal,
}

export type MicroSBOMNumbering = GraphBuilderNumbering<MicroSBOMKind>

export type MicroSBOMBatch<P> = GraphBuilderBatch<
  MicroSBOMKind,
  MicroSBOMNodeInput<P>,
  StoredInput
>

/** The builder, over MicroSBOM's spec. */
export class MicroSBOMStore<P> extends GraphBuilder<
  MicroSBOMKind,
  MicroSBOMNodeInput<P>,
  StoredInput
> {
  constructor(readonly idOf: (id: P) => string) {
    super(MICRO_SBOM_BUILDER, node => microSBOMNodeWithHost(node, id => idOf(id)))
  }

  /** Takes documents in §6's order. The numbering is `doc`'s own (§3). */
  static async load<P>(
    doc: unknown,
    idOf: (id: P) => string,
  ): Promise<{ store: MicroSBOMStore<P>; numbering: MicroSBOMNumbering }> {
    const store = new MicroSBOMStore(idOf)
    const numbering = await store.loadWritten(doc)
    return { store, numbering }
  }

  read<Q>(node: number, parse: (id: string) => Q): MicroSBOMNodeInput<Q> {
    return microSBOMNodeWithHost(this.readStored(node), parse)
  }

  async document(): Promise<MicroSBOM> {
    return graphDocument<MicroSBOM>(SPEC, this.records())
  }
}

/** Refuses stores holding what the spec does not know (E8), unless `dropUnknown`; the result lists what it dropped. */
export async function composeMicroSBOMs<P>(
  idOf: (id: P) => string,
  stores: readonly MicroSBOMStore<P>[],
  options: GraphRewriteOptions = {},
): Promise<MicroSBOMStore<P>> {
  const composed = new MicroSBOMStore(idOf)
  for (const store of stores) {
    await composed.addStore(store, options)
  }
  return composed
}

/** A document's nodes in order, reading only the members §3 names. */
export function microSBOMNodesOf(doc: unknown): StoredInput[] {
  const layout = graphLayout(SPEC, doc)
  if ('rule' in layout) {
    return refuse(layout.rule, `${layout.rule}: ${layout.detail}`)
  }
  return [...graphLayoutNodes(layout)].map(({ kind, position }) =>
    microSBOMNodeInputOf(
      graphRecordReader(parseGraphRecord(layout, kind, position, refuse)),
    ),
  )
}
