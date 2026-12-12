import { LINE_COLORS, centreOf, chainOf, drawFan, geometry, layout, parentsOf, slotAt } from './fan.js'

const $ = id => document.getElementById(id)
const DARK = matchMedia('(prefers-color-scheme: dark)')

const state = { start: undefined, centre: undefined, parents: new Map(), counts: new Map(), slots: [], geo: undefined, rings: undefined, wanted: undefined, hovered: -1, lines: undefined, linesAsked: 0, inFlight: false }

const canvas = $('fan')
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
  return String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function big(value) {
  const digits = value.toString()
  return digits.length > 15 ? `${digits[0]}.${digits.slice(1, 4)}×10^${digits.length - 1}` : value.toLocaleString('en')
}

function status(value, kind) {
  $('status').textContent = value
  $('live').className = `live ${kind}`
}

function tile(k, v, unit, s, hot) {
  return `<div class="tile${hot ? ' hot' : ''}"><div class="k">${k}</div><div class="v">${v}${unit ? `<small>${unit}</small>` : ''}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`
}

function nameOf(person) {
  const [id, label] = state.start.people[person]
  return label ?? id
}

function dark() {
  const chosen = document.documentElement.dataset.theme
  return chosen ? chosen === 'dark' : DARK.matches
}

function readout() {
  const { bytes: size, people, report, timings } = state.start
  const tiles = [tile('document', ...bytes(size), `${people.length.toLocaleString('en')} people, ${report.edges.toLocaleString('en')} parent links`)]
  const centre = state.centre
  if (centre) {
    const runs = Object.values(centre.runs)
    const refused = runs.find(run => run.error)
    const most = [...state.counts.values()].reduce((top, value) => (value > top ? value : top), 0n)
    tiles.push(
      tile('ancestors', state.counts.size.toLocaleString('en'), '', `${centre.links.length.toLocaleString('en')} parent links above`),
      tile('most lines to one', big(most), '', 'exact, any size', true),
      refused
        ? tile('refused', '—', '', `<span class="err">${escaped(refused.error)}</span>`)
        : tile('engine time', ms(runs.reduce((sum, run) => sum + run.stats.ms, 0)), 'ms', `count ${ms(centre.runs.count.stats.ms)} ms, graph ${ms(centre.runs.graph.stats.ms)} ms`, true),
      tile('engine held', ...bytes(Math.max(...runs.map(run => run.stats.held))), `${runs.reduce((sum, run) => sum + run.stats.steps, 0).toLocaleString('en')} steps`),
      tile('caveat', (centre.caveat.unresolved + centre.caveat.incomplete).toLocaleString('en'), 'people', `${centre.caveat.incomplete} with parents not listed, ${centre.caveat.unresolved} who may have more`),
      tile('server RSS', ...bytes(centre.memory.rss), `heap ${text(bytes(centre.memory.heapUsed))}`),
    )
  }
  if (state.lines) {
    tiles.push(tile('lines', ms(state.lines.run.stats.ms), 'ms', `first ${state.lines.paths.length} of ${big(state.counts.get(state.lines.ancestor) ?? 0n)}`))
  }
  tiles.push(tile('startup', ms(timings.loadMs + timings.engineMs), 'ms', `engine ${ms(timings.engineMs)} ms`))
  $('readout').innerHTML = tiles.join('')
}

function facts() {
  const r = state.start.report
  const rows = [
    ['seed', r.seed],
    ['people', r.people],
    ['generations above the heir', r.generations],
    ['parent links', r.edges],
    ['parents unrecorded, flagged incomplete', r.incomplete],
    ['two fathers recorded, kept', r.twoFathers],
    ['two mothers recorded, kept', r.twoMothers],
    ['father and mother of one child', r.fatherAndMother],
    ['father of one, mother of another', r.bothRoles],
  ]
  $('facts').innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${v.toLocaleString('en')}</b></div>`).join('')
  $('houses').innerHTML = state.start.houses.map(({ name, realm, colour, crest }) => `<li><i style="background:${colour}"></i><span>${name}</span><code>${escaped(crest)}, ${escaped(realm)}</code></li>`).join('')
}

function houseOf(person) {
  const house = state.start.people[person][3]
  return house === null ? undefined : state.start.houses[house]
}

function colourOf(person) {
  return houseOf(person)?.colour
}

function chronicle() {
  const noted = [...new Set(state.slots.map(slot => slot.person))].filter(person => state.start.people[person][5] !== null)
  noted.sort((a, b) => state.start.people[a][4] - state.start.people[b][4] || a - b)
  $('chronicle').innerHTML = noted.length
    ? noted.slice(0, 12).map(person => `<li data-person="${person}"><span>${escaped(state.start.people[person][5])}</span></li>`).join('')
    : '<li><span>No union of note within these rings.</span></li>'
}

function resize() {
  const rect = canvas.getBoundingClientRect()
  const ratio = window.devicePixelRatio || 1
  canvas.width = Math.round(rect.width * ratio)
  canvas.height = Math.round(rect.height * ratio)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  state.geo = geometry(rect.width, rect.height, state.rings)
  draw()
}

function relayout() {
  if (!state.centre) return
  state.slots = layout(state.parents, state.centre.person, state.rings)
  chronicle()
  state.geo = geometry(canvas.getBoundingClientRect().width, canvas.getBoundingClientRect().height, state.rings)
  draw()
}

function draw() {
  if (!state.geo) return
  const rect = canvas.getBoundingClientRect()
  ctx.clearRect(0, 0, rect.width, rect.height)
  if (!state.slots.length) return
  const hot = new Set()
  const hovered = state.slots[state.hovered]
  if (hovered) hot.add(hovered.person)
  drawFan(ctx, state.geo, state.slots, { counts: state.counts, hot, rings: state.rings, dark: dark(), colourOf })
  if (state.lines) {
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    state.lines.paths.forEach((path, index) => {
      const chain = chainOf(state.slots, path)
      ctx.beginPath()
      chain.forEach((slot, at) => {
        const [x, y] = centreOf(state.geo, state.slots[slot])
        if (at) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      })
      ctx.strokeStyle = LINE_COLORS[index % LINE_COLORS.length]
      ctx.lineWidth = 3.5
      ctx.shadowColor = ctx.strokeStyle
      ctx.shadowBlur = 8
      ctx.stroke()
      ctx.shadowBlur = 0
    })
  }
  ctx.fillStyle = dark() ? '#1a1014' : '#3a2a10'
  ctx.font = '600 12px Inter, system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const label = nameOf(state.centre.person)
  ctx.fillText(label.length > 18 ? `${label.slice(0, 17)}…` : label, state.geo.cx, state.geo.cy, state.geo.core * 1.9)
}

function hover(slot) {
  state.hovered = slot
  draw()
  const at = state.slots[slot]
  if (!at) {
    $('hover').textContent = `Point at an ancestor to see how many lines of descent lead to them; click one to draw the first ${state.start.k}, again to centre on them.`
    return
  }
  const [id, label, flag, , era, noted] = state.start.people[at.person]
  const house = houseOf(at.person)
  const lines = at.ring === 0 ? undefined : state.counts.get(at.person)
  const shown = state.slots.filter(other => other.person === at.person).length
  const caveat = flag === 2 ? ' Their parents are not recorded.' : flag === 1 ? ' They may have parents not recorded.' : ''
  const of = house ? ` of House ${escaped(house.name)}, ${escaped(house.crest)}, ${escaped(house.realm)}` : ', of no house'
  $('hover').innerHTML = `<b>${escaped(label ?? id)}</b>${of}; born in ${escaped(state.start.eras[era])}. Ring ${at.ring}.${
    lines === undefined ? '' : ` <b>${big(lines)}</b> line${lines === 1n ? '' : 's'} of descent from ${escaped(nameOf(state.centre.person))}; ${shown} within these rings.`
  }${caveat}${noted ? ` <i>${escaped(noted)}</i>` : ''}`
}

function stale() {
  return !state.centre || state.centre.person !== state.wanted || state.centre.rings !== state.rings
}

async function centreOn(person) {
  state.wanted = person
  if (state.inFlight) return
  state.inFlight = true
  status('asking', '')
  try {
    while (stale()) await ask(state.wanted, state.rings)
    status('live', 'on')
  } catch (error) {
    status(error.message, 'bad')
  } finally {
    state.inFlight = false
  }
}

async function ask(person, rings) {
  const response = await fetch(`api/centre?person=${person}&rings=${rings}`)
  if (!response.ok) throw new Error(await response.text())
  const centre = await response.json()
  state.centre = centre
  state.lines = undefined
  state.linesAsked++
  state.counts = new Map(centre.counts.map(([ancestor, count]) => [ancestor, BigInt(count)]))
  state.parents = parentsOf(centre.links, centre.person, centre.own)
  $('who').textContent = nameOf(person)
  $('whoNote').textContent = state.start.people[person][0]
  const top = [...state.counts].slice(0, 14)
  $('repeated').innerHTML = top.map(([ancestor, count]) => `<li data-person="${ancestor}"><i style="background:${colourOf(ancestor) ?? 'transparent'}"></i><span>${escaped(nameOf(ancestor))}</span><code>${big(count)}</code></li>`).join('')
  relayout()
  readout()
}

async function linesTo(ancestor) {
  const asked = ++state.linesAsked
  const response = await fetch(`api/lines?person=${state.centre.person}&ancestor=${ancestor}`)
  if (!response.ok) throw new Error(await response.text())
  const found = await response.json()
  if (asked !== state.linesAsked) return
  state.lines = found
  if (state.lines.run.error) status(state.lines.run.error, 'bad')
  draw()
  readout()
}

function find() {
  const query = $('find').value.trim().toLowerCase()
  if (!query) {
    $('found').innerHTML = ''
    return
  }
  const hits = []
  for (const [person, [id, label]] of state.start.people.entries()) {
    if (id.toLowerCase() === query || (label ?? '').toLowerCase().includes(query)) hits.push(person)
    if (hits.length === 30) break
  }
  $('found').innerHTML = hits.map(person => `<li data-person="${person}"><span>${escaped(nameOf(person))}</span><code>${escaped(state.start.people[person][0])}</code></li>`).join('')
}

function theme() {
  for (const button of $('theme').querySelectorAll('button')) {
    button.onclick = () => {
      const chosen = button.dataset.theme
      if (chosen === 'auto') delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = chosen
      for (const other of $('theme').querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button))
      draw()
    }
  }
}

async function main() {
  theme()
  const response = await fetch('api/start')
  if (!response.ok) throw new Error(await response.text())
  state.start = await response.json()
  $('count').textContent = `${state.start.people.length.toLocaleString('en')} people`
  $('query').textContent = JSON.stringify(state.start.queries, null, 2)
  const rings = $('rings')
  rings.min = String(state.start.rings.min)
  rings.max = String(state.start.rings.max)
  rings.value = String(state.start.rings.shown)
  state.rings = state.start.rings.shown
  $('ringsOut').textContent = String(state.rings)
  hover(-1)
  facts()
  readout()
  resize()
  new ResizeObserver(resize).observe(canvas)
  DARK.onchange = draw
  canvas.onpointermove = event => {
    const rect = canvas.getBoundingClientRect()
    const slot = state.geo ? slotAt(state.slots, state.geo, event.clientX - rect.left, event.clientY - rect.top) : -1
    if (slot !== state.hovered) hover(slot)
  }
  canvas.onpointerleave = () => hover(-1)
  canvas.onclick = () => {
    const slot = state.slots[state.hovered]
    if (!slot) return
    if (slot.ring > 0 && state.lines?.ancestor !== slot.person) linesTo(slot.person).catch(error => status(error.message, 'bad'))
    else centreOn(slot.person)
  }
  $('rings').oninput = () => {
    state.rings = Number($('rings').value)
    $('ringsOut').textContent = String(state.rings)
    relayout()
    centreOn(state.wanted)
  }
  $('find').oninput = find
  for (const list of [$('found'), $('repeated'), $('chronicle')]) {
    list.onclick = event => {
      const item = event.target.closest('li')
      if (!item) return
      const person = Number(item.dataset.person)
      if (list === $('repeated')) linesTo(person).catch(error => status(error.message, 'bad'))
      else centreOn(person)
    }
  }
  await centreOn(state.start.centre)
}

main().catch(error => status(error.message, 'bad'))
