const DIALS = [
  { stat: 'steps', limit: 'budget', refused: 'steps', label: 'steps', format: n => compact(n) },
  { stat: 'ms', limit: 'timeLimitMs', refused: 'time', label: 'time', format: n => `${n < 10 ? n.toFixed(1) : Math.round(n)} ms` },
  { stat: 'held', limit: 'memoryLimit', refused: 'memory', label: 'held', format: n => bytes(n) },
]

const COLOURS = { ink: '#f3eee9', mute: '#8a7f8f', track: '#352a3a', fill: '#ff5cb8', refused: '#ff4d4d' }

export function compact(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}G`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

export function bytes(n) {
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(1)} MiB`
  if (n >= 2 ** 10) return `${(n / 2 ** 10).toFixed(1)} KiB`
  return `${Math.round(n)} B`
}

// `run` is a run's `{ stats, limits, error? }`; `shown` eases the dials in, from 0 to 1; without labels, only the dials.
export function drawGauges(ctx, { x, y, width, height }, run, { shown = 1, labels = true, colours = COLOURS } = {}) {
  const cell = width / DIALS.length
  const dials = labels ? height * 0.78 : height
  const r = Math.max(4, Math.min(cell * 0.42, dials * (labels ? 0.62 : 0.85)))
  const cy = y + r + (dials - r * (labels ? 1.55 : 1.1)) / 2
  ctx.save()
  ctx.lineCap = 'round'
  ctx.textAlign = 'center'
  DIALS.forEach((dial, k) => {
    const cx = x + cell * (k + 0.5)
    const limit = run.limits[dial.limit]
    const value = run.stats[dial.stat]
    const part = Math.min(1, value / limit) * Math.max(0, Math.min(1, shown))
    const refused = run.error?.kind === dial.refused
    ctx.lineWidth = Math.max(3, r * 0.22)
    ctx.strokeStyle = colours.track
    ctx.beginPath()
    ctx.arc(cx, cy, r, Math.PI, 2 * Math.PI)
    ctx.stroke()
    ctx.strokeStyle = refused ? colours.refused : colours.fill
    ctx.beginPath()
    ctx.arc(cx, cy, r, Math.PI, Math.PI * (1 + part))
    ctx.stroke()
    if (!labels) return
    ctx.fillStyle = refused ? colours.refused : colours.ink
    ctx.font = `600 ${Math.max(10, r * 0.34)}px Inter, system-ui, sans-serif`
    ctx.fillText(dial.format(value), cx, cy - r * 0.05)
    ctx.fillStyle = colours.mute
    ctx.font = `${Math.max(9, r * 0.24)}px Inter, system-ui, sans-serif`
    ctx.fillText(`${dial.label} of ${dial.format(limit)}`, cx, cy + r * 0.42)
  })
  if (run.error && labels) stamp(ctx, { x, y: y + dials, width, height: height - dials }, `REFUSED · ${run.error.kind}`, colours.refused)
  ctx.restore()
}

function stamp(ctx, { x, y, width, height }, text, colour) {
  const size = Math.max(10, Math.min(height * 0.55, width / (text.length * 0.9)))
  ctx.save()
  ctx.translate(x + width / 2, y + height / 2)
  ctx.rotate(-0.04)
  ctx.font = `800 ${size}px Inter, system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const w = ctx.measureText(text).width + size
  ctx.strokeStyle = colour
  ctx.fillStyle = colour
  ctx.lineWidth = Math.max(2, size * 0.12)
  ctx.globalAlpha = 0.9
  ctx.strokeRect(-w / 2, -size * 0.75, w, size * 1.5)
  ctx.fillText(text, 0, 0)
  ctx.restore()
}
