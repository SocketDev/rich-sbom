export const PALETTE = {
  structure: ['#3a3f4a', '#3a3f4a'],
  package: ['#7c5cff', '#6a4ae6'],
  dependency: ['#3f8cff', '#3277e0'],
  replacement: ['#22b8cf', '#1ba2b8'],
  dependencyGroup: ['#9b6bff', '#8a58f0'],
  member: ['#c08cff', '#b07af0'],
  workspace: ['#c08cff', '#b07af0'],
  producer: ['#c08cff', '#b07af0'],
  declaration: ['#6b7a8f', '#5d6b7f'],
  chunk: ['#8d9ab0', '#7e8ba1'],
  overlay: ['#4b7b84', '#416e76'],
  metadata: ['#6b6075', '#5e5368'],
  component: ['#8a6d4a', '#7a5f3f'],
  'bom-ref': ['#d4a24c', '#c39040'],
  dependencies: ['#3c7f72', '#346f64'],
}

export const LIT = '#ff2aa8'
export const HALO = '#8a1c60'

export function rgb(color) {
  return [1, 3, 5].map(at => parseInt(color.slice(at, at + 2), 16))
}

export const LIT_RGB = rgb(LIT)
export const HALO_RGB = rgb(HALO)
