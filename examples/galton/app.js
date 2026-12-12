import { bendable, drawBars, drawBends, drawPegs, geometry, shares } from './board.js'

const $ = id => document.getElementById(id)
const canvas = $('board')
const ctx = canvas.getContext('2d')
const probe = document.body.appendChild(Object.assign(document.createElement('i'), { hidden: true }))
// Canvas cannot parse light-dark(); the computed colour is resolved.
function css(name) {
  probe.style.color = `var(${name})`
  return getComputedStyle(probe).color
}

const state = { rows: 60, bent: [], counts: [], heights: [], paths: [], pathsNote: '', bin: undefined, asked: 0, width: 0, height: 0 }

function ms(n) {
  return n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function bytes(n) {
  return n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MiB` : `${(n / 2 ** 10).toFixed(1)} KiB`
}

function digits(text) {
  return text.length > 15 ? `${text[0]}.${text.slice(1, 4)}e${text.length - 1}` : BigInt(text).toLocaleString('en')
}

function card(k, v, s) {
  const node = document.createElement('div')
  node.className = 'card'
  for (const [cls, text] of [['k', k], ['v', v], ['s', s]]) {
    const part = document.createElement('div')
    part.className = cls
    part.textContent = text
    node.append(part)
  }
  return node
}

function status(text, bad = false) {
  $('status').textContent = text
  $('status').className = bad ? 'status bad' : 'status'
}

function query() {
  const bent = state.bent.map(([row, at, bend]) => `${row}.${at}${bend < 0 ? 'L' : 'R'}`).join(',')
  return `rows=${state.rows}&bent=${bent}`
}

async function ask(path) {
  const response = await fetch(`api/${path}`)
  if (!response.ok) throw new Error(await response.text())
  return response.json()
}

async function recount() {
  const asked = ++state.asked
  status('counting')
  try {
    const answer = await ask(`count?${query()}`)
    if (asked !== state.asked) return
    if (answer.error) {
      status(`refused: ${answer.error}`, true)
      state.counts = []
    } else {
      state.counts = answer.counts
      status(`${state.bent.length} bent`)
    }
    state.heights = shares(state.counts)
    state.paths = []
    state.pathsNote = ''
    const total = state.counts.reduce((a, b) => a + BigInt(b), 0n).toString()
    $('readout').replaceChildren(
      card('Paths, exact', state.counts.length ? digits(total) : '—', `2^${state.rows}, however the pegs bend`),
      card('Count, engine', `${ms(answer.stats.ms)} ms`, `${answer.stats.steps.toLocaleString('en')} steps`),
      card('Engine held', bytes(answer.stats.held), `built ${bytes(answer.stats.built)}`),
      card('Document', bytes(answer.bytes), `${((state.rows + 1) * (state.rows + 2)) / 2} cells`),
      card('Validate, build', `${ms(answer.validateMs)} ms`, `build ${ms(answer.buildMs)} ms`),
      card('Server memory', bytes(answer.rss), 'RSS'),
    )
    if (state.bin !== undefined) {
      showBin(state.bin)
      showPaths(state.bin)
    }
    draw()
  } catch (error) {
    if (asked === state.asked) status(error.message, true)
  }
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const dpr = devicePixelRatio || 1
  state.width = rect.width
  state.height = rect.height
  canvas.width = Math.round(rect.width * dpr)
  canvas.height = Math.round(rect.height * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  draw()
}

function draw() {
  const geo = geometry(state.rows, state.width, state.height, 16)
  ctx.clearRect(0, 0, state.width, state.height)
  drawPegs(ctx, geo, css('--peg'))
  drawBars(ctx, geo, state.heights, css('--accent'))
  ctx.strokeStyle = css('--focus')
  ctx.lineWidth = 2
  for (const path of state.paths) {
    ctx.beginPath()
    path.forEach(([row, at], k) => (k ? ctx.lineTo : ctx.moveTo).call(ctx, ...geo.peg(row, at)))
    ctx.stroke()
  }
  drawBends(ctx, geo, state.bent, css('--bend'))
}

function nearest(event) {
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const geo = geometry(state.rows, state.width, state.height, 16)
  const row = Math.round((y - geo.peg(0, 0)[1]) / geo.dy)
  if (row >= state.rows) {
    const bin = Math.round((x - geo.peg(state.rows, 0)[0]) / geo.dx)
    return bin >= 0 && bin <= state.rows ? { bin } : {}
  }
  const at = Math.round((x - geo.peg(row, 0)[0]) / geo.dx)
  return row >= 0 && at >= 0 && at <= row ? { row, at } : {}
}

function showBin(bin) {
  const count = state.counts[bin]
  if (count === undefined) return
  const percent = (Number(count) / 2 ** state.rows) * 100
  const share = percent === 0 || percent >= 0.01 ? percent.toFixed(4) : percent.toExponential(2)
  $('bin').replaceChildren(`bin ${bin}: `, Object.assign(document.createElement('b'), { textContent: BigInt(count).toLocaleString('en') }), ` paths, ${share}% of all`)
  if (bin === state.bin && state.pathsNote) $('bin').append(Object.assign(document.createElement('div'), { textContent: state.pathsNote }))
}

async function showPaths(bin) {
  const asked = state.asked
  try {
    const answer = await ask(`paths?${query()}&bin=${bin}`)
    if (asked !== state.asked || bin !== state.bin) return
    if (answer.error) return status(`refused: ${answer.error}`, true)
    state.paths = answer.paths
    state.pathsNote = `its first ${answer.paths.length} paths drawn, in ${ms(answer.stats.ms)} ms`
    showBin(bin)
    draw()
  } catch (error) {
    if (asked === state.asked && bin === state.bin) status(error.message, true)
  }
}

function cycled(row, at) {
  const own = state.bent.find(([r, a]) => r === row && a === at)
  const others = state.bent.filter(item => item !== own)
  const order = own === undefined ? [1, -1] : own[2] === 1 ? [-1] : []
  const bend = order.find(each => bendable(state.rows, others, row, at, each))
  if (own === undefined && bend === undefined) return state.bent
  return bend === undefined ? others : [...others, [row, at, bend]]
}

canvas.addEventListener('click', event => {
  const { row, at, bin } = nearest(event)
  if (bin !== undefined) {
    state.bin = bin
    state.pathsNote = ''
    showBin(bin)
    showPaths(bin)
  } else if (row !== undefined) {
    const bent = cycled(row, at)
    if (bent === state.bent) return
    state.bent = bent
    recount()
  }
})
canvas.addEventListener('pointermove', event => {
  const { bin } = nearest(event)
  if (bin !== undefined) showBin(bin)
})
canvas.addEventListener('pointerleave', () => {
  if (state.bin !== undefined) showBin(state.bin)
})
$('random').addEventListener('click', () => {
  const bent = []
  while (bent.length < 8) {
    const row = 1 + Math.floor(Math.random() * (state.rows - 1))
    const at = Math.floor(Math.random() * (row + 1))
    const bend = Math.random() < 0.5 ? -1 : 1
    if (bendable(state.rows, bent, row, at, bend)) bent.push([row, at, bend])
  }
  state.bent = bent
  recount()
})
$('straight').addEventListener('click', () => {
  state.bent = []
  recount()
})
$('rows').addEventListener('change', event => {
  state.rows = Number(event.target.value)
  Object.assign(state, { bent: [], bin: undefined, counts: [], heights: [], paths: [] })
  $('bin').textContent = 'Hover or click a bar.'
  draw()
  recount()
})
new ResizeObserver(resize).observe(canvas)

const { rows } = await ask('start')
$('rows').replaceChildren(...rows.map(n => Object.assign(document.createElement('option'), { value: n, textContent: `${n} rows`, selected: n === state.rows })))
recount()
