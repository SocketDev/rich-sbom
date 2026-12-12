let placed

// As the full view lays packages out.
function place(setup, width, height, dpr) {
  if (placed?.width === width && placed.height === height && placed.dpr === dpr) return placed
  const n = setup.band.length
  const bands = []
  setup.band.forEach((band, at) => (bands[band] ??= []).push(at))
  for (const band of bands) band?.sort((a, b) => setup.rank[a] - setup.rank[b])
  const pad = 6
  let s = Math.max(2, Math.sqrt(((width - 2 * pad) * (height - 2 * pad)) / n) * 0.9)
  let dots = []
  for (let tries = 0; tries < 12; tries++) {
    const rows = Math.max(1, Math.floor((height - 2 * pad) / s))
    const gap = Math.min(8, s * 2)
    let x = pad
    dots = new Array(n)
    for (const band of bands) {
      if (!band) continue
      const cols = Math.ceil(band.length / rows)
      const here = Math.ceil(band.length / cols)
      const top = pad + (height - 2 * pad - here * s) / 2
      band.forEach((p, k) => (dots[p] = [x + Math.floor(k / here) * s + s / 2, top + (k % here) * s + s / 2]))
      x += cols * s + gap
    }
    if (x - gap <= width - pad || s <= 2) break
    s = Math.max(2, s * 0.95)
  }
  const base = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = base.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#4d3f52'
  const r = Math.max(1, s * 0.6)
  for (const [x, y] of dots) g.fillRect(x - r / 2, y - r / 2, r, r)
  placed = { width, height, dpr, dots, base, r }
  return placed
}

function paint(ctx, dots, list, colour, r) {
  ctx.fillStyle = colour
  for (const at of list ?? []) {
    const [x, y] = dots[at]
    ctx.fillRect(x - r / 2 - 0.5, y - r / 2 - 0.5, r + 1, r + 1)
  }
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.fillStyle = '#17121a'
    ctx.fillRect(0, 0, width, height)
    const { dots, base, r } = place(setup, width, height, dpr)
    ctx.drawImage(base, 0, 0, width, height)
    if (!frame) return
    ctx.globalAlpha = 0.6
    ctx.fillStyle = '#17121a'
    ctx.fillRect(0, 0, width, height)
    ctx.globalAlpha = Math.max(0.5, 1 - age / 1500)
    paint(ctx, dots, frame.bringsIn, '#b794f6', r)
    paint(ctx, dots, frame.dependents, '#ff6cc0', r)
    paint(ctx, dots, frame.dropped, '#38bdf8', r)
    ctx.globalAlpha = 1
    const [x, y] = dots[frame.pkg]
    ctx.strokeStyle = '#ff0095'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(x, y, 7, 0, Math.PI * 2)
    ctx.stroke()
  },
  number(_frame, _setup, tick) {
    return [`${tick.ms.toFixed(1)} ms`, 'per hover']
  },
}
