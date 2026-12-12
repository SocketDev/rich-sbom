export const SCOPE_COLOURS = ['#4ea1ff', '#f5b83d', '#ff5c72']

const ROOM = '#1d2433'
const FRAME = '#3a4459'

// `order` lists the places as the site lists them, so floors keep their order.
export function layout({ parents, order }, width, height, { pad = 2, header = 0 } = {}) {
  const count = parents.length
  const children = Array.from({ length: count }, () => [])
  const roots = []
  for (const at of order) (parents[at] < 0 ? roots : children[parents[at]]).push(at)
  const leaves = new Float64Array(count)
  const weigh = at => {
    leaves[at] = children[at].length ? children[at].reduce((sum, child) => sum + weigh(child), 0) : 1
    return leaves[at]
  }
  roots.forEach(weigh)
  const rects = new Float64Array(count * 4)
  const place = (at, x, y, w, h, level) => {
    rects.set([x, y, w, h], at * 4)
    const kids = children[at]
    if (!kids.length) return
    const top = h > header * 3 ? header : 0
    const inner = [x + pad, y + pad + top, Math.max(0, w - 2 * pad), Math.max(0, h - 2 * pad - top)]
    let offset = 0
    for (const child of kids) {
      const share = level === 0 ? 1 / kids.length : leaves[child] / leaves[at]
      if (level === 0) place(child, inner[0], inner[1] + offset * inner[3], inner[2], share * inner[3], level + 1)
      else place(child, inner[0] + offset * inner[2], inner[1], share * inner[2], inner[3], level + 1)
      offset += share
    }
  }
  const columns = Math.max(1, Math.round(Math.sqrt((roots.length * width) / height)))
  const rows = Math.ceil(roots.length / columns)
  const cw = width / columns
  const ch = height / rows
  const gap = roots.length > 1 ? Math.min(cw, ch) * 0.06 : 0
  roots.forEach((at, k) => place(at, (k % columns) * cw + gap / 2, Math.floor(k / columns) * ch + gap / 2, cw - gap, ch - gap, 0))
  return { rects, children, roots }
}

export function rectOf(plan, at) {
  return [plan.rects[at * 4], plan.rects[at * 4 + 1], plan.rects[at * 4 + 2], plan.rects[at * 4 + 3]]
}

export function placeAt(plan, x, y) {
  let found = -1
  const visit = at => {
    const [rx, ry, rw, rh] = rectOf(plan, at)
    if (x < rx || y < ry || x >= rx + rw || y >= ry + rh) return
    found = at
    for (const child of plan.children[at]) visit(child)
  }
  plan.roots.forEach(visit)
  return found
}

function stripes(ctx, x, y, w, h, mask) {
  const scopes = SCOPE_COLOURS.filter((_, bit) => mask & (1 << bit))
  scopes.forEach((colour, k) => {
    ctx.fillStyle = colour
    ctx.fillRect(x, y + (k * h) / scopes.length, w, h / scopes.length)
  })
}

/** Rooms tinted by the scopes in `masks` (place → bit mask of the scopes), zones as frames. */
export function drawPlan(ctx, plan, masks, { highlight = -1, dim = false, line = 1 } = {}) {
  const count = plan.children.length
  for (let at = 0; at < count; at++) {
    const [x, y, w, h] = rectOf(plan, at)
    if (w < 0.5 || h < 0.5) continue
    const mask = masks?.get(at) ?? 0
    if (plan.children[at].length) {
      ctx.strokeStyle = mask ? SCOPE_COLOURS[Math.log2(mask & -mask)] : FRAME
      ctx.lineWidth = line
      ctx.strokeRect(x + line / 2, y + line / 2, w - line, h - line)
      continue
    }
    ctx.globalAlpha = dim && !mask ? 0.45 : 1
    ctx.fillStyle = ROOM
    ctx.fillRect(x + 0.5, y + 0.5, w - 1, h - 1)
    if (mask) stripes(ctx, x + 0.5, y + 0.5, w - 1, h - 1, mask)
    ctx.globalAlpha = 1
  }
  if (highlight >= 0) {
    const [x, y, w, h] = rectOf(plan, highlight)
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = Math.max(2, line)
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)
  }
}
