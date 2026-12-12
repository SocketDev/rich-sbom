import { describe, expect, it } from 'vitest'

import { canonicalJson, isJsonValue } from '../../src/util/canonical-json.js'
import { GRAPH_MAX_DEPTH } from '../../src/util/i-json.js'

describe('canonicalJson', () => {
  it('writes nesting as deep as a document may, and refuses deeper', () => {
    const nested = (depth: number) => `${'['.repeat(depth)}1${']'.repeat(depth)}`
    const text = nested(GRAPH_MAX_DEPTH)
    expect(canonicalJson(JSON.parse(text))).toBe(text)
    expect(() => canonicalJson(JSON.parse(nested(GRAPH_MAX_DEPTH + 1)))).toThrow(
      new TypeError(`A JSON value nests deeper than ${GRAPH_MAX_DEPTH}`),
    )
  })

  it('refuses an array with a hole', () => {
    const holed: number[] = []
    holed[1] = 2
    expect(() => canonicalJson(holed)).toThrow(/undefined/)
  })

  it('refuses a value that contains itself', () => {
    const list: unknown[] = []
    list.push(list)
    expect(() => canonicalJson(list)).toThrow(/nests deeper than/)
  })

  it('writes a value reached twice, but not on one path, each time', () => {
    const shared = { a: 1 }
    expect(canonicalJson([shared, { b: shared }])).toBe(
      '[{"a":1},{"b":{"a":1}}]',
    )
  })

  it('ignores member order and keeps array order', () => {
    expect(canonicalJson({ b: [2, 1], a: { y: 1, x: null } })).toBe(
      '{"a":{"x":null,"y":1},"b":[2,1]}',
    )
  })

  it('reads an undefined member as absent', () => {
    expect(canonicalJson({ a: undefined })).toBe('{}')
  })

  it('refuses what JSON cannot hold', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow()
    expect(() => canonicalJson([undefined])).toThrow()
  })

  it.each<[string, unknown, string]>([
    ['a lone surrogate', ['a\ud800'], 'A string that has a lone surrogate is not I-JSON'],
    ['a noncharacter in a name', { '\u{10ffff}': 1 }, 'A string that has noncharacter U+10FFFF is not I-JSON'],
    ['a noncharacter deep down', JSON.parse(`${'['.repeat(GRAPH_MAX_DEPTH)}"\\ufdd0"${']'.repeat(GRAPH_MAX_DEPTH)}`), 'A string that has noncharacter U+FDD0 is not I-JSON'],
  ])('refuses %s, as I-JSON does', (_, value, message) => {
    expect(() => canonicalJson(value)).toThrow(new TypeError(message))
  })
})

describe('isJsonValue', () => {
  it('takes what JSON.parse gives, however deep, and a value reached twice', () => {
    const depth = 100_000
    expect(isJsonValue(JSON.parse(`${'['.repeat(depth)}{"a":[null,true,-0.5,"x"]}${']'.repeat(depth)}`))).toBe(true)
    const shared = { a: 1 }
    expect(isJsonValue([shared, { b: shared }, Object.create(null)])).toBe(true)
  })

  it('refuses what JSON cannot hold', () => {
    const holed: number[] = []
    holed[1] = 2
    const cyclic: unknown[] = []
    cyclic.push([cyclic])
    const keyed = [1]
    Object.defineProperty(keyed, Symbol('s'), { value: 2, enumerable: true })
    const lender = { b: 1 }
    Object.setPrototypeOf(lender, null)
    const borrowing = { a: 1 }
    Object.setPrototypeOf(borrowing, lender)
    const unlisted = { a: 1 }
    Object.defineProperty(unlisted, 'b', { value: 2 })
    for (const value of [
      unlisted,
      Object.assign([1], { extra: 2 }),
      keyed,
      { a: 1, [Symbol('s')]: 2 },
      borrowing,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1n,
      Symbol('s'),
      () => 1,
      new Map(),
      new Date(0),
      holed,
      [undefined],
      { a: undefined },
      { a: [1, { b: Number.NaN }] },
      cyclic,
    ]) {
      expect(isJsonValue(value)).toBe(false)
    }
  })
})
