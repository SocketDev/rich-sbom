type Random = () => number

export type Terrain = {
  readonly width: number
  readonly height: number
  readonly seed: number
  // Per grid cell: its height after pits are filled; the sea is below 0.
  readonly heights: Float64Array
  // Per grid cell: its land cell's rank, highest first, or -1 for the sea.
  readonly rank: Int32Array
  readonly cells: Int32Array
  // Per rank, the grid cell it drains to, strictly lower, or SEA_OUTLET.
  readonly outlet: Int32Array
}

export const SEA_OUTLET = -1

const EPSILON = 1e-7
const STEPS: readonly (readonly [dx: number, dy: number, length: number])[] = [
  [-1, -1, Math.SQRT2],
  [0, -1, 1],
  [1, -1, Math.SQRT2],
  [-1, 0, 1],
  [1, 0, 1],
  [-1, 1, Math.SQRT2],
  [0, 1, 1],
  [1, 1, Math.SQRT2],
]

function randomOf(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Noise = (x: number, y: number) => number

function noiseOf(next: Random): Noise {
  const size = 256
  const angles = Float64Array.from({ length: size }, () => next() * 2 * Math.PI)
  const gx = angles.map(Math.cos)
  const gy = angles.map(Math.sin)
  const permutation = Int32Array.from({ length: size }, (_, at) => at)
  for (let at = size - 1; at > 0; at--) {
    const other = Math.floor(next() * (at + 1))
    const held = permutation[at] ?? 0
    permutation[at] = permutation[other] ?? 0
    permutation[other] = held
  }
  const hash = (x: number, y: number): number => permutation[(permutation[x & 255] ?? 0) ^ (y & 255)] ?? 0
  const corner = (cx: number, cy: number, x: number, y: number): number => {
    const g = hash(cx, cy)
    return (gx[g] ?? 0) * (x - cx) + (gy[g] ?? 0) * (y - cy)
  }
  const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)
  return (x, y) => {
    const x0 = Math.floor(x)
    const y0 = Math.floor(y)
    const u = fade(x - x0)
    const v = fade(y - y0)
    const top = corner(x0, y0, x, y) + u * (corner(x0 + 1, y0, x, y) - corner(x0, y0, x, y))
    const bottom = corner(x0, y0 + 1, x, y) + u * (corner(x0 + 1, y0 + 1, x, y) - corner(x0, y0 + 1, x, y))
    return top + v * (bottom - top)
  }
}

function fbm(noise: Noise, x: number, y: number, octaves: number): number {
  let total = 0
  let amplitude = 0.5
  let frequency = 1
  for (let octave = 0; octave < octaves; octave++) {
    total += amplitude * noise(x * frequency, y * frequency)
    amplitude *= 0.5
    frequency *= 2.03
  }
  return total
}

function ridged(noise: Noise, x: number, y: number, octaves: number): number {
  let total = 0
  let amplitude = 0.5
  let frequency = 1
  for (let octave = 0; octave < octaves; octave++) {
    const ridge = 1 - Math.abs(noise(x * frequency, y * frequency) * 1.6)
    total += amplitude * ridge * ridge
    amplitude *= 0.5
    frequency *= 2.07
  }
  return total
}

// Raw heights on [0, 1]² so one seed gives one island at every size; finer grids add finer octaves.
function raised(width: number, height: number, seed: number): Float64Array {
  const next = randomOf(seed)
  const base = noiseOf(next)
  const warp = noiseOf(next)
  const mountains = noiseOf(next)
  const octaves = Math.max(4, Math.ceil(Math.log2(Math.max(width, height))) - 1)
  const scale = 3.2
  const aspect = width / height
  const heights = new Float64Array(width * height)
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width
      const px = u * scale * aspect
      const py = v * scale
      const wx = px + 0.45 * fbm(warp, px + 5.2, py + 1.3, 3)
      const wy = py + 0.45 * fbm(warp, px + 1.7, py + 9.2, 3)
      const dx = (u - 0.5) * 2
      const dy = (v - 0.5) * 2
      const falloff = Math.min(1, Math.hypot(dx, dy * 1.1) + 0.35 * fbm(base, px * 0.7 + 11, py * 0.7, 3))
      const dome = 1 - falloff
      const peaks = ridged(mountains, wx * 0.7 + 3.1, wy * 0.7 + 7.7, Math.min(octaves, 6))
      const land = dome * (0.55 + 0.6 * peaks) + 0.35 * fbm(base, wx, wy, octaves) - 0.12
      heights[y * width + x] = land
    }
  }
  return heights
}

class MinHeap {
  private keys: Float64Array
  private values: Int32Array
  size = 0

  constructor(capacity: number) {
    this.keys = new Float64Array(Math.max(16, capacity))
    this.values = new Int32Array(Math.max(16, capacity))
  }

  push(key: number, value: number): void {
    if (this.size === this.keys.length) {
      const keys = new Float64Array(this.size * 2)
      keys.set(this.keys)
      this.keys = keys
      const values = new Int32Array(this.size * 2)
      values.set(this.values)
      this.values = values
    }
    let at = this.size++
    while (at > 0) {
      const parent = (at - 1) >> 1
      const above = this.keys[parent] ?? 0
      if (above <= key) {
        break
      }
      this.keys[at] = above
      this.values[at] = this.values[parent] ?? 0
      at = parent
    }
    this.keys[at] = key
    this.values[at] = value
  }

  pop(): number {
    const top = this.values[0] ?? 0
    const key = this.keys[--this.size] ?? 0
    const value = this.values[this.size] ?? 0
    let at = 0
    for (;;) {
      let child = 2 * at + 1
      if (child >= this.size) {
        break
      }
      const right = child + 1
      if (right < this.size && (this.keys[right] ?? 0) < (this.keys[child] ?? 0)) {
        child = right
      }
      if ((this.keys[child] ?? 0) >= key) {
        break
      }
      this.keys[at] = this.keys[child] ?? 0
      this.values[at] = this.values[child] ?? 0
      at = child
    }
    this.keys[at] = key
    this.values[at] = value
    return top
  }

  peek(): number {
    return this.keys[0] ?? 0
  }
}

// The sea is what lies below 0 and touches the border. Priority-Flood with ε (Barnes, Lehman, Mulla, Computers &
// Geosciences 62, 2014) raises every land pit so each land cell has a strictly lower neighbour.
function flooded(width: number, height: number, heights: Float64Array): Uint8Array {
  const sea = new Uint8Array(width * height)
  const done = new Uint8Array(width * height)
  const heap = new MinHeap(2 * (width + height))
  const seed = (at: number): void => {
    if (!done[at]) {
      done[at] = 1
      heap.push(heights[at] ?? 0, at)
    }
  }
  for (let x = 0; x < width; x++) {
    seed(x)
    seed((height - 1) * width + x)
  }
  for (let y = 0; y < height; y++) {
    seed(y * width)
    seed(y * width + width - 1)
  }
  while (heap.size) {
    const below = heap.peek()
    const at = heap.pop()
    if (below < 0 && (heights[at] ?? 0) < 0) {
      sea[at] = 1
    }
    const x = at % width
    const y = (at - x) / width
    for (const [dx, dy] of STEPS) {
      const nx = x + dx
      const ny = y + dy
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
        continue
      }
      const to = ny * width + nx
      if (done[to]) {
        continue
      }
      done[to] = 1
      const own = heights[to] ?? 0
      const raisedTo = sea[at] && own < 0 ? own : Math.max(own, below + EPSILON, EPSILON)
      heights[to] = raisedTo
      heap.push(raisedTo, to)
    }
  }
  return sea
}

export function terrain(width: number, height: number, seed: number): Terrain {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 3 || height < 3) {
    throw new RangeError(`No terrain of ${width} by ${height} cells`)
  }
  const heights = raised(width, height, seed)
  const sea = flooded(width, height, heights)
  const land: number[] = []
  for (let at = 0; at < sea.length; at++) {
    if (!sea[at]) {
      land.push(at)
    }
  }
  const ranked = Int32Array.from(land).sort((a, b) => (heights[b] ?? 0) - (heights[a] ?? 0) || a - b)
  const rank = new Int32Array(width * height).fill(-1)
  ranked.forEach((cell, at) => {
    rank[cell] = at
  })

  // D8 (O'Callaghan, Mark, Computer Vision, Graphics and Image Processing 28, 1984): the steepest lower neighbour.
  const outlet = new Int32Array(ranked.length)
  ranked.forEach((cell, at) => {
    const x = cell % width
    const y = (cell - x) / width
    const own = heights[cell] ?? 0
    let steepest = 0
    let to = SEA_OUTLET
    for (const [dx, dy, length] of STEPS) {
      const nx = x + dx
      const ny = y + dy
      const inside = nx >= 0 && ny >= 0 && nx < width && ny < height
      const next = ny * width + nx
      const land = inside && !sea[next]
      const slope = (own - (land ? (heights[next] ?? 0) : 0)) / length
      if (slope > steepest) {
        steepest = slope
        to = land ? next : SEA_OUTLET
      }
    }
    if (steepest <= 0) {
      throw new Error(`Land cell ${cell} has no lower neighbour after filling`)
    }
    outlet[at] = to
  })
  return { width, height, seed, heights, rank, cells: ranked, outlet }
}
