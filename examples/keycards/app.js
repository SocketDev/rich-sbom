import { SCOPE_COLOURS, drawPlan, layout, placeAt, rectOf } from './plan.js'

const $ = id => document.getElementById(id)
const LISTED = 300

const state = {
  site: 'building',
  cross: 'matching',
  setup: undefined,
  plan: undefined,
  width: 0,
  height: 0,
  masks: undefined,
  person: undefined,
  room: -1,
  pinned: undefined,
  relation: undefined,
  last: undefined,
  memory: undefined,
  asked: 0,
  asking: undefined,
}

const canvas = $('plan')
const ctx = canvas.getContext('2d')

function bytes(n) {
  if (n >= 1e9) return [(n / 1e9).toFixed(2), 'GB']
  if (n >= 1e6) return [(n / 1e6).toFixed(2), 'MB']
  if (n >= 1e3) return [(n / 1e3).toFixed(1), 'kB']
  return [String(n), 'B']
}

function ms(n) {
  return n < 1 ? n.toFixed(3) : n < 10 ? n.toFixed(2) : n.toFixed(1)
}

function count(n) {
  return n.toLocaleString('en')
}

function escaped(text) {
  return String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
}

function status(text, kind) {
  $('status').textContent = text
  $('live').className = `live ${kind}`
}

// An answer for a site or crossing rule no longer shown is dropped; the start answer holds both crossings.
async function api(path, params) {
  const { site, cross } = state
  const query = new URLSearchParams({ site, cross, ...params })
  const response = await fetch(`api/${path}?${query}`)
  if (state.site !== site || (path !== 'start' && state.cross !== cross)) return undefined
  if (!response.ok) throw new Error(await response.text())
  return response.json()
}

function chips(mask) {
  return `<span class="chips">${state.setup.scopes
    .map((scope, bit) => (mask & (1 << bit) ? `<span class="chip" style="background:${SCOPE_COLOURS[bit]}">${scope}</span>` : ''))
    .join('')}</span>`
}

function refusal(run) {
  return run?.error ? `<span class="bad">refused · ${escaped(run.error.kind)}</span>` : ''
}

function tile(k, v, unit, s) {
  return `<div class="tile"><div class="k">${k}</div><div class="v">${v}<small>${unit ?? ''}</small></div><div class="s">${s ?? ''}</div></div>`
}

function readout() {
  const { setup, relation, last, memory } = state
  if (!setup) return
  const [db, du] = bytes(setup.bytes)
  const tiles = [tile('Document', db, du, `${count(setup.places.length)} places · ${count(setup.people.length)} people`)]
  if (relation) {
    const [rb, ru] = bytes(relation.jsonBytes)
    tiles.push(
      tile('Person × room → scopes', count(relation.pairs), 'pairs', refusal(relation.run) || `${count(relation.triples)} (person, room, scope)`),
      tile('The relation as JSON', rb, ru, `${(relation.jsonBytes / setup.bytes).toFixed(1)} × the document`),
      tile('Relation query', ms(relation.run.ms), 'ms', `${count(relation.run.steps)} steps · held ${bytes(relation.run.held).join(' ')}`),
    )
  }
  if (last) {
    const runs = last.runs ?? [last.run]
    const total = runs.reduce((sum, run) => sum + run.ms, 0)
    const held = Math.max(...runs.map(run => run.held))
    const refused = runs.find(run => run.error)
    tiles.push(
      tile('Last hover', ms(total), 'ms', refused ? refusal(refused) : `${runs.length} ${runs.length === 1 ? 'query' : 'queries'} · ${count(runs.reduce((sum, run) => sum + run.steps, 0))} steps`),
      tile('Held', ...bytes(held), `limit ${bytes(setup.defaultMemoryLimit).join(' ')}`),
    )
  }
  if (memory) tiles.push(tile('Server RSS', ...bytes(memory.rss), `heap ${bytes(memory.heapUsed).join(' ')}`))
  tiles.push(tile('Built', ms(setup.timings.writeMs + setup.timings.validateMs + setup.timings.engineMs), 'ms', `write ${ms(setup.timings.writeMs)} · validate ${ms(setup.timings.validateMs)} · engine ${ms(setup.timings.engineMs)}`))
  $('readout').innerHTML = tiles.join('')
}

function resize() {
  const box = canvas.getBoundingClientRect()
  const ratio = devicePixelRatio || 1
  canvas.width = Math.round(box.width * ratio)
  canvas.height = Math.round(box.height * ratio)
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  state.width = box.width
  state.height = box.height
  if (state.setup) {
    const building = state.site === 'building'
    state.plan = layout(state.setup, box.width, box.height, building ? { pad: 6, header: 18 } : { pad: 1 })
  }
  draw()
}

function label(text, x, y, w, size, colour) {
  ctx.font = `600 ${size}px Inter, system-ui, sans-serif`
  if (ctx.measureText(text).width > w - 6) return
  ctx.fillStyle = colour
  ctx.fillText(text, x + 4, y)
}

function draw() {
  ctx.fillStyle = '#0d1018'
  ctx.fillRect(0, 0, state.width, state.height)
  const { plan, setup } = state
  if (!plan) return
  drawPlan(ctx, plan, state.masks, { highlight: state.room, dim: Boolean(state.masks), line: state.site === 'building' ? 2 : 1 })
  if (state.site !== 'building') return
  ctx.textBaseline = 'middle'
  setup.places.forEach((name, at) => {
    const [x, y, w, h] = rectOf(plan, at)
    if (plan.children[at].length) label(name, x, y + 11, w, 12, '#aab4c8')
    else label(name, x, y + h / 2, w, 11, state.masks?.get(at) ? '#0d1018' : '#c9d1e0')
  })
}

function legend() {
  $('legend').innerHTML = state.setup.scopes.map((scope, bit) => `<span><span class="sw" style="background:${SCOPE_COLOURS[bit]}"></span>${scope}</span>`).join('')
}

function people() {
  const find = $('find').value.trim().toLowerCase()
  const all = state.setup.people
  const matched = find ? all.filter(([name, team]) => name.toLowerCase().includes(find) || team.toLowerCase().includes(find)) : all
  $('peopleCount').textContent = count(all.length)
  $('people').innerHTML =
    matched
      .slice(0, LISTED)
      .map(([name, team]) => `<li data-name="${escaped(name)}" class="${state.person === name ? 'on' : ''}"><span>${escaped(name)}</span><span class="team">${escaped(team)}</span></li>`)
      .join('') + (matched.length > LISTED ? `<li class="more">and ${count(matched.length - LISTED)} more; type to find them</li>` : '')
}

async function showPerson(name) {
  if (!name) return
  state.asking = `person ${name}`
  const asked = ++state.asked
  const answer = await api('person', { who: name })
  if (!answer || asked !== state.asked) return
  state.person = name
  state.room = -1
  state.masks = new Map(answer.masks)
  state.last = answer
  state.memory = answer.memory
  const team = state.setup.people.find(([each]) => each === name)?.[1] ?? ''
  const leaves = answer.masks.filter(([at]) => !state.plan.children[at].length)
  const by = state.setup.scopes.map((scope, bit) => `${chips(1 << bit)} ${count(leaves.filter(([, mask]) => mask & (1 << bit)).length)}`)
  $('who').innerHTML = `<h4>${escaped(name)}</h4><p>${escaped(team)} · ${refusal(answer.run) || `${count(leaves.length)} rooms`}</p><p>${by.join(' &nbsp; ')}</p>`
  for (const li of $('people').children) li.classList.toggle('on', li.dataset.name === name)
  readout()
  draw()
}

function route({ scope, names }) {
  const bit = state.setup.scopes.indexOf(scope)
  return `<div class="route">${chips(1 << bit)} ${names.map(escaped).join(' <span class="arrow">▸</span> ')}</div>`
}

async function showRoom(at) {
  state.asking = `room ${at}`
  const asked = ++state.asked
  const name = state.setup.places[at]
  const answer = await api('room', { name })
  if (!answer || asked !== state.asked) return
  state.room = at
  state.last = answer
  state.memory = answer.memory
  const refused = answer.runs.find(run => run.error)
  const grants = answer.grants
    .map(
      grant =>
        `<li>${chips(grant.mask)} <span class="names">${grant.people.map(escaped).join(', ')}${grant.more ? ` and ${count(grant.more)} more` : ''}</span>` +
        ` <span class="names">· ${grant.total} route${grant.total === '1' ? '' : 's'} from their ${escaped(grant.scope)} grant</span>${grant.routes.map(route).join('')}</li>`,
    )
    .join('')
  $('who').innerHTML =
    `<h4>${escaped(name)}</h4><p>${refused ? refusal(refused) : `${count(answer.people)} people may do something here`}</p>` +
    `<ul class="grants">${grants || (refused ? '' : '<li>No one’s card opens it.</li>')}</ul>`
  readout()
  draw()
}

async function loadSite() {
  status(state.site === 'campus' ? 'building the campus' : 'loading', '')
  state.asked++
  const setup = await api('start')
  if (!setup) return
  state.setup = setup
  state.relation = undefined
  state.last = undefined
  state.masks = undefined
  state.person = undefined
  state.room = -1
  state.pinned = undefined
  showQueries()
  legend()
  people()
  resize()
  await loadRelation()
  status(state.site, 'on')
  await showPerson(state.setup.people[0]?.[0])
}

function showQueries() {
  $('query').textContent = Object.entries(state.setup.queries[state.cross])
    .map(([name, query]) => `// ${name}\n${JSON.stringify(query)}`)
    .join('\n\n')
}

async function loadRelation() {
  const relation = await api('relation')
  if (!relation) return
  state.relation = relation
  state.memory = relation.memory
  readout()
}

function segment(id, key, onChange) {
  $(id).addEventListener('click', async event => {
    const button = event.target.closest('button')
    if (!button || state[key] === button.dataset[key]) return
    const press = chosen => {
      for (const each of $(id).querySelectorAll('button')) each.setAttribute('aria-pressed', String(each.dataset[key] === chosen))
      state[key] = chosen
    }
    const before = state[key]
    press(button.dataset[key])
    await onChange().catch(error => {
      if (state[key] === button.dataset[key]) press(before)
      fail(error)
    })
  })
}

function fail(error) {
  status(error.message, 'bad')
}

segment('site', 'site', loadSite)
segment('cross', 'cross', async () => {
  if (state.setup) showQueries()
  await loadRelation()
  if (state.room >= 0) await showRoom(state.room)
  else await showPerson(state.person)
})

$('find').addEventListener('input', people)
$('people').addEventListener('pointerover', event => {
  const li = event.target.closest('li[data-name]')
  if (li && !state.pinned && state.asking !== `person ${li.dataset.name}`) showPerson(li.dataset.name).catch(fail)
})
$('people').addEventListener('click', event => {
  const li = event.target.closest('li[data-name]')
  if (!li) return
  state.pinned = state.pinned?.person === li.dataset.name ? undefined : { person: li.dataset.name }
  showPerson(li.dataset.name).catch(fail)
})

function roomUnder(event) {
  const box = canvas.getBoundingClientRect()
  return state.plan ? placeAt(state.plan, event.clientX - box.left, event.clientY - box.top) : -1
}

canvas.addEventListener('pointermove', event => {
  if (state.pinned) return
  const at = roomUnder(event)
  if (at >= 0 && state.asking !== `room ${at}`) showRoom(at).catch(fail)
})
canvas.addEventListener('click', event => {
  const at = roomUnder(event)
  state.pinned = at < 0 || state.pinned?.room === at ? undefined : { room: at }
  if (at >= 0) showRoom(at).catch(fail)
})

new ResizeObserver(resize).observe(canvas)
loadSite().catch(fail)
