const $ = id => document.getElementById(id)

const PLAY_MS = 700
const SHUFFLE_MS = 700
const ENTER_MS = 35
const CALM = matchMedia('(prefers-reduced-motion: reduce)')

const state = { start: undefined, drift: 1, week: 0, layer: undefined, playing: false, nextPlay: 0, order: [], from: [], movedAt: 0, shownAt: 0, digest: undefined, brotli: undefined, inFlight: false, pending: undefined, epoch: 0, composing: false, shuffles: 0 }

const canvas = $('sheets')
const ctx = canvas.getContext('2d')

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

function sum(list) {
  return list.reduce((total, value) => total + value, 0)
}

function readout() {
  const { weeks, composed, timings, packages } = state.start
  const last = weeks.at(-1).bytes
  const apart = sum(weeks.map(week => week.bytes))
  const tiles = [
    tile('composed', ...bytes(composed.bytes), `${composed.records.toLocaleString('en')} records, ${packages} packages`, true),
    tile('vs one week', (composed.bytes / last).toFixed(2), '×', `one week ${text(bytes(last))}`),
    tile('vs all weeks apart', (composed.bytes / apart).toFixed(3), '×', `${weeks.length} weeks ${text(bytes(apart))}`),
  ]
  if (state.brotli) {
    tiles.push(tile('brotli 11', ...bytes(state.brotli.composed), `one ${text(bytes(state.brotli.last))}, apart ${text(bytes(state.brotli.sum))}`))
  }
  const layer = state.layer
  if (layer) {
    const parts = [layer.held, layer.added, layer.dropped]
    const failed = parts.find(part => !part.ok)
    const engine = sum(parts.map(part => part.stats.ms))
    tiles.push(
      failed
        ? tile('scrub, refused', '—', '', `<span class="err">${escaped(failed.error)}</span>`, true)
        : tile('scrub, engine time', ms(engine), 'ms', `3 queries, ${sum(parts.map(part => part.stats.steps)).toLocaleString('en')} steps`, true),
      tile('engine held', ...bytes(Math.max(...parts.map(part => part.stats.held))), `built ${text(bytes(sum(parts.map(part => part.stats.built))))}`),
      tile('server RSS', ...bytes(layer.memory.rss), `heap ${text(bytes(layer.memory.heapUsed))}`),
    )
  }
  if (state.digest) {
    tiles.push(tile('compose again', ms(state.digest.ms), 'ms', `${state.start.weeks.length} producers`))
  }
  tiles.push(tile('startup', ms(timings.snapshotsMs + timings.composeMs + timings.engineMs), 'ms', `compose ${ms(timings.composeMs)} ms, engine ${ms(timings.engineMs)} ms`))
  $('readout').innerHTML = tiles.join('')
}

function bars() {
  const { weeks, composed } = state.start
  const apart = sum(weeks.map(week => week.bytes))
  const row = (label, size, cls) =>
    `<span>${label}</span><span><span class="size ${cls}" style="display:block;width:${Math.max(0.3, (100 * size) / apart).toFixed(2)}%"></span></span><span class="num">${text(bytes(size))}</span>`
  $('bars').innerHTML = row(`${weeks.length} weeks apart`, apart, '') + row('composed', composed.bytes, 'hot') + row('one week', weeks.at(-1).bytes, 'one')
}

function digest() {
  const { composed } = state.start
  const again = state.digest
  if (!again) {
    $('digest').className = 'digest'
    $('digest').textContent = `sha256 ${composed.sha256}  (weeks in order)`
    return
  }
  $('digest').className = again.same && again.sha256 === composed.sha256 ? 'digest' : 'digest bad'
  $('digest').textContent = `sha256 ${again.sha256}  ${again.same ? '= in order, byte for byte' : '≠ the composed document'}  (weeks ${again.order.slice(0, 6).map(week => week + 1).join(', ')}, …)`
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  canvas.width = Math.round(rect.width * ratio)
  canvas.height = Math.round(rect.height * ratio)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
}

function sheet(x, y, width, depth, thickness, fill, edge) {
  const skew = depth * 0.9
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.lineTo(x + width, y)
  ctx.lineTo(x + width + skew, y - depth)
  ctx.lineTo(x + skew, y - depth)
  ctx.closePath()
  ctx.fillStyle = fill
  ctx.fill()
  ctx.strokeStyle = edge
  ctx.lineWidth = 1
  ctx.stroke()
  if (thickness > 0.5) {
    ctx.fillStyle = edge
    ctx.fillRect(x, y, width, thickness)
    ctx.beginPath()
    ctx.moveTo(x + width, y)
    ctx.lineTo(x + width + skew, y - depth)
    ctx.lineTo(x + width + skew, y - depth + thickness)
    ctx.lineTo(x + width, y + thickness)
    ctx.closePath()
    ctx.fill()
  }
}

function draw(now) {
  requestAnimationFrame(draw)
  if (!state.start) return
  const rect = canvas.getBoundingClientRect()
  const width = rect.width
  const height = rect.height
  ctx.clearRect(0, 0, width, height)
  const { weeks, composed } = state.start
  const apart = sum(weeks.map(week => week.bytes))
  const floor = height - 34
  const scale = (floor - 70) / apart
  const sheetWidth = width * 0.3
  const depth = Math.min(46, height * 0.12)
  const moving = CALM.matches ? 1 : Math.min(1, (now - state.movedAt) / SHUFFLE_MS)
  const eased = 1 - (1 - moving) ** 3
  const shown = CALM.matches ? weeks.length : Math.min(weeks.length, Math.floor((now - state.shownAt) / ENTER_MS))
  let below = 0
  const tops = new Map()
  for (const week of state.order) {
    const thickness = weeks[week].bytes * scale
    tops.set(week, below)
    below += thickness
  }
  const fromTops = new Map()
  below = 0
  for (const week of state.from) {
    fromTops.set(week, below)
    below += weeks[week].bytes * scale
  }
  for (let place = state.order.length - 1; place >= 0; place--) {
    const week = state.order[place]
    if (place >= shown) continue
    const top = (fromTops.get(week) ?? 0) * (1 - eased) + (tops.get(week) ?? 0) * eased
    const thickness = weeks[week].bytes * scale
    const hue = 250 + (110 * week) / weeks.length
    const hot = week === state.week
    sheet(
      40,
      floor - top - thickness,
      sheetWidth,
      depth,
      thickness,
      hot ? 'rgba(255,0,149,.85)' : `hsla(${hue},70%,62%,.30)`,
      hot ? '#ff0095' : `hsla(${hue},65%,45%,.55)`,
    )
  }
  const slab = composed.bytes * scale
  const glow = ctx.createLinearGradient(width * 0.58, 0, width * 0.58 + sheetWidth, 0)
  glow.addColorStop(0, 'rgba(255,0,149,.75)')
  glow.addColorStop(1, 'rgba(135,53,217,.75)')
  sheet(width * 0.58, floor - slab, sheetWidth, depth, slab, glow, 'rgba(255,0,149,.9)')
  const one = weeks.at(-1).bytes * scale
  ctx.fillStyle = getComputedStyle(document.body).color
  ctx.font = '600 14px Inter, system-ui, sans-serif'
  ctx.fillText(`${weeks.length} snapshots apart, ${text(bytes(apart))}`, 40, floor + 24)
  ctx.fillText(`composed, ${text(bytes(composed.bytes))}`, width * 0.58, floor + 24)
  ctx.font = '500 12px Inter, system-ui, sans-serif'
  ctx.fillText(`one week ${text(bytes(weeks.at(-1).bytes))} = ${one.toFixed(1)} px`, width * 0.58, floor - slab - depth - 10)
  if (state.playing && now >= state.nextPlay) {
    state.nextPlay = now + PLAY_MS
    pick((state.week + 1) % weeks.length)
  }
}

function changes(id, part, title) {
  $(`${id}Of`).textContent = part.ok ? `${title} (${part.ids.length})` : `${title}: refused`
  $(id).innerHTML = part.ok ? part.ids.map(name => `<li>${escaped(name.replace(/^pkg:npm\//, ''))}</li>`).join('') : `<li class="err">${escaped(part.error)}</li>`
}

async function pick(week) {
  state.week = week
  $('week').value = String(week)
  $('weekOut').textContent = state.start.weeks[week].name
  state.pending = week
  if (state.inFlight) return
  state.inFlight = true
  let failed
  while (state.pending !== undefined) {
    const asked = state.pending
    const { drift, epoch } = state
    state.pending = undefined
    try {
      const response = await fetch(`api/layer?drift=${drift}&week=${asked}`)
      if (!response.ok) throw new Error(await response.text())
      const layer = await response.json()
      if (epoch !== state.epoch) continue
      failed = undefined
      state.layer = layer
      changes('added', state.layer.added, `added in ${state.layer.name}`)
      changes('dropped', state.layer.dropped, 'dropped')
      readout()
    } catch (error) {
      if (epoch === state.epoch) failed = error
    }
  }
  state.inFlight = false
  if (failed) status(failed.message, 'bad')
  else if (!state.composing) status(state.playing ? 'playing' : 'live', 'on')
}

async function shuffle() {
  const { drift, epoch } = state
  const asked = ++state.shuffles
  const response = await fetch(`api/shuffle?drift=${drift}`, { method: 'POST' })
  if (!response.ok) throw new Error(await response.text())
  const shuffled = await response.json()
  if (epoch !== state.epoch || asked !== state.shuffles) return
  state.digest = shuffled
  state.from = state.order
  state.order = state.digest.order
  state.movedAt = performance.now()
  digest()
  readout()
}

async function load(drift) {
  status('composing', '')
  state.drift = drift
  const epoch = ++state.epoch
  state.composing = true
  const response = await fetch(`api/start?drift=${drift}`)
  if (!response.ok) throw new Error(await response.text())
  const start = await response.json()
  if (epoch !== state.epoch) return
  state.composing = false
  state.start = start
  if (!$('drift').options.length) {
    $('drift').innerHTML = start.bumps.map((bump, at) => `<option value="${at}"${at === drift ? ' selected' : ''}>${(bump * 100).toFixed(1)}% of packages a week</option>`).join('')
  }
  state.digest = undefined
  state.brotli = undefined
  state.layer = undefined
  state.order = state.start.weeks.map((_, week) => week)
  state.from = state.order
  state.shownAt = performance.now()
  $('week').max = String(state.start.weeks.length - 1)
  $('drifted').textContent = `${state.start.weeks.length} snapshots`
  $('query').textContent = JSON.stringify(state.start.queries, null, 2)
  bars()
  digest()
  readout()
  await pick(Math.min(state.week, state.start.weeks.length - 1))
  packedSizes(drift, epoch).catch(error => status(error.message, 'bad'))
}

async function packedSizes(drift, epoch) {
  const response = await fetch(`api/brotli?drift=${drift}`)
  if (!response.ok) throw new Error(await response.text())
  const packed = await response.json()
  if (epoch === state.epoch) {
    state.brotli = packed
    readout()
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
  resize()
  new ResizeObserver(resize).observe(canvas)
  $('drift').onchange = () => load(Number($('drift').value)).catch(error => status(error.message, 'bad'))
  $('week').oninput = () => pick(Number($('week').value))
  $('play').onclick = () => {
    state.playing = !state.playing
    $('play').setAttribute('aria-pressed', String(state.playing))
    $('play').textContent = state.playing ? 'Pause' : 'Play'
    status(state.playing ? 'playing' : 'live', 'on')
  }
  $('shuffle').onclick = () => shuffle().catch(error => status(error.message, 'bad'))
  requestAnimationFrame(draw)
  await load(1)
}

main().catch(error => status(error.message, 'bad'))
