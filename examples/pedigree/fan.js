const ORDER = { father: 0, mother: 1 }

export const LINE_COLORS = ['#ff2aa8', '#ff8a3d', '#7cd3ff', '#9b6bff', '#5fd38a', '#ffe066']

function rank(roles) {
  return Math.min(2, ...roles.map(role => ORDER[role] ?? 2))
}

/** Each person's parents, fathers first, then mothers, then the rest by position. */
export function parentsOf(links, centre, centreParents) {
  const out = new Map()
  const add = (child, parent, roles) => {
    const list = out.get(child) ?? []
    if (!list.some(entry => entry.parent === parent)) list.push({ parent, roles })
    out.set(child, list)
  }
  for (const [parent, roles] of centreParents) add(centre, parent, roles)
  for (const [child, parent, roles] of links) add(child, parent, roles)
  for (const list of out.values()) list.sort((a, b) => rank(a.roles) - rank(b.roles) || a.parent - b.parent)
  return out
}

// A person fills one slot per line of descent that reaches them within the rings.
export function layout(parents, centre, rings) {
  const slots = [{ person: centre, ring: 0, from: -Math.PI, to: Math.PI, up: -1 }]
  for (let at = 0; at < slots.length; at++) {
    const slot = slots[at]
    if (slot.ring >= rings) continue
    const list = parents.get(slot.person) ?? []
    const step = (slot.to - slot.from) / Math.max(1, list.length)
    list.forEach(({ parent }, index) => {
      slots.push({ person: parent, ring: slot.ring + 1, from: slot.from + index * step, to: slot.from + (index + 1) * step, up: at })
    })
  }
  return slots
}

export function geometry(width, height, rings) {
  const radius = Math.min(width, height) / 2 - 6
  const core = Math.max(18, radius * 0.12)
  return { cx: width / 2, cy: height / 2, core, ring: (radius - core) / Math.max(1, rings) }
}

function radiusOf(geo, ring) {
  return ring === 0 ? 0 : geo.core + (ring - 1) * geo.ring
}

export function slotAt(slots, geo, x, y) {
  const dx = x - geo.cx
  const dy = y - geo.cy
  const distance = Math.hypot(dx, dy)
  if (distance < geo.core) return 0
  const ring = Math.floor((distance - geo.core) / geo.ring) + 1
  const angle = Math.atan2(dy, dx)
  return slots.findIndex(slot => slot.ring === ring && angle >= slot.from && angle < slot.to)
}

export function chainOf(slots, path) {
  const chain = [0]
  for (let at = 1; at < path.length; at++) {
    const up = chain[chain.length - 1]
    const next = slots.findIndex(slot => slot.up === up && slot.person === path[at])
    if (next < 0) break
    chain.push(next)
  }
  return chain
}

export function centreOf(geo, slot) {
  if (slot.ring === 0) return [geo.cx, geo.cy]
  const r = radiusOf(geo, slot.ring) + geo.ring / 2
  const angle = (slot.from + slot.to) / 2
  return [geo.cx + r * Math.cos(angle), geo.cy + r * Math.sin(angle)]
}

// Each ancestor in their house's colour, brighter the more lines lead to them.
export function drawFan(ctx, geo, slots, { counts, hot, rings, dark, colourOf }) {
  for (const slot of slots) {
    if (slot.ring === 0) continue
    const inner = radiusOf(geo, slot.ring)
    const lines = counts.get(slot.person) ?? 1n
    const repeated = lines > 1n
    const glow = repeated ? Math.min(1, 0.35 + Math.log10(Number(lines)) / 6) : 0
    const depth = slot.ring / Math.max(1, rings)
    ctx.beginPath()
    ctx.arc(geo.cx, geo.cy, inner + geo.ring - 0.5, slot.from, slot.to)
    ctx.arc(geo.cx, geo.cy, inner + 0.5, slot.to, slot.from, true)
    ctx.closePath()
    const hotted = hot.has(slot.person)
    ctx.fillStyle = hotted ? '#ff2aa8' : (colourOf(slot.person) ?? (dark ? '#6b6478' : '#a8a0b4'))
    ctx.globalAlpha = hotted ? 1 : repeated ? 0.55 + 0.45 * glow : 0.45 - 0.2 * depth
    ctx.fill()
    ctx.globalAlpha = 1
    if (slot.to - slot.from > 0.02) {
      ctx.strokeStyle = dark ? 'rgba(20,12,24,.8)' : 'rgba(255,250,240,.9)'
      ctx.lineWidth = 1
      ctx.stroke()
    }
  }
  ctx.beginPath()
  ctx.arc(geo.cx, geo.cy, geo.core - 2, 0, 2 * Math.PI)
  ctx.fillStyle = hot.has(slots[0]?.person) ? '#ff2aa8' : dark ? '#e9c46a' : '#c9962b'
  ctx.fill()
}
