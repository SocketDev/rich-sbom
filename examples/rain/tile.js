import { riverOf, riverRgb, terrainPixels } from './land.js'

let ground

function groundOf(setup) {
  if (ground?.setup === setup) return ground.canvas
  const { width, height, heights } = setup
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d').putImageData(new ImageData(terrainPixels(width, height, heights), width, height), 0, 0)
  ground = { setup, canvas }
  return canvas
}

let layer

function layerOf(setup, frame) {
  if (layer?.frame === frame) return layer
  const { width, height } = setup
  const image = new ImageData(width, height)
  const pixels = image.data
  for (const cell of setup.storms[frame.storm]) {
    pixels[cell * 4 + 3] = 70
  }
  const top = Math.log1p(Math.max(1, ...frame.counts))
  frame.cells.forEach((cell, k) => {
    const s = riverOf(Math.log1p(frame.counts[k]) / top)
    if (s <= 0.01) return
    const [r, g, b] = riverRgb(s)
    const o = cell * 4
    pixels[o] = r
    pixels[o + 1] = g
    pixels[o + 2] = b
    pixels[o + 3] = Math.min(255, 320 * s)
  })
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d').putImageData(image, 0, 0)
  const next = new Map()
  const steps = setup.steps[frame.storm]
  for (let at = 0; at < steps.length; at += 2) next.set(steps[at], steps[at + 1])
  layer = { frame, canvas, next }
  return layer
}

export default {
  draw(ctx, { width, height, setup, frame, age, now }) {
    ctx.imageSmoothingEnabled = true
    ctx.fillStyle = '#0e2238'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(groundOf(setup), 0, 0, width, height)
    if (!frame || frame.refused) return
    const { canvas, next } = layerOf(setup, frame)
    ctx.globalAlpha = Math.min(1, age / 400)
    ctx.drawImage(canvas, 0, 0, width, height)
    ctx.globalAlpha = 1
    const sx = width / setup.width
    const sy = height / setup.height
    const rained = setup.storms[frame.storm]
    ctx.strokeStyle = 'rgba(205,225,255,.45)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let k = 0; k < 28; k++) {
      const cell = rained[(k * 131 + Math.floor(now / 700)) % rained.length]
      const fall = ((now / 500 + k * 0.37) % 1) * 18
      const x = ((cell % setup.width) + 0.5) * sx
      const y = (Math.floor(cell / setup.width) + 0.5) * sy - 18 + fall
      ctx.moveTo(x, y)
      ctx.lineTo(x + 1, y - 6)
    }
    ctx.stroke()
    ctx.fillStyle = '#e8f6ff'
    for (let k = 0; k < 36; k++) {
      let cell = rained[(k * 97) % rained.length]
      const hops = Math.floor(age / 90 + k * 3) % 40
      for (let hop = 0; hop < hops && next.has(cell); hop++) cell = next.get(cell)
      if (cell < 0) continue
      ctx.fillRect(((cell % setup.width) + 0.2) * sx, (Math.floor(cell / setup.width) + 0.2) * sy, 2.5, 2.5)
    }
  },
  number(frame) {
    if (!frame || frame.refused) return ['refused', '']
    return [frame.sea.toLocaleString('en'), 'wet cells reach the sea']
  },
}
