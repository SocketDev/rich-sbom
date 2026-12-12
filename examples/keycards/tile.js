import { drawPlan, layout } from './plan.js'

let cached
let painted

// The gallery writes the live number over the top left.
const TOP = 34
const EDGE = 6

function planFor(setup, width, height) {
  if (cached?.setup !== setup || cached.width !== width || cached.height !== height) {
    cached = { setup, width, height, plan: layout(setup, width - 2 * EDGE, height - TOP - EDGE, { pad: 3 }) }
  }
  return cached.plan
}

// A frame's tint changes once a tick; the gallery draws every animation frame.
function paintedFor(setup, frame, width, height, dpr) {
  if (painted && painted.frame === frame && painted.setup === setup && painted.width === width && painted.height === height && painted.dpr === dpr) return painted.canvas
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0d1018'
  g.fillRect(0, 0, width, height)
  g.translate(EDGE, TOP)
  drawPlan(g, planFor(setup, width, height), frame?.masks ? new Map(frame.masks) : undefined, { line: 2 })
  painted = { setup, frame, width, height, dpr, canvas }
  return canvas
}

const zones = new WeakMap()

function zonesOf(setup) {
  if (!zones.has(setup)) zones.set(setup, new Set(setup.parents.filter(parent => parent >= 0)))
  return zones.get(setup)
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.drawImage(paintedFor(setup, frame, width, height, dpr), 0, 0, width, height)
    if (frame?.masks && age < 300) {
      ctx.fillStyle = `rgba(255, 255, 255, ${0.12 * (1 - age / 300)})`
      ctx.fillRect(EDGE, TOP, width - 2 * EDGE, height - TOP - EDGE)
    }
  },
  number(frame, setup) {
    if (frame.refused) return ['refused', frame.who]
    const within = zonesOf(setup)
    return [String(frame.masks.filter(([at]) => !within.has(at)).length), `rooms · ${frame.who}`]
  },
}
