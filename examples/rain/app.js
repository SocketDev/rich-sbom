import { riverOf, riverRgb, terrainPixels } from './land.js'

const $ = id => document.getElementById(id)
const CALM = matchMedia('(prefers-reduced-motion: reduce)')
const REVEAL_MS = 900
const FADE_MS = 600
const LAKE_MS = 1200
const RUNNERS = 900
const NO_STEP = -2

const state = {
  meta: undefined,
  heights: undefined,
  base: undefined,
  river: undefined,
  riverPixels: undefined,
  lit: [],
  clouds: undefined,
  cloudPixels: undefined,
  over: undefined,
  overPixels: undefined,
  hovered: [],
  water: undefined,
  waterPixels: undefined,
  target: undefined,
  from: undefined,
  startAt: undefined,
  most: 1,
  animUntil: 0,
  settled: -1,
  rained: undefined,
  rainedList: [],
  next: new Int32Array(0),
  flow: undefined,
  streams: undefined,
  rebuild: undefined,
  version: 0,
  pending: new Set(),
  stroke: undefined,
  hover: undefined,
  hoverCell: -1,
  hoverVersion: 0,
  wanted: -1,
  hoverBusy: false,
  pointer: -1,
  shape: undefined,
  tool: 'rain',
  brush: 6,
  blocked: undefined,
  lakeAt: undefined,
  lakeCells: [],
  waterUntil: 0,
  edit: undefined,
  raining: !CALM.matches,
  drops: [],
  runners: [],
  splashes: [],
  view: { width: 0, height: 0 },
}

const canvas = $('land')
const ctx = canvas.getContext('2d')

function bytes(n) {
  if (n >= 1e9) return [(n / 1e9).toFixed(2), 'GB']
  if (n >= 1e6) return [(n / 1e6).toFixed(n >= 1e8 ? 0 : 1), 'MB']
  if (n >= 1e3) return [(n / 1e3).toFixed(1), 'kB']
  return [String(n), 'B']
}

function ms(n) {
  return n < 1 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : Math.round(n).toLocaleString('en')
}

function count(n) {
  return n.toLocaleString('en')
}

function steps(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n)
}

function escaped(text) {
  return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function status(text, kind = 'on') {
  $('status').textContent = text
  $('live').className = `live ${kind}`
}

function grid(width, height) {
  const made = document.createElement('canvas')
  made.width = width
  made.height = height
  return made
}

async function fetched(url, options) {
  const response = await fetch(url, options)
  if (!response.ok) throw new Error(await response.text())
  return response
}

async function get(url) {
  return (await fetched(url)).json()
}

async function post(url, value) {
  const options = { method: 'POST', ...(value === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }) }
  return (await fetched(url, options)).json()
}

async function load() {
  const meta = await get('api/start')
  state.meta = meta
  const select = $('size')
  select.innerHTML = meta.sizes.map(size => `<option value="${size.name}">${size.name} · ${size.width}×${size.height}</option>`).join('')
  select.value = meta.size
  noteSize()
  $('queries').textContent = Object.entries(meta.queries)
    .map(([name, node]) => `${name}: ${JSON.stringify(node)}`)
    .join('\n\n')
  await terrainLoaded()
}

async function terrainLoaded() {
  const { width, height } = state.meta
  state.heights = new Float32Array(await (await fetched('api/heights')).arrayBuffer())
  state.base = grid(width, height)
  state.base.getContext('2d').putImageData(new ImageData(terrainPixels(width, height, state.heights), width, height), 0, 0)
  state.river = grid(width, height)
  state.riverPixels = new ImageData(width, height)
  state.lit = []
  state.clouds = grid(width, height)
  state.cloudPixels = new ImageData(width, height)
  state.over = grid(width, height)
  state.overPixels = new ImageData(width, height)
  state.hovered = []
  state.water = grid(width, height)
  state.waterPixels = new ImageData(width, height)
  state.next = new Int32Array(0)
  state.target = new Float32Array(width * height)
  state.from = new Float32Array(width * height)
  state.startAt = new Float64Array(width * height)
  state.rained = new Uint8Array(width * height)
  state.blocked = new Uint8Array(width * height)
  state.lakeAt = new Float64Array(width * height).fill(Infinity)
  state.lakeCells = []
  state.pending.clear()
  state.stroke = undefined
  state.hover = undefined
  state.hoverCell = -1
  state.edit = undefined
  state.rebuild = undefined
  state.runners = []
  resize()
  await skyLoaded()
}

async function skyLoaded() {
  const wet = await get('api/rain')
  state.rained.fill(0)
  state.rainedList = wet.value ?? []
  for (const cell of state.rainedList) state.rained[cell] = 1
  paintClouds()
  drawWater(performance.now())
  await answers()
}

function shownLevel(cell, now) {
  const p = Math.min(1, Math.max(0, (now - state.startAt[cell]) / FADE_MS))
  return state.from[cell] + (state.target[cell] - state.from[cell]) * p
}

async function answers() {
  status('the engine is counting where the rain goes')
  try {
    await Promise.all([counts(), routes()])
    const refused = state.flow?.ok === false
    status(refused ? `refused · ${state.flow.error.kind}` : 'ready', refused ? 'bad' : 'on')
  } catch (error) {
    status(error.message, 'bad')
  }
  render()
}

async function counts() {
  const now = performance.now()
  for (let cell = 0; cell < state.target.length; cell++) {
    state.from[cell] = shownLevel(cell, now)
    state.target[cell] = 0
  }
  state.startAt.fill(now)
  const land = state.meta.land
  const response = await fetched('api/flow')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  let seen = 0
  let end
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    pending += value
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (!line) continue
      const part = JSON.parse(line)
      if (part.end) {
        end = part.end
        continue
      }
      const at = performance.now()
      part.cells.forEach((cell, k) => {
        state.target[cell] = Math.log1p(part.counts[k])
        state.startAt[cell] = at + (REVEAL_MS * (seen + k)) / land
      })
      seen += part.cells.length
    }
  }
  state.lit = []
  for (let cell = 0; cell < state.target.length; cell++) {
    if (state.target[cell] !== 0 || state.from[cell] !== 0) state.lit.push(cell)
  }
  state.riverPixels.data.fill(0)
  state.most = Math.max(1, Math.log1p(end?.most ?? 1))
  state.animUntil = performance.now() + REVEAL_MS + FADE_MS
  state.flow = end
}

async function routes() {
  const answered = await get('api/streams')
  const next = new Int32Array(state.target.length).fill(NO_STEP)
  const listed = answered.value ?? []
  for (let at = 0; at < listed.length; at += 2) next[listed[at]] = listed[at + 1]
  state.next = next
  state.streams = { ran: answered.ran, steps: listed.length / 2 }
}

function paintRivers(now) {
  if (now >= state.animUntil && state.settled === state.animUntil) return
  const pixels = state.riverPixels.data
  for (const cell of state.lit) {
    const s = riverOf(shownLevel(cell, now) / state.most)
    put(pixels, cell, s <= 0.004 ? [0, 0, 0, 0] : [...riverRgb(s), Math.min(255, 300 * s)])
  }
  if (now >= state.animUntil) state.settled = state.animUntil
  state.river.getContext('2d').putImageData(state.riverPixels, 0, 0)
}

function put(pixels, cell, rgba) {
  pixels.set(rgba, cell * 4)
}

const CLOUD = [62, 74, 96, 105]
const WALL = [92, 70, 52, 255]

function paintClouds() {
  const pixels = state.cloudPixels.data
  pixels.fill(0)
  for (const cell of state.rainedList) put(pixels, cell, CLOUD)
  for (const cell of state.pending) put(pixels, cell, CLOUD)
  for (const cell of state.stroke ?? []) put(pixels, cell, CLOUD)
  state.clouds.getContext('2d').putImageData(state.cloudPixels, 0, 0)
}

function addClouds(cells, [x0, y0, x1, y1]) {
  for (const cell of cells) put(state.cloudPixels.data, cell, CLOUD)
  state.clouds.getContext('2d').putImageData(state.cloudPixels, 0, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1)
}

function paintWalls(cells) {
  for (const cell of cells) put(state.waterPixels.data, cell, WALL)
}

function drawWater(now) {
  const pixels = state.waterPixels.data
  for (const cell of state.lakeCells) {
    if (state.blocked[cell]) continue
    put(pixels, cell, [52, 120, 196, 215 * Math.min(1, Math.max(0, (now - state.lakeAt[cell]) / 400))])
  }
  state.water.getContext('2d').putImageData(state.waterPixels, 0, 0)
}

function paintHover() {
  const pixels = state.overPixels.data
  for (const cell of state.hovered) put(pixels, cell, [0, 0, 0, 0])
  state.hovered = []
  const mark = (cells, rgba) => {
    for (const cell of cells) {
      put(pixels, cell, rgba)
      state.hovered.push(cell)
    }
  }
  const hover = state.hover
  if (hover) {
    mark(hover.catchment.value ?? [], [242, 193, 78, 110])
    mark(hover.route.value ?? [], [255, 255, 255, 235])
    mark([hover.cell], [255, 90, 170, 255])
  }
  state.over.getContext('2d').putImageData(state.overPixels, 0, 0)
}

function resize() {
  if (!state.meta) return
  const box = canvas.parentElement.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  const width = box.width
  const height = (width * state.meta.height) / state.meta.width
  canvas.style.height = `${height}px`
  canvas.width = Math.round(width * ratio)
  canvas.height = Math.round(height * ratio)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  state.view = { width, height }
}

function xyOf(cell) {
  const x = cell % state.meta.width
  return [x, (cell - x) / state.meta.width]
}

function screenOf(cell) {
  const { width, height } = state.meta
  const [x, y] = xyOf(cell)
  return [((x + 0.5) / width) * state.view.width, ((y + 0.5) / height) * state.view.height]
}

function drawRain(now, dt) {
  const list = state.rainedList
  const want = list.length ? Math.min(220, 30 + list.length / 40) : 0
  while (state.drops.length < want) {
    state.drops.push({ cell: list[Math.floor(Math.random() * list.length)], fall: 40 + Math.random() * 50, left: Math.random() })
  }
  if (state.drops.length > want) state.drops.length = Math.floor(want)
  ctx.strokeStyle = 'rgba(205,225,255,.4)'
  ctx.lineWidth = 1
  ctx.beginPath()
  for (const d of state.drops) {
    d.left -= dt * 1.8
    const [x, y] = screenOf(d.cell)
    if (d.left <= 0) {
      if (state.splashes.length < 300) state.splashes.push({ x, y, at: now })
      if (state.runners.length < RUNNERS && state.next[d.cell] >= -1) state.runners.push({ cell: d.cell, t: 0 })
      Object.assign(d, { cell: list[Math.floor(Math.random() * list.length)], fall: 40 + Math.random() * 50, left: 1 })
      continue
    }
    const top = y - d.fall * d.left
    ctx.moveTo(x + 3 * d.left, top)
    ctx.lineTo(x + 3 * d.left + 1.2, top - 7)
  }
  ctx.stroke()
  state.splashes = state.splashes.filter(s => now - s.at < 360)
  for (const s of state.splashes) {
    const t = (now - s.at) / 360
    ctx.strokeStyle = `rgba(215,235,255,${0.45 * (1 - t)})`
    ctx.beginPath()
    ctx.ellipse(s.x, s.y, 1 + 4 * t, 0.5 + 1.6 * t, 0, 0, 2 * Math.PI)
    ctx.stroke()
  }
  const perCell = state.view.width / state.meta.width
  const speed = Math.max(4, 140 / perCell)
  ctx.fillStyle = 'rgba(232,248,255,.9)'
  const kept = []
  for (const r of state.runners) {
    r.t += dt * speed
    while (r.t >= 1 && r.cell >= 0) {
      r.t -= 1
      r.cell = state.next[r.cell] ?? -1
    }
    if (r.cell < 0) continue
    const [x, y] = screenOf(r.cell)
    const to = state.next[r.cell]
    const [nx, ny] = to >= 0 ? screenOf(to) : [x, y]
    ctx.fillRect(x + (nx - x) * r.t - 1, y + (ny - y) * r.t - 1, 2, 2)
    kept.push(r)
  }
  state.runners = kept
}

function cellAt(event) {
  const rect = canvas.getBoundingClientRect()
  const { width, height } = state.meta
  const x = Math.floor(((event.clientX - rect.left) / rect.width) * width)
  const y = Math.floor(((event.clientY - rect.top) / rect.height) * height)
  if (x < 0 || y < 0 || x >= width || y >= height) return -1
  return y * width + x
}

function isLand(cell) {
  return cell >= 0 && state.heights[cell] >= 0
}

function heightAt(x, y) {
  const { width, height } = state.meta
  return state.heights[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]
}

function disc(cx, cy, r, add) {
  const { width, height } = state.meta
  for (let y = Math.floor(cy - r); y <= cy + r; y++) {
    for (let x = Math.floor(cx - r); x <= cx + r; x++) {
      if (x >= 0 && y >= 0 && x < width && y < height && Math.hypot(x - cx, y - cy) <= r && isLand(y * width + x)) add(y * width + x)
    }
  }
}

function brushRadius() {
  return Math.max(1, (state.brush / 100) * state.meta.width)
}

// A dam is two cells thick, so no diagonal step slips through it.
function shapeAt(tool, cell) {
  const { width } = state.meta
  const cells = new Set()
  const [cx, cy] = xyOf(cell)
  if (tool === 'slide') {
    disc(cx, cy, Math.min(34, Math.max(2.5, width / 70)), at => cells.add(at))
    return [...cells]
  }
  let gx = heightAt(cx + 1, cy) - heightAt(cx - 1, cy)
  let gy = heightAt(cx, cy + 1) - heightAt(cx, cy - 1)
  const norm = Math.hypot(gx, gy) || 1
  gx /= norm
  gy /= norm
  const half = Math.max(3, width / 55)
  for (let t = -half; t <= half; t += 0.25) {
    const px = Math.round(cx - gy * t)
    const py = Math.round(cy + gx * t)
    disc(px, py, 0.8, at => cells.add(at))
  }
  return [...cells]
}

function hoverIsCurrent() {
  return state.wanted === state.hoverCell && state.hoverVersion === state.version
}

async function askHover() {
  if (state.hoverBusy || hoverIsCurrent()) return
  const cell = state.wanted
  const version = state.version
  state.hoverBusy = true
  try {
    if (!isLand(cell)) {
      state.hover = undefined
    } else {
      const asked = performance.now()
      state.hover = { ...(await get(`api/hover?cell=${cell}`)), roundTrip: performance.now() - asked }
    }
    state.hoverCell = cell
    paintHover()
    renderCell()
  } catch (error) {
    status(error.message, 'bad')
    state.wanted = state.hoverCell
  } finally {
    state.hoverVersion = version
    state.hoverBusy = false
    askHover()
  }
}

let edits = Promise.resolve()

// Edits run in order, each on the document the last one left.
function edit(change) {
  edits = edits.then(async () => {
    try {
      await change()
      state.version++
    } catch (error) {
      status(error.message, 'bad')
    }
    askHover()
  })
  return edits
}

// Strokes drawn while an edit runs join the next rain edit.
function sendRain() {
  return edit(async () => {
    const cells = [...state.pending].filter(cell => !state.rained[cell])
    state.pending.clear()
    if (!cells.length) return paintClouds()
    status('rebuilding the document with the new rain')
    let rebuilt
    try {
      rebuilt = await post('api/rain', { cells })
    } catch (error) {
      for (const cell of cells) state.pending.add(cell)
      throw error
    }
    for (const cell of cells) {
      state.rained[cell] = 1
      state.rainedList.push(cell)
    }
    state.rebuild = { rebuildMs: rebuilt.rebuildMs, what: `${count(cells.length)} cells of rain` }
    state.meta = { ...state.meta, ...rebuilt.terrain }
    paintClouds()
    await answers()
  })
}

async function sky(kind) {
  await edit(async () => {
    status('rebuilding the document with a new sky')
    const rebuilt = await post(`api/sky?sky=${kind}`)
    state.rebuild = { rebuildMs: rebuilt.rebuildMs, what: { storm: 'the storm', everywhere: 'rain everywhere', clear: 'a clear sky' }[kind] }
    state.meta = { ...state.meta, ...rebuilt.terrain }
    state.runners = []
    await skyLoaded()
  })
}

async function block(cell) {
  if (!isLand(cell)) return
  const tool = state.tool
  const cells = shapeAt(tool, cell)
  if (!cells.length) return
  const heights = state.heights
  await edit(async () => {
    if (state.heights !== heights) return
    status('asking the engine what loses its outlet')
    const done = await post('api/dam', { cells })
    const now = performance.now()
    const [cx, cy] = xyOf(cell)
    const away = at => {
      const [x, y] = xyOf(at)
      return Math.hypot(x - cx, y - cy)
    }
    for (const at of cells) state.blocked[at] = 1
    paintWalls(cells)
    const lake = done.lake.value ?? []
    const far = lake.reduce((most, at) => Math.max(most, away(at)), 1)
    for (const at of lake) {
      if (state.lakeAt[at] !== Infinity) continue
      state.lakeAt[at] = now + (LAKE_MS * away(at)) / far
      state.lakeCells.push(at)
    }
    state.waterUntil = now + LAKE_MS + 400
    state.edit = { ...done, tool, cells: cells.length }
    state.rebuild = { rebuildMs: done.rebuildMs, what: tool === 'slide' ? 'a landslide' : 'a dam' }
    state.meta = { ...state.meta, ...done.terrain }
    renderEdit()
    await answers()
  })
}

async function clearDams() {
  await edit(async () => {
    const cleared = await post('api/clear')
    state.blocked.fill(0)
    state.lakeAt.fill(Infinity)
    state.lakeCells = []
    state.waterPixels.data.fill(0)
    drawWater(performance.now())
    state.edit = undefined
    state.rebuild = { rebuildMs: cleared.rebuildMs, what: 'clearing the dams' }
    state.meta = { ...state.meta, ...cleared.terrain }
    renderEdit()
    await answers()
  })
}

async function loadSize() {
  const size = $('size').value
  $('load').disabled = true
  await edit(async () => {
    status(`building the ${size} terrain`)
    state.meta = { ...state.meta, ...(await post(`api/size?size=${size}`)) }
    await terrainLoaded()
  })
  $('load').disabled = false
}

function noteSize() {
  const picked = state.meta.sizes.find(size => size.name === $('size').value)
  $('sizeNote').textContent = `${count(picked.width * picked.height)} grid cells. Every stroke rebuilds the whole document, so larger terrains take longer per stroke and more server memory.`
}

let last = performance.now()

function frame(now) {
  requestAnimationFrame(frame)
  const dt = Math.min(0.05, (now - last) / 1000)
  last = now
  if (!state.base) return
  const { width, height } = state.view
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(state.base, 0, 0, width, height)
  paintRivers(now)
  ctx.drawImage(state.river, 0, 0, width, height)
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.globalAlpha = 0.6
  ctx.filter = `blur(${Math.max(1.5, width / state.meta.width)}px)`
  ctx.drawImage(state.river, 0, 0, width, height)
  ctx.restore()
  if (now < state.waterUntil) drawWater(now)
  ctx.drawImage(state.water, 0, 0, width, height)
  ctx.save()
  ctx.filter = `blur(${Math.max(3, (3 * width) / state.meta.width)}px)`
  ctx.drawImage(state.clouds, 0, 0, width, height)
  ctx.restore()
  ctx.drawImage(state.over, 0, 0, width, height)
  if (state.raining) drawRain(now, dt)
  if (state.pointer >= 0) drawCursor()
}

function drawCursor() {
  const { width } = state.view
  const sx = width / state.meta.width
  if (state.tool === 'rain') {
    const [x, y] = screenOf(state.pointer)
    ctx.strokeStyle = 'rgba(200,220,255,.7)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.arc(x, y, brushRadius() * sx, 0, 2 * Math.PI)
    ctx.stroke()
  } else if (state.tool !== 'look' && isLand(state.pointer)) {
    ctx.fillStyle = 'rgba(255,170,90,.55)'
    const key = `${state.tool} ${state.pointer} ${state.heights.length}`
    if (state.shape?.key !== key) state.shape = { key, cells: shapeAt(state.tool, state.pointer) }
    for (const cell of state.shape.cells) {
      const [x, y] = screenOf(cell)
      ctx.fillRect(x - sx / 2, y - sx / 2, Math.max(1, sx), Math.max(1, sx))
    }
  }
}

function tile(k, [v, unit], s, bad = false) {
  return `<div class="tile${bad ? ' bad' : ''}"><div class="k">${k}</div><div class="v">${v}<small>${unit}</small></div><div class="s">${s}</div></div>`
}

function runLine(ran) {
  if (!ran) return ''
  const { stats, error } = ran
  const said = `${ms(stats.ms)} ms · ${steps(stats.steps)} steps · held ${bytes(stats.held).join(' ')} · built ${bytes(stats.built).join(' ')}`
  return error ? `<div class="err">refused · ${escaped(error.kind)}: ${escaped(error.message)}</div><div class="run">${said}</div>` : `<div class="run">${said}</div>`
}

function render() {
  const { meta, flow, streams, rebuild } = state
  if (!meta) return
  const t = meta.timings
  const tiles = [
    tile('Terrain', [count(meta.land), 'land cells'], `${meta.width}×${meta.height} grid · seed ${meta.seed} · document ${bytes(meta.bytes).join(' ')}`),
    tile(
      rebuild ? 'Rebuild for the last edit' : 'Document build',
      [ms(rebuild ? rebuild.rebuildMs : t.documentMs + t.validateMs + t.buildMs), 'ms'],
      `${rebuild ? `${escaped(rebuild.what)}: ` : ''}write ${ms(t.documentMs)} · validate ${ms(t.validateMs)} · engine ${ms(t.buildMs)}`,
    ),
  ]
  if (flow) {
    const st = flow.stats
    tiles.push(
      tile('Rivers, engine time', [ms(st.ms), 'ms'], `count over ${count(flow.items)} cells · ${steps(st.steps)} steps · held ${bytes(st.held).join(' ')} · built ${bytes(st.built).join(' ')}`, !flow.ok),
      tile('Wet cells reaching the sea', [flow.ok ? count(flow.sea) : '—', `of ${count(state.rainedList.length)}`], flow.ok ? `the largest river carries ${count(flow.most)}` : 'refused', !flow.ok),
    )
  }
  if (streams) {
    tiles.push(tile('Streams, engine time', [ms(streams.ran.stats.ms), 'ms'], `${count(streams.steps)} downhill steps · ${steps(streams.ran.stats.steps)} engine steps`, streams.ran.error !== undefined))
  }
  if (state.hover) {
    const runs = ['catchment', 'route', 'arriving'].map(name => state.hover[name].ran.stats.ms)
    tiles.push(tile('Hover, engine time', [ms(runs.reduce((a, b) => a + b, 0)), 'ms'], `3 queries · round trip ${ms(state.hover.roundTrip)} ms`))
  }
  if (state.edit) {
    tiles.push(tile('Last dam', [count(state.edit.lake.value?.length ?? 0), 'cells cut off'], `dropped ${ms(state.edit.lake.ran.stats.ms)} ms`, state.edit.lake.ran.error !== undefined))
  }
  tiles.push(tile('Server RSS', bytes(flow?.memory?.rss ?? meta.memory.rss), `heap ${bytes(flow?.memory?.heapUsed ?? meta.memory.heapUsed).join(' ')}`))
  $('readout').innerHTML = tiles.join('')
}

function cellsIn(answer) {
  return answer.value === undefined ? 'refused' : `${count(answer.value.length)} cells`
}

function fact(name, value, ran) {
  return `<dt>${name}</dt><dd>${value}</dd>${runLine(ran)}`
}

function renderCell() {
  const hover = state.hover
  if (!hover) {
    $('where').textContent = state.hoverCell < 0 || isLand(state.hoverCell) ? 'hover the map' : 'the sea'
    $('facts').innerHTML = ''
    render()
    return
  }
  const [x, y] = xyOf(hover.cell)
  $('where').textContent = `x ${x}, y ${y}`
  $('facts').innerHTML = [
    fact('Wet cells whose rain reaches here', hover.arriving.value === undefined ? 'refused' : count(hover.arriving.value), hover.arriving.ran),
    fact('<span class="swatch" style="background:#f2c14e"></span>Catchment, with this cell', cellsIn(hover.catchment), hover.catchment.ran),
    fact('<span class="swatch" style="background:#fff"></span>Route to the sea', cellsIn(hover.route), hover.route.ran),
  ].join('')
  render()
}

function renderEdit() {
  const edit = state.edit
  if (!edit) {
    $('edited').textContent = 'none'
    $('edit').innerHTML = ''
    return
  }
  $('edited').textContent = edit.tool === 'slide' ? 'landslide' : 'dam'
  $('edit').innerHTML = [
    `<dt>Cells blocked</dt><dd>${count(edit.cells)}</dd>`,
    fact('Lose their only way to the sea', cellsIn(edit.lake), edit.lake.ran),
    `<dt>Rebuild</dt><dd>${ms(edit.rebuildMs)} ms</dd>`,
    fact('No way to the sea, after', cellsIn(edit.landlocked), edit.landlocked.ran),
  ].join('')
}

function setupControls() {
  $('tools').addEventListener('click', event => {
    const picked = event.target.closest('button')?.dataset.tool
    if (!picked) return
    state.tool = picked
    for (const button of $('tools').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.tool === picked))
  })
  $('brush').addEventListener('input', event => {
    state.brush = Number(event.target.value)
    $('brushOut').textContent = event.target.value
  })
  $('storm').addEventListener('click', () => sky('storm'))
  $('everywhere').addEventListener('click', () => sky('everywhere'))
  $('clearSky').addEventListener('click', () => sky('clear'))
  $('clear').addEventListener('click', clearDams)
  const drops = () => {
    $('rain').setAttribute('aria-pressed', String(state.raining))
    $('rain').textContent = state.raining ? 'Drops on' : 'Drops off'
  }
  drops()
  $('rain').addEventListener('click', () => {
    state.raining = !state.raining
    drops()
  })
  $('size').addEventListener('change', noteSize)
  $('load').addEventListener('click', loadSize)
  const paint = cell => {
    const [cx, cy] = xyOf(cell)
    const r = brushRadius()
    const added = []
    disc(cx, cy, r, at => {
      if (!state.rained[at] && !state.stroke.has(at)) {
        state.stroke.add(at)
        added.push(at)
      }
    })
    const { width, height } = state.meta
    const box = [Math.max(0, Math.floor(cx - r)), Math.max(0, Math.floor(cy - r)), Math.min(width - 1, Math.ceil(cx + r)), Math.min(height - 1, Math.ceil(cy + r))]
    addClouds(added, box)
  }
  canvas.addEventListener('pointerdown', event => {
    if (!state.heights || state.tool !== 'rain') return
    canvas.setPointerCapture(event.pointerId)
    state.stroke = new Set()
    const cell = cellAt(event)
    if (cell >= 0) paint(cell)
  })
  canvas.addEventListener('pointermove', event => {
    if (!state.heights) return
    const cell = cellAt(event)
    state.pointer = cell
    if (state.stroke && cell >= 0) paint(cell)
    else if (state.tool === 'look') {
      state.wanted = cell
      askHover()
    }
  })
  const finish = () => {
    if (!state.stroke) return
    for (const cell of state.stroke) state.pending.add(cell)
    state.stroke = undefined
    sendRain()
  }
  canvas.addEventListener('pointerup', finish)
  canvas.addEventListener('pointercancel', finish)
  canvas.addEventListener('pointerleave', () => (state.pointer = -1))
  canvas.addEventListener('click', event => {
    if (!state.heights) return
    const cell = cellAt(event)
    if (state.tool === 'look') {
      state.wanted = cell
      askHover()
    } else if (state.tool === 'dam' || state.tool === 'slide') {
      block(cell)
    }
  })
  new ResizeObserver(resize).observe(canvas.parentElement)
}

setupControls()
requestAnimationFrame(frame)
edit(load)
