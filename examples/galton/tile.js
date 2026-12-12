import { drawBars, drawBends, drawPegs, geometry, shares } from './board.js'

const EASE_MS = 500
const calm = matchMedia('(prefers-reduced-motion: reduce)')

let pegs
let shown = { frame: undefined, from: [], to: [] }

function pegsOf(rows, width, height, dpr) {
  if (pegs?.width === width && pegs.height === height && pegs.dpr === dpr) return pegs
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0d0a12'
  g.fillRect(0, 0, width, height)
  const geo = geometry(rows, width, height)
  drawPegs(g, geo, '#4d3f52')
  pegs = { width, height, dpr, canvas, geo }
  return pegs
}

function fullest(counts) {
  const values = counts.map(BigInt)
  const total = values.reduce((a, b) => a + b, 0n)
  const most = values.reduce((a, b) => (b > a ? b : a), 0n)
  return total === 0n ? 0 : Number((most * 10_000n) / total) / 100
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    const { canvas, geo } = pegsOf(setup.rows, width, height, dpr)
    ctx.drawImage(canvas, 0, 0, width, height)
    if (!frame?.counts.length) return
    if (shown.frame !== frame) shown = { frame, from: shown.to, to: shares(frame.counts) }
    const t = calm.matches ? 1 : Math.min(1, age / EASE_MS)
    drawBars(ctx, geo, shown.to.map((to, at) => (shown.from[at] ?? 0) + (to - (shown.from[at] ?? 0)) * t), '#ff5cb8')
    drawBends(ctx, geo, frame.bent, '#ffd166')
  },
  number(frame) {
    if (frame.error) return ['refused', frame.error]
    return [`${fullest(frame.counts).toFixed(1)}%`, 'in the fullest bin']
  },
}
