import { GEOMETRY, VIEW_BOX } from './track.js'

const COLOURS = { red: '#ff5470', blue: '#4aa8ff', green: '#4fd18b', amber: '#ffb547', purple: '#b794f6' }
const SPEED = 0.12
const [, , BOX_W, BOX_H] = VIEW_BOX.split(' ').map(Number)

const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
svg.setAttribute('width', '0')
svg.setAttribute('height', '0')
svg.style.position = 'absolute'
document.body.append(svg)

const shapes = new Map(
  Object.entries(GEOMETRY).map(([name, d]) => {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    svg.append(path)
    return [name, { path2d: new Path2D(d), element: path, length: path.getTotalLength() }]
  }),
)

function pointOn(names, distance) {
  for (const name of names) {
    const shape = shapes.get(name)
    if (!shape) continue
    if (distance <= shape.length) return shape.element.getPointAtLength(distance)
    distance -= shape.length
  }
  return undefined
}

let track
let routed

function trackOf(width, height, dpr) {
  if (track?.width === width && track.height === height && track.dpr === dpr) return track
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  const scale = Math.min(width / BOX_W, height / BOX_H)
  const dx = (width - BOX_W * scale) / 2
  const dy = (height - BOX_H * scale) / 2
  g.fillStyle = '#100c15'
  g.fillRect(0, 0, width, height)
  g.translate(dx, dy)
  g.scale(scale, scale)
  g.lineCap = 'round'
  g.strokeStyle = '#4a3b50'
  g.lineWidth = 16
  for (const { path2d } of shapes.values()) g.stroke(path2d)
  track = { width, height, dpr, canvas, scale, dx, dy }
  return track
}

function routesOf(setup, frame) {
  if (routed?.frame === frame) return routed.routes
  const routes = frame.routes.map(route => {
    const names = route.pieces.map(piece => setup.pieces[piece])
    return { names, loop: route.loop, total: names.reduce((sum, name) => sum + (shapes.get(name)?.length ?? 0), 0) }
  })
  routed = { frame, routes }
  return routes
}

export default {
  draw(ctx, { width, height, dpr, now, setup, frame }) {
    const { canvas, scale, dx, dy } = trackOf(width, height, dpr)
    ctx.drawImage(canvas, 0, 0, width, height)
    ctx.save()
    ctx.translate(dx, dy)
    ctx.scale(scale, scale)
    if (frame) {
      routesOf(setup, frame).forEach(({ names, loop, total }, at) => {
        if (!total) return
        const travelled = (now * SPEED + at * 400) % (loop ? total : total + 300)
        const point = pointOn(names, Math.min(travelled, total))
        if (!point) return
        ctx.fillStyle = COLOURS[setup.colours[at]] ?? '#fff'
        ctx.beginPath()
        ctx.arc(point.x, point.y, 22, 0, Math.PI * 2)
        ctx.fill()
      })
    }
    ctx.restore()
  },
  number(frame) {
    return [String(frame.routes.length), 'trains, one track']
  },
}
