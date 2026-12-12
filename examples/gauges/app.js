import { bytes, drawGauges } from './gauges.js'

const $ = id => document.getElementById(id)
const canvas = $('dials')
const ctx = canvas.getContext('2d')
const calm = matchMedia('(prefers-reduced-motion: reduce)')
const probe = document.body.appendChild(Object.assign(document.createElement('i'), { hidden: true }))
const EASE_MS = 500
const MAX_RUNS = 12

let last
let shownAt = 0
let asked = 0
let frame
let colours

// Canvas cannot parse light-dark(); the computed colour is resolved.
function css(name) {
  probe.style.color = `var(${name})`
  return getComputedStyle(probe).color
}

function limits() {
  return {
    budget: Math.round(10 ** Number($('budget').value)),
    timeLimitMs: Math.round(10 ** Number($('time').value)),
    memoryLimit: Math.round(2 ** Number($('memory').value)),
  }
}

function showLimits() {
  const { budget, timeLimitMs, memoryLimit } = limits()
  $('budget-out').textContent = budget.toLocaleString('en')
  $('time-out').textContent = `${timeLimitMs} ms`
  $('memory-out').textContent = bytes(memoryLimit)
}

function schedule() {
  frame ??= requestAnimationFrame(draw)
}

function draw(now) {
  frame = undefined
  const rect = canvas.getBoundingClientRect()
  const dpr = devicePixelRatio || 1
  if (canvas.width !== Math.round(rect.width * dpr)) canvas.width = Math.round(rect.width * dpr)
  if (canvas.height !== Math.round(rect.height * dpr)) canvas.height = Math.round(rect.height * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, rect.width, rect.height)
  if (!last) return
  const shown = calm.matches ? 1 : Math.min(1, (now - shownAt) / EASE_MS)
  colours ??= { ink: css('--ink'), mute: css('--mute'), track: css('--track'), fill: css('--accent'), refused: css('--refused') }
  drawGauges(ctx, { x: 0, y: 0, width: rect.width, height: rect.height }, last, { shown, colours })
  if (shown < 1) schedule()
}

function cell(text, className = '') {
  return Object.assign(document.createElement('td'), { textContent: text, className })
}

async function run(name, query, rows, chosen) {
  const mine = ++asked
  $('status').textContent = `running ${name}`
  const params = new URLSearchParams({ query, rows, budget: chosen.budget, time: chosen.timeLimitMs, memory: chosen.memoryLimit })
  let answer
  try {
    const response = await fetch(`api/run?${params}`)
    answer = response.ok ? await response.json() : { failed: await response.text() }
  } catch (error) {
    answer = { failed: error.message }
  }
  if (mine !== asked) return
  if (answer.failed !== undefined) {
    $('status').textContent = answer.failed
    return
  }
  last = answer
  shownAt = performance.now()
  schedule()
  $('status').textContent = last.error ? `refused: ${last.error.kind}` : 'answered'
  const row = document.createElement('tr')
  row.append(
    cell(name),
    cell(last.error ? `refused · ${last.error.kind}` : 'answered', last.error ? 'no' : ''),
    cell(last.stats.steps.toLocaleString('en')),
    cell(last.stats.ms.toFixed(1)),
    cell(bytes(last.stats.held)),
  )
  $('runs').prepend(row)
  while ($('runs').children.length > MAX_RUNS) $('runs').lastChild.remove()
}

const started = await fetch('api/start')
if (!started.ok) throw new Error(await started.text())
const start = await started.json()
const option = (value, text) => Object.assign(document.createElement('option'), { value, textContent: text })
$('query').replaceChildren(...start.queries.map(query => option(query, query)))
$('rows').replaceChildren(...start.rows.map(rows => option(rows, `${rows} rows`)))
$('presets').replaceChildren(
  ...start.presets.map(preset => {
    const button = Object.assign(document.createElement('button'), { className: 'btn', textContent: preset.name })
    button.addEventListener('click', () => run(preset.name, preset.query, preset.rows, preset.limits))
    return button
  }),
)
for (const id of ['budget', 'time', 'memory']) $(id).addEventListener('input', showLimits)
$('run').addEventListener('click', () => run(`${$('query').value}, ${$('rows').value} rows`, $('query').value, $('rows').value, limits()))
new ResizeObserver(schedule).observe(canvas)
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  colours = undefined
  schedule()
})
showLimits()
$('status').textContent = 'pick a run'
