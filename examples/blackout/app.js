const $ = id => document.getElementById(id)

const HOME = 0
const STREET = 2
const DISTRIBUTION = 3
const TRANSMISSION = 4

const PLANT_COLOURS = ['#7cc4ff', '#ff8fd8', '#8dffa0', '#ffe066']

function plantColour(k) {
  return PLANT_COLOURS[k % PLANT_COLOURS.length]
}
const FADE_MS = 650
const RIPPLE_MS = 2400
const AUTO_MS = 3000
const LIT_HOME = [255, 160, 60, 200]
const LIT_STREET = [255, 222, 170, 255]
const DARK = [70, 78, 96, 90]
const CALM = matchMedia('(prefers-reduced-motion: reduce)')

const canvas = $('map')
const ctx = canvas.getContext('2d')

const state = {
  meta: undefined,
  n: 0,
  x: undefined,
  y: undefined,
  role: undefined,
  wires: undefined,
  from: undefined,
  to: undefined,
  start: undefined,
  shade: undefined,
  settleAt: 0,
  dirty: true,
  tripped: [],
  darkStations: new Set(),
  closed: new Set(),
  homeResult: undefined,
  hoverStation: undefined,
  hoverTie: -1,
  lastOrigins: [],
  hoverHome: -1,
  homeAsked: -1,
  homeInFlight: false,
  auto: true,
  autoAt: 0,
  pending: 0,
  tripAsked: 0,
  epoch: 0,
  budget: undefined,
  view: { w: 0, h: 0, s: 1, ox: 0, oy: 0, ratio: 1 },
  backdrop: document.createElement('canvas'),
  lights: document.createElement('canvas'),
  glow: document.createElement('canvas'),
  image: undefined,
  buckets: undefined,
}

function count(n) {
  return Number(n).toLocaleString('en')
}

function bigCount(text) {
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function ms(n) {
  return n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function bytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`
  return `${n} B`
}

function escaped(text) {
  return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function stats(id, rows) {
  $(id).innerHTML = rows
    .map(([name, value, kind]) => `<dt>${escaped(name)}</dt><dd${kind ? ` class="${kind}"` : ''}>${escaped(value)}</dd>`)
    .join('')
}

function status(text, kind) {
  $('status').textContent = text
  $('live').className = `live ${kind ?? ''}`
}

function screen(p) {
  return spot(state.x[p], state.y[p])
}

function spot(x, y) {
  const { s, ox, oy } = state.view
  return [ox + x * s, oy + y * s]
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  const w = rect.width
  const h = rect.height
  const s = Math.min(w, h) * 0.96
  state.view = { w, h, s, ox: (w - s) / 2, oy: (h - s) / 2, ratio }
  canvas.width = Math.round(w * ratio)
  canvas.height = Math.round(h * ratio)
  for (const layer of [state.backdrop, state.lights]) {
    layer.width = canvas.width
    layer.height = canvas.height
  }
  state.glow.width = Math.max(1, Math.round(canvas.width / 4))
  state.glow.height = Math.max(1, Math.round(canvas.height / 4))
  state.image = state.lights.getContext('2d').createImageData(canvas.width, canvas.height)
  if (state.meta) {
    drawBackdrop()
    state.dirty = true
  }
}

function drawBackdrop() {
  const { ratio } = state.view
  const g = state.backdrop.getContext('2d')
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  g.clearRect(0, 0, state.view.w, state.view.h)
  const { wires, role } = state
  const strokes = [
    [p => role[p] === STREET, q => role[q] === STREET, 'rgba(150,160,185,0.13)', 1],
    [p => role[p] === DISTRIBUTION, () => true, 'rgba(255,190,120,0.35)', 1.2],
    [p => role[p] === TRANSMISSION, () => true, 'rgba(130,190,255,0.28)', 1.3],
  ]
  for (const [fromOk, toOk, colour, width] of strokes) {
    g.beginPath()
    for (let at = 0; at < wires.length; at += 2) {
      const p = wires[at]
      const q = wires[at + 1]
      if (!fromOk(p) || !toOk(q)) continue
      const [x1, y1] = screen(p)
      const [x2, y2] = screen(q)
      g.moveTo(x1, y1)
      g.lineTo(x2, y2)
    }
    g.strokeStyle = colour
    g.lineWidth = width
    g.stroke()
  }
  state.meta.plants.forEach((plant, k) => {
    const [px, py] = spot(plant.x, plant.y)
    g.beginPath()
    for (const t of plant.out) {
      const [tx, ty] = screen(t)
      g.moveTo(px, py)
      g.lineTo(tx, ty)
    }
    g.strokeStyle = `${plantColour(k)}66`
    g.lineWidth = 2
    g.stroke()
  })
}

function darkness(p, now) {
  const t = Math.min(1, Math.max(0, (now - state.start[p]) / FADE_MS))
  const eased = t * t * (3 - 2 * t)
  return state.from[p] + (state.to[p] - state.from[p]) * eased
}

function drawLights(now) {
  const { image, role, n } = state
  const { width, height } = image
  const { s, ox, oy, ratio } = state.view
  const pixels = new Uint32Array(image.data.buffer)
  pixels.fill(0)
  // Dense cities would saturate to white; dim each light so the city's overall brightness stays put.
  const dim = Math.min(1, 0.2 / (state.meta.homes / (s * s)))
  const homeSize = Math.max(1, Math.round(ratio))
  const streetSize = Math.max(1, Math.round(1.6 * ratio))
  for (let p = 0; p < n; p++) {
    const r = role[p]
    if (r !== HOME && r !== STREET) continue
    const d = darkness(p, now)
    const lit = r === HOME ? LIT_HOME : LIT_STREET
    const shade = state.shade[p]
    const red = lit[0] * shade + (DARK[0] - lit[0] * shade) * d
    const green = lit[1] * shade + (DARK[1] - lit[1] * shade) * d
    const blue = lit[2] * shade + (DARK[2] - lit[2] * shade) * d
    const alpha = lit[3] * dim + (DARK[3] - lit[3] * dim) * d
    const colour = ((alpha & 255) << 24) | ((blue & 255) << 16) | ((green & 255) << 8) | (red & 255)
    const px = Math.round((ox + state.x[p] * s) * ratio)
    const py = Math.round((oy + state.y[p] * s) * ratio)
    const size = r === HOME ? homeSize : streetSize
    for (let dy = 0; dy < size; dy++) {
      const row = py + dy
      if (row < 0 || row >= height) continue
      for (let dx = 0; dx < size; dx++) {
        const column = px + dx
        if (column >= 0 && column < width) pixels[row * width + column] = colour
      }
    }
  }
  state.lights.getContext('2d').putImageData(image, 0, 0)
  const glow = state.glow.getContext('2d')
  glow.clearRect(0, 0, state.glow.width, state.glow.height)
  glow.filter = 'blur(2px)'
  glow.drawImage(state.lights, 0, 0, state.glow.width, state.glow.height)
  glow.filter = 'none'
}

function stationAt(name) {
  return state.meta.stations.find(station => station.name === name)
}

function drawOverlay(now) {
  const { meta } = state
  ctx.lineCap = 'round'
  for (const [k, tie] of meta.ties.entries()) {
    const [x1, y1] = screen(tie.from)
    const [x2, y2] = screen(tie.to)
    const closed = state.closed.has(k)
    const hovered = state.hoverTie === k
    ctx.save()
    ctx.setLineDash(closed ? [] : [4, 4])
    ctx.strokeStyle = closed ? '#5cf2a6' : hovered ? '#e7e9ee' : 'rgba(170,180,200,0.65)'
    ctx.lineWidth = closed || hovered ? 2.4 : 1.4
    if (closed) {
      ctx.shadowColor = '#5cf2a6'
      ctx.shadowBlur = 10
    }
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc((x1 + x2) / 2, (y1 + y2) / 2, closed || hovered ? 5 : 4, 0, Math.PI * 2)
    ctx.fillStyle = closed ? '#5cf2a6' : '#0b0e14'
    ctx.fill()
    ctx.stroke()
    ctx.restore()
  }
  const feeds = state.homeResult?.home === state.hoverHome ? state.homeResult.feeds : undefined
  if (feeds) {
    for (const [k, feed] of feeds.entries()) {
      if (!feed.path.length) continue
      const { plant } = feed
      const colour = plantColour(plant)
      ctx.save()
      ctx.strokeStyle = colour
      ctx.shadowColor = colour
      ctx.shadowBlur = 12
      ctx.lineWidth = 2.2
      ctx.globalAlpha = 0.95 - k * 0.12
      ctx.beginPath()
      const [px, py] = spot(meta.plants[plant].x, meta.plants[plant].y)
      ctx.moveTo(px, py)
      for (const p of feed.path) {
        const [x, y] = screen(p)
        ctx.lineTo(x, y)
      }
      ctx.stroke()
      ctx.restore()
    }
  }
  if (state.hoverHome >= 0) {
    const [x, y] = screen(state.hoverHome)
    ctx.beginPath()
    ctx.arc(x, y, 6, 0, Math.PI * 2)
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
  const tripped = new Set(state.tripped)
  for (const station of meta.stations) {
    const [x, y] = screen(station.point)
    const isTripped = tripped.has(station.name)
    const isDark = state.darkStations.has(station.name)
    const hovered = state.hoverStation?.name === station.name
    const size = station.level === 'transmission' ? 7 : 4
    ctx.save()
    ctx.translate(x, y)
    if (station.level === 'transmission') ctx.rotate(Math.PI / 4)
    ctx.fillStyle = isTripped ? '#ff3d7f' : isDark ? '#3a4050' : station.level === 'transmission' ? '#bfe3ff' : '#fff1dc'
    if (!isDark && !isTripped) {
      ctx.shadowColor = station.level === 'transmission' ? '#7cc4ff' : '#ffad4a'
      ctx.shadowBlur = 10
    }
    ctx.fillRect(-size / 2, -size / 2, size, size)
    if (hovered) {
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 1.5
      ctx.strokeRect(-size / 2 - 3, -size / 2 - 3, size + 6, size + 6)
    }
    ctx.restore()
    if (isTripped) {
      const phase = CALM.matches ? 0.5 : (now % 1400) / 1400
      ctx.beginPath()
      ctx.arc(x, y, 9 + phase * 16, 0, Math.PI * 2)
      ctx.strokeStyle = `rgba(255,61,127,${0.9 * (1 - phase)})`
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(x, y, 9, 0, Math.PI * 2)
      ctx.strokeStyle = '#ff3d7f'
      ctx.stroke()
    }
  }
  meta.plants.forEach((plant, k) => {
    const [x, y] = spot(plant.x, plant.y)
    const colour = plantColour(k)
    const halo = ctx.createRadialGradient(x, y, 0, x, y, 26)
    halo.addColorStop(0, `${colour}cc`)
    halo.addColorStop(1, `${colour}00`)
    ctx.fillStyle = halo
    ctx.beginPath()
    ctx.arc(x, y, 26, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = colour
    ctx.beginPath()
    ctx.arc(x, y, 6, 0, Math.PI * 2)
    ctx.fill()
    ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif'
    ctx.fillStyle = '#e7e9ee'
    ctx.textAlign = x < state.view.w * 0.2 ? 'left' : x > state.view.w * 0.8 ? 'right' : 'center'
    ctx.fillText(plant.name, x + (ctx.textAlign === 'left' ? 12 : ctx.textAlign === 'right' ? -12 : 0), y + (y < state.view.h / 2 ? 20 : -12))
  })
}

function frame(now) {
  if (!state.meta) return
  if (state.dirty || now < state.settleAt) {
    drawLights(now)
    state.dirty = now < state.settleAt
  }
  const { ratio } = state.view
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(state.backdrop, 0, 0)
  ctx.globalCompositeOperation = 'lighter'
  ctx.globalAlpha = 0.85
  ctx.drawImage(state.glow, 0, 0, canvas.width, canvas.height)
  ctx.globalAlpha = 1
  ctx.drawImage(state.lights, 0, 0)
  ctx.globalCompositeOperation = 'source-over'
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  drawOverlay(now)
  if (state.auto && state.pending === 0 && now >= state.autoAt) autoStep()
  requestAnimationFrame(frame)
}

function nearestStation(mx, my, within) {
  let best
  let bestDistance = within
  for (const station of state.meta.stations) {
    const [x, y] = screen(station.point)
    const d = Math.hypot(x - mx, y - my)
    if (d < bestDistance) {
      bestDistance = d
      best = station
    }
  }
  return best
}

function nearestTie(mx, my, within) {
  let best = -1
  let bestDistance = within
  for (const [k, tie] of state.meta.ties.entries()) {
    const [x1, y1] = screen(tie.from)
    const [x2, y2] = screen(tie.to)
    const dx = x2 - x1
    const dy = y2 - y1
    const t = Math.max(0, Math.min(1, ((mx - x1) * dx + (my - y1) * dy) / (dx * dx + dy * dy || 1)))
    const d = Math.hypot(x1 + t * dx - mx, y1 + t * dy - my)
    if (d < bestDistance) {
      bestDistance = d
      best = k
    }
  }
  return best
}

const BUCKETS = 96

function buildBuckets() {
  const buckets = Array.from({ length: BUCKETS * BUCKETS }, () => [])
  for (let p = 0; p < state.n; p++) {
    if (state.role[p] !== HOME) continue
    const bx = Math.min(BUCKETS - 1, Math.max(0, Math.floor(state.x[p] * BUCKETS)))
    const by = Math.min(BUCKETS - 1, Math.max(0, Math.floor(state.y[p] * BUCKETS)))
    buckets[by * BUCKETS + bx].push(p)
  }
  state.buckets = buckets
}

function nearestHome(mx, my, within) {
  const { s, ox, oy } = state.view
  const nx = (mx - ox) / s
  const ny = (my - oy) / s
  const bx = Math.floor(nx * BUCKETS)
  const by = Math.floor(ny * BUCKETS)
  const ring = Math.ceil(within / (s / BUCKETS))
  let best = -1
  let bestDistance = within
  for (let j = by - ring; j <= by + ring; j++) {
    for (let i = bx - ring; i <= bx + ring; i++) {
      if (i < 0 || j < 0 || i >= BUCKETS || j >= BUCKETS) continue
      for (const p of state.buckets[j * BUCKETS + i]) {
        const [x, y] = screen(p)
        const d = Math.hypot(x - mx, y - my)
        if (d < bestDistance) {
          bestDistance = d
          best = p
        }
      }
    }
  }
  return best
}

function tip(html, mx, my) {
  const el = $('tip')
  if (!html) {
    el.hidden = true
    return
  }
  el.innerHTML = html
  el.hidden = false
  const { w } = state.view
  el.style.left = `${Math.min(mx + 14, w - 270)}px`
  el.style.top = `${my + 14}px`
}

function banner(text) {
  const el = $('banner')
  el.hidden = !text
  el.textContent = text ?? ''
}

function refusalText(refusal, budget) {
  return `Refused (${refusal.kind}): ${refusal.message}. Budget ${count(budget)} steps; nothing was answered, so the map keeps its last answer.`
}

async function getJson(url, init) {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`)
  return response.json()
}

async function getBytes(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

function transition(darkSet, origins) {
  const now = performance.now()
  const sources = origins.map(name => {
    const station = stationAt(name)
    return [state.x[station.point], state.y[station.point]]
  })
  let latest = now
  for (let p = 0; p < state.n; p++) {
    const r = state.role[p]
    if (r !== HOME && r !== STREET) continue
    const target = darkSet.has(p) ? 1 : 0
    const current = darkness(p, now)
    if (Math.abs(current - target) < 1e-3 && state.to[p] === target) continue
    let distance = sources.length ? Infinity : 0
    for (const [sx, sy] of sources) distance = Math.min(distance, Math.hypot(state.x[p] - sx, state.y[p] - sy))
    const delay = CALM.matches ? 0 : distance * RIPPLE_MS
    state.from[p] = current
    state.to[p] = target
    state.start[p] = now + delay
    latest = Math.max(latest, now + delay + FADE_MS)
  }
  state.settleAt = Math.max(state.settleAt, latest)
  state.dirty = true
}

function showTrip(result, roundTripMs) {
  const limit = state.meta.defaultMemoryLimit
  const rows = [
    ['engine time', `${ms(result.stats.ms)} ms`],
    ['steps', count(result.stats.steps)],
    ['held', `${bytes(result.stats.held)} of ${bytes(limit)}`],
    ['built (cache)', bytes(result.stats.built)],
    ['server', `${ms(result.wallMs)} ms`],
    ['round trip', `${ms(roundTripMs)} ms`],
  ]
  if (!result.ok) rows.unshift(['answer', `refused: ${result.refusal.kind}`, 'refused'])
  stats('tripStats', rows)
  showMemory(result.memory)
}

function showDark(dark, stations, refused) {
  let homes = 0
  let streets = 0
  for (const p of dark) {
    if (state.role[p] === HOME) homes++
    else if (state.role[p] === STREET) streets++
  }
  $('dark').textContent = refused ? '–' : count(homes)
  const names = state.tripped.map(escaped).join(', ')
  const answer = refused ? 'refused' : `${count(streets)} streets · ${count(stations.length)} more substations dark`
  $('tripped').innerHTML = state.tripped.length ? `<span class="fault">${names}</span> tripped · ${answer}` : 'nothing tripped'
}

async function trip(names) {
  const asking = ++state.tripAsked
  state.tripped = names
  if (!names.length) {
    state.darkStations = new Set()
    transition(new Set(), state.lastOrigins)
    showDark([], [], false)
    banner()
    return
  }
  state.pending++
  const asked = performance.now()
  try {
    const result = await getJson(`api/trip?stations=${encodeURIComponent(names.join(','))}&budget=${state.budget}`)
    const roundTripMs = performance.now() - asked
    if (asking !== state.tripAsked) return
    showTrip(result, roundTripMs)
    if (!result.ok) {
      banner(refusalText(result.refusal, result.budget))
      showDark([], [], true)
      status('refused', 'bad')
      return
    }
    banner()
    state.lastOrigins = names
    state.darkStations = new Set(result.darkStations)
    transition(new Set(result.dark), names)
    showDark(result.dark, result.darkStations, false)
    status(state.auto ? 'auto trip' : 'live', 'on')
  } catch (error) {
    if (asking !== state.tripAsked) return
    banner(String(error))
    status('error', 'bad')
  } finally {
    state.pending--
  }
}

function autoStep() {
  state.autoAt = performance.now() + AUTO_MS
  if (state.tripped.length) {
    trip([])
    return
  }
  const { stations } = state.meta
  const transmission = stations.filter(station => station.level === 'transmission')
  const pool = Math.random() < 0.25 ? transmission : stations.filter(station => station.level === 'distribution')
  trip([pool[Math.floor(Math.random() * pool.length)].name])
}

function stopAuto() {
  state.auto = false
  $('auto').setAttribute('aria-pressed', 'false')
}

function invalidate() {
  state.epoch++
  state.homeResult = undefined
}

async function askHome(p) {
  state.homeAsked = p
  if (state.homeInFlight) return
  state.homeInFlight = true
  try {
    while (state.homeAsked >= 0 && state.homeResult?.home !== state.homeAsked) {
      const asking = state.homeAsked
      const epoch = state.epoch
      const result = await getJson(`api/home?home=${asking}&budget=${state.budget}`)
      if (epoch !== state.epoch) continue
      state.homeResult = result
      showHome(result)
      if (state.hoverHome === asking) updateTip()
    }
  } catch (error) {
    banner(String(error))
  } finally {
    state.homeInFlight = false
  }
}

function showHome(result) {
  const rows = [
    ['engine time', `${ms(result.stats.ms)} ms`],
    ['steps', count(result.stats.steps)],
    ['held', bytes(result.stats.held)],
    ['feed routes', result.ok ? bigCount(result.routes) : '–'],
  ]
  if (!result.ok) rows.unshift(['answer', `refused: ${result.refusal.kind}`, 'refused'])
  stats('homeStats', rows)
  $('feeds').innerHTML = result.feeds
    .map(feed => `<li><span class="swatch" style="background:${plantColour(feed.plant)}"></span>${escaped(state.meta.plants[feed.plant].name)}<span class="n">${bigCount(feed.routes)}</span></li>`)
    .join('')
  showMemory(result.memory)
}

let pointer = [0, 0]

function updateTip() {
  const [mx, my] = pointer
  const hover = state.homeResult
  if (state.hoverStation) {
    const station = state.hoverStation
    const tripped = state.tripped.includes(station.name)
    tip(`<b>${escaped(station.name)}</b> · ${station.level} substation<br>${tripped ? 'tripped; click to restore' : 'click to trip, shift-click to add'}`, mx, my)
  } else if (state.hoverTie >= 0) {
    const closed = state.closed.has(state.hoverTie)
    tip(`<b>Tie ${state.hoverTie + 1}</b> · ${closed ? 'closed' : 'open'} · backs up ${escaped(state.meta.ties[state.hoverTie].backs)}<br>click to ${closed ? 'open' : 'close'} it: the engine is rebuilt`, mx, my)
  } else if (state.hoverHome >= 0) {
    const answered = hover?.home === state.hoverHome
    const dark = state.to[state.hoverHome] === 1
    const body = !answered
      ? 'asking…'
      : hover.ok
        ? `<b>${bigCount(hover.routes)}</b> feed route${hover.routes === '1' ? '' : 's'} from ${hover.feeds.length} plant${hover.feeds.length === 1 ? '' : 's'}`
        : `refused: ${escaped(hover.refusal.kind)}`
    tip(`Home h${state.hoverHome}${dark ? ' · dark' : ''}<br>${body}`, mx, my)
  } else {
    tip()
  }
}

function onMove(event) {
  if (!state.meta) return
  const rect = canvas.getBoundingClientRect()
  const mx = event.clientX - rect.left
  const my = event.clientY - rect.top
  pointer = [mx, my]
  state.hoverStation = nearestStation(mx, my, 12)
  state.hoverTie = state.hoverStation ? -1 : nearestTie(mx, my, 6)
  const home = state.hoverStation || state.hoverTie >= 0 ? -1 : nearestHome(mx, my, 9)
  canvas.style.cursor = state.hoverStation || state.hoverTie >= 0 ? 'pointer' : 'crosshair'
  if (home !== state.hoverHome) {
    state.hoverHome = home
    if (home >= 0) askHome(home)
  }
  updateTip()
}

async function onClick(event) {
  if (!state.meta) return
  if (state.hoverStation) {
    stopAuto()
    const name = state.hoverStation.name
    const has = state.tripped.includes(name)
    const next = event.shiftKey ? (has ? state.tripped.filter(each => each !== name) : [...state.tripped, name]) : has ? [] : [name]
    await trip(next)
    updateTip()
    return
  }
  if (state.hoverTie >= 0) {
    stopAuto()
    await toggleTie(state.hoverTie)
    updateTip()
    return
  }
  if (state.tripped.length && state.hoverHome < 0) {
    stopAuto()
    await trip([])
  }
}

async function toggleTie(k) {
  state.pending++
  status('rebuilding', 'on')
  try {
    const result = await getJson(`api/tie?tie=${k}`, { method: 'POST' })
    state.closed = new Set(result.closed)
    invalidate()
    state.meta.bytes = result.bytes
    stats('tieStats', [
      ['ties closed', `${result.closed.length} of ${state.meta.ties.length}`],
      ['rewrite document', `${ms(result.documentMs)} ms`],
      ['engine rebuild', `${ms(result.buildMs)} ms`],
    ])
    showEngine()
  } catch (error) {
    banner(String(error))
    status('error', 'bad')
    return
  } finally {
    state.pending--
  }
  if (state.tripped.length) await trip(state.tripped)
  else status('live', 'on')
  if (state.hoverHome >= 0) askHome(state.hoverHome)
}

let lastMemory

function showMemory(memory) {
  lastMemory = memory
  showEngine()
}

function showEngine() {
  const { meta } = state
  stats('engine', [
    ['document', bytes(meta.bytes)],
    ['points', count(meta.points)],
    ['generate', `${ms(meta.timings.generateMs)} ms`],
    ['validate', `${ms(meta.timings.validateMs)} ms`],
    ['engine build', `${ms(meta.timings.buildMs)} ms`],
    ['memory limit per run', bytes(meta.defaultMemoryLimit)],
    ['server RSS', lastMemory ? bytes(lastMemory.rss) : '–'],
    ['JS heap', lastMemory ? bytes(lastMemory.heapUsed) : '–'],
  ])
}

function notation(node) {
  switch (node.op) {
    case 'nodes':
      return node.field ? `nodes(${node.kind}, ${node.field} = $${node.match.name})` : `nodes(${node.kind})`
    case 'paths':
      return `paths(${node.walk},\n      ${notation(node.sources)},\n      ${notation(node.targets)})`
    case 'count':
      return `count(${notation(node.input)})`
    case 'shortest':
      return `shortest(k: ${node.k}, ${notation(node.input)})`
    case 'dropped':
      return `dropped(${notation(node.packages)},\n        sources: ${notation(node.sources)})`
    default:
      return JSON.stringify(node)
  }
}

async function load() {
  const [meta, layout, wires] = await Promise.all([getJson('api/start'), getBytes('api/layout'), getBytes('api/wires')])
  const n = meta.points
  const view = new DataView(layout.buffer)
  state.x = new Float32Array(n)
  state.y = new Float32Array(n)
  for (let p = 0; p < n; p++) {
    state.x[p] = view.getUint16(p * 4, true) / 65535
    state.y[p] = view.getUint16(p * 4 + 2, true) / 65535
  }
  state.role = layout.slice(n * 4, n * 5)
  state.wires = new Uint32Array(wires.buffer, wires.byteOffset, wires.byteLength / 4)
  state.n = n
  state.from = new Float32Array(n)
  state.to = new Uint8Array(n)
  state.start = new Float64Array(n)
  state.shade = new Float32Array(n)
  for (let p = 0; p < n; p++) {
    const hash = Math.imul(p ^ 0x9e3779b9, 0x85ebca6b) >>> 0
    state.shade[p] = state.role[p] === HOME ? 0.35 + 0.65 * ((hash % 1000) / 1000) ** 1.6 : 1
  }
  state.closed = new Set(meta.closed)
  state.budget = meta.budgets[0]
  state.meta = meta
  $('budget').innerHTML = meta.budgets
    .map(budget => `<option value="${budget}">${budget >= 1e6 ? `${budget / 1e6}M` : budget >= 1e3 ? `${budget / 1e3}k` : budget} steps</option>`)
    .join('')
  $('facts').innerHTML = `<b>${count(meta.homes)}</b> homes · <b>${count(meta.points)}</b> points · <b>${meta.stations.length}</b> substations · <b>${meta.plants.length}</b> plants · <b>${bytes(meta.bytes)}</b>`
  $('queries').innerHTML = [
    `<span class="k">trip</span>   ${notation(meta.queries.trip)}`,
    `<span class="k">routes</span> ${notation(meta.queries.routes)}`,
    `<span class="k">feeds</span>  ${notation(meta.queries.shortest)}`,
  ].join('\n\n')
  stats('tripStats', [['engine time', '–']])
  stats('homeStats', [['engine time', '–']])
  stats('tieStats', [['ties closed', `${meta.closed.length} of ${meta.ties.length}`]])
  showEngine()
  buildBuckets()
  resize()
  status('auto trip', 'on')
  state.autoAt = performance.now() + 1200
  requestAnimationFrame(frame)
}

$('auto').addEventListener('click', () => {
  state.auto = !state.auto
  $('auto').setAttribute('aria-pressed', String(state.auto))
  state.autoAt = performance.now() + 300
  status(state.auto ? 'auto trip' : 'live', 'on')
})
$('clear').addEventListener('click', () => {
  stopAuto()
  trip([])
})
$('budget').addEventListener('change', event => {
  state.budget = Number(event.target.value)
  invalidate()
  if (state.tripped.length) trip(state.tripped)
  if (state.hoverHome >= 0) askHome(state.hoverHome)
})
canvas.addEventListener('mousemove', onMove)
canvas.addEventListener('mouseleave', () => {
  state.hoverHome = -1
  state.hoverStation = undefined
  state.hoverTie = -1
  tip()
})
canvas.addEventListener('click', onClick)
window.addEventListener('resize', resize)

load().catch(error => {
  status('error', 'bad')
  banner(String(error))
})
