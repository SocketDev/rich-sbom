export function bendable(rows, bent, row, at, bend) {
  const to = at + bend
  if (row < 1 || row >= rows || at < 0 || at > row || to < 0 || to > row) return false
  return bent.every(([r, a, b]) => r !== row || (a !== at && a !== to && a + b !== at))
}

export function geometry(rows, width, height, pad = 8) {
  const top = pad
  const floor = height - pad
  const binsAt = top + (floor - top) * 0.6
  const dy = (binsAt - top) / rows
  const dx = Math.min((width - 2 * pad) / (rows + 1), dy * 2.4)
  const peg = (row, at) => [width / 2 + (at - row / 2) * dx, top + row * dy]
  return { rows, dx, dy, binsAt, floor, peg }
}

export function drawPegs(g, geo, color) {
  const r = Math.max(1, Math.min(geo.dx, geo.dy) * 0.45)
  g.fillStyle = color
  for (let row = 0; row < geo.rows; row++) {
    for (let at = 0; at <= row; at++) {
      const [x, y] = geo.peg(row, at)
      g.fillRect(x - r / 2, y - r / 2, r, r)
    }
  }
}

export function drawBends(ctx, geo, bent, color) {
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = Math.max(1.5, geo.dx * 0.3)
  ctx.lineCap = 'round'
  for (const [row, at, bend] of bent) {
    const [x, y] = geo.peg(row, at)
    const [tx] = geo.peg(row, at + bend)
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(tx, y)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(x, y, Math.max(1.5, geo.dx * 0.35), 0, 2 * Math.PI)
    ctx.fill()
  }
}

export function shares(counts) {
  const values = counts.map(BigInt)
  const most = values.reduce((a, b) => (b > a ? b : a), 0n)
  return most === 0n ? values.map(() => 0) : values.map(value => Number((value * 1_000_000n) / most) / 1_000_000)
}

export function drawBars(ctx, geo, heights, color) {
  ctx.fillStyle = color
  const width = Math.max(1, geo.dx * 0.8)
  heights.forEach((height, at) => {
    const [x] = geo.peg(geo.rows, at)
    const h = height * (geo.floor - geo.binsAt)
    ctx.fillRect(x - width / 2, geo.floor - h, width, h)
  })
}
