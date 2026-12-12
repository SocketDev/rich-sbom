const $ = id => document.getElementById(id)

const SPEED = 0.07
const DWELL = 0.6
const FLASH_MS = 4000
const AUTO_MS = 5000
const CALM = matchMedia('(prefers-reduced-motion: reduce)')

const canvas = $('map')
const ctx = canvas.getContext('2d')

const state = {
  meta: undefined,
  view: { w: 0, h: 0, s: 1, ox: 0, oy: 0, ratio: 1 },
  riders: [],
  loads: new Map(),
  maxLoad: 1,
  closed: new Set(),
  budget: undefined,
  auto: true,
  autoAt: 0,
  autoClosed: -1,
  pending: 0,
  chain: Promise.resolve(),
  epoch: 0,
  hoverStation: -1,
  hoverRider: -1,
  cut: undefined,
  cutAsked: undefined,
  cutInFlight: false,
  backdrop: document.createElement('canvas'),
  backdropDirty: true,
  bounds: undefined,
}

function unitSize() {
  return Math.min(state.view.w, state.view.h) / 400
}

function count(n) {
  return Number(n).toLocaleString('en')
}

function msText(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(2)} s`
  return `${n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)} ms`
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

function banner(text) {
  $('banner').hidden = !text
  $('banner').textContent = text ?? ''
}

function screen([x, y]) {
  const { s, ox, oy } = state.view
  return [ox + x * s, oy + y * s]
}

async function getJson(url, init) {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`)
  return response.json()
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  const [x0, y0, x1, y1] = state.bounds ?? [0, 0, 1, 1]
  const s = Math.min(rect.width / (x1 - x0), rect.height / (y1 - y0)) * 0.9
  const ox = (rect.width - (x1 - x0) * s) / 2 - x0 * s
  const oy = (rect.height - (y1 - y0) * s) / 2 - y0 * s
  state.view = { w: rect.width, h: rect.height, s, ox, oy, ratio }
  canvas.width = Math.round(rect.width * ratio)
  canvas.height = Math.round(rect.height * ratio)
  state.backdrop.width = canvas.width
  state.backdrop.height = canvas.height
  state.backdropDirty = true
}

function stationPoint(s) {
  const station = state.meta.stations[s]
  return [station.x, station.y]
}

function segmentPoints(line, i) {
  const { points, at } = state.meta.lines[line]
  return points.slice(at[i], at[i + 1] + 1)
}

function polylineOf(path) {
  const { stops, lines } = state.meta
  const out = []
  const dashed = []
  for (let k = 0; k < path.length; k++) {
    const stop = stops[path[k]]
    const previous = k > 0 ? stops[path[k - 1]] : undefined
    if (previous && previous.line >= 0 && stop.line === previous.line) {
      const line = lines[stop.line]
      const i = line.stations.indexOf(previous.station)
      const j = line.stations.indexOf(stop.station)
      const lo = Math.min(i, j)
      let points = segmentPoints(stop.line, lo)
      if (j < i) points = [...points].reverse()
      for (const point of points.slice(1)) {
        out.push(point)
        dashed.push(stop.twin || previous.twin)
      }
    } else {
      out.push(stationPoint(stop.station))
      dashed.push(false)
    }
  }
  const lengths = [0]
  for (let k = 1; k < out.length; k++) {
    lengths.push(lengths[k - 1] + Math.hypot(out[k][0] - out[k - 1][0], out[k][1] - out[k - 1][1]))
  }
  return { points: out, dashed, lengths, total: lengths[lengths.length - 1] }
}

function riderAt(rider, now) {
  const { line } = rider
  if (!line || line.total === 0) return stationPoint(rider.home)
  const cycle = line.total + DWELL * SPEED
  const travelled = ((rider.phase * cycle + (CALM.matches ? 0 : (now / 1000) * SPEED)) % cycle)
  const d = Math.min(travelled, line.total)
  let lo = 0
  let hi = line.lengths.length - 1
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1
    if (line.lengths[mid] <= d) lo = mid
    else hi = mid
  }
  const span = line.lengths[hi] - line.lengths[lo] || 1
  const t = (d - line.lengths[lo]) / span
  const a = line.points[lo]
  const b = line.points[hi]
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

function drawBackdrop() {
  const g = state.backdrop.getContext('2d')
  const { ratio, w, h } = state.view
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  g.clearRect(0, 0, w, h)
  g.lineCap = 'round'
  g.lineJoin = 'round'
  const unit = unitSize()
  state.meta.lines.forEach((line, k) => {
    for (let i = 0; i + 1 < line.stations.length; i++) {
      const load = state.loads.get(`${k}:${i}`) ?? 0
      const width = (2.2 + 9 * Math.sqrt(load / state.maxLoad)) * unit
      g.strokeStyle = line.colour
      g.globalAlpha = load ? 0.95 : 0.45
      g.lineWidth = width
      g.beginPath()
      segmentPoints(k, i).forEach((point, at) => {
        const [x, y] = screen(point)
        if (at === 0) g.moveTo(x, y)
        else g.lineTo(x, y)
      })
      g.stroke()
    }
  })
  g.globalAlpha = 1
  state.meta.stations.forEach((station, s) => {
    const [x, y] = screen([station.x, station.y])
    const big = station.lines.length > 1
    const r = (big ? 4.2 : 2.6) * unit
    g.beginPath()
    g.arc(x, y, r, 0, Math.PI * 2)
    g.fillStyle = state.closed.has(s) ? '#ee352e' : '#f4f4f0'
    g.fill()
    g.lineWidth = (big ? 1.8 : 1.1) * unit
    g.strokeStyle = '#111317'
    g.stroke()
    if (state.closed.has(s)) {
      const d = r * 0.6
      g.beginPath()
      g.moveTo(x - d, y - d)
      g.lineTo(x + d, y + d)
      g.moveTo(x + d, y - d)
      g.lineTo(x - d, y + d)
      g.strokeStyle = '#ffffff'
      g.lineWidth = 1.4 * unit
      g.stroke()
    }
  })
  state.backdropDirty = false
}

function frame(now) {
  if (!state.meta) return
  if (state.backdropDirty) drawBackdrop()
  const { ratio } = state.view
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(state.backdrop, 0, 0)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  const unit = unitSize()
  const size = Math.max(1.4, 1.2 * unit)
  const groups = { calm: [], moved: [], stranded: [], unanswered: [] }
  for (const rider of state.riders) {
    const [x, y] = screen(riderAt(rider, now))
    const group = rider.unanswered ? groups.unanswered : rider.stranded ? groups.stranded : now - rider.movedAt < FLASH_MS ? groups.moved : groups.calm
    group.push(x, y)
  }
  for (const [name, colour] of [
    ['calm', 'rgba(255,255,255,0.85)'],
    ['moved', '#fccc0a'],
    ['stranded', '#ff4d43'],
    ['unanswered', '#6b7280'],
  ]) {
    const list = groups[name]
    ctx.fillStyle = colour
    for (let k = 0; k < list.length; k += 2) ctx.fillRect(list[k] - size / 2, list[k + 1] - size / 2, size, size)
  }
  const hovered = state.riders[state.hoverRider]
  if (hovered?.line) {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#ffffff'
    ctx.shadowColor = '#000'
    ctx.shadowBlur = 6
    ctx.lineWidth = 3
    const { points, dashed } = hovered.line
    for (let k = 1; k < points.length; k++) {
      ctx.setLineDash(dashed[k] ? [5, 5] : [])
      ctx.beginPath()
      ctx.moveTo(...screen(points[k - 1]))
      ctx.lineTo(...screen(points[k]))
      ctx.stroke()
    }
    ctx.restore()
    const [hx, hy] = screen(stationPoint(hovered.home))
    const [wx, wy] = screen(stationPoint(hovered.work))
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(hx, hy, 5, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#fccc0a'
    ctx.lineWidth = 2.5
    ctx.beginPath()
    ctx.arc(wx, wy, 7, 0, Math.PI * 2)
    ctx.stroke()
  }
  if (state.hoverStation >= 0) {
    const [x, y] = screen(stationPoint(state.hoverStation))
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(x, y, 9, 0, Math.PI * 2)
    ctx.stroke()
    if (state.cut?.station === state.meta.stations[state.hoverStation].name && state.cut.ok) {
      ctx.fillStyle = 'rgba(238,53,46,0.8)'
      for (const stop of state.cut.stops) {
        const [sx, sy] = screen(stationPoint(state.meta.stops[stop].station))
        ctx.beginPath()
        ctx.arc(sx, sy, 5, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }
  if (state.auto && state.pending === 0 && now >= state.autoAt) autoStep()
  requestAnimationFrame(frame)
}

function showRoute(result, roundTripMs, build) {
  const rate = result.stats.ms > 0 ? (result.routed / result.stats.ms) * 1000 : 0
  $('rate').textContent = result.ok ? count(Math.round(rate)) : 'refused'
  $('moved').innerHTML = `<b>${count(result.rerouted)}</b> rerouted · <span class="fault">${count(result.stranded)}</span> stranded · ${count(result.queries)} queries`
  const rows = [
    ['queries (destinations)', count(result.queries)],
    ['engine time, all runs', msText(result.stats.ms)],
    ['slowest run', msText(result.slowestMs)],
    ['queries per second', count(Math.round((result.queries / result.wallMs) * 1000))],
    ['steps', count(result.stats.steps)],
    ['most held by a run', `${bytes(result.stats.held)} of ${bytes(state.meta.defaultMemoryLimit)}`],
    ['built (cache)', bytes(result.stats.built)],
    ['server', msText(result.wallMs)],
    ['round trip', msText(roundTripMs)],
    ['riders routed', `${count(result.routed)} of ${count(result.riders)}`],
    ['with detours', count(result.detoured)],
  ]
  if (result.unanswered) rows.unshift(['unanswered riders', count(result.unanswered), 'refused'])
  if (!result.ok) rows.unshift(['answer', `refused: ${result.refusal.kind}`, 'refused'])
  stats('routeStats', rows)
  if (build) {
    stats('buildStats', [
      ['stations closed', count(state.closed.size)],
      ['rewrite document', msText(build.documentMs)],
      ['engine rebuild', msText(build.buildMs)],
    ])
  }
  showEngine(result.memory)
}

// Every action that changes or reads the server's metro runs in turn, so answers arrive in the order asked.
function act(call) {
  state.pending++
  const done = state.chain
    .then(call)
    .catch(error => {
      banner(String(error))
      status('error', 'bad')
    })
    .finally(() => {
      state.pending--
    })
  state.chain = done
  return done
}

async function reroute(build) {
  status('rerouting', 'on')
  const asked = performance.now()
  const result = await getJson(`api/commute?budget=${state.budget}`)
  const roundTripMs = performance.now() - asked
  banner(result.ok ? undefined : `Refused (${result.refusal.kind}): ${result.refusal.message}. ${count(result.unanswered)} riders got no answer within a budget of ${count(state.budget)} steps per run; they are drawn grey rather than given a guessed route.`)
  const now = performance.now()
  const byRider = new Map(result.sample.map(({ rider, path }) => [rider, path]))
  const refused = new Set(result.refused)
  state.refusalKind = result.refusal?.kind
  for (const rider of state.riders) {
    rider.unanswered = refused.has(rider.work)
    if (rider.unanswered) continue
    const path = byRider.get(rider.id)
    const key = path ? path.join(',') : ''
    if (rider.key !== undefined && rider.key !== key && path) rider.movedAt = now
    rider.key = key
    rider.stranded = !path
    rider.line = path ? polylineOf(path) : undefined
  }
  state.loads = new Map(result.loads.map(([line, segment, riders]) => [`${line}:${segment}`, riders]))
  state.maxLoad = Math.max(1, ...result.loads.map(([, , riders]) => riders))
  state.backdropDirty = true
  showRoute(result, roundTripMs, build)
  status(state.auto ? 'auto close' : 'live', result.ok ? 'on' : 'bad')
}

function invalidate() {
  state.epoch++
  state.cut = undefined
  if (state.hoverStation >= 0 && !state.closed.has(state.hoverStation)) askCut(state.meta.stations[state.hoverStation].name)
  updateTip()
}

async function closeOnly(stations) {
  status('rebuilding', 'on')
  const build = await getJson(`api/closed?stations=${stations.join(',')}`, { method: 'POST' })
  state.closed = new Set(build.closed)
  state.meta.bytes = build.bytes
  invalidate()
  state.backdropDirty = true
  return build
}

function toggle(station) {
  return act(async () => {
    const closed = new Set(state.closed)
    if (!closed.delete(station)) closed.add(station)
    await reroute(await closeOnly([...closed]))
  })
}

function autoStep() {
  state.autoAt = performance.now() + AUTO_MS
  if (state.autoClosed >= 0) {
    const station = state.autoClosed
    state.autoClosed = -1
    if (state.closed.has(station)) toggle(station)
    return
  }
  const hubs = state.meta.stations.map((station, s) => [station, s]).filter(([station, s]) => station.lines.length > 1 && !state.closed.has(s))
  const [, pick] = hubs[Math.floor(Math.random() * hubs.length)] ?? []
  if (pick === undefined) return
  state.autoClosed = pick
  toggle(pick)
}

function stopAuto() {
  state.auto = false
  $('auto').setAttribute('aria-pressed', 'false')
}

function nearestStation(mx, my, within) {
  let best = -1
  let bestDistance = within
  state.meta.stations.forEach((station, s) => {
    const [x, y] = screen([station.x, station.y])
    const d = Math.hypot(x - mx, y - my)
    if (d < bestDistance) {
      bestDistance = d
      best = s
    }
  })
  return best
}

function nearestRider(mx, my, within) {
  const now = performance.now()
  let best = -1
  let bestDistance = within
  state.riders.forEach((rider, k) => {
    const [x, y] = screen(riderAt(rider, now))
    const d = Math.hypot(x - mx, y - my)
    if (d < bestDistance) {
      bestDistance = d
      best = k
    }
  })
  return best
}

async function askCut(name) {
  state.cutAsked = name
  if (state.cutInFlight) return
  state.cutInFlight = true
  try {
    while (state.cutAsked && state.cut?.station !== state.cutAsked) {
      const asking = state.cutAsked
      const epoch = state.epoch
      const result = await getJson(`api/cut?station=${encodeURIComponent(asking)}&budget=${state.budget}`)
      if (epoch !== state.epoch) continue
      state.cut = result
      const rows = [
        ['station', result.station],
        ['engine time', msText(result.stats.ms)],
        ['steps', count(result.stats.steps)],
        ['held', bytes(result.stats.held)],
        ['riders who lose a stop', result.ok ? count(result.riders) : '–'],
        ['would be stranded', result.ok ? count(result.strands) : '–'],
      ]
      if (!result.ok) rows.unshift(['answer', `refused: ${result.refusal.kind}`, 'refused'])
      stats('cutStats', rows)
      updateTip()
    }
  } catch (error) {
    banner(String(error))
  } finally {
    state.cutInFlight = false
  }
}

let pointer = [0, 0]

function tip(html) {
  const el = $('tip')
  if (!html) {
    el.hidden = true
    return
  }
  const [mx, my] = pointer
  el.innerHTML = html
  el.hidden = false
  el.style.left = `${Math.min(mx + 14, state.view.w - 270)}px`
  el.style.top = `${my + 14}px`
}

function updateTip() {
  const { meta } = state
  if (state.hoverStation >= 0) {
    const station = meta.stations[state.hoverStation]
    const lines = station.lines.map(k => `<span style="color:${meta.lines[k].colour}">●</span> ${escaped(meta.lines[k].name)}`).join(' ')
    const cut = state.cut?.station === station.name ? state.cut : undefined
    const said = state.closed.has(state.hoverStation)
      ? 'closed; click to reopen'
      : `${!cut ? 'asking what closing it cuts off…' : cut.ok ? `closing it would leave <b>${count(cut.strands)}</b> riders stranded` : `refused: ${escaped(cut.refusal.kind)}`}<br>click to close`
    tip(`<b>${escaped(station.name)}</b> ${lines}<br>${said}`)
  } else if (state.hoverRider >= 0) {
    const rider = state.riders[state.hoverRider]
    const avoids = meta.avoids[rider.id].map(stop => escaped(meta.stops[stop].name)).join(', ')
    tip(`<b>Rider r${rider.id}</b>: ${escaped(meta.stations[rider.home].name)} → ${escaped(meta.stations[rider.work].name)}<br>${rider.unanswered ? `no answer (refused: ${escaped(state.refusalKind ?? '')})` : rider.stranded ? 'stranded: no route' : `${rider.key.split(',').length} stops`}${avoids ? `<br>avoids ${avoids}` : ''}`)
  } else {
    tip()
  }
}

function onMove(event) {
  if (!state.meta) return
  const rect = canvas.getBoundingClientRect()
  pointer = [event.clientX - rect.left, event.clientY - rect.top]
  const [mx, my] = pointer
  state.hoverStation = nearestStation(mx, my, 10)
  state.hoverRider = state.hoverStation >= 0 ? -1 : nearestRider(mx, my, 6)
  canvas.style.cursor = state.hoverStation >= 0 ? 'pointer' : 'default'
  if (state.hoverStation >= 0 && !state.closed.has(state.hoverStation)) askCut(state.meta.stations[state.hoverStation].name)
  updateTip()
}

function onClick() {
  if (state.hoverStation < 0) return
  stopAuto()
  toggle(state.hoverStation)
}

function showEngine(memory) {
  const { meta } = state
  stats('engine', [
    ['document', bytes(meta.bytes)],
    ['stations, stops', `${count(meta.stations.length)}, ${count(meta.stops.length)}`],
    ['riders', count(meta.riders)],
    ['riders drawn', count(state.riders.length)],
    ['validate', meta.timings.validateMs ? msText(meta.timings.validateMs) : 'skipped'],
    ['engine build', msText(meta.timings.buildMs)],
    ['memory limit per run', bytes(meta.defaultMemoryLimit)],
    ['server RSS', memory ? bytes(memory.rss) : '–'],
    ['JS heap', memory ? bytes(memory.heapUsed) : '–'],
  ])
}

function notation(node) {
  switch (node.op) {
    case 'nodes':
      return node.field ? `nodes(${node.kind}, ${node.field} = $${node.match.name})` : `nodes(${node.kind})`
    case 'listers':
      return `listers(${notation(node.input)}, ${node.kind}, ${node.slot})`
    case 'paths':
      return `paths(${node.walk},\n      ${notation(node.sources)},\n      ${notation(node.targets)})`
    case 'shortest':
      return `shortest(k: ${node.k}, ${notation(node.input)})`
    case 'dropped':
      return `dropped(${notation(node.packages)},\n        sources: ${notation(node.sources)})`
    default:
      return JSON.stringify(node)
  }
}

async function load() {
  const meta = await getJson('api/start')
  state.meta = meta
  state.closed = new Set(meta.closed)
  state.hoverStation = -1
  state.hoverRider = -1
  state.budget ??= meta.budgets[0]
  state.riders = meta.homes.map((home, id) => ({ id, home, work: meta.works[id], phase: (Math.imul(id + 1, 0x9e3779b1) >>> 0) / 2 ** 32, movedAt: -Infinity }))
  $('network').innerHTML = meta.networks.map(name => `<option${name === meta.network ? ' selected' : ''}>${name}</option>`).join('')
  $('riders').innerHTML = meta.ridersChoices.map(n => `<option value="${n}"${n === meta.riders ? ' selected' : ''}>${count(n)}${n >= 200000 ? ' (heavy)' : ''}</option>`).join('')
  $('budget').innerHTML = meta.budgets
    .map(b => `<option value="${b}"${b === state.budget ? ' selected' : ''}>${b >= 1e6 ? `${b / 1e6}M` : `${b / 1e3}k`}</option>`)
    .join('')
  $('facts').innerHTML = `<b>${count(meta.riders)}</b> riders · <b>${meta.lines.length}</b> lines · <b>${count(meta.stations.length)}</b> stations · <b>${bytes(meta.bytes)}</b>`
  $('queries').innerHTML = [
    `<span class="k">commute</span> ${notation(meta.queries.commute)}`,
    `<span class="k">cut</span>     ${notation(meta.queries.cut)}`,
  ].join('\n\n')
  stats('cutStats', [['engine time', '–']])
  stats('buildStats', [['stations closed', count(state.closed.size)]])
  const all = meta.lines.flatMap(line => line.points)
  state.bounds = [
    Math.min(...all.map(([x]) => x)),
    Math.min(...all.map(([, y]) => y)),
    Math.max(...all.map(([x]) => x)),
    Math.max(...all.map(([, y]) => y)),
  ]
  invalidate()
  showEngine()
  resize()
}

function rescale() {
  stopAuto()
  const network = $('network').value
  const riders = $('riders').value
  return act(async () => {
    status('rebuilding', 'on')
    banner(`Building ${count(Number(riders))} riders…`)
    const build = await getJson(`api/scale?network=${encodeURIComponent(network)}&riders=${riders}`, { method: 'POST' }).catch(error => {
      $('network').value = state.meta.network
      $('riders').value = String(state.meta.riders)
      throw error
    })
    banner()
    await load()
    await reroute(build)
  })
}

$('auto').addEventListener('click', () => {
  state.auto = !state.auto
  $('auto').setAttribute('aria-pressed', String(state.auto))
  state.autoAt = performance.now() + 300
})
$('reopen').addEventListener('click', () => {
  stopAuto()
  act(async () => {
    await reroute(await closeOnly([]))
  })
})
$('network').addEventListener('change', rescale)
$('riders').addEventListener('change', rescale)
$('budget').addEventListener('change', event => {
  state.budget = Number(event.target.value)
  invalidate()
  act(() => reroute())
})
canvas.addEventListener('mousemove', onMove)
canvas.addEventListener('mouseleave', () => {
  state.hoverStation = -1
  state.hoverRider = -1
  tip()
})
canvas.addEventListener('click', onClick)
window.addEventListener('resize', resize)

act(async () => {
  await load()
  await reroute()
})
  .then(() => {
    state.autoAt = performance.now() + 1500
    requestAnimationFrame(frame)
  })
