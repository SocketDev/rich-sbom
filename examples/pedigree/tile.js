import { LINE_COLORS, centreOf, chainOf, drawFan, geometry, layout, parentsOf } from './fan.js'

let layer

function big(value) {
  const digits = String(value)
  return digits.length > 9 ? `${digits[0]}.${digits.slice(1, 3)}e${digits.length - 1}` : Number(digits).toLocaleString('en')
}

function fanOf(setup, width, height, dpr) {
  if (layer?.setup === setup && layer.width === width && layer.height === height && layer.dpr === dpr) return layer
  const slots = layout(parentsOf(setup.links, setup.centre, setup.own), setup.centre, setup.rings)
  const geo = geometry(width, height, setup.rings)
  const counts = new Map(setup.counts.map(([ancestor, count]) => [ancestor, BigInt(count)]))
  const colours = new Map(setup.colours)
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0b0912'
  g.fillRect(0, 0, width, height)
  drawFan(g, geo, slots, { counts, hot: new Set(), rings: setup.rings, dark: true, colourOf: person => colours.get(person) })
  layer = { setup, width, height, dpr, canvas, slots, geo }
  return layer
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    const { canvas, slots, geo } = fanOf(setup, width, height, dpr)
    ctx.drawImage(canvas, 0, 0, width, height)
    if (!frame || frame.error) return
    const ancestor = setup.repeated[frame.at].person
    ctx.globalAlpha = Math.max(0.5, 1 - age / 3000)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 2
    frame.paths.forEach((path, index) => {
      ctx.beginPath()
      chainOf(slots, path).forEach((slot, at) => {
        const [x, y] = centreOf(geo, slots[slot])
        if (at) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      })
      ctx.strokeStyle = LINE_COLORS[index % LINE_COLORS.length]
      ctx.stroke()
    })
    ctx.fillStyle = '#ff2aa8'
    for (const slot of slots) {
      if (slot.person !== ancestor) continue
      const [x, y] = centreOf(geo, slot)
      ctx.beginPath()
      ctx.arc(x, y, 3, 0, 2 * Math.PI)
      ctx.fill()
    }
    ctx.globalAlpha = 1
  },
  number(frame, setup) {
    const { label, count } = setup.repeated[frame.at]
    if (frame.error) return ['refused', label ?? '']
    return [big(count), `lines to ${label ?? 'one ancestor'}`]
  },
}
