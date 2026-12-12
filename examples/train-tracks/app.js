import { GEOMETRY, VIEW_BOX } from './track.js'

const SVG = 'http://www.w3.org/2000/svg'
const PALETTE = { red: 'var(--red)', blue: 'var(--blue)', amber: 'var(--amber)', purple: 'var(--purple)', green: 'var(--green)' }
const SPEED = 110
const CAR = 17
const CARS = 3
const DEBOUNCE_MS = 250

const $ = id => document.getElementById(id)

const state = {
  blockKeys: [],
  blockOfName: new Map(),
  layoutText: '',
  queries: [],
  text: '',
  doc: undefined,
  shown: undefined,
  model: undefined,
  answer: undefined,
  selected: undefined,
  metrics: {},
  problemLines: new Set(),
}

function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function format(doc) {
  const members = [`  "spec": ${JSON.stringify(doc.spec)}`, `  "version": ${JSON.stringify(doc.version)}`]
  const rest = Object.keys(doc).filter(key => key !== 'spec' && key !== 'version' && !state.blockKeys.includes(key))
  for (const key of [...state.blockKeys, ...rest]) {
    const value = doc[key]
    if (value === undefined) {
      continue
    }
    members.push(
      Array.isArray(value) && state.blockKeys.includes(key)
        ? `  ${JSON.stringify(key)}: [\n${value.map(record => `    ${canonical(record)}`).join(',\n')}\n  ]`
        : `  ${JSON.stringify(key)}: ${canonical(value)}`,
    )
  }
  return `{\n${members.join(',\n')}\n}\n`
}

function sortedSet(list) {
  return [...new Set(list)].sort((a, b) => a - b)
}

function tidy(doc) {
  const replacements = doc.r ?? []
  const used = new Set((doc.t ?? []).flatMap(train => train.r ?? []))
  const renumbered = []
  let kept = 0
  doc.r = replacements.filter((_, at) => {
    if (!used.has(at)) {
      return false
    }
    renumbered[at] = kept++
    return true
  })
  for (const train of doc.t ?? []) {
    train.r = sortedSet((train.r ?? []).map(at => renumbered[at]))
    if (!train.r.length) {
      delete train.r
    }
  }
  for (const key of state.blockKeys) {
    if (Array.isArray(doc[key]) && !doc[key].length) {
      delete doc[key]
    }
  }
}

function replacementIndex(doc, from, to) {
  doc.r ??= []
  const found = doc.r.findIndex(record => record.f === from && record.t === to && Object.keys(record).length === 2)
  if (found >= 0) {
    return found
  }
  doc.r.push({ f: from, t: to })
  return doc.r.length - 1
}

const EDITS = {
  toggle(doc, trainAt, pieceAt) {
    const train = doc.t?.[trainAt]
    const piece = doc.p?.[pieceAt]
    if (!train || !piece || piece.x === undefined || piece.b === undefined) {
      return undefined
    }
    const turned = (train.r ?? []).some(at => doc.r?.[at]?.f === piece.x && doc.r?.[at]?.t === piece.b)
    const own = (train.r ?? []).filter(at => doc.r?.[at]?.f !== piece.x)
    train.r = turned ? own : [...own, replacementIndex(doc, piece.x, piece.b)]
    tidy(doc)
    const next = doc.p[piece.x]?.n
    const branch = doc.p[piece.b]?.n
    return turned
      ? `${train.c} keeps straight at ${piece.n}: replacement ${next} → ${branch} dropped`
      : `${train.c} turns at ${piece.n}: replacement ${next} → ${branch} added`
  },
  start(doc, trainAt, pieceAt) {
    const train = doc.t?.[trainAt]
    if (!train || !doc.p?.[pieceAt]) {
      return undefined
    }
    train.s = [pieceAt]
    return `${train.c} starts at ${doc.p[pieceAt].n}`
  },
  add(doc) {
    const layout = doc.l?.[0]
    const taken = new Set((doc.t ?? []).map(train => train.c))
    const colour = Object.keys(PALETTE).find(name => !taken.has(name))
    if (!layout || colour === undefined) {
      return undefined
    }
    const starts = new Set((doc.t ?? []).flatMap(train => train.s ?? []))
    const start = (doc.p ?? []).findIndex((piece, at) => piece.x !== undefined && !starts.has(at))
    doc.t ??= []
    doc.t.push({ c: colour, s: [Math.max(start, 0)] })
    layout.t = [...(layout.t ?? []), doc.t.length - 1]
    return `${colour} train added`
  },
  remove(doc, trainAt) {
    const train = doc.t?.[trainAt]
    if (!train) {
      return undefined
    }
    doc.t.splice(trainAt, 1)
    for (const layout of doc.l ?? []) {
      layout.t = (layout.t ?? []).filter(at => at !== trainAt).map(at => (at > trainAt ? at - 1 : at))
      if (!layout.t.length) {
        delete layout.t
      }
    }
    tidy(doc)
    return `${train.c} train removed`
  },
}

function edit(name, ...args) {
  const started = performance.now()
  if (state.text !== state.shown) {
    toast('The engine has not accepted the editor’s text yet: wait, fix the JSON or reset')
    return
  }
  const doc = structuredClone(state.doc)
  const said = EDITS[name](doc, ...args)
  if (said === undefined) {
    toast(name === 'add' ? 'Every palette colour has a train; add one by hand in the JSON' : 'Nothing to change')
    return
  }
  if (name === 'remove') {
    state.selected = undefined
  }
  setEditor(format(doc))
  submit(state.text, started)
  toast(said)
}

let inFlight = false
let queued
let typing

async function submit(text, started) {
  if (inFlight) {
    queued = { text, started }
    return
  }
  inFlight = true
  setStatus('asking the engine', 'on')
  const asked = performance.now()
  try {
    const response = await fetch('api/document', { method: 'POST', body: text })
    if (!response.ok) {
      throw new Error(`${response.status} ${await response.text()}`)
    }
    const answer = await response.json()
    applyAnswer(text, answer, performance.now() - asked, started)
  } catch (error) {
    setStatus(`no answer: ${error.message}`, 'bad')
  }
  inFlight = false
  if (queued) {
    const next = queued
    queued = undefined
    submit(next.text, next.started)
  }
}

function applyAnswer(text, answer, roundTrip, started) {
  state.metrics = { ...state.metrics, roundTrip, answer }
  renderProblems(text, answer.problems)
  if (!answer.ok) {
    setStatus(`${answer.problems.length} problem${answer.problems.length === 1 ? '' : 's'}: trains keep the last valid reading`, 'bad')
    state.metrics.reroute = undefined
    renderReadout()
    return
  }
  const doc = JSON.parse(text)
  const model = derive(doc, answer)
  Object.assign(state, { doc, shown: text, answer, model })
  if (state.selected !== undefined && !state.model.trains[state.selected]) {
    state.selected = undefined
  }
  renderAll()
  reroute()
  const failed = answer.runs.filter(run => !run.ok).length
  if (failed) {
    setStatus(`valid · ${failed} quer${failed === 1 ? 'y' : 'ies'} failed`, 'bad')
  } else {
    setStatus('valid · engine answered', 'on')
  }
  requestAnimationFrame(() => {
    state.metrics.reroute = performance.now() - started
    renderReadout()
  })
}

function derive(doc, answer) {
  const starts = answer.blocks
  const pieces = (doc.p ?? []).map((record, i) => ({ i, pos: starts.p + i, name: record.n, next: record.x, branch: record.b }))
  const trains = (doc.t ?? []).map((record, i) => ({
    i,
    pos: starts.t + i,
    colour: record.c,
    tc: Object.hasOwn(PALETTE, record.c) ? PALETTE[record.c] : CSS.supports('color', record.c) ? record.c : 'var(--grey)',
    starts: (record.s ?? []).map(at => starts.p + at),
    replacements: (record.r ?? []).map(at => doc.r?.[at]).filter(Boolean),
  }))
  const pieceAt = pos => pieces[pos - starts.p]
  const trainAt = pos => trains[pos - starts.t]
  const runs = name => answer.runs.filter(run => run.ok && run.name === name)
  const route = new Map(trains.map(train => [train.pos, []]))
  for (const [, train, piece] of runs('route')[0]?.value ?? []) {
    route.get(train)?.push(piece)
  }
  const blocks = new Map()
  const next = new Map(trains.map(train => [train.pos, new Map()]))
  const graphs = runs('reading')[0]?.value?.graphs ?? []
  for (const item of graphs) {
    if ('read' in item) {
      blocks.set(item.read, item)
    }
  }
  for (const item of graphs) {
    if ('source' in item) {
      for (const read of item.reads) {
        const block = blocks.get(read)
        for (const [from, to] of block?.edges ?? []) {
          next.get(item.source)?.set(block.nodes[from], block.nodes[to])
        }
      }
    }
  }
  const riders = new Map()
  for (const { source, target } of runs('meets')[0]?.value?.counts ?? []) {
    riders.set(target, [...(riders.get(target) ?? []), source])
  }
  const unused = new Set(runs('unused')[0]?.value?.nodes ?? [])
  const alone = new Map(runs('alone').map(run => [run.params.colour, new Set(run.value?.nodes ?? [])]))
  return { pieces, trains, pieceAt, trainAt, route, next, riders, unused, alone }
}

const geometry = new Map()

function el(name, attributes = {}, parent) {
  const node = document.createElementNS(SVG, name)
  for (const [key, value] of Object.entries(attributes)) {
    node.setAttribute(key, value)
  }
  parent?.appendChild(node)
  return node
}

function pointAt(pos, distance) {
  const shape = geometry.get(pos)
  const at = Math.min(Math.max(distance, 0), shape.length)
  const a = shape.path.getPointAtLength(Math.max(at - 0.5, 0))
  const b = shape.path.getPointAtLength(Math.min(at + 0.5, shape.length))
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const length = Math.hypot(dx, dy) || 1
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, angle: (Math.atan2(dy, dx) * 180) / Math.PI, nx: dy / length, ny: -dx / length }
}

const layers = {}

function setUpTrack() {
  const svg = $('track')
  svg.setAttribute('viewBox', VIEW_BOX)
  for (const name of ['beds', 'rails', 'ribbons', 'jumps', 'labels', 'cars', 'hits', 'switches']) {
    layers[name] = el('g', { class: name }, svg)
  }
}

function renderTrack() {
  const { pieces, trains, riders, unused, next } = state.model
  for (const layer of Object.values(layers)) {
    layer.replaceChildren()
  }
  geometry.clear()
  for (const piece of pieces) {
    const d = Object.hasOwn(GEOMETRY, piece.name) ? GEOMETRY[piece.name] : undefined
    if (d === undefined) {
      continue
    }
    el('path', { d, class: 'bed' }, layers.beds)
    const group = el('g', { class: `piece${unused.has(piece.pos) ? ' unused' : ''}`, 'data-pos': piece.pos }, layers.rails)
    const path = el('path', { d, class: 'rail' }, group)
    const length = path.getTotalLength()
    const start = path.getPointAtLength(0)
    const end = path.getPointAtLength(length)
    geometry.set(piece.pos, { d, path, length, start, end, group })
    const hit = el('path', { d, class: 'hit' }, layers.hits)
    hit.addEventListener('pointerenter', event => hover(piece, event))
    hit.addEventListener('pointermove', placeTip)
    hit.addEventListener('pointerleave', () => hover(undefined))
    hit.addEventListener('click', event => {
      if (event.shiftKey) {
        state.selected === undefined ? toast('Pick a train first') : edit('start', state.selected, piece.i)
      }
    })
  }
  for (const piece of pieces) {
    const shape = geometry.get(piece.pos)
    if (!shape) {
      continue
    }
    const mid = pointAt(piece.pos, shape.length / 2)
    const label = el('text', { x: mid.x + mid.nx * 16, y: mid.y + mid.ny * 16 + 4, class: 'label', 'text-anchor': 'middle' }, layers.labels)
    label.textContent = piece.name
    const ridden = (riders.get(piece.pos) ?? []).map(pos => state.model.trainAt(pos)).filter(Boolean)
    for (let band = ridden.length - 1; band >= 0; band--) {
      const ribbon = el('path', { d: shape.d, class: 'ribbon', 'stroke-width': 5 + band * 5 }, layers.ribbons)
      ribbon.style.setProperty('--tc', ridden[band].tc)
      ribbon.dataset.train = ridden[band].i
    }
    if (piece.next === undefined) {
      const end = pointAt(piece.pos, shape.length)
      el('line', { x1: end.x + end.nx * 11, y1: end.y + end.ny * 11, x2: end.x - end.nx * 11, y2: end.y - end.ny * 11, class: 'buffer' }, layers.labels)
    }
  }
  for (const train of trains) {
    for (const [from, to] of next.get(train.pos) ?? []) {
      const a = geometry.get(from)
      const b = geometry.get(to)
      if (a && b && Math.hypot(a.end.x - b.start.x, a.end.y - b.start.y) > 4) {
        const jump = el('path', { d: `M${a.end.x},${a.end.y} L${b.start.x},${b.start.y}`, class: 'jump' }, layers.jumps)
        jump.style.setProperty('--tc', train.tc)
      }
    }
  }
  renderSwitches()
  renderSelection()
}

function renderSwitches() {
  const { pieces, trains, next } = state.model
  layers.switches.replaceChildren()
  const selected = state.selected === undefined ? undefined : trains[state.selected]
  for (const piece of pieces) {
    const shape = geometry.get(piece.pos)
    if (!shape || piece.next === undefined || piece.branch === undefined) {
      continue
    }
    const group = el('g', { class: 'switch', transform: `translate(${shape.end.x},${shape.end.y})` }, layers.switches)
    el('rect', { x: -8, y: -8, width: 16, height: 16, rx: 3, transform: 'rotate(45)', class: 'diamond' }, group)
    const turning = trains.filter(train => train.replacements.some(r => r.f === piece.next && r.t === piece.branch))
    turning.forEach((train, k) => {
      const dot = el('circle', { cx: -((turning.length - 1) * 7) / 2 + k * 7, cy: -17, r: 4, class: 'set' }, group)
      dot.style.setProperty('--tc', train.tc)
    })
    if (selected) {
      const exit = next.get(selected.pos)?.get(piece.pos)
      if (geometry.has(exit)) {
        const points = [6, 16, 26, 36].map(d => pointAt(exit, d)).map(p => `${p.x - shape.end.x},${p.y - shape.end.y}`)
        const arrow = el('polyline', { points: points.join(' '), class: 'arrow' }, group)
        arrow.style.setProperty('--tc', selected.tc)
        group.insertBefore(arrow, group.firstChild)
      }
    }
    const title = el('title', {}, group)
    title.textContent = `Switch ${piece.name}: straight to ${state.model.pieces[piece.next]?.name}, branch to ${state.model.pieces[piece.branch]?.name}`
    group.addEventListener('click', () => {
      if (state.selected === undefined) {
        toast('Pick a train first: a switch is thrown for one train')
        return
      }
      edit('toggle', state.selected, piece.i)
    })
  }
}

function renderSelection() {
  for (const ribbon of layers.ribbons.children) {
    ribbon.style.opacity = state.selected === undefined || Number(ribbon.dataset.train) === state.selected ? '' : '.15'
  }
}

let hovered
function hover(piece, event) {
  const tip = $('tip')
  hovered?.classList.remove('hover')
  hovered = piece && geometry.get(piece.pos)?.group
  if (!piece || !state.model) {
    tip.hidden = true
    return
  }
  hovered?.classList.add('hover')
  const { riders, unused, alone, trainAt } = state.model
  const ridden = (riders.get(piece.pos) ?? []).map(trainAt).filter(Boolean)
  const only = ridden.filter(train => alone.get(train.colour)?.has(piece.pos))
  const lines = [`<b>${escape(piece.name)}</b> <span class="m">p[${piece.i}] · node ${piece.pos}</span>`]
  lines.push(
    unused.has(piece.pos)
      ? 'No train reads it <span class="m">(unused)</span>'
      : `Read by ${ridden.map(train => escape(train.colour)).join(', ')}${only.length ? ` <span class="m">· only ${escape(only[0].colour)} (alone)</span>` : ''}`,
  )
  if (piece.branch !== undefined) {
    lines.push(`<span class="m">Switch: straight ${escape(state.model.pieces[piece.next]?.name ?? '?')}, branch ${escape(state.model.pieces[piece.branch]?.name ?? '?')}</span>`)
  }
  tip.innerHTML = lines.join('<br>')
  placeTip(event)
}

function placeTip(event) {
  const tip = $('tip')
  const box = tip.parentElement.getBoundingClientRect()
  tip.style.left = `${Math.min(event.clientX - box.left + 14, box.width - 260)}px`
  tip.style.top = `${event.clientY - box.top + 14}px`
  tip.hidden = false
}

let locos = new Map()

function reroute() {
  const { trains, route } = state.model
  const kept = new Map()
  const seen = new Map()
  for (const train of trains) {
    const nth = seen.get(train.colour) ?? 0
    seen.set(train.colour, nth + 1)
    train.starts.forEach((root, k) => {
      if (!geometry.has(root)) {
        return
      }
      const key = `${train.colour}:${nth}:${k}`
      const old = locos.get(key)
      const onRoute = old && route.get(train.pos)?.includes(old.piece) && geometry.has(old.piece)
      const drawn = onRoute ? old.trail.findIndex(piece => !geometry.has(piece)) : -1
      const trail = onRoute ? old.trail.slice(0, drawn < 0 ? undefined : drawn) : []
      kept.set(key, onRoute ? { ...old, trail, train, root } : { train, root, piece: root, distance: 0, trail, wait: 0 })
    })
  }
  locos = kept
  layers.cars.replaceChildren()
  for (const loco of locos.values()) {
    loco.node = el('g', {}, layers.cars)
    loco.node.style.setProperty('--tc', loco.train.tc)
    loco.cars = Array.from({ length: CARS }, (_, k) => {
      const car = el('g', {}, loco.node)
      el('rect', { x: -CAR / 2, y: -5, width: CAR - 2, height: 10, rx: 3, class: 'car' }, car)
      if (k === 0) {
        el('rect', { x: CAR / 2 - 7, y: -3, width: 4, height: 6, rx: 1, class: 'cab' }, car)
      }
      return car
    })
  }
}

function advance(loco, seconds) {
  if (loco.wait > 0) {
    loco.wait -= seconds
    if (loco.wait <= 0) {
      Object.assign(loco, { piece: loco.root, distance: 0, trail: [] })
    }
    return
  }
  loco.distance += SPEED * seconds
  const next = state.model.next.get(loco.train.pos)
  while (loco.distance > geometry.get(loco.piece).length) {
    const to = next?.get(loco.piece)
    if (to === undefined || !geometry.has(to)) {
      loco.distance = geometry.get(loco.piece).length
      loco.wait = 1.6
      return
    }
    loco.distance -= geometry.get(loco.piece).length
    loco.trail = [loco.piece, ...loco.trail].slice(0, 4)
    loco.piece = to
  }
}

function placeBehind(loco, back) {
  let distance = loco.distance - back
  let piece = loco.piece
  for (let k = 0; distance < 0; k++) {
    piece = loco.trail[k]
    if (piece === undefined) {
      return undefined
    }
    distance += geometry.get(piece).length
  }
  return pointAt(piece, distance)
}

let last
function frame(now) {
  const seconds = last === undefined ? 0 : Math.min((now - last) / 1000, 0.05)
  last = now
  if (state.model) {
    const placed = [...locos.values()].flatMap(loco => {
      advance(loco, seconds)
      return loco.cars.map((car, k) => [car, placeBehind(loco, k * (CAR + 2))])
    })
    for (const [car, at] of placed) {
      car.style.display = at ? '' : 'none'
      if (at) {
        car.setAttribute('transform', `translate(${at.x.toFixed(1)},${at.y.toFixed(1)}) rotate(${at.angle.toFixed(1)})`)
      }
    }
  }
  requestAnimationFrame(frame)
}

function escape(text) {
  return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function nameOf(pos) {
  return state.model.pieceAt(pos)?.name ?? `#${pos}`
}

function routeText(train) {
  const { route, next } = state.model
  const listed = route.get(train.pos) ?? []
  const edges = next.get(train.pos)
  return listed
    .map((pos, k) => {
      const to = edges?.get(pos)
      const after = listed[k + 1]
      const mark = to === undefined ? ' <i>■ end</i>' : to !== after ? ` <i>↻</i> <b>${escape(nameOf(to))}</b>` : ''
      return `${escape(nameOf(pos))}${mark}`
    })
    .join(' <i>→</i> ')
}

function ending(train) {
  const { route, next } = state.model
  const listed = route.get(train.pos) ?? []
  const lastPiece = listed[listed.length - 1]
  if (lastPiece === undefined) {
    return 'goes nowhere'
  }
  const to = next.get(train.pos)?.get(lastPiece)
  return to === undefined ? `stops at ${nameOf(lastPiece)}` : `loops back to ${nameOf(to)}`
}

function renderTrains() {
  const { trains, route, alone } = state.model
  const box = $('trains')
  box.replaceChildren()
  for (const train of trains) {
    const button = document.createElement('button')
    button.className = 'train'
    button.style.setProperty('--tc', train.tc)
    button.setAttribute('aria-pressed', String(state.selected === train.i))
    const replaced = train.replacements.map(r => `${state.model.pieces[r.f]?.name}→${state.model.pieces[r.t]?.name}`)
    button.innerHTML = `<span class="dot"></span><span class="n">${escape(train.colour)}</span><span class="c">${route.get(train.pos)?.length ?? 0} pieces · ${alone.get(train.colour)?.size ?? 0} alone</span>
      <span class="d">starts ${escape(train.starts.map(nameOf).join(', ') || '—')} · ${escape(ending(train))}${replaced.length ? ` · replaces ${escape(replaced.join(', '))}` : ''}</span>`
    button.addEventListener('click', () => {
      state.selected = state.selected === train.i ? undefined : train.i
      for (const [at, each] of [...box.children].entries()) {
        each.setAttribute('aria-pressed', String(state.selected === at))
      }
      renderSwitches()
      renderSelection()
      renderRoute()
    })
    box.appendChild(button)
  }
}

function renderRoute() {
  const { trains, riders, unused, pieces } = state.model
  const train = state.selected === undefined ? undefined : trains[state.selected]
  const shared = pieces.filter(piece => (riders.get(piece.pos)?.length ?? 0) > 1).map(piece => piece.name)
  const idle = pieces.filter(piece => unused.has(piece.pos)).map(piece => piece.name)
  $('route').innerHTML = `${
    train
      ? `<h3>Route of ${escape(train.colour)} <span>subjects(ride), walk order</span></h3><div class="seq">${routeText(train)}</div>`
      : '<p>Pick a train to see its route and throw switches for it.</p>'
  }
    <p><b>Shared track</b> (two or more trains read it): ${shared.length ? escape(shared.join(', ')) : 'none'}</p>
    <p><b>Unused track</b>: ${idle.length ? escape(idle.join(', ')) : 'none'}</p>`
  $('route').querySelector('.seq')?.style.setProperty('--tc', train.tc)
}

function short(node) {
  switch (node.op) {
    case 'nodes':
      return node.field ? `nodes(${node.kind}, ${node.field} = ${node.match.arg === 'param' ? `$${node.match.name}` : JSON.stringify(node.match.value)})` : `nodes(${node.kind})`
    case 'subjects':
      return `subjects(${node.kind})`
    case 'paths':
      return `paths(${node.walk}, ${short(node.sources)}, ${short(node.targets)})`
    case 'at':
      return `at(${short(node.input)}, ${short(node.nodes)})`
    case 'set':
      return `(${short(node.left)} ${{ union: '∪', intersect: '∩', except: '−' }[node.operation]} ${short(node.right)})`
    default:
      return 'input' in node ? `${node.op}(${short(node.input)})` : node.op
  }
}

function summary(run) {
  const value = run.value
  if (!run.ok) {
    return `failed: ${value?.kind ?? ''}`
  }
  if (Array.isArray(value)) {
    return `${value.length} subjects`
  }
  if (value.sort === 'graph') {
    const blocks = value.graphs.filter(item => 'read' in item)
    return `${blocks.length} readings, ${blocks.reduce((n, block) => n + block.edges.length, 0)} edges`
  }
  if (value.sort === 'count') {
    return `${value.counts.length} train–piece pairs`
  }
  if (value.sort === 'nodes') {
    const names = value.nodes.map(nameOf)
    return names.length ? `${names.length}: ${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}` : 'none'
  }
  return value.sort
}

function bytes(n) {
  return n < 1000 ? `${n} B` : n < 1e6 ? `${(n / 1e3).toFixed(1)} kB` : `${(n / 1e6).toFixed(1)} MB`
}

function ms(n) {
  return n === undefined ? '—' : n < 1 ? `${n.toFixed(3)}` : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function renderRuns() {
  const table = $('runs')
  const plans = new Map(state.queries.map(query => [query.name, query]))
  table.innerHTML = `<tr><th>Query</th><th>Answer</th><th class="num">Engine ms</th><th class="num">Steps</th><th class="num">Held</th><th class="num">Built</th></tr>`
  for (const run of state.answer.runs) {
    const query = plans.get(run.name)
    const row = document.createElement('tr')
    const param = run.params ? ` <span class="says">colour = ${escape(run.params.colour)}</span>` : ''
    row.innerHTML = `<td><b>${escape(run.name)}</b>${param}<br><code>${escape(short(query.node))}</code><br><span class="says">${escape(query.says)}</span>
      <details><summary>plan and answer</summary><pre>${escape(JSON.stringify(query.node, null, 1))}</pre><pre>${escape(JSON.stringify(run.value).slice(0, 4000))}</pre></details></td>
      <td>${escape(summary(run))}</td><td class="num">${ms(run.stats.ms)}</td><td class="num">${Math.round(run.stats.steps)}</td><td class="num">${bytes(run.stats.held)}</td><td class="num">${bytes(run.stats.built)}</td>`
    table.appendChild(row)
  }
}

function tile(label, value, unit, sub, hot = false) {
  return `<div class="tile${hot ? ' hot' : ''}"><div class="k">${label}</div><div class="v">${value}<small>${unit}</small></div><div class="s">${sub}</div></div>`
}

function renderReadout() {
  const { answer, roundTrip, reroute: rerouted } = state.metrics
  if (!answer) {
    return
  }
  const runs = answer.runs
  const engineMs = runs.reduce((n, run) => n + run.stats.ms, 0)
  const steps = runs.reduce((n, run) => n + run.stats.steps, 0)
  const held = runs.reduce((n, run) => Math.max(n, run.stats.held), 0)
  const built = runs.reduce((n, run) => n + run.stats.built, 0)
  const t = answer.timings
  $('readout').innerHTML = [
    tile('Engine query time', ms(answer.ok ? engineMs : undefined), 'ms', answer.ok ? `${runs.length} runs · ${Math.round(steps)} steps` : 'no run: the document is invalid', true),
    tile('Validate', ms(t.validateMs), 'ms', `parse ${ms(t.parseMs)} ms · spec rules`),
    tile('Engine rebuild', ms(answer.ok ? t.buildMs : undefined), 'ms', `compile queries ${ms(answer.ok ? t.compileMs : undefined)} ms`),
    tile('Round trip', ms(roundTrip), 'ms', `server ${ms(t.totalMs)} ms of it`),
    tile('Edit → reroute', ms(rerouted), 'ms', 'edit sent to trains re-routed', true),
    tile('Document size', bytes(answer.size.bytes), '', `${bytes(answer.size.minifiedBytes)} minified`),
    tile('Server memory (RSS)', (answer.memory.rss / 1e6).toFixed(1), 'MB', `JS heap ${(answer.memory.heapUsed / 1e6).toFixed(1)} MB`),
    tile('Engine memory per run', answer.ok ? bytes(held) : '—', '', answer.engine ? `peak held of ${bytes(answer.engine.defaultMemoryLimit)} limit · built ${bytes(built)}` : 'held · built'),
  ].join('')
}

function recordOffsets(text) {
  const blocks = new Map()
  const stack = []
  let lastString
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const top = stack[stack.length - 1]
    const inBlock = stack.length === 2 && top.list !== undefined
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') {
        j += text[j] === '\\' ? 2 : 1
      }
      if (inBlock) {
        top.list.push(i)
      }
      lastString = text.slice(i + 1, j)
      i = j
    } else if (c === ':' && stack.length === 1) {
      stack[0].key = lastString
    } else if (c === '{' || c === '[') {
      if (inBlock) {
        top.list.push(i)
      }
      const frame = {}
      if (c === '[' && stack.length === 1) {
        frame.list = []
        blocks.set(stack[0].key, frame.list)
      }
      stack.push(frame)
    } else if (c === '}' || c === ']') {
      stack.pop()
    } else if (inBlock && /[-0-9tfn]/.test(c) && /[\s,\[]/.test(text[i - 1])) {
      top.list.push(i)
    }
  }
  return blocks
}

function lineOf(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
    }
  }
  return line
}

function problemLine(text, offsets, problem) {
  if (problem.rule === 'JSON') {
    const at = /position (\d+)/.exec(problem.detail)
    return at ? lineOf(text, Number(at[1])) : undefined
  }
  if (problem.block === undefined || problem.at === undefined) {
    return undefined
  }
  const offset = offsets.get(state.blockOfName.get(problem.block) ?? problem.block)?.[problem.at]
  return offset === undefined ? undefined : lineOf(text, offset)
}

let gutterLines = 0
function renderGutter(force = false) {
  const lines = state.text.split('\n').length
  if (force || lines !== gutterLines) {
    gutterLines = lines
    const bad = state.problemLines
    $('gutter').innerHTML = Array.from({ length: lines }, (_, k) => (bad.has(k + 1) ? `<span class="bad">● ${k + 1}</span>` : String(k + 1))).join('\n')
  }
  $('gutter').scrollTop = $('doc').scrollTop
}

function renderProblems(text, problems) {
  const list = $('problems')
  list.replaceChildren()
  if (!problems.length) {
    list.innerHTML = '<li class="ok">Valid: no rule of the spec is broken.</li>'
  }
  const offsets = recordOffsets(text)
  state.problemLines = new Set()
  for (const problem of problems) {
    const item = document.createElement('li')
    const line = problemLine(text, offsets, problem)
    if (line) {
      state.problemLines.add(line)
    }
    const where = problem.block === undefined ? '' : `${problem.block}${problem.at === undefined ? '' : `[${problem.at}]`}`
    item.innerHTML = `<span class="rule">${escape(problem.rule)}</span><span class="at">${escape(where)}${line ? ` line ${line}` : ''}</span><span>${escape(problem.detail)}</span>`
    if (line) {
      item.classList.add('go')
      item.addEventListener('click', () => selectLine(line))
    }
    list.appendChild(item)
  }
  renderGutter(true)
}

function selectLine(line) {
  const area = $('doc')
  const lines = area.value.split('\n')
  const start = lines.slice(0, line - 1).reduce((n, text) => n + text.length + 1, 0)
  area.focus()
  area.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0))
  area.scrollTop = Math.max(0, (line - 6) * 18)
}

function noteText(text) {
  state.text = text
  $('docsize').textContent = `editable · ${bytes(new TextEncoder().encode(text).length)}`
  renderGutter()
}

function setEditor(text) {
  $('doc').value = text
  noteText(text)
}

function setStatus(text, kind) {
  $('status').textContent = text
  $('live').className = `live ${kind}`
}

let toastTimer
function toast(text) {
  const node = $('toast')
  node.textContent = text
  node.classList.add('on')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => node.classList.remove('on'), 2600)
}

function renderAll() {
  renderTrack()
  renderTrains()
  renderRoute()
  renderRuns()
  renderReadout()
}

function setUpChrome() {
  const root = document.documentElement
  const theme = localStorage.getItem('trains.theme') ?? 'auto'
  const skin = localStorage.getItem('trains.skin') ?? ''
  const applyTheme = value => {
    value === 'auto' ? root.removeAttribute('data-theme') : root.setAttribute('data-theme', value)
    for (const button of $('theme').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.theme === value))
    }
    localStorage.setItem('trains.theme', value)
  }
  const applySkin = value => {
    value ? root.setAttribute('data-skin', value) : root.removeAttribute('data-skin')
    $('skin').value = value
    localStorage.setItem('trains.skin', value)
  }
  applyTheme(theme)
  applySkin(skin)
  $('theme').addEventListener('click', event => event.target.dataset.theme && applyTheme(event.target.dataset.theme))
  $('skin').addEventListener('change', event => applySkin(event.target.value))
  $('add').addEventListener('click', () => edit('add'))
  $('remove').addEventListener('click', () => (state.selected === undefined ? toast('Pick a train first') : edit('remove', state.selected)))
  $('reset').addEventListener('click', () => {
    state.selected = undefined
    setEditor(state.layoutText)
    submit(state.text, performance.now())
  })
  const area = $('doc')
  area.addEventListener('input', () => {
    noteText(area.value)
    setStatus('editing', 'on')
    clearTimeout(typing)
    typing = setTimeout(() => submit(state.text, performance.now()), DEBOUNCE_MS)
  })
  area.addEventListener('scroll', () => {
    $('gutter').scrollTop = area.scrollTop
  })
}

async function start() {
  setUpChrome()
  setUpTrack()
  const response = await fetch('api/start')
  const { spec, layout, queries } = await response.json()
  const { blocks, declarations, chunks, overlays } = JSON.parse(spec)
  state.blockKeys = blocks.map(block => block.key)
  state.blockOfName = new Map(blocks.map(block => [block.kind, block.key]))
  for (const block of [declarations, chunks, overlays].filter(Boolean)) {
    state.blockOfName.set(block.name, block.key)
  }
  state.layoutText = layout
  state.queries = queries
  $('spec').textContent = spec
  setEditor(layout)
  await submit(layout, performance.now())
  requestAnimationFrame(frame)
}

start()
