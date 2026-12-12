import { HALO_RGB, LIT, LIT_RGB, PALETTE, rgb } from './palette.js'

const $ = id => document.getElementById(id)

const COLUMNS = 160
const MAX_ROWS = 300
const HOP_MS = 2200
const SHOWN = 400

const state = { start: undefined, perCell: 1, sides: {}, lit: undefined, pending: undefined, inFlight: false, hovered: false, touring: true }

function bytes(n) {
  if (n >= 1e6) return [(n / 1e6).toFixed(2), 'MB']
  if (n >= 1e3) return [(n / 1e3).toFixed(1), 'kB']
  return [String(n), 'B']
}

function text([value, unit]) {
  return `${value} ${unit}`
}

function ms(n) {
  return n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function escaped(value) {
  return value.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function status(value, kind) {
  $('status').textContent = value
  $('live').className = `live ${kind}`
}

function tile(k, v, unit, s, hot) {
  return `<div class="tile${hot ? ' hot' : ''}"><div class="k">${k}</div><div class="v">${v}${unit ? `<small>${unit}</small>` : ''}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`
}

function side(name, info) {
  const cells = Math.ceil(info.bytes / state.perCell)
  const rows = Math.ceil(cells / COLUMNS)
  const tints = new Uint8Array(cells)
  const sorted = info.regions.map((region, index) => [region, index]).sort(([a], [b]) => b[1] - b[0] - (a[1] - a[0]))
  const shade = new Uint8Array(cells)
  for (const [[start, end, tinted], index] of sorted) {
    const first = Math.floor(start / state.perCell)
    const last = Math.floor((end - 1) / state.perCell)
    for (let cell = first; cell <= last; cell++) {
      tints[cell] = tinted
      shade[cell] = index & 1
    }
  }
  const canvas = $(name)
  canvas.width = COLUMNS
  canvas.height = rows
  canvas.style.aspectRatio = `${COLUMNS} / ${Math.max(rows, 1)}`
  const colors = state.start.tints.map(tinted => PALETTE[tinted].map(rgb))
  const base = canvas.getContext('2d').createImageData(COLUMNS, rows)
  for (let cell = 0; cell < cells; cell++) {
    base.data.set([...colors[tints[cell]][shade[cell]], 255], cell * 4)
  }
  const dimmed = new ImageData(base.data.map((value, at) => (at % 4 === 3 ? value : value * 0.35)), COLUMNS, rows)
  state.sides[name] = { canvas, base, dimmed, image: new ImageData(COLUMNS, rows), cells, rows }
  canvas.onpointermove = event => {
    const rect = canvas.getBoundingClientRect()
    const column = Math.floor(((event.clientX - rect.left) / rect.width) * COLUMNS)
    const row = Math.floor(((event.clientY - rect.top) / rect.height) * rows)
    const cell = row * COLUMNS + column
    if (column >= 0 && column < COLUMNS && cell < cells) {
      state.hovered = true
      ask(`side=${name}&from=${cell * state.perCell}&to=${(cell + 1) * state.perCell}`)
    }
  }
  canvas.onpointerdown = canvas.onpointermove
  canvas.onpointerleave = () => {
    state.hovered = false
  }
}

function paint(name, regions) {
  const { canvas, base, dimmed, image, cells } = state.sides[name]
  image.data.set((regions ? dimmed : base).data)
  if (regions) {
    const lit = new Uint8Array(cells)
    for (const [start, end] of regions) {
      const last = Math.min(cells - 1, Math.floor((end - 1) / state.perCell))
      lit.fill(2, Math.floor(start / state.perCell), last + 1)
    }
    for (let cell = 0; cell < cells; cell++) {
      if (lit[cell] !== 2) continue
      const column = cell % COLUMNS
      for (const near of [cell - COLUMNS, cell + COLUMNS, column ? cell - 1 : -1, column < COLUMNS - 1 ? cell + 1 : -1, cell - 2 * COLUMNS, cell + 2 * COLUMNS]) {
        if (near >= 0 && near < cells && !lit[near]) lit[near] = 1
      }
    }
    for (let cell = 0; cell < cells; cell++) {
      if (lit[cell]) image.data.set(lit[cell] === 2 ? LIT_RGB : HALO_RGB, cell * 4)
    }
  }
  canvas.getContext('2d').putImageData(image, 0, 0)
}

function legend(id, names) {
  $(id).innerHTML = names.map(name => `<span><i style="background:${PALETTE[name][0]}"></i>${name}</span>`).join('') + `<span><i style="background:${LIT}"></i>read by the answer</span>`
}

function bars(brotli) {
  const { micro, bom } = state.start
  const most = Math.max(micro.bytes, bom.bytes)
  const row = (label, size, cls) =>
    `<span>${label}</span><span><span class="size ${cls}" style="display:block;width:${((100 * size) / most).toFixed(2)}%"></span></span><span class="num">${text(bytes(size))}</span>`
  const packed = brotli ? `${text(bytes(brotli.micro))} / ${text(bytes(brotli.bom))} brotli 11` : 'brotli 11 sizes coming'
  $('bars').innerHTML = row('micrograph', micro.bytes, '') + row('CycloneDX JSON', bom.bytes, 'cdx') + `<span></span><span class="s">${packed}</span><span></span>`
}

function readout() {
  const { micro, bom, timings, packages } = state.start
  const lit = state.lit
  const ratio = (bom.bytes / micro.bytes).toFixed(2)
  const tiles = [
    tile('micrograph', ...bytes(micro.bytes), `${packages.length} packages`),
    tile('CycloneDX JSON', ...bytes(bom.bytes), `${ratio}× the micrograph`),
  ]
  if (lit && lit.ok) {
    tiles.push(
      tile('why, engine time', ms(lit.stats.ms), 'ms', `${lit.stats.steps.toLocaleString('en')} steps`, true),
      tile('engine held', ...bytes(lit.stats.held), `built ${text(bytes(lit.stats.built))}`),
      tile('paths', lit.total, '', `${lit.paths} listed, k = ${state.start.k}`),
      tile('micrograph bytes read', ...bytes(lit.microBytes), `${lit.micro.length} runs`, true),
      tile('CycloneDX bytes read', ...bytes(lit.bomBytes), `${lit.bom.length} runs`),
      tile('server RSS', ...bytes(lit.memory.rss), `heap ${text(bytes(lit.memory.heapUsed))}`),
    )
  } else if (lit) {
    tiles.push(tile('why, refused', '—', '', `<span class="err">${escaped(lit.error)}</span>`, true))
  }
  tiles.push(tile('startup', ms(timings.buildMs + timings.engineMs), 'ms', `engine ${ms(timings.engineMs)} ms`))
  $('readout').innerHTML = tiles.join('')
}

function shown(lit) {
  state.lit = lit
  paint('micro', lit.ok ? lit.micro : undefined)
  paint('bom', lit.ok ? lit.bom : undefined)
  readout()
  $('microLit').textContent = lit.ok ? `${text(bytes(lit.microBytes))} lit` : ''
  $('bomLit').textContent = lit.ok ? `${text(bytes(lit.bomBytes))} lit` : ''
  $('whyOf').textContent = lit.id
  $('chain').innerHTML = lit.ok
    ? `<li>${escaped(state.start.name)}</li>${lit.along.map(id => `<li title="${escaped(id)}">${escaped(id)}</li>`).join('')}`
    : `<li class="err">${escaped(lit.error)}</li>`
  for (const item of $('packages').children) {
    item.classList.toggle('on', Number(item.dataset.at) === lit.package)
  }
}

async function got(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error((await response.text()) || `${url}: ${response.status} ${response.statusText}`)
  return response.json()
}

async function ask(query) {
  state.pending = query
  if (state.inFlight) return
  state.inFlight = true
  while (state.pending !== undefined) {
    const next = state.pending
    state.pending = undefined
    try {
      const lit = await got(`api/why?${next}`)
      if (lit) shown(lit)
      status('live', 'on')
    } catch (error) {
      status(error.message, 'bad')
    }
  }
  state.inFlight = false
}

function list() {
  const filter = $('filter').value.trim().toLowerCase()
  const items = state.start.packages
    .map((id, at) => [id, at])
    .filter(([id]) => !filter || id.toLowerCase().includes(filter))
  $('count').textContent = `${items.length > SHOWN ? `${SHOWN} shown of ` : ''}${items.length} of ${state.start.packages.length}`
  $('packages').innerHTML = items
    .slice(0, SHOWN)
    .map(([id, at]) => `<li data-at="${at}" title="${escaped(id)}">${escaped(id)}</li>`)
    .join('')
}

function hop() {
  const count = state.start.packages.length
  if (count && state.touring && !state.hovered && !document.hidden) ask(`package=${Math.floor(Math.random() * count)}`)
}

function tour() {
  $('tour').onclick = event => {
    state.touring = !state.touring
    event.currentTarget.setAttribute('aria-pressed', String(state.touring))
  }
}

function theme() {
  for (const button of $('theme').querySelectorAll('button')) {
    button.onclick = () => {
      const chosen = button.dataset.theme
      if (chosen === 'auto') delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = chosen
      for (const other of $('theme').querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button))
    }
  }
}

async function main() {
  theme()
  tour()
  state.start = await got('api/start')
  const { micro, bom, tints, name, query } = state.start
  state.perCell = Math.max(1, Math.ceil(Math.max(micro.bytes, bom.bytes) / (COLUMNS * MAX_ROWS)))
  $('perCell').textContent = String(state.perCell)
  $('name').textContent = name
  side('micro', micro)
  side('bom', bom)
  paint('micro')
  paint('bom')
  const used = which => [...new Set([tints[0], ...state.start[which].regions.map(([, , tinted]) => tints[tinted])])]
  legend('microLegend', used('micro'))
  legend('bomLegend', used('bom'))
  $('query').textContent = JSON.stringify(query, null, 2)
  bars()
  readout()
  list()
  $('filter').oninput = list
  $('packages').onpointerover = event => {
    const item = event.target.closest('li')
    if (item) {
      state.hovered = true
      ask(`package=${item.dataset.at}`)
    }
  }
  $('packages').onpointerleave = () => {
    state.hovered = false
  }
  status('live', 'on')
  hop()
  setInterval(hop, HOP_MS)
  bars(await got('api/brotli'))
}

main().catch(error => status(error.message, 'bad'))
