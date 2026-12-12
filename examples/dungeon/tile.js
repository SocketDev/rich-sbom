import { drawMap, drawRooms, drawRoute, geometry } from './map.js'

const COLOURS = { corridor: '#2f2535', room: '#3a2f45', treasure: '#f3eee9' }

let base

function baseOf(setup, width, height, dpr) {
  if (base?.width === width && base.height === height && base.dpr === dpr) return base
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0d0a12'
  g.fillRect(0, 0, width, height)
  const geo = geometry(setup.size, width, height)
  drawMap(g, geo, setup, COLOURS)
  base = { width, height, dpr, canvas, geo }
  return base
}

export default {
  draw(ctx, { width, height, dpr, setup, frame }) {
    const { canvas, geo } = baseOf(setup, width, height, dpr)
    ctx.drawImage(canvas, 0, 0, width, height)
    if (!frame) return
    drawRooms(ctx, geo, frame.reached, 'rgba(255, 92, 184, 0.35)', 1.25)
    drawRoute(ctx, geo, frame.route, '#ff5cb8')
    if (frame.place !== undefined) {
      drawRooms(ctx, geo, frame.dropped, 'rgba(255, 77, 77, 0.85)', 1.1)
      drawRooms(ctx, geo, [frame.place], '#ff4d4d', 1.6)
    }
  },
  number(frame) {
    if (frame.place !== undefined) return [String(frame.dropped.length), `rooms ${frame.hero} loses if one caves in`]
    return [frame.routes, `routes for ${frame.hero} to the treasure`]
  },
}
