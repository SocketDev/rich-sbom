import { describe, expect, it } from 'vitest'

import { xxh32, xxh32Bytes } from './test-xxh32.js'

// xxHash's sanity buffer (cli/xsum_sanity_check.c, XSUM_fillTestBuffer).
function sanityBuffer(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let generator = 2654435761n
  for (let at = 0; at < length; at++) {
    bytes[at] = Number(generator >> 56n)
    generator = (generator * 11400714785074694797n) % 2n ** 64n
  }
  return bytes
}

describe('xxh32', () => {
  it.for([
    [0, 0x02cc5d05],
    [1, 0xcf65b03e],
    [14, 0x1208e7e2],
    [222, 0x5bd11dbd],
  ] as const)('hashes the first %i bytes of the sanity buffer as xxHash does', ([length, digest]) => {
    expect(xxh32Bytes(sanityBuffer(length))).toBe(digest)
  })

  it.for(['', 'a', 'abc', '"0123456789abcdef"', 'é', '😀 in sixteen bytes or more', '\u0000\u007f\u0080'])(
    'hashes %j as its UTF-8 bytes',
    text => {
      expect(xxh32(text)).toBe(xxh32Bytes(Buffer.from(text)))
    },
  )
})
