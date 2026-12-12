import { describe, expect, it } from 'vitest'

import { readGraphOverlayForm } from '../../src/overlay/overlay-forms.js'

async function readOf(form: Record<string, unknown>, subjects: number): Promise<unknown[]> {
  const valueAt = await readGraphOverlayForm('dev', form, subjects)
  return Array.from({ length: subjects }, (_, position) => valueAt(position))
}

describe('MicroSBOM overlay forms', () => {
  it('reads values listed inline, at positions or at every subject', async () => {
    expect(await readOf({ at: [0, 2, 1], entries: ['a', 'b', 'c'] }, 4)).toEqual(['a', undefined, 'b', 'c'])
    expect(await readOf({ entries: ['a', 'b', 'c'] }, 3)).toEqual(['a', 'b', 'c'])
  })

  it('reads a symbol per subject', async () => {
    const values = Array.from({ length: 12 }, (_, at) => (at % 3 === 2 ? undefined : at % 2 === 0))
    expect(await readOf({ values: [false, true], column: '102012102012' }, 12)).toEqual(values)
  })

  it('reads a symbol per run', async () => {
    const values = [
      ...Array<string>(40).fill('x'),
      ...Array<undefined>(30).fill(undefined),
      ...Array<string>(30).fill('y'),
    ]
    expect(await readOf({ values: ['x', 'y'], column: '021', lengths: [40, 30, 30] }, 100)).toEqual(values)
  })

  it('reads positions and a symbol per stated subject', async () => {
    const values = Array.from({ length: 100 }, (_, at) => (at % 10 === 0 ? at % 20 === 0 : undefined))
    const form = { values: [false, true], at: [0, 10, 10, 10, 10, 10, 10, 10, 10, 10], column: '1010101010' }
    expect(await readOf(form, 100)).toEqual(values)
  })

  it('reads symbols two wide from 62 values', async () => {
    const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    const values = Array.from({ length: 100 }, (_, at) => String(at).padStart(3, '0'))
    const column = values.map((_, at) => DIGITS.charAt(Math.floor(at / 62)) + DIGITS.charAt(at % 62)).join('')
    expect(await readOf({ values, column }, 100)).toEqual(values)
  })

  it('refuses a form that does not fit its subjects', async () => {
    const refuses = (overlay: Record<string, unknown>, subjects: number) =>
      expect(
        readGraphOverlayForm('dev', overlay, subjects),
      ).rejects.toThrow()
    await refuses({ values: [true], column: '01' }, 3)
    await refuses({ values: [true], column: '02' }, 2)
    await refuses({ values: [true], column: '01', lengths: [1, 1] }, 3)
    await refuses({ values: [true], column: '00', lengths: [1, 1] }, 2)
    await refuses({ at: [0, 0], entries: [true, true] }, 3)
    await refuses({ at: [3], entries: [true] }, 3)
    await refuses({ at: [0], values: [true], column: '1' }, 3)
    await refuses({ at: [0], entries: [true], column: '0' }, 3)
    await refuses({ at: [0], entries: [true], lengths: [1] }, 3)
    await refuses({ entries: [true, true] }, 3)
    await refuses({ entries: [] }, 0)
    await refuses({ entries: [true, true, true, true] }, 3)
    await refuses({ entries: [true, true, true], column: '000' }, 3)
  })
})
