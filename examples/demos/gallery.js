const MAX_LIVE = 8
const IDLE_FPS = 15
const SPARK_MS = 30_000
const RETRY_MS = 10_000
const MAX_DPR = 2
const MAX_ASKING = 4

const $ = id => document.getElementById(id)
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

function bytes(n) {
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(1)} GiB`
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(1)} MiB`
  return `${Math.round(n / 2 ** 10)} KiB`
}

// Few tile requests at once, so a full view's and the meter's requests find a free connection.
let asking = 0

function setText(node, text) {
  if (node.textContent !== String(text)) node.textContent = text
}

function el(tag, className, parent) {
  const node = document.createElement(tag)
  if (className) node.className = className
  parent?.append(node)
  return node
}

function tileOf(demo, grid) {
  const root = el('a', 'tile paused', grid)
  root.href = `/demos/${demo.id}`
  root.dataset.id = demo.id
  root.setAttribute('aria-label', `${demo.title}: open the full view`)
  const canvas = el('canvas', 'tv', root)
  const num = el('div', 'num', root)
  const pulse = el('i', 'pulse', num)
  const value = el('b', '', num)
  const unit = el('span', '', num)
  const badge = el('div', 'badge', root)
  const caption = el('div', 'tc', root)
  caption.append(demo.title)
  const ms = el('small', '', caption)
  const spark = el('canvas', '', caption)
  return {
    demo, root, canvas, ctx: canvas.getContext('2d'), value, unit, pulse, badge, ms, spark,
    visible: false, live: false, hovered: false,
    setup: undefined, setupAsked: false, missing: undefined, retryAt: 0,
    frame: undefined, frameAt: 0, pending: false, dueAt: 0, drawnAt: -Infinity, drawnFrame: null,
    samples: [], sparkAt: -Infinity,
  }
}

const sizes = new WeakMap()
const resized = new ResizeObserver(entries => {
  for (const entry of entries) sizes.set(entry.target, entry.contentRect)
})

function fit(canvas) {
  const dpr = Math.min(devicePixelRatio || 1, MAX_DPR)
  const { width = canvas.clientWidth, height = canvas.clientHeight } = sizes.get(canvas) ?? {}
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
  }
  return { width, height, dpr }
}

function drawSpark(tile, now) {
  tile.samples = tile.samples.filter(sample => now - sample.at < SPARK_MS)
  tile.sparkAt = now
  const { width, height, dpr } = fit(tile.spark)
  const ctx = tile.spark.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  const top = Math.max(1, ...tile.samples.map(sample => sample.ms))
  ctx.strokeStyle = '#ff5cb8'
  ctx.lineWidth = 1.2
  ctx.beginPath()
  tile.samples.forEach(({ at, ms }, k) => {
    const x = width - ((now - at) / SPARK_MS) * width
    const y = height - 1 - (ms / top) * (height - 2)
    if (k === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  })
  ctx.stroke()
}

function show(tile, text, kind = '') {
  setText(tile.badge, text)
  if (tile.badge.className !== `badge ${kind}`) tile.badge.className = `badge ${kind}`
}

function failed(tile, error) {
  tile.retryAt = performance.now() + RETRY_MS
  show(tile, 'failed', 'refused')
  console.error(tile.demo.id, error)
}

async function asked(tile, work) {
  tile.pending = true
  asking++
  try {
    await work()
  } catch (error) {
    failed(tile, error)
  } finally {
    tile.pending = false
    asking--
  }
}

async function askSetup(tile) {
  tile.setupAsked = true
  try {
    const response = await fetch(`/gallery/api/setup/${tile.demo.id}`)
    if (!response.ok) throw new Error(await response.text())
    const answer = await response.json()
    if (answer.missing) {
      tile.missing = answer.missing
      tile.value.textContent = 'needs data'
      tile.unit.textContent = answer.missing
    } else if (answer.deferred) {
      tile.setupAsked = false
      show(tile, 'waiting for the engine')
    } else {
      tile.setup = answer.setup
    }
  } catch (error) {
    tile.setupAsked = false
    failed(tile, error)
  }
}

async function askTick(tile, now) {
  tile.dueAt = now + tile.demo.everyMs
  try {
    const response = await fetch(`/gallery/api/tick/${tile.demo.id}`)
    if (!response.ok) throw new Error(await response.text())
    const ticked = await response.json()
    if (ticked.deferred) {
      show(tile, 'waiting for the engine')
      return
    }
    tile.frame = ticked.frame
    tile.frameAt = performance.now()
    tile.samples.push({ at: tile.frameAt, ms: ticked.ms })
    show(tile, ticked.refused.length ? `refused · ${ticked.refused[0]}` : '', ticked.refused.length ? 'refused' : '')
    const [value, unit] = tile.demo.tile.number(ticked.frame, tile.setup, ticked)
    setText(tile.value, value)
    setText(tile.unit, unit)
    setText(tile.ms, `${ticked.ms.toFixed(1)} ms`)
    drawSpark(tile, tile.frameAt)
    tile.pulse.classList.add('on')
    setTimeout(() => tile.pulse.classList.remove('on'), 120)
  } catch (error) {
    failed(tile, error)
  }
}

export function start(demos, { limits }) {
  const grid = $('grid')
  const tiles = demos.map(demo => tileOf(demo, grid))
  const byId = new Map(tiles.map(tile => [tile.demo.id, tile]))
  let viewing
  let frame
  let posted = Promise.resolve()

  const liveCount = $('live')
  const pausedCount = $('paused')
  $('held-limit').textContent = `of ${bytes(limits.memoryLimit)}`

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const tile = byId.get(entry.target.dataset.id)
      if (tile) tile.visible = entry.isIntersecting
    }
    schedule()
  })

  function decide() {
    let live = 0
    const now = performance.now()
    for (const tile of tiles) {
      const was = tile.live
      tile.live = !viewing && !document.hidden && tile.visible && !tile.missing && now >= tile.retryAt && live < MAX_LIVE
      if (tile.live) live++
      tile.root.classList.toggle('paused', !tile.live)
      if (now < tile.retryAt || tile.missing) continue
      if (!tile.live) show(tile, viewing ? 'paused' : tile.visible ? `paused · ${MAX_LIVE} live at most` : 'paused · offscreen')
      else if (!was) show(tile, '')
    }
    setText(liveCount, live)
    setText(pausedCount, tiles.length - live)
    return live
  }

  function loop(now) {
    frame = undefined
    if (decide() === 0) {
      if (tiles.some(tile => tile.retryAt > performance.now())) setTimeout(schedule, RETRY_MS)
      return
    }
    for (const tile of tiles) {
      if (!tile.live) continue
      const free = !tile.pending && asking < MAX_ASKING
      if (!tile.setupAsked && free) asked(tile, () => askSetup(tile))
      if (tile.setup === undefined) continue
      if (free && now >= tile.dueAt) asked(tile, () => askTick(tile, now))
      const fresh = tile.drawnFrame !== tile.frame
      const due = reducedMotion.matches ? fresh : tile.hovered || now - tile.drawnAt >= 1000 / IDLE_FPS
      if (!due) continue
      const { width, height, dpr } = fit(tile.canvas)
      tile.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      try {
        tile.demo.tile.draw(tile.ctx, { width, height, dpr, now, setup: tile.setup, frame: tile.frame, age: now - tile.frameAt })
      } catch (error) {
        failed(tile, error)
        continue
      }
      tile.drawnAt = now
      tile.drawnFrame = tile.frame
      if (now - tile.sparkAt >= 1000) drawSpark(tile, now)
    }
    schedule()
  }

  function schedule() {
    frame ??= requestAnimationFrame(loop)
  }

  function render(id) {
    const tile = byId.get(id)
    const view = $('view')
    if (tile) {
      viewing = id
      $('view-title').textContent = tile.demo.title
      view.querySelector('iframe')?.remove()
      const iframe = el('iframe', '', view)
      iframe.title = tile.demo.title
      iframe.addEventListener('load', () =>
        iframe.contentWindow?.addEventListener('keydown', event => {
          const typing = event.target instanceof iframe.contentWindow.HTMLElement && event.target.matches('input, textarea, select, [contenteditable]')
          if (event.key === 'Escape' && !event.defaultPrevented && !typing) back()
        }),
      )
      view.hidden = false
      grid.inert = true
      document.body.classList.add('viewing')
      iframe.focus()
    } else {
      const was = byId.get(viewing)
      viewing = undefined
      view.querySelector('iframe')?.remove()
      view.hidden = true
      grid.inert = false
      document.body.classList.remove('viewing')
      was?.root.focus({ preventScroll: true })
    }
    const body = viewing ?? ''
    posted = posted.then(() => fetch('/gallery/api/view', { method: 'POST', body })).catch(() => undefined)
    // The server must know the view is open before its first request, or it releases it after each one.
    const frame = view.querySelector('iframe')
    if (frame) posted.then(() => (frame.src = `/d/${id}/`))
    schedule()
  }

  function transition(change, tile) {
    if (!document.startViewTransition || reducedMotion.matches) return change()
    if (tile) tile.canvas.style.viewTransitionName = 'demo'
    const done = document.startViewTransition(() => {
      if (tile) tile.canvas.style.viewTransitionName = ''
      change()
    })
    done.finished.finally(() => {
      for (const each of tiles) each.canvas.style.viewTransitionName = ''
    })
  }

  function routed() {
    const match = location.pathname.match(/^\/demos\/([\w-]+)$/)
    return match && byId.has(match[1]) ? match[1] : undefined
  }

  function open(id) {
    history.pushState({ id }, '', `/demos/${id}`)
    transition(() => render(id), byId.get(id))
  }

  function back() {
    if (history.state?.id) history.back()
    else {
      history.replaceState(null, '', '/demos')
      transition(() => render(undefined))
    }
  }

  for (const tile of tiles) {
    observer.observe(tile.root)
    resized.observe(tile.canvas)
    resized.observe(tile.spark)
    tile.root.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      open(tile.demo.id)
    })
    tile.root.addEventListener('mouseenter', () => (tile.hovered = true))
    tile.root.addEventListener('mouseleave', () => (tile.hovered = false))
  }
  $('back').addEventListener('click', event => {
    event.preventDefault()
    back()
  })
  addEventListener('keydown', event => {
    if (event.key === 'Escape' && viewing) back()
  })
  addEventListener('popstate', () => {
    const id = routed()
    transition(() => render(id), id ? byId.get(id) : undefined)
  })
  document.addEventListener('visibilitychange', schedule)

  async function poll() {
    if (!document.hidden) {
      try {
        const meter = await (await fetch('/gallery/api/meter')).json()
        $('tiles-ms').textContent = meter.tiles.msPerSecond.toFixed(1)
        $('share').textContent = `share ${Math.round(meter.share.spent)}/${meter.share.ms}`
        $('view-ms').textContent = meter.view.msPerSecond.toFixed(1)
        $('qps').textContent = (meter.tiles.queriesPerSecond + meter.view.queriesPerSecond).toFixed(1)
        $('held').textContent = bytes(meter.tiles.held)
        $('rss').textContent = bytes(meter.rss)
      } catch (error) {
        console.error(error)
      }
    }
    setTimeout(poll, 1000)
  }

  const deepLinked = routed()
  if (deepLinked) render(deepLinked)
  poll()
  schedule()
}
