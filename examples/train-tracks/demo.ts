import { GraphQueryEngine } from '@socketsecurity/micrograph/graph-query'
import { validateGraph } from '@socketsecurity/micrograph/graph-validate'

import { LAYOUT_TEXT, PATHS, SPEC, blockStarts, handle } from './server.ts'

import type { Demo } from '../demos/demo.ts'
import type { GraphQueryNode } from '@socketsecurity/micrograph/graph-query'

type Piece = { n: string; x?: number; b?: number }
type Replacement = { f: number; t: number }
type Train = { c: string; s: number[]; r?: number[] }
type Layout = { spec: string; version: number; p: Piece[]; r?: Replacement[]; t: Train[]; l: { n: string; p: number[]; t: number[] }[] }

function isLayout(value: unknown): value is Layout {
  return typeof value === 'object' && value !== null && 'p' in value && Array.isArray(value.p) && 't' in value && Array.isArray(value.t)
}

function layoutOf(text: string): Layout {
  const parsed: unknown = JSON.parse(text)
  if (!isLayout(parsed)) {
    throw new Error('The default layout is no layout')
  }
  return parsed
}

const READING: GraphQueryNode = { op: 'graph', input: PATHS }

// As the full view's switch click.
function toggled(layout: Layout, trainAt: number, pieceAt: number): Layout | undefined {
  const doc = structuredClone(layout)
  const train = doc.t[trainAt]
  const piece = doc.p[pieceAt]
  if (train === undefined || piece?.x === undefined || piece.b === undefined) {
    return undefined
  }
  const { x: next, b: branch } = piece
  const replacements = doc.r ?? []
  const own = (train.r ?? []).filter(at => replacements[at]?.f !== next)
  const turned = (train.r ?? []).some(at => replacements[at]?.f === next && replacements[at].t === branch)
  if (!turned) {
    const found = replacements.findIndex(replacement => replacement.f === next && replacement.t === branch && Object.keys(replacement).length === 2)
    own.push(found >= 0 ? found : replacements.push({ f: next, t: branch }) - 1)
  }
  train.r = own
  const used = new Set(doc.t.flatMap(each => each.r ?? []))
  const renumbered = new Map<number, number>()
  doc.r = replacements.filter((_, at) => {
    if (used.has(at)) {
      renumbered.set(at, renumbered.size)
    }
    return used.has(at)
  })
  for (const each of doc.t) {
    const listed = [...new Set((each.r ?? []).flatMap(at => renumbered.get(at) ?? []))].sort((a, b) => a - b)
    if (listed.length) {
      each.r = listed
    } else {
      delete each.r
    }
  }
  if (!doc.r.length) {
    delete doc.r
  }
  return doc
}

export const demo: Demo = {
  id: 'train-tracks',
  title: 'Train tracks',
  everyMs: 6000,
  async tile() {
    let layout = layoutOf(LAYOUT_TEXT)
    let bytes = new TextEncoder().encode(LAYOUT_TEXT)
    const switches = layout.p.flatMap((piece, at) => (piece.b === undefined ? [] : [at]))
    let flips = 0
    return {
      setup: { pieces: layout.p.map(piece => piece.n), colours: layout.t.map(train => train.c) },
      bytes: bytes.length,
      async tick(ask) {
        let flipped = ''
        for (let tries = 0; tries < switches.length * layout.t.length && !flipped; tries++) {
          const trainAt = flips % layout.t.length
          const pieceAt = switches[Math.floor(flips / layout.t.length) % switches.length] ?? 0
          flips++
          const next = toggled(layout, trainAt, pieceAt)
          if (next === undefined) {
            continue
          }
          const nextBytes = new TextEncoder().encode(JSON.stringify(next))
          if ((await validateGraph(SPEC, nextBytes)).length === 0) {
            layout = next
            bytes = nextBytes
            flipped = `${layout.t[trainAt]?.c ?? ''} at ${layout.p[pieceAt]?.n ?? ''}`
          }
        }
        const engine = new GraphQueryEngine(SPEC, bytes)
        const result = await ask.run(engine, engine.compile(READING))
        const offset = blockStarts(layout)['t'] ?? 0
        const blocks = result.ok && result.value.sort === 'graph' ? result.value.graphs : []
        const routes = layout.t.map((train, at) => {
          const block = blocks.find(item => 'read' in item && item.read === offset + at)
          const start = train.s[0]
          if (block === undefined || !('nodes' in block) || start === undefined) {
            return { pieces: [], loop: false }
          }
          const next = new Map(block.edges.map(([from, to]) => [block.nodes[from], block.nodes[to]]))
          const pieces: number[] = []
          let piece: number | undefined = start
          while (piece !== undefined && !pieces.includes(piece)) {
            pieces.push(piece)
            piece = next.get(piece)
          }
          return { pieces, loop: piece !== undefined }
        })
        return { flipped, routes }
      },
    }
  },
  async view(ran) {
    return { route: (request, response, path) => handle(request, response, path, ran) }
  },
}
