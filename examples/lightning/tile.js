let ground

function groundOf(setup, width, height, dpr) {
  if (ground?.width === width && ground.height === height && ground.dpr === dpr) return ground.canvas
  const canvas = new OffscreenCanvas(Math.ceil(width * dpr), Math.ceil(height * dpr))
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  g.fillStyle = '#0b0912'
  g.fillRect(0, 0, width, height)
  g.fillStyle = '#3a2f45'
  for (const cell of setup.ground) {
    const [x, y] = setup.points[cell]
    g.fillRect(x * width - 2, y * height, 4, height - y * height)
  }
  ground = { width, height, dpr, canvas }
  return canvas
}

function line(ctx, points, path, width, height) {
  ctx.beginPath()
  path.forEach((cell, at) => {
    const [x, y] = points[cell]
    if (at === 0) ctx.moveTo(x * width, y * height)
    else ctx.lineTo(x * width, y * height)
  })
  ctx.stroke()
}

export default {
  draw(ctx, { width, height, dpr, setup, frame, age }) {
    ctx.drawImage(groundOf(setup, width, height, dpr), 0, 0, width, height)
    if (!frame) return
    ctx.globalAlpha = Math.max(0.15, 1 - age / 1800)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (let at = frame.bolts.length - 1; at >= 0; at--) {
      const bolt = frame.bolts[at]
      if (!bolt.ok) continue
      ctx.strokeStyle = bolt.shade
      ctx.lineWidth = 1.5
      for (const branch of bolt.branches) line(ctx, setup.points, branch, width, height)
      ctx.lineWidth = 2.5
      line(ctx, setup.points, bolt.main, width, height)
    }
    ctx.globalAlpha = 1
  },
  number(frame) {
    return [String(frame.bolts.filter(bolt => bolt.ok).length), 'bolts']
  },
}
