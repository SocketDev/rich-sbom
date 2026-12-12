import { drawGauges } from './gauges.js'

const EASE_MS = 400
const calm = matchMedia('(prefers-reduced-motion: reduce)')

export default {
  draw(ctx, { width, height, frame, age }) {
    ctx.fillStyle = '#0d0a12'
    ctx.fillRect(0, 0, width, height)
    if (!frame) return
    const shown = calm.matches ? 1 : Math.min(1, age / EASE_MS)
    drawGauges(ctx, { x: 8, y: height * 0.3, width: width - 16, height: height * 0.6 }, frame, { shown, labels: false })
  },
  number(frame) {
    return [frame.error ? 'refused' : 'answered', frame.name]
  },
}
