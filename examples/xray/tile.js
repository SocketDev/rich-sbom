import { LIT, PALETTE } from './palette.js'

const GAP = 10
const TOP = 36
let layer

function bytes(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`
  return `${n} B`
}

function geometry(setup, width, height) {
  const rows = Math.ceil(Math.max(setup.micro.cells.length, setup.bom.cells.length) / setup.columns)
  const size = Math.max(1, Math.min((width - 3 * GAP) / (2 * setup.columns), (height - TOP - GAP) / rows))
  const left = (width - 2 * setup.columns * size - GAP) / 2
  return { size, sides: [['micro', left], ['bom', left + setup.columns * size + GAP]] }
}

function layerOf(setup, width, height, dpr) {
  if (layer?.setup === setup && layer.width === width && layer.height === height && layer.dpr === dpr) return layer.canvas
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0b0912'
  g.fillRect(0, 0, width, height)
  const { size, sides } = geometry(setup, width, height)
  for (const [name, left] of sides) {
    setup[name].cells.forEach((tinted, cell) => {
      g.fillStyle = PALETTE[setup.tints[tinted]][0]
      g.fillRect(left + (cell % setup.columns) * size, TOP + Math.floor(cell / setup.columns) * size, size - 0.5, size - 0.5)
    })
  }
  layer = { setup, width, height, dpr, canvas }
  return canvas
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.drawImage(layerOf(setup, width, height, dpr), 0, 0, width, height)
    if (!frame?.ok) return
    const { size, sides } = geometry(setup, width, height)
    ctx.fillStyle = 'rgba(11, 9, 18, 0.55)'
    for (const [name, left] of sides) {
      const rows = Math.ceil(setup[name].cells.length / setup.columns)
      ctx.fillRect(left, TOP, setup.columns * size, rows * size)
    }
    ctx.globalAlpha = Math.max(0.35, 1 - age / 2500)
    ctx.fillStyle = LIT
    for (const [name, left] of sides) {
      for (const [first, last] of frame[name]) {
        for (let cell = first; cell <= last; cell++) {
          ctx.fillRect(left + (cell % setup.columns) * size, TOP + Math.floor(cell / setup.columns) * size, size, size)
        }
      }
    }
    ctx.globalAlpha = 1
  },
  number(frame) {
    return frame.ok ? [bytes(frame.microBytes), `read · ${bytes(frame.bomBytes)} in CycloneDX`] : ['refused', 'why']
  },
}
