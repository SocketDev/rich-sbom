import { describe, expect, it } from 'vitest'

import { GraphRecordError, GraphTextError } from '../../src/graph/graph-errors.js'
import { GraphOverlayError } from '../../src/overlay/overlay-forms.js'
import { MicroSBOMOverlays } from '../../src/overlay/overlay.js'
import { graphDocumentOverlays, nativeOverlayRegistries } from '../../src/overlay/document-overlays.js'
import { engine } from '../../src/engine/engine.js'
import { canonicalJson } from '../../src/util/canonical-json.js'
import { MICRO_SBOM_BUILT_INS } from '../../src/format/micro-sbom-built-ins.js'
import { MICRO_SBOM_SPEC } from '../../src/format/document.js'
import { MicroSBOMStore, microSBOMNodesOf } from '../../src/store/store.js'
import {
  CORPUS_REGISTRIES,
  compactDocument,
  corpusFiles,
  corpusHostOverlays,
  corpusLines,
  corpusSpec,
  field,
  isCorpusRegistryName,
  positions,
  readCorpus,
  text,
  texts,
} from '../helpers/test-corpus.js'
import { corpusLoadAnswer, corpusRewrite } from '../helpers/test-corpus-format.js'
import { exportedText } from '../helpers/test-generated-values.js'
import { laidOut } from '../helpers/test-record-list.js'
import { identity, rejection } from '../helpers/test-utils.js'
import { storeAnswer, storeCaseOf } from '../helpers/test-corpus-store.js'
import { corpusExtensionAnswer } from '../helpers/test-corpus-extension.js'
import { valueCoreProblems } from '../helpers/test-corpus-core.js'
import { importMicroSBOM } from '../../src/format/micro-sbom-import.js'
import { validateMicroSBOM } from '../../src/format/validate.js'

import type { MicroSBOMNodeInput } from '../../src/format/micro-sbom.generated.js'

function registryOf(value: unknown) {
  const name = text(value, 'registry')
  if (!isCorpusRegistryName(name)) {
    throw new Error(`The corpus has no registry ${name}`)
  }
  return CORPUS_REGISTRIES[name]
}

function list(value: unknown, name: string): unknown[] {
  const found = field(value, name)
  if (!Array.isArray(found)) {
    throw new Error(`No list ${name} in ${JSON.stringify(value)}`)
  }
  return found
}

function remapped(node: MicroSBOMNodeInput<string>, handle: (index: number) => number): MicroSBOMNodeInput<string> {
  const each = (indices: readonly number[] | undefined) => indices?.map(handle)
  switch (node.kind) {
    case 'producer':
      return { ...node, workspaces: node.workspaces.map(handle) }
    case 'workspace': {
      const unreached = each(node.unreached)
      return { ...node, root: handle(node.root), members: node.members.map(handle), ...(unreached ? { unreached } : {}) }
    }
    case 'member': {
      const groups = each(node.dependencyGroups)
      return {
        kind: 'member',
        key: node.key,
        ...(node.package === undefined ? {} : { package: handle(node.package) }),
        ...(groups ? { dependencyGroups: groups } : {}),
      }
    }
    case 'dependencyGroup': {
      const direct = each(node.direct)
      const replacements = each(node.replacements)
      return { ...node, ...(direct ? { direct } : {}), ...(replacements ? { replacements } : {}) }
    }
    case 'dependency': {
      const dependsOn = each(node.dependsOn)
      const below = dependsOn ? { dependsOn } : {}
      if (node.member !== undefined) {
        return { kind: 'dependency', member: handle(node.member), ...below }
      }
      return { ...node, package: handle(node.package), ...below }
    }
    case 'replacement':
      return { kind: 'replacement', from: handle(node.from), to: handle(node.to) }
    case 'package':
      return node
  }
}

// Builder input in input order, each reference an earlier input's index: read as the nodes of a
// document holding them in block order.
function inputNodes(inputs: readonly unknown[]): MicroSBOMNodeInput<string>[] {
  const rank = (at: number) => MICRO_SBOM_SPEC.kinds[MICRO_SBOM_SPEC.kindIndex.get(text(inputs[at], 'type')) ?? -1]?.block ?? -1
  const order = inputs.map((_, at) => at).sort((x, y) => rank(x) - rank(y) || x - y)
  const positionOf = new Map(order.map((at, position) => [at, position]))
  const moved = (value: unknown) => (typeof value === 'number' ? (positionOf.get(value) ?? value) : value)
  const records = order.map(at => {
    const record = inputs[at]
    return typeof record === 'object' && record !== null
      ? Object.fromEntries(Object.entries(record).map(([name, value]) => [name, Array.isArray(value) ? value.map(moved) : moved(value)]))
      : record
  })
  const nodes = microSBOMNodesOf(laidOut(MICRO_SBOM_SPEC, records))
  return inputs.map((_, at) => {
    const node = nodes[positionOf.get(at) ?? -1]
    if (!node) {
      throw new Error(`Input ${at} is no node`)
    }
    return remapped(node, position => order[position] ?? -1)
  })
}

describe('the format corpus: validation', () => {
  const cases = corpusLines('format/validate.jsonl')
  it.each(cases.map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const lockfileForm = field(field(each, 'options'), 'lockfileForm')
    if (lockfileForm !== undefined && typeof lockfileForm !== 'boolean') {
      throw new Error(`lockfileForm is no boolean in ${text(each, 'name')}`)
    }
    const problems = await validateMicroSBOM(JSON.stringify(field(each, 'document')), registryOf(each), {
      ...(lockfileForm === undefined ? {} : { lockfileForm }),
    })
    expect([...new Set(problems.map(problem => problem.rule))].sort()).toEqual(texts(field(each, 'expected')))
    const places = field(each, 'problems')
    if (places !== undefined) {
      if (!Array.isArray(places)) {
        throw new Error(`problems is no list in ${text(each, 'name')}`)
      }
      const detailed = places.some(place => field(place, 'detail') !== undefined)
      expect(
        problems.map(({ rule, block, at, detail }) => ({
          rule,
          ...(block === undefined ? {} : { block }),
          ...(at === undefined ? {} : { at }),
          ...(detailed ? { detail } : {}),
        })),
      ).toEqual(places)
    }
  })
})

describe('the format corpus: loading and listing overlays', () => {
  const documents = new Map(corpusLines('format/validate.jsonl').map(each => [text(each, 'name'), field(each, 'document')]))
  const cases = corpusLines('format/overlays.jsonl')
  const validateDocument = (name: string): unknown => {
    if (!documents.has(name)) {
      throw new Error(`The corpus has no validate case ${name}`)
    }
    return documents.get(name)
  }
  it.each(cases.map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const micrograph = field(each, 'micrograph')
    const document =
      typeof micrograph === 'string'
        ? compactDocument(readCorpus(`format/micrographs/${micrograph}.json`))
        : JSON.stringify(validateDocument(text(each, 'validate')))
    const registry = text(each, 'registry')
    if (!isCorpusRegistryName(registry)) {
      throw new Error(`The corpus has no registry ${registry}`)
    }
    expect(await corpusLoadAnswer(JSON.parse(document), registry)).toEqual(field(each, 'expected'))
    const rewritten = field(each, 'rewritten')
    const rewriteRefused = field(each, 'rewriteRefused')
    if (rewritten !== undefined || rewriteRefused !== undefined) {
      expect(await corpusRewrite(JSON.parse(document), registry)).toEqual(
        rewritten === undefined ? { rewriteRefused } : { rewritten },
      )
    }
    let listed: unknown
    try {
      listed = await graphDocumentOverlays(
        MICRO_SBOM_SPEC,
        new TextEncoder().encode(document),
        CORPUS_REGISTRIES[registry],
        MICRO_SBOM_BUILT_INS,
      )
    } catch (error) {
      if (!(error instanceof GraphOverlayError || error instanceof GraphRecordError)) {
        throw error
      }
      listed = { refused: error.message }
    }
    expect(listed).toEqual(field(each, 'listed'))
  })
})

describe('the format corpus: document text', () => {
  const cases = corpusLines('format/text.jsonl')
  it.each(cases.map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const textRefused = field(field(each, 'expected'), 'refused')
    if (typeof textRefused === 'string') {
      const bytes = new TextEncoder().encode(text(each, 'text'))
      const listed = graphDocumentOverlays(MICRO_SBOM_SPEC, bytes, registryOf(each), MICRO_SBOM_BUILT_INS)
      const error = await rejection(listed)
      expect(error).toBeInstanceOf(GraphTextError)
      expect(error).toHaveProperty('message', textRefused)
    }
    const validated = validateMicroSBOM(text(each, 'text'), registryOf(each))
    if (typeof textRefused === 'string') {
      const error = await rejection(validated)
      expect(error).toBeInstanceOf(GraphTextError)
      expect(error).toHaveProperty('message', textRefused)
    } else {
      expect((await validated).map(problem => problem.rule)).toEqual(texts(field(field(each, 'expected'), 'rules')))
    }
    const parsed = field(each, 'parsed')
    if (parsed === null) {
      return
    }
    const answer = parsed ?? field(each, 'expected')
    const refused = field(answer, 'refused')
    const loaded = () => MicroSBOMStore.load(JSON.parse(text(each, 'text')), identity)
    if (typeof refused === 'string') {
      const error = await rejection(loaded())
      expect(error).toBeInstanceOf(GraphTextError)
      expect(error).toHaveProperty('message', refused)
    } else if (parsed !== undefined && texts(field(answer, 'rules')).length === 0) {
      await expect(loaded()).resolves.toBeDefined()
    }
  })
})

describe('the format corpus: writing', () => {
  const cases = corpusLines('format/write.jsonl')
  it.each(cases.map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const input = field(each, 'input')
    const store = new MicroSBOMStore(identity)
    const handles: number[] = []
    const handle = (index: number) => {
      const found = handles[index]
      if (found === undefined) {
        throw new Error(`Input ${index} is not recorded yet`)
      }
      return found
    }
    for (const node of inputNodes(list(input, 'nodes'))) {
      handles.push(store.add(remapped(node, handle)))
    }
    const registry = registryOf(each)
    const overlays = new MicroSBOMOverlays(store, registry)
    for (const value of list(input, 'values')) {
      overlays.set(text(value, 'overlay'), positions(field(value, 'subject')).map(handle), field(value, 'value'))
    }
    const written = await exportedText(overlays, { encoding: 'micrograph' })
    expect(written).toBe(field(each, 'expected'))
    expect(await validateMicroSBOM(written, registry)).toEqual([])
    const held = new (engine().NativeHeld)(store.native, ...nativeOverlayRegistries(MICRO_SBOM_SPEC, registry, MICRO_SBOM_BUILT_INS))
    for (const value of list(input, 'values')) {
      const nodes = Int32Array.from(positions(field(value, 'subject')).map(handle))
      held.set(text(value, 'overlay'), nodes, canonicalJson(field(value, 'value')))
    }
    expect(await held.document()).toBe(written)
  })
})

describe('the format corpus: micrograph and macrograph', () => {
  const cases = corpusLines('format/roundtrip.jsonl')
  it.each(cases.map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const registry = registryOf(each)
    const micrograph = compactDocument(readCorpus(`format/micrographs/${text(each, 'micrograph')}.json`))
    const macrograph = readCorpus(`format/macrographs/${text(each, 'macrograph')}.json`)
    const loaded = await MicroSBOMOverlays.load(JSON.parse(micrograph), identity, registry)
    expect(await exportedText(loaded, { encoding: 'micrograph' })).toBe(micrograph)
    expect(await exportedText(loaded, { encoding: 'macrograph' })).toBe(macrograph)
    const imported = await importMicroSBOM(macrograph, identity, registry)
    expect(await exportedText(imported, { encoding: 'micrograph' })).toBe(micrograph)
  })
})

describe('the corpus hosts', () => {
  const registry = CORPUS_REGISTRIES['micro-sbom']
  const stating = corpusFiles('hosts', '.json')
    .map(file => file.replace(/\.json$/, ''))
    .map(name => [name, corpusHostOverlays(JSON.parse(readCorpus(`hosts/${name}.json`)))] as const)
    .filter(([, host]) => Object.keys(registry).some(overlay => host.has(overlay)))
  it('include one serving the micro-sbom overlays', () => {
    expect(stating).not.toEqual([])
  })
  it.each(stating)('serve what %s’s own overlay records state', async (name, host) => {
    const doc: unknown = JSON.parse(readCorpus(`documents/${name}.json`))
    const loaded = await MicroSBOMOverlays.load(doc, identity, registry)
    const stated = (values: readonly (readonly [readonly number[], string])[]) =>
      values.map(pair => JSON.stringify(pair)).sort()
    for (const overlay of Object.keys(registry)) {
      const found: (readonly [readonly number[], string])[] = []
      await loaded.forEachText(overlay, (path, value) => found.push([[...path], value]))
      const hosted = host.get(overlay)
      if (hosted) {
        expect(hosted.kind, overlay).toBe(loaded.subjectOf(overlay))
      }
      expect(stated(hosted?.values ?? []), overlay).toEqual(stated(found))
    }
  })
})

describe('the format corpus: stores', () => {
  const cases = corpusLines('format/store.jsonl').map(storeCaseOf)
  it.each(cases.map(each => [each.name, each] as const))('%s', async (_, { spec, stores, expected }) => {
    expect(await storeAnswer(spec, stores)).toEqual(expected)
    // A refusal of the text may be one its parsed value cannot show.
    if (field(field(expected, 'refused'), 'kind') !== 'text') {
      expect(await storeAnswer(spec, stores, text => JSON.parse(text))).toEqual(expected)
    }
  })
})

describe('the format corpus: a later grammar read by the current reader', () => {
  it.each(corpusLines('format/extension.jsonl').map(each => [text(each, 'name'), each] as const))('%s', async (_, each) => {
    const registry = text(each, 'registry')
    if (!isCorpusRegistryName(registry)) {
      throw new Error(`The corpus has no registry ${registry}`)
    }
    const document = field(each, 'document')
    const found = await corpusExtensionAnswer(document, registry)
    expect(found).toEqual(field(each, 'expected'))
    const base = field(each, 'base')
    if (base !== undefined) {
      const read = await corpusExtensionAnswer(base, registry)
      expect(read.validation.problems).toEqual(found.validation.problems)
      expect(read.loaded).toEqual(found.loaded)
      expect('text' in found.dropped).toBe(true)
      expect('text' in read.dropped && read.dropped.text).toEqual('text' in found.dropped && found.dropped.text)
    }
    const newer = field(each, 'newer')
    if (typeof newer === 'string') {
      expect(await valueCoreProblems(corpusSpec(newer), document)).toEqual([])
    }
  })
})
