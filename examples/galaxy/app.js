import { SPIN, screenOf, sky } from './sky.js'

const $ = id => document.getElementById(id)
const CALM = matchMedia('(prefers-reduced-motion: reduce)')
const WAVE_PER_S = 1.6
const PICK_PX = 10
const FACTION_COLOURS = ['#7ee0ff', '#ffd166', '#b28dff', '#ff8a5c', '#8cf5b0']

const state = {
  start: undefined,
  stars: undefined,
  sky: undefined,
  angle: 0,
  last: performance.now(),
  clicked: undefined,
  port: undefined,
  routes: [],
  run: undefined,
  recent: [],
  controller: undefined,
  flying: undefined,
  direction: 'down',
  // Bumped by every load and click, so answers that arrive after another began are dropped.
  action: 0,
}

const overlay = $('overlay')
const octx = overlay.getContext('2d')

function bytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`
  return `${n} B`
}
const ms = n => (n === undefined ? '–' : n < 10 ? `${n.toFixed(2)} ms` : n < 1000 ? `${n.toFixed(0)} ms` : `${(n / 1000).toFixed(2)} s`)
const count = n => n.toLocaleString('en')
const escaped = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const fact = (label, value, kind = '') => `<dt>${label}</dt><dd class="${kind}">${value}</dd>`
const failure = error => `${error.kind}${error.rule ? ` (${error.rule})` : ''}`

function status(text, kind) {
  $('status').textContent = text
  $('live').className = `live ${kind}`
}

function badge(text, ok) {
  const el = $('badge')
  el.hidden = !text
  el.textContent = text ?? ''
  el.className = `badge${ok ? ' ok' : ''}`
}

function size() {
  return [overlay.clientWidth, overlay.clientHeight]
}

function screen(index, width, height) {
  return screenOf(state.stars[2 * index], state.stars[2 * index + 1], state.angle, width, height)
}

function pick(px, py) {
  const [width, height] = size()
  for (const port of state.start.ports) {
    const [x, y] = screen(port.position, width, height)
    if ((x - px) ** 2 + (y - py) ** 2 < 2.5 * PICK_PX * PICK_PX) return port.position
  }
  return state.sky.nearest(px, py, state.angle, width, height, PICK_PX)
}

function drawOverlay() {
  const ratio = window.devicePixelRatio || 1
  const [width, height] = size()
  if (overlay.width !== Math.round(width * ratio) || overlay.height !== Math.round(height * ratio)) {
    overlay.width = Math.round(width * ratio)
    overlay.height = Math.round(height * ratio)
  }
  octx.setTransform(ratio, 0, 0, ratio, 0, 0)
  octx.clearRect(0, 0, width, height)
  for (const [k, { routes }] of state.routes.entries()) {
    octx.strokeStyle = FACTION_COLOURS[k % FACTION_COLOURS.length]
    octx.globalAlpha = 0.9
    octx.lineWidth = 2.2
    octx.shadowColor = octx.strokeStyle
    octx.shadowBlur = 8
    const bend = 0.18 * (k - (state.routes.length - 1) / 2)
    for (const route of routes) {
      octx.beginPath()
      let [px, py] = screen(route[0], width, height)
      octx.moveTo(px, py)
      for (const node of route.slice(1)) {
        const [x, y] = screen(node, width, height)
        octx.quadraticCurveTo((px + x) / 2 - (y - py) * bend, (py + y) / 2 + (x - px) * bend, x, y)
        ;[px, py] = [x, y]
      }
      octx.stroke()
    }
  }
  octx.globalAlpha = 1
  octx.shadowBlur = 0
  for (const port of state.start.ports) {
    const [x, y] = screen(port.position, width, height)
    octx.strokeStyle = port.position === state.port ? '#ffffff' : '#7ee0ff'
    octx.lineWidth = port.position === state.port ? 2.2 : 1.4
    octx.beginPath()
    octx.arc(x, y, 6, 0, Math.PI * 2)
    octx.stroke()
  }
  if (state.clicked !== undefined) {
    const [x, y] = screen(state.clicked, width, height)
    octx.strokeStyle = state.run?.end && !state.run.end.ok ? '#ff6b6b' : '#ff9ad5'
    octx.lineWidth = 2
    octx.beginPath()
    octx.arc(x, y, 8, 0, Math.PI * 2)
    octx.stroke()
  }
}

function frame(now) {
  const dt = Math.min(0.1, (now - state.last) / 1000)
  state.last = now
  if (!CALM.matches) state.angle += SPIN * dt
  if (state.sky) {
    state.sky.draw(state.angle, now / 1000)
    drawOverlay()
  }
  if (state.stale) {
    state.stale = false
    renderReach()
  }
  requestAnimationFrame(frame)
}

function drawChart() {
  const canvas = $('chart')
  const ratio = window.devicePixelRatio || 1
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
  }
  const g = canvas.getContext('2d')
  g.setTransform(ratio, 0, 0, ratio, 0, 0)
  g.clearRect(0, 0, width, height)
  const run = state.run
  if (!run) return
  const span = Math.max(run.end?.totalMs ?? 0, run.samples.at(-1)?.at ?? 0, 1)
  const x = at => 4 + ((width - 8) * at) / span
  const top = Math.max(run.peakRss, run.end?.peakRss ?? 0, run.limit, 1)
  const y = value => height - 6 - ((height - 14) * value) / top
  g.lineWidth = 1.6
  g.strokeStyle = '#8fd3ff'
  g.beginPath()
  run.samples.forEach((sample, at) => (at ? g.lineTo(x(sample.at), y(sample.rss)) : g.moveTo(x(sample.at), y(sample.rss))))
  g.stroke()
  g.strokeStyle = '#ff7cc6'
  g.beginPath()
  g.moveTo(x(0), height - 6)
  let lit = 0
  for (const chunk of run.chunks) {
    lit += chunk.nodes
    g.lineTo(x(chunk.at), height - 6 - ((height - 14) * lit) / state.sky.count)
  }
  g.stroke()
  if (run.end) {
    g.strokeStyle = '#f5d76e'
    g.setLineDash([4, 3])
    g.beginPath()
    g.moveTo(x(0), y(run.end.stats.held))
    g.lineTo(x(span), y(run.end.stats.held))
    g.stroke()
    g.setLineDash([])
  }
  if (run.firstChunkMs !== undefined) {
    g.fillStyle = 'rgba(255,255,255,.6)'
    g.fillRect(x(run.firstChunkMs), 4, 1, height - 10)
  }
}

function renderReach() {
  const run = state.run
  if (!run) return
  const share = (100 * run.lit) / state.sky.count
  const rows = [
    fact('from', `system ${escaped(run.name)}, ${run.direction === 'down' ? 'downstream' : 'upstream'}`),
    fact('systems lit', `${count(run.lit)} (${share.toFixed(1)}%)`),
    fact('chunks', count(run.chunks.length)),
    fact('first chunk', ms(run.firstChunkMs)),
  ]
  const { end } = run
  if (end) {
    rows.push(fact('total', ms(end.totalMs)), fact('engine', ms(end.stats.ms)))
    rows.push(fact('steps', `${count(end.stats.steps)} of ${count(run.budget)}`))
    rows.push(fact('engine held', `${bytes(end.stats.held)} of ${bytes(run.limit)}`, end.ok ? '' : 'bad'))
    rows.push(fact('built (cache)', bytes(end.stats.built)))
    rows.push(fact('server RSS', `${bytes(end.rssBefore)} → peak ${bytes(end.peakRss)}`))
    if (!end.ok) rows.push(fact('refused', escaped(end.error.message), 'bad'))
  }
  $('reach').innerHTML = rows.join('')
  drawChart()
}

function renderRecent() {
  $('recent').innerHTML =
    '<tr><th>from</th><th class="num">lit</th><th class="num">first</th><th class="num">total</th><th class="num">held</th><th class="num">RSS peak</th></tr>' +
    state.recent
      .map(run => {
        const lit = run.end.ok ? count(run.lit) : `<span class="bad">${escaped(failure(run.end.error))}</span>`
        return `<tr><td>${escaped(run.name)} ${run.direction === 'up' ? '↑' : '↓'}</td><td class="num">${lit}</td><td class="num">${ms(run.firstChunkMs)}</td><td class="num">${ms(run.end.totalMs)}</td><td class="num">${bytes(run.end.stats.held)}</td><td class="num">${bytes(run.end.peakRss)}</td></tr>`
      })
      .join('')
}

function limits() {
  const memory = $('memory').value === 'default' ? state.start.defaults.memoryLimit : Number($('memory').value)
  const budget = $('budget').value === 'default' ? state.start.defaults.budget : Number($('budget').value)
  return { memory, budget }
}

async function reach(index, direction) {
  state.controller?.abort()
  const controller = new AbortController()
  state.controller = controller
  const { memory, budget } = limits()
  const started = performance.now()
  const name = state.names(index)
  state.clicked = index
  state.routes = []
  state.sky.clear()
  const run = { name, direction, lit: 0, chunks: [], samples: [], peakRss: 0, limit: memory, budget }
  const action = ++state.action
  state.run = run
  badge(undefined)
  status('streaming', 'busy')
  renderReach()
  const [cx, cy] = [state.stars[2 * index], state.stars[2 * index + 1]]
  try {
    const query = new URLSearchParams({ size: String(state.start.target), star: String(index), direction: run.direction, memory: String(memory), budget: String(budget) })
    const response = await fetch(`api/reach?${query}`, { signal: controller.signal })
    if (!response.ok) throw new Error(await response.text())
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += value
      let from = 0
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n', from)) {
        const line = JSON.parse(buffer.slice(from, newline))
        from = newline + 1
        if (line.type === 'rss') {
          run.samples.push(line)
          run.peakRss = Math.max(run.peakRss, line.rss)
        }
        if (line.type === 'chunk') {
          const now = performance.now() / 1000
          const wave = (performance.now() - started) / 1000
          run.firstChunkMs ??= line.at
          run.chunks.push({ at: line.at, nodes: line.nodes.length })
          run.lit += line.nodes.length
          for (const node of line.nodes) {
            const distance = Math.hypot(state.stars[2 * node] - cx, state.stars[2 * node + 1] - cy)
            state.sky.light(node, CALM.matches ? now : Math.max(now, now - wave + distance / WAVE_PER_S))
          }
        }
        if (line.type === 'end') {
          run.end = line
          run.samples.push({ at: line.totalMs, rss: line.rss })
          state.recent.unshift(run)
          state.recent.length = Math.min(state.recent.length, 10)
          renderRecent()
          if (action === state.action) {
            if (line.ok) {
              badge(`${count(run.lit)} systems · first chunk ${ms(run.firstChunkMs)} · total ${ms(line.totalMs)} · held ${bytes(line.stats.held)}`, true)
              status('ready', 'on')
            } else {
              badge(`REFUSED · ${failure(line.error)} · ${limitText(line.error, line.stats.held, memory, budget)} after ${ms(line.stats.ms)}`)
              status('refused', 'bad')
            }
          }
        }
      }
      buffer = buffer.slice(from)
      state.stale = true
    }
    if (!run.end && action === state.action) {
      badge('ERROR · the stream ended without an answer')
      status('the stream ended without an answer', 'bad')
    }
  } catch (error) {
    if (!controller.signal.aborted && action === state.action) {
      badge(`ERROR · ${error.message}`)
      status(error.message, 'bad')
    }
  }
  if (state.controller === controller) state.controller = undefined
}

const NO_ROUTE = {
  unreachable: 'no route: no lane leads there from this port (lanes run outward)',
  blocked: 'no route: blocked for this faction',
}

function limitText(error, held, memory, budget) {
  if (error.kind === 'memory') return `held ${bytes(held)} of ${bytes(memory)}`
  if (error.kind === 'steps') return `budget ${count(budget)} steps`
  return error.message
}

async function fly(port, to) {
  const { memory, budget } = limits()
  $('flightAt').textContent = `${state.names(port)} → ${state.names(to)}`
  state.clicked = to
  state.routes = []
  const action = ++state.action
  state.flying?.abort()
  const flying = new AbortController()
  state.flying = flying
  status('counting routes', 'busy')
  const started = performance.now()
  let found
  try {
    const query = new URLSearchParams({ size: String(state.start.target), port: String(port), to: String(to), memory: String(memory), budget: String(budget) })
    const response = await fetch(`api/flight?${query}`, { signal: flying.signal })
    if (!response.ok) throw new Error(await response.text())
    found = await response.json()
  } catch (error) {
    if (flying.signal.aborted || action !== state.action) return
    $('flight').innerHTML = `<dl class="facts">${fact('error', escaped(error.message), 'bad')}</dl>`
    badge(`ERROR · ${error.message}`)
    status('error', 'bad')
    return
  }
  if (flying.signal.aborted || action !== state.action) return
  const wall = performance.now() - started
  const engine = found.stats.reduce((sum, stats) => sum + stats.ms, 0)
  const held = Math.max(...found.stats.map(stats => stats.held))
  if (!found.ok) {
    const refused = `${failure(found.error)} · ${limitText(found.error, held, memory, budget)}`
    $('flight').innerHTML = `<dl class="facts">${fact('refused', escaped(refused), 'bad')}</dl>`
    badge(`REFUSED · ${refused}`)
    status(`refused · ${failure(found.error)}`, 'bad')
    return
  }
  state.routes = found.factions
  const unreachable = found.factions.every(({ none }) => none === 'unreachable')
  const rows = unreachable
    ? `<p class="none">${escaped(NO_ROUTE.unreachable)}</p>`
    : found.factions
        .map(({ faction, count: routes, none }, k) => {
          const n = none ? `<span class="n bad">${escaped(NO_ROUTE[none])}</span>` : `<span class="n">${BigInt(routes).toLocaleString('en')} lane routes</span>`
          return `<div class="route"><span class="sw" style="background:${FACTION_COLOURS[k % FACTION_COLOURS.length]}"></span><span>${escaped(faction)}</span>${n}</div>`
        })
        .join('')
  $('flight').innerHTML = `${rows}<dl class="facts">${fact('engine', ms(engine))}${fact('round trip', ms(wall))}${fact('held', bytes(held))}${unreachable ? '' : fact('lane route', 'a distinct lane sequence, port to destination; a diverted lane counts as its own') + fact('drawn', 'the first 4 per faction, in path order')}</dl>`
  const open = found.factions.filter(({ none }) => !none).map(({ faction }) => faction)
  const outcome = unreachable
    ? `NO ROUTE · ${state.names(to)} is not downstream of ${state.names(port)}`
    : open.length
      ? `routes drawn for ${open.join(', ')}`
      : 'NO ROUTE · blocked for every faction based here'
  badge(outcome, open.length > 0)
  status(open.length ? 'ready' : 'no route', open.length ? 'on' : 'bad')
}

function selectPort(index) {
  state.port = index
  state.routes = []
  $('flightAt').textContent = `from ${state.names(index)}: click a lit star, or the port again to leave`
  $('flight').innerHTML = `<dl class="facts">${fact('factions here', escaped(state.start.ports.find(port => port.position === index).factions.join(', ')))}${fact('reachable', 'the systems lit from this port')}</dl>`
  reach(index, 'down')
}

function leaveFlight() {
  if (state.port === undefined) return
  state.flying?.abort()
  state.port = undefined
  state.routes = []
  $('flightAt').textContent = 'click a port'
  $('flight').innerHTML = ''
}

async function click(event) {
  if (state.loading || !state.sky) {
    status('the galaxy is still loading', 'busy')
    return
  }
  const rect = overlay.getBoundingClientRect()
  const index = pick(event.clientX - rect.left, event.clientY - rect.top)
  if (index === undefined) {
    const missed = `no star within ${PICK_PX} px of the click`
    badge(missed)
    status(missed, 'bad')
    return
  }
  const isPort = state.start.ports.some(port => port.position === index)
  if (isPort && state.port !== index) {
    selectPort(index)
    return
  }
  if (index === state.port) {
    leaveFlight()
    return
  }
  if (state.port !== undefined) {
    await fly(state.port, index)
    return
  }
  if (state.port === undefined) $('flightAt').textContent = 'click a port (cyan ring) to plan flights'
  reach(index, state.direction)
}

function renderOpening() {
  const { start } = state
  const { opening } = start
  $('docname').textContent = `${count(start.systems)} systems, ${bytes(start.bytes)}`
  $('opening').innerHTML = [
    fact('rings', count(start.ringSizes.length)),
    fact('document', bytes(start.bytes)),
    ...(opening.generateMs === undefined ? [] : [fact('streamed to disk', ms(opening.generateMs))]),
    fact('read', ms(opening.readMs)),
    fact('engine from bytes', ms(opening.engineMs)),
    fact('RSS added', bytes(opening.rssAfter - opening.rssBefore)),
    fact('memory limit (default)', bytes(start.defaults.memoryLimit)),
  ].join('')
  $('query').textContent = start.queries.join('\n')
  $('size').replaceChildren(...start.sizes.map(n => new Option(count(n), String(n), false, n === start.target)))
}

function namer(start) {
  const sizes = start.ringSizes
  return index => {
    let at = index
    for (let ring = sizes.length - 1; ring >= 0; ring--) {
      if (at < sizes[ring]) return `${ring}.${at}`
      at -= sizes[ring]
    }
    return String(index)
  }
}

// Commits the galaxy only once its stars are in hand, so the page never pairs one galaxy's ports with another's stars.
async function load(response) {
  const action = ++state.action
  state.controller?.abort()
  state.flying?.abort()
  state.loading = true
  try {
    if (!response.ok) throw new Error(await response.text())
    const start = await response.json()
    status('drawing stars', 'busy')
    const fetched = await fetch(`api/stars?size=${start.target}`)
    if (!fetched.ok) throw new Error(await fetched.text())
    const stars = new Float32Array(await fetched.arrayBuffer())
    if (action !== state.action) return
    state.start = start
    state.stars = stars
  } finally {
    if (action === state.action) state.loading = false
  }
  state.names = namer(state.start)
  state.sky?.dispose()
  state.sky = sky($('galaxy'), state.stars)
  state.run = undefined
  state.routes = []
  state.port = state.clicked = undefined
  state.recent = []
  renderOpening()
  renderRecent()
  $('reach').innerHTML = ''
  $('flight').innerHTML = ''
  $('flightAt').textContent = 'click a port'
  badge(undefined)
  status('ready', 'on')
}

overlay.addEventListener('click', click)
$('direction').addEventListener('click', event => {
  const button = event.target.closest('button')
  if (!button) return
  for (const each of $('direction').querySelectorAll('button')) each.setAttribute('aria-pressed', String(each === button))
  state.direction = button.dataset.value
  leaveFlight()
})
$('size').addEventListener('change', async () => {
  state.controller?.abort()
  state.flying?.abort()
  state.loading = true
  status(`opening ${count(Number($('size').value))} systems`, 'busy')
  try {
    await load(await fetch(`api/open?size=${$('size').value}`, { method: 'POST' }))
  } catch (error) {
    badge(`ERROR · ${error.message}`)
    status(error.message, 'bad')
    // A failed switch may leave the server on another galaxy than the page shows; take the server's.
    await fetch('api/start')
      .then(load)
      .catch(() => {
        state.loading = false
        if (state.start) $('size').value = String(state.start.target)
      })
  }
})

fetch('api/start')
  .then(load)
  .catch(error => status(error.message, 'bad'))
requestAnimationFrame(frame)
