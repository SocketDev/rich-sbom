import { KEY_COLOURS, drawMap, drawRooms, drawRoute, geometry, roomAt } from './map.js'

const $ = id => document.getElementById(id)
const canvas = $('map')
const ctx = canvas.getContext('2d')
const probe = document.body.appendChild(Object.assign(document.createElement('i'), { hidden: true }))

const state = { setup: undefined, hero: undefined, place: undefined, explored: undefined, asked: 0, width: 0, height: 0 }

// Canvas cannot parse light-dark(); the computed colour is resolved.
function css(name) {
  probe.style.color = `var(${name})`
  return getComputedStyle(probe).color
}

function ms(n) {
  return n < 1 ? n.toFixed(3) : n.toFixed(2)
}

function card(k, v, s) {
  const node = document.createElement('div')
  node.className = 'card'
  for (const [cls, text] of [['k', k], ['v', v], ['s', s]]) node.append(Object.assign(document.createElement('div'), { className: cls, textContent: text }))
  return node
}

function nameOf(room) {
  const { level, column } = state.setup.rooms[room]
  return `room ${level}.${column}`
}

function draw() {
  if (!state.setup) return
  const geo = geometry(state.setup.size, state.width, state.height, 12)
  ctx.clearRect(0, 0, state.width, state.height)
  drawMap(ctx, geo, state.setup, { corridor: css('--corridor'), room: css('--room'), treasure: css('--treasure') })
  const explored = state.explored
  if (!explored) return
  ctx.globalAlpha = 0.45
  drawRooms(ctx, geo, explored.reached, css('--accent'), 1.3)
  ctx.globalAlpha = 1
  drawRoute(ctx, geo, explored.route, css('--focus'))
  if (explored.place !== undefined) {
    drawRooms(ctx, geo, explored.dropped, css('--lost'), 1.1)
    ctx.strokeStyle = css('--lost')
    ctx.lineWidth = 3
    const [x, y] = geo.at(explored.place)
    ctx.strokeRect(x - geo.side, y - geo.side, geo.side * 2, geo.side * 2)
  }
}

async function exploreNow() {
  const asked = ++state.asked
  const params = new URLSearchParams({ hero: state.hero })
  if (state.place !== undefined) params.set('place', state.place)
  try {
    const response = await fetch(`api/explore?${params}`)
    if (!response.ok) throw new Error(await response.text())
    const explored = await response.json()
    if (asked !== state.asked) return
    state.explored = explored
    const total = explored.stats.reduce((sum, stats) => sum + stats.ms, 0)
    const steps = explored.stats.reduce((sum, stats) => sum + stats.steps, 0)
    $('status').textContent = explored.refused.length ? `refused: ${explored.refused.join(', ')}` : `${explored.stats.length} queries`
    $('status').classList.toggle('bad', explored.refused.length > 0)
    $('readout').replaceChildren(
      card('Routes to the treasure', /^\d+$/.test(explored.routes) ? BigInt(explored.routes).toLocaleString('en') : explored.routes, 'count, exact'),
      card('Rooms reached', String(explored.reached.length), `of ${state.setup.rooms.length}`),
      card('Shortest route', `${explored.route.length} rooms`, 'shortest, k = 1'),
      card('Engine', `${ms(total)} ms`, `${steps.toLocaleString('en')} steps`),
      card('Document', `${(state.setup.bytes / 1024).toFixed(1)} KiB`, `${state.setup.rooms.length} rooms`),
    )
    $('said').textContent =
      explored.place === undefined
        ? 'Click a room.'
        : !explored.reached.includes(explored.place)
          ? `${explored.hero} never gets inside ${nameOf(explored.place)}.`
          : explored.dropped.length
            ? `If ${nameOf(explored.place)} caves in, ${explored.hero} loses ${explored.dropped.length} rooms: ${explored.dropped.map(nameOf).join(', ')}.`
            : `${explored.hero} can go round ${nameOf(explored.place)}: no room is lost.`
    draw()
  } catch (error) {
    if (asked !== state.asked) return
    $('status').textContent = error.message
    $('status').classList.add('bad')
  }
}

function pick(hero) {
  state.hero = hero.name
  for (const button of $('heroes').children) button.setAttribute('aria-pressed', String(button.textContent === hero.name))
  $('keys').replaceChildren(
    ...(hero.keys.length
      ? hero.keys.map(key => {
          const label = document.createElement('span')
          label.append(Object.assign(document.createElement('i'), { style: `background:${KEY_COLOURS[key]}` }), `${key} key`)
          return label
        })
      : ['no keys']),
  )
  exploreNow()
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

canvas.addEventListener('click', event => {
  if (!state.setup) return
  const rect = canvas.getBoundingClientRect()
  const room = roomAt(geometry(state.setup.size, state.width, state.height, 12), event.clientX - rect.left, event.clientY - rect.top, state.setup.rooms)
  state.place = room === state.place ? undefined : room
  exploreNow()
})

const started = await fetch('api/start')
if (!started.ok) throw new Error(await started.text())
state.setup = await started.json()
$('heroes').replaceChildren(
  ...state.setup.heroes.map(hero => {
    const button = Object.assign(document.createElement('button'), { className: 'btn', textContent: hero.name })
    button.addEventListener('click', () => pick(hero))
    return button
  }),
)
new ResizeObserver(resize).observe(canvas)
pick(state.setup.heroes[0])
