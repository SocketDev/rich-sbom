const TOP = 40
const PAD = 12
let layer

function bytes(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} MB`
  return `${(n / 1e3).toFixed(0)} kB`
}

function geometry(setup, width, height) {
  const apart = setup.weeks.reduce((sum, size) => sum + size, 0)
  const scale = (height - TOP - PAD) / apart
  const column = (width - 3 * PAD) / 2
  return { scale, column, pile: PAD, slab: 2 * PAD + column, floor: height - PAD }
}

function layerOf(setup, width, height, dpr) {
  if (layer?.setup === setup && layer.width === width && layer.height === height && layer.dpr === dpr) return layer.canvas
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0b0912'
  g.fillRect(0, 0, width, height)
  const { scale, column, pile, slab, floor } = geometry(setup, width, height)
  let y = floor
  setup.weeks.forEach((size, week) => {
    const h = size * scale
    g.fillStyle = week % 2 ? '#5b4a8a' : '#6f5ca6'
    g.fillRect(pile, y - h, column * 0.6, h)
    y -= h
  })
  const h = setup.composed * scale
  g.fillStyle = '#c08cff'
  g.fillRect(slab, floor - h, column, h)
  layer = { setup, width, height, dpr, canvas }
  return canvas
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.drawImage(layerOf(setup, width, height, dpr), 0, 0, width, height)
    if (!frame) return
    const { scale, column, pile, floor } = geometry(setup, width, height)
    const below = setup.weeks.slice(0, frame.week).reduce((sum, size) => sum + size, 0)
    const h = Math.max(2, setup.weeks[frame.week] * scale)
    const y = floor - below * scale - h
    ctx.globalAlpha = Math.max(0.4, 1 - age / 2000)
    ctx.fillStyle = '#ff2aa8'
    ctx.fillRect(pile, y, column * 0.6, h)
    const most = Math.max(1, frame.held ?? 1)
    const reach = column * 0.4 - 4
    ctx.fillStyle = '#3ecf8e'
    ctx.fillRect(pile + column * 0.6 + 4, y - 3, (reach * (frame.added ?? 0)) / most + 2, 3)
    ctx.fillStyle = '#ff5c5c'
    ctx.fillRect(pile + column * 0.6 + 4, y + h, (reach * (frame.dropped ?? 0)) / most + 2, 3)
    ctx.globalAlpha = 1
  },
  number(frame, setup) {
    if (frame.held === null) return ['refused', frame.name]
    return [bytes(setup.composed), `${setup.weeks.length} weeks · ${frame.name} adds ${frame.added ?? '?'}, drops ${frame.dropped ?? '?'}`]
  },
}
