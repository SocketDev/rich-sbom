function place(x, y, width, height) {
  const side = Math.min(width, height) * 1.1
  return [(width - side) / 2 + (x / 1000) * side, (height - side) / 2 + (y / 1000) * side]
}

function along(path, setup, t, width, height) {
  const at = Math.min(path.length - 1, t * (path.length - 1))
  const k = Math.floor(at)
  const a = setup.stations[setup.stops[path[k]]]
  const b = setup.stations[setup.stops[path[Math.min(path.length - 1, k + 1)]]]
  const f = at - k
  return place(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, width, height)
}

const widthsByFrame = new WeakMap()

function widthsOf(setup, frame) {
  const cached = frame && widthsByFrame.get(frame)
  if (cached) return cached
  const busiest = setup.lines.map(() => 0)
  let most = 1
  for (const [line, , riders] of frame?.loads ?? []) {
    busiest[line] = Math.max(busiest[line], riders)
    most = Math.max(most, riders)
  }
  const widths = busiest.map(riders => 2 + 4 * Math.sqrt(riders / most))
  if (frame) widthsByFrame.set(frame, widths)
  return widths
}

export default {
  draw(ctx, { width, height, now, setup, frame }) {
    ctx.fillStyle = '#15171c'
    ctx.fillRect(0, 0, width, height)
    const widths = widthsOf(setup, frame)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    setup.lines.forEach((line, k) => {
      ctx.strokeStyle = line.colour
      ctx.lineWidth = widths[k]
      ctx.beginPath()
      for (let at = 0; at < line.points.length; at += 2) {
        const [x, y] = place(line.points[at], line.points[at + 1], width, height)
        if (at === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    })
    if (!frame) return
    ctx.fillStyle = '#ffffff'
    for (const [k, path] of frame.riders.entries()) {
      if (path.length < 2) continue
      const t = ((now / 6000 + k * 0.137) % 1)
      const [x, y] = along(path, setup, t, width, height)
      ctx.fillRect(x - 1.5, y - 1.5, 3, 3)
    }
    if (frame.closed >= 0) {
      const [sx, sy] = setup.stations[frame.closed]
      const [x, y] = place(sx, sy, width, height)
      ctx.fillStyle = '#ee352e'
      ctx.beginPath()
      ctx.arc(x, y, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 2.5
      ctx.beginPath()
      ctx.moveTo(x - 3.5, y - 3.5)
      ctx.lineTo(x + 3.5, y + 3.5)
      ctx.moveTo(x + 3.5, y - 3.5)
      ctx.lineTo(x - 3.5, y + 3.5)
      ctx.stroke()
    }
  },
  number(frame, setup, tick) {
    if (frame.refused) return ['refused', frame.refused]
    const rate = tick && tick.ms > 0 ? Math.round((tick.queries / tick.ms) * 1000) : 0
    return [rate.toLocaleString('en'), 'queries / s']
  },
}
