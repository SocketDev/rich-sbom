const ARMS = 4
const WIND = 5.2
const ARM_FILL = 0.62
const SPREAD = 4
const SKIP = 0.08
const PORTS = 12
export const FACTIONS = ['Concord', 'Drift', 'Lattice', 'Ember', 'Veil'] as const

export type Faction = (typeof FACTIONS)[number]

export type Shape = {
  readonly seed: number
  readonly rings: readonly number[]
  // Each ring's first position: the rim's systems come first, so a lane always names an earlier record.
  readonly starts: readonly number[]
  readonly systems: number
}

export function shape(target: number, seed: number): Shape {
  const levels = Math.max(24, Math.min(640, Math.round(Math.sqrt(target) / 3.3)))
  const per = (2 * target) / (levels * (levels + 1))
  const rings = Array.from({ length: levels }, (_, ring) => Math.max(2 * ARMS, Math.round(per * (ring + 1))))
  const starts = rings.map(() => 0)
  let at = 0
  for (let ring = levels - 1; ring >= 0; ring--) {
    starts[ring] = at
    at += rings[ring] ?? 0
  }
  return { seed, rings, starts, systems: at }
}

function mix(...parts: readonly number[]): number {
  let h = 0x9e3779b9
  for (const part of parts) {
    h = Math.imul(h ^ part, 0x85ebca6b)
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
    h ^= h >>> 16
  }
  return h >>> 0
}

function unit(...parts: readonly number[]): number {
  return mix(...parts) / 4294967296
}

function ringSize(galaxy: Shape, ring: number): number {
  const size = galaxy.rings[ring]
  if (size === undefined) {
    throw new RangeError(`No ring ${ring}`)
  }
  return size
}

export function position(galaxy: Shape, ring: number, slot: number): number {
  const start = galaxy.starts[ring]
  if (start === undefined || slot < 0 || slot >= ringSize(galaxy, ring)) {
    throw new RangeError(`No system ${ring}.${slot}`)
  }
  return start + slot
}

export function place(galaxy: Shape, at: number): { readonly ring: number; readonly slot: number } {
  let low = 0
  let high = galaxy.rings.length - 1
  while (low < high) {
    const mid = (low + high) >> 1
    if ((galaxy.starts[mid] ?? 0) > at) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  const slot = at - (galaxy.starts[low] ?? 0)
  if (at < 0 || at >= galaxy.systems || slot >= ringSize(galaxy, low)) {
    throw new RangeError(`No system at ${at}`)
  }
  return { ring: low, slot }
}

export function systemName(ring: number, slot: number): string {
  return `${ring}.${slot}`
}

export function coordinates(galaxy: Shape, ring: number, slot: number): readonly [x: number, y: number] {
  const size = ringSize(galaxy, ring)
  const across = ((slot + 0.5) / size) * ARMS
  const arm = Math.floor(across)
  const r = (ring + 0.5) / galaxy.rings.length
  const jitter = unit(galaxy.seed, 1, ring, slot) + unit(galaxy.seed, 2, ring, slot) - 1
  const theta = (arm * 2 * Math.PI) / ARMS + WIND * Math.sqrt(r) + (across - arm - 0.5) * ARM_FILL * (2 * Math.PI / ARMS) * (0.35 + 0.65 * r) + jitter * 0.06
  const rr = r * (1 + (unit(galaxy.seed, 3, ring, slot) - 0.5) * 0.08)
  return [Math.cos(theta) * rr, Math.sin(theta) * rr]
}

export function plane(galaxy: Shape): Float32Array {
  const out = new Float32Array(galaxy.systems * 2)
  for (const [ring, size] of galaxy.rings.entries()) {
    const start = galaxy.starts[ring] ?? 0
    for (let slot = 0; slot < size; slot++) {
      const [x, y] = coordinates(galaxy, ring, slot)
      out[2 * (start + slot)] = x
      out[2 * (start + slot) + 1] = y
    }
  }
  return out
}

export function lanes(galaxy: Shape, ring: number, slot: number): number[] {
  if (ring + 1 >= galaxy.rings.length) {
    return []
  }
  const next = ringSize(galaxy, ring + 1)
  const centre = Math.floor(((slot + 0.5) / ringSize(galaxy, ring)) * next)
  const degree = 1 + (mix(galaxy.seed, 4, ring, slot) % 3)
  const found = new Set<number>()
  for (let k = 0; k < degree; k++) {
    const offset = (mix(galaxy.seed, 5, ring, slot, k) % (2 * SPREAD + 1)) - SPREAD
    found.add(position(galaxy, ring + 1, (centre + offset + next) % next))
  }
  if (ring + 2 < galaxy.rings.length && unit(galaxy.seed, 6, ring, slot) < SKIP) {
    const beyond = ringSize(galaxy, ring + 2)
    found.add(position(galaxy, ring + 2, Math.floor(((slot + 0.5) / ringSize(galaxy, ring)) * beyond)))
  }
  return [...found].sort((a, b) => a - b)
}

type Port = { readonly ring: number; readonly slot: number; readonly factions: readonly number[] }

function ports(galaxy: Shape): Port[] {
  const levels = galaxy.rings.length
  const found = new Map<string, Port>()
  for (let k = 0; found.size < PORTS; k++) {
    const ring = Math.max(1, Math.floor(levels * (0.04 + 0.12 * unit(galaxy.seed, 7, k))))
    const slot = mix(galaxy.seed, 8, k) % ringSize(galaxy, ring)
    const count = 2 + (mix(galaxy.seed, 9, k) % 2)
    const first = mix(galaxy.seed, 10, k) % FACTIONS.length
    const factions = Array.from({ length: count }, (_, at) => (first + at * 2) % FACTIONS.length)
    found.set(systemName(ring, slot), { ring, slot, factions: [...new Set(factions)].sort((a, b) => a - b) })
  }
  return [...found.values()].sort((a, b) => position(galaxy, a.ring, a.slot) - position(galaxy, b.ring, b.slot))
}

export type Rule = { readonly from: number; readonly to: number }

/** A faction's blockades: a lane into `from` diverts to `to`, a neighbour in the same ring. */
export function rules(galaxy: Shape, faction: number): Rule[] {
  const count = Math.max(8, Math.round(galaxy.systems / 4000))
  const froms = new Map<number, number>()
  for (let k = 0; froms.size < count; k++) {
    const ring = 1 + (mix(galaxy.seed, 11, faction, k) % (galaxy.rings.length - 1))
    const size = ringSize(galaxy, ring)
    const slot = mix(galaxy.seed, 12, faction, k) % size
    const step = 1 + (mix(galaxy.seed, 13, faction, k) % 3)
    froms.set(position(galaxy, ring, slot), position(galaxy, ring, (slot + step) % size))
  }
  // A rule's `to` is never another's `from` (spec rule G10).
  return [...froms]
    .filter(([, to]) => !froms.has(to))
    .map(([from, to]) => ({ from, to }))
    .sort((a, b) => a.from - b.from)
}

export type Fleet = { readonly faction: Faction; readonly port: number; readonly rules: readonly number[] }

export function fleets(galaxy: Shape): { readonly rules: readonly Rule[]; readonly fleets: readonly Fleet[] } {
  const table: Rule[] = []
  const ruleAt = new Map<string, number>()
  const factionRules = FACTIONS.map((_, faction) =>
    rules(galaxy, faction)
      .map(rule => {
        const key = `${rule.from}:${rule.to}`
        let at = ruleAt.get(key)
        if (at === undefined) {
          at = table.push(rule) - 1
          ruleAt.set(key, at)
        }
        return at
      })
      .sort((a, b) => a - b),
  )
  const listed = ports(galaxy).flatMap(port =>
    port.factions.map(at => {
      const faction = FACTIONS[at]
      const ruled = factionRules[at]
      if (faction === undefined || ruled === undefined) {
        throw new RangeError(`No faction ${at}`)
      }
      return { faction, port: position(galaxy, port.ring, port.slot), rules: ruled }
    }),
  )
  return { rules: table, fleets: listed }
}
