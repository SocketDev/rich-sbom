const PRIME1 = 0x9e3779b1
const PRIME2 = 0x85ebca77
const PRIME3 = 0xc2b2ae3d
const PRIME4 = 0x27d4eb2f
const PRIME5 = 0x165667b1

function rotl(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits))
}

function round(acc: number, lane: number): number {
  return Math.imul(rotl((acc + Math.imul(lane, PRIME2)) | 0, 13), PRIME1)
}

/** XXH32 with seed 0 of `text`'s UTF-8 bytes, `byteLength` of them. */
export function xxh32(text: string, byteLength = Buffer.byteLength(text)): number {
  return latin1Digest(byteLength === text.length ? text : Buffer.from(text).toString('latin1'))
}

/** XXH32 with seed 0, as the xxHash specification gives it. */
export function xxh32Bytes(bytes: Uint8Array): number {
  return latin1Digest(Buffer.from(bytes).toString('latin1'))
}

// Each code unit of `bytes` is one byte.
function latin1Digest(bytes: string): number {
  const length = bytes.length
  const lane = (at: number) =>
    bytes.charCodeAt(at) |
    (bytes.charCodeAt(at + 1) << 8) |
    (bytes.charCodeAt(at + 2) << 16) |
    (bytes.charCodeAt(at + 3) << 24)
  let at = 0
  let acc: number
  if (length >= 16) {
    let v1 = (PRIME1 + PRIME2) | 0
    let v2 = PRIME2
    let v3 = 0
    let v4 = -PRIME1 | 0
    for (; at + 16 <= length; at += 16) {
      v1 = round(v1, lane(at))
      v2 = round(v2, lane(at + 4))
      v3 = round(v3, lane(at + 8))
      v4 = round(v4, lane(at + 12))
    }
    acc = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) | 0
  } else {
    acc = PRIME5
  }
  acc = (acc + length) | 0
  for (; at + 4 <= length; at += 4) {
    acc = Math.imul(rotl((acc + Math.imul(lane(at), PRIME3)) | 0, 17), PRIME4)
  }
  for (; at < length; at++) {
    acc = Math.imul(rotl((acc + Math.imul(bytes.charCodeAt(at), PRIME5)) | 0, 11), PRIME1)
  }
  acc ^= acc >>> 15
  acc = Math.imul(acc, PRIME2)
  acc ^= acc >>> 13
  acc = Math.imul(acc, PRIME3)
  acc ^= acc >>> 16
  return acc >>> 0
}
