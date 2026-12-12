const $ = id => document.getElementById(id)

const SWEEP_MS = 14000
const FADE_MS = 1100
const CALM = matchMedia('(prefers-reduced-motion: reduce)')

const state = {
  sky: undefined,
  backdrop: undefined,
  width: 0,
  height: 0,
  steer: undefined,
  paused: false,
  inFlight: false,
  nextAt: 0,
  flashes: [],
  last: undefined,
}

const canvas = $('sky')
const ctx = canvas.getContext('2d')

function bytes(n) {
  if (n >= 1e6) return [(n / 1e6).toFixed(2), 'MB']
  if (n >= 1e3) return [(n / 1e3).toFixed(1), 'kB']
  return [String(n), 'B']
}

function ms(n) {
  return n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function escaped(text) {
  return text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function count(n) {
  return n.toLocaleString('en')
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function status(text, kind) {
  $('status').textContent = text
  $('live').className = `live ${kind}`
}

function showStatus() {
  status(state.paused ? 'paused' : 'striking', state.paused ? '' : 'on')
}

function px([x, y]) {
  return [x * state.width, y * state.height]
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  state.width = rect.width
  state.height = rect.height
  canvas.width = Math.round(state.width * ratio)
  canvas.height = Math.round(state.height * ratio)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  if (state.sky) state.backdrop = backdrop(ratio)
}

function backdrop(ratio) {
  const { points, links, ground } = state.sky
  const image = document.createElement('canvas')
  image.width = canvas.width
  image.height = canvas.height
  const g = image.getContext('2d')
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  const air = g.createLinearGradient(0, 0, 0, state.height)
  air.addColorStop(0, '#07081a')
  air.addColorStop(1, '#1b1630')
  g.fillStyle = air
  g.fillRect(0, 0, state.width, state.height)
  g.strokeStyle = 'rgba(150,160,220,.13)'
  g.lineWidth = 1
  g.beginPath()
  for (let at = 0; at < links.length; at += 2) {
    const [x1, y1] = px(points[links[at]])
    const [x2, y2] = px(points[links[at + 1]])
    g.moveTo(x1, y1)
    g.lineTo(x2, y2)
  }
  g.stroke()
  g.fillStyle = 'rgba(170,180,240,.28)'
  for (const point of points) {
    const [x, y] = px(point)
    g.fillRect(x - 0.75, y - 0.75, 1.5, 1.5)
  }
  g.fillStyle = '#0c0a14'
  g.beginPath()
  g.moveTo(0, state.height)
  for (const cell of ground) {
    const [x, y] = px(points[cell])
    g.lineTo(x, y)
  }
  g.lineTo(state.width, state.height)
  g.closePath()
  g.fill()
  g.strokeStyle = 'rgba(190,180,230,.35)'
  g.lineWidth = 1.5
  line(g, ground)
  g.stroke()
  return image
}

function cursorX(now) {
  return state.steer ?? 0.5 + 0.46 * Math.sin((now / SWEEP_MS) * 2 * Math.PI)
}

function nearestTop(x) {
  const { tops, points } = state.sky
  let best = 0
  tops.forEach((cell, column) => {
    if (Math.abs(points[cell][0] - x) < Math.abs(points[tops[best]][0] - x)) best = column
  })
  return best
}

function intensity(age) {
  if (CALM.matches) return Math.exp(-age / 300)
  if (age < 70) return 1
  if (age < 120) return 0.3
  if (age < 190) return 0.85
  return Math.exp(-(age - 190) / 260)
}

function line(g, cells) {
  const { points } = state.sky
  g.beginPath()
  cells.forEach((cell, at) => {
    const [x, y] = px(points[cell])
    if (at) g.lineTo(x, y)
    else g.moveTo(x, y)
  })
}

function drawFlash(flash, now) {
  const glow = intensity(now - flash.at)
  const { points, tops } = state.sky
  const [sx] = px(points[tops[flash.strike.column]])
  const wash = ctx.createRadialGradient(sx, 0, 0, sx, 0, state.width * 0.6)
  wash.addColorStop(0, `rgba(210,215,255,${0.22 * glow})`)
  wash.addColorStop(1, 'rgba(210,215,255,0)')
  ctx.fillStyle = wash
  ctx.fillRect(0, 0, state.width, state.height)
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  const bolts = flash.strike.bolts.filter(bolt => bolt.ok)
  for (let at = bolts.length - 1; at >= 0; at--) {
    const bolt = bolts[at]
    const lead = at === 0
    ctx.strokeStyle = bolt.shade
    for (const branch of bolt.branches) {
      line(ctx, branch)
      ctx.globalAlpha = 0.35 * glow
      ctx.lineWidth = 0.8
      ctx.stroke()
    }
    line(ctx, bolt.main)
    ctx.globalAlpha = 0.12 * glow
    ctx.lineWidth = lead ? 10 : 6
    ctx.stroke()
    ctx.globalAlpha = (lead ? 1 : 0.55) * glow
    ctx.lineWidth = lead ? 2.4 : 1.1
    ctx.stroke()
  }
  ctx.restore()
}

function drawCursor(x, column) {
  const { points, tops } = state.sky
  const [tx, ty] = px(points[tops[column]])
  const cx = x * state.width
  ctx.strokeStyle = 'rgba(255,240,180,.35)'
  ctx.lineWidth = 1
  ctx.setLineDash([3, 4])
  ctx.beginPath()
  ctx.moveTo(cx, 0)
  ctx.lineTo(tx, ty)
  ctx.stroke()
  ctx.setLineDash([])
  ctx.fillStyle = '#ffe680'
  ctx.beginPath()
  ctx.moveTo(cx - 6, 0)
  ctx.lineTo(cx + 6, 0)
  ctx.lineTo(cx, 8)
  ctx.closePath()
  ctx.fill()
  ctx.strokeStyle = '#ffe680'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.arc(tx, ty, 4, 0, 2 * Math.PI)
  ctx.stroke()
}

function frame(now) {
  requestAnimationFrame(frame)
  if (!state.backdrop) return
  ctx.drawImage(state.backdrop, 0, 0, state.width, state.height)
  state.flashes = state.flashes.filter(flash => now - flash.at < FADE_MS)
  for (const flash of state.flashes) drawFlash(flash, now)
  const x = cursorX(now)
  const column = nearestTop(x)
  drawCursor(x, column)
  if (!state.paused && !state.inFlight && now >= state.nextAt) fire(column)
}

async function fire(column) {
  state.inFlight = true
  const shades = Number($('shades').value)
  const asked = performance.now()
  try {
    const response = await fetch(`api/strike?column=${column}&shades=${shades}`)
    if (!response.ok) throw new Error(await response.text())
    const strike = await response.json()
    const roundTrip = performance.now() - asked
    state.flashes.push({ at: performance.now(), strike })
    state.last = { strike, roundTrip }
    render()
    showStatus()
  } catch (error) {
    status(error.message, 'bad')
  } finally {
    state.inFlight = false
    state.nextAt = performance.now() + Number($('every').value)
  }
}

function tile(k, [v, unit], s) {
  return `<div class="tile"><div class="k">${k}</div><div class="v">${v}<small>${unit}</small></div><div class="s">${s}</div></div>`
}

function render() {
  const { sky } = state
  const graph = sky.blocks.cells + sky.blocks.replacements + sky.blocks.bolts + 1
  const tiles = []
  if (state.last) {
    const { strike, roundTrip } = state.last
    const runs = strike.bolts.map(bolt => bolt.stats)
    const each = runs.map(run => run.ms)
    const held = Math.max(...runs.map(run => run.held))
    const built = runs.reduce((sum, run) => sum + run.built, 0)
    const paths = strike.bolts.reduce((sum, bolt) => sum + bolt.paths, 0)
    tiles.push(
      tile('Strike, engine time', [ms(each.reduce((a, b) => a + b, 0)), 'ms'], `${strike.bolts.length} queries, back to back`),
      tile('Strike, server', [ms(strike.wallMs), 'ms'], `round trip ${ms(roundTrip)} ms`),
      tile('Per query', [ms(median(each)), 'ms'], `median · max ${ms(Math.max(...each))} · min ${ms(Math.min(...each))}`),
      tile('Queries per second', [strike.wallMs > 0 ? count(Math.round(strike.bolts.length / (strike.wallMs / 1000))) : '—', '/s'], 'server, one strike'),
      tile('Along the paths', [count(strike.nodes), 'nodes'], `${count(strike.edges)} edges · ${count(paths)} paths`),
      tile('Engine held', bytes(held), `peak of one query · limit ${bytes(sky.defaultMemoryLimit).join(' ')}`),
      tile('Engine built', bytes(built), 'cache this strike added'),
      tile('Server RSS', bytes(strike.memory.rss), `heap ${bytes(strike.memory.heapUsed).join(' ')}`),
    )
  }
  tiles.push(
    tile('Whole graph', [count(graph), 'nodes'], `${count(sky.links.length / 2)} down edges · ${count(sky.blocks.cells)} cells`),
    tile('Document', bytes(sky.bytes), `${count(sky.blocks.bolts)} bolts · ${count(sky.blocks.replacements)} replacements`),
    tile('Startup', [ms(sky.timings.validateMs + sky.timings.buildMs), 'ms'], `validate ${ms(sky.timings.validateMs)} · build ${ms(sky.timings.buildMs)}`),
  )
  $('readout').innerHTML = tiles.join('')
  if (state.last) renderBolts(state.last.strike)
}

function renderBolts(strike) {
  $('where').textContent = `top cell ${strike.top}`
  const most = Math.max(...strike.bolts.map(bolt => bolt.stats.ms)) || 1
  const rows = strike.bolts.map(
    bolt => `<tr>
      <td><span class="sw" style="background:${bolt.shade}"></span><code>${bolt.shade}</code></td>
      <td class="num">${bolt.ok ? bolt.paths : '—'}</td>
      <td class="num">${bolt.ok ? bolt.nodes : '—'}</td>
      <td class="num">${bolt.ok ? bolt.edges : '—'}</td>
      <td class="num ms"><span class="fill" style="width:${(100 * bolt.stats.ms) / most}%"></span>${ms(bolt.stats.ms)}</td>
    </tr>${bolt.ok ? '' : `<tr><td colspan="5" class="err">${escaped(bolt.error)}</td></tr>`}`,
  )
  $('bolts').innerHTML = `<thead><tr><th>Shade</th><th class="num">Paths</th><th class="num">Nodes</th><th class="num">Edges</th><th class="num">ms</th></tr></thead><tbody>${rows.join('')}</tbody>`
}

function setupControls() {
  const shades = $('shades')
  shades.max = String(state.sky.shades)
  shades.value = String(Math.min(32, state.sky.shades))
  const show = () => ($('shadesOut').textContent = shades.value)
  shades.addEventListener('input', show)
  show()
  $('pause').addEventListener('click', event => {
    state.paused = !state.paused
    event.currentTarget.setAttribute('aria-pressed', String(state.paused))
    event.currentTarget.textContent = state.paused ? 'Resume' : 'Pause'
    showStatus()
  })
  $('now').addEventListener('click', () => {
    if (!state.inFlight) fire(nearestTop(cursorX(performance.now())))
  })
  const across = event => {
    const rect = canvas.getBoundingClientRect()
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  }
  canvas.addEventListener('pointermove', event => (state.steer = across(event)))
  canvas.addEventListener('pointerleave', () => (state.steer = undefined))
  canvas.addEventListener('click', event => {
    if (!state.inFlight) fire(nearestTop(across(event)))
  })
}

function setupTheme() {
  const root = document.documentElement
  const apply = (theme, skin) => {
    if (theme === 'auto') delete root.dataset.theme
    else root.dataset.theme = theme
    if (skin) root.dataset.skin = skin
    else delete root.dataset.skin
    for (const button of $('theme').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.theme === theme))
    $('skin').value = skin
  }
  let theme = localStorage.getItem('lightning.theme') ?? 'auto'
  let skin = localStorage.getItem('lightning.skin') ?? ''
  apply(theme, skin)
  $('theme').addEventListener('click', event => {
    const picked = event.target.closest('button')?.dataset.theme
    if (!picked) return
    theme = picked
    localStorage.setItem('lightning.theme', theme)
    apply(theme, skin)
  })
  $('skin').addEventListener('change', event => {
    skin = event.target.value
    localStorage.setItem('lightning.skin', skin)
    apply(theme, skin)
  })
}

async function main() {
  setupTheme()
  const response = await fetch('api/start')
  if (!response.ok) throw new Error(await response.text())
  state.sky = await response.json()
  $('query').textContent = JSON.stringify(state.sky.query, null, 2)
  setupControls()
  new ResizeObserver(resize).observe(canvas)
  render()
  showStatus()
  requestAnimationFrame(frame)
}

main().catch(error => status(error.message, 'bad'))
