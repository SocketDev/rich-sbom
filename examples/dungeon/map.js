export const KEY_COLOURS = { red: '#ff5d5d', blue: '#4fa3ff', gold: '#ffc94d' }

export function geometry({ levels, width: columns }, width, height, pad = 6) {
  const cw = (width - 2 * pad) / columns
  const ch = (height - 2 * pad) / levels
  const side = Math.max(2, Math.min(cw, ch) * 0.55)
  const at = room => [pad + ((room % columns) + 0.5) * cw, pad + (Math.floor(room / columns) + 0.5) * ch]
  return { at, side, cw, ch, pad, columns }
}

export function roomAt(geo, x, y, rooms) {
  const column = Math.floor((x - geo.pad) / geo.cw)
  const level = Math.floor((y - geo.pad) / geo.ch)
  const room = level * geo.columns + column
  return column >= 0 && column < geo.columns && rooms[room] ? room : undefined
}

export function drawMap(g, geo, { rooms, corridors, treasure }, colours) {
  g.strokeStyle = colours.corridor
  g.lineWidth = Math.max(1, geo.side * 0.18)
  g.beginPath()
  for (const [from, to] of corridors) {
    g.moveTo(...geo.at(from))
    g.lineTo(...geo.at(to))
  }
  g.stroke()
  rooms.forEach((room, at) => {
    const [x, y] = geo.at(at)
    g.fillStyle = room.door ? KEY_COLOURS[room.door] : at === treasure ? colours.treasure : colours.room
    g.fillRect(x - geo.side / 2, y - geo.side / 2, geo.side, geo.side)
  })
}

export function drawRooms(ctx, geo, rooms, colour, scale = 1) {
  const side = geo.side * scale
  ctx.fillStyle = colour
  for (const room of rooms) {
    const [x, y] = geo.at(room)
    ctx.fillRect(x - side / 2, y - side / 2, side, side)
  }
}

export function drawRoute(ctx, geo, route, colour) {
  ctx.strokeStyle = colour
  ctx.lineWidth = Math.max(2, geo.side * 0.35)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.beginPath()
  route.forEach((room, k) => (k ? ctx.lineTo : ctx.moveTo).call(ctx, ...geo.at(room)))
  ctx.stroke()
}
