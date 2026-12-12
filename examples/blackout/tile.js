const FADE_MS = 500

const layers = new WeakMap()

function layer(owner, width, height, dpr, paint) {
  const key = `${width}x${height}@${dpr}`
  const cached = layers.get(owner)
  if (cached?.key === key) return cached.canvas
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * dpr)), Math.max(1, Math.round(height * dpr)))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  paint(g)
  layers.set(owner, { key, canvas })
  return canvas
}

function dot(g, streets, k, size, width, height) {
  const [x, y] = place(streets[2 * k], streets[2 * k + 1], width, height)
  g.fillRect(x - size / 2, y - size / 2, size, size)
}

function litLayer(width, height, dpr, setup) {
  return layer(setup, width, height, dpr, g => {
    g.fillStyle = 'rgba(255,170,70,0.85)'
    for (let k = 0; k < setup.streets.length / 2; k++) dot(g, setup.streets, k, 1.8, width, height)
  })
}

function darkLayer(width, height, dpr, setup, frame) {
  return layer(frame, width, height, dpr, g => {
    g.fillStyle = 'rgb(40,46,58)'
    for (const k of frame.dark) dot(g, setup.streets, k, 2.8, width, height)
  })
}

function place(x, y, width, height) {
  const side = Math.min(width, height) * 0.94
  return [(width - side) / 2 + (x / 1000) * side, (height - side) / 2 + (y / 1000) * side]
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.fillStyle = '#06070b'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(litLayer(width, height, dpr, setup), 0, 0, width, height)
    if (!frame) return
    ctx.drawImage(darkLayer(width, height, dpr, setup, frame), 0, 0, width, height)
    const t = Math.min(1, age / FADE_MS)
    const [sx, sy, level] = setup.stations[frame.station]
    const [x, y] = place(sx, sy, width, height)
    ctx.strokeStyle = frame.refused ? '#ff3d7f' : `rgba(255,61,127,${1 - t * 0.5})`
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.arc(x, y, (level ? 9 : 6) + t * 8, 0, Math.PI * 2)
    ctx.stroke()
  },
  number(frame) {
    if (frame.refused) return ['refused', frame.refused]
    return [frame.homes.toLocaleString('en'), 'homes dark']
  },
}
