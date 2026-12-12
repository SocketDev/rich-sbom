const SPIN = 0.05
const WAVE_PER_S = 1.2
const CALM = matchMedia('(prefers-reduced-motion: reduce)')

let field

function fieldOf(setup, size, dpr) {
  if (field?.size === size && field.dpr === dpr && field.setup === setup) return field.canvas
  const canvas = new OffscreenCanvas(Math.ceil(size * dpr), Math.ceil(size * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  const half = size / 2
  const { grid, points } = setup
  g.fillStyle = 'rgba(170, 190, 255, 0.55)'
  for (let k = 0; k < points.length; k += 2) {
    g.fillRect(half + (points[k] / grid) * half - 0.5, half + (points[k + 1] / grid) * half - 0.5, 1, 1)
  }
  field = { size, dpr, setup, canvas }
  return canvas
}

export default {
  draw(ctx, { width, height, dpr, now, setup, frame, age }) {
    ctx.fillStyle = '#05060d'
    ctx.fillRect(0, 0, width, height)
    const size = Math.ceil(Math.min(width, height) * 0.98)
    const half = size / 2
    const angle = CALM.matches ? 0 : (now / 1000) * SPIN
    ctx.save()
    ctx.translate(width / 2, height / 2)
    ctx.scale(1, 0.62)
    ctx.rotate(angle)
    ctx.drawImage(fieldOf(setup, size, dpr), -half, -half, size, size)
    if (frame?.nodes) {
      const { grid, points } = setup
      const sx = points[2 * frame.star] / grid
      const sy = points[2 * frame.star + 1] / grid
      // Reduced motion draws only when a frame arrives, so the whole answer shows at once.
      const front = CALM.matches ? Infinity : (age / 1000) * WAVE_PER_S
      const fade = CALM.matches ? 1 : Math.max(0.25, 1 - age / 1800)
      ctx.fillStyle = `rgba(255, 196, 110, ${fade})`
      for (const at of frame.nodes) {
        const x = points[2 * at] / grid
        const y = points[2 * at + 1] / grid
        if (Math.hypot(x - sx, y - sy) > front) continue
        ctx.fillRect(x * half - 1, y * half - 1, 2.2, 2.2)
      }
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.arc(sx * half, sy * half, 3.5, 0, 2 * Math.PI)
      ctx.fill()
    }
    ctx.restore()
  },
  number(frame) {
    if (frame.refused) return ['refused', frame.refused]
    return [frame.nodes.length.toLocaleString('en'), 'systems reached']
  },
}
