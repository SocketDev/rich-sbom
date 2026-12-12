const TINTS = [
  [0, [46, 92, 58]],
  [0.12, [74, 120, 64]],
  [0.3, [128, 140, 80]],
  [0.5, [150, 124, 86]],
  [0.7, [128, 108, 96]],
  [0.86, [196, 192, 188]],
  [1, [246, 246, 250]],
]

function tint(e) {
  for (let at = 1; at < TINTS.length; at++) {
    const [to, high] = TINTS[at]
    const [from, low] = TINTS[at - 1]
    if (e <= to) {
      const t = (e - from) / (to - from)
      return [low[0] + t * (high[0] - low[0]), low[1] + t * (high[1] - low[1]), low[2] + t * (high[2] - low[2])]
    }
  }
  return TINTS[TINTS.length - 1][1]
}

export function terrainPixels(width, height, heights) {
  let top = 0
  let deep = 0
  for (const h of heights) {
    if (h > top) top = h
    if (h < deep) deep = h
  }
  const pixels = new Uint8ClampedArray(width * height * 4)
  const at = (x, y) => heights[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]
  const relief = 2.4 * Math.max(width, height) / 384
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const h = heights[i]
      const o = i * 4
      if (h < 0) {
        const d = Math.min(1, h / deep)
        const shore = Math.max(0, 1 - d * 9)
        pixels[o] = 14 + 26 * shore - 8 * d
        pixels[o + 1] = 34 + 50 * shore - 16 * d
        pixels[o + 2] = 62 + 52 * shore - 22 * d
        pixels[o + 3] = 255
        continue
      }
      const e = Math.max(0, h / top)
      const dx = (at(x + 1, y) - at(x - 1, y)) * relief / top
      const dy = (at(x, y + 1) - at(x, y - 1)) * relief / top
      const lit = Math.max(0, Math.min(1.25, 0.72 + (-dx - dy) * 6) / Math.hypot(1, dx * 6, dy * 6))
      const [r, g, b] = tint(e)
      pixels[o] = r * (0.35 + 0.75 * lit)
      pixels[o + 1] = g * (0.35 + 0.75 * lit)
      pixels[o + 2] = b * (0.38 + 0.72 * lit)
      pixels[o + 3] = 255
    }
  }
  return pixels
}

export function riverOf(share) {
  const t = Math.min(1, Math.max(0, (share - 0.3) / 0.55))
  return t * t * (3 - 2 * t)
}

export function riverRgb(strength) {
  return [40 + 190 * strength * strength, 140 + 110 * strength, 230 + 25 * strength]
}
