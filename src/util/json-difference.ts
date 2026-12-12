import { isObject } from '../format/document.js'
import { canonicalJson, compareCodeUnits } from './canonical-json.js'

/** The JSON Pointer of the first place two JSON values differ, in member name order. */
export function firstDifference(a: unknown, b: unknown): string | undefined {
  const stack: { a: unknown; b: unknown; at: string; missing?: true }[] = [{ a, b, at: '' }]
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { at } = next
    if (next.missing) {
      return at
    }
    if (Array.isArray(next.a) && Array.isArray(next.b)) {
      const left: unknown[] = next.a
      const right: unknown[] = next.b
      if (left.length !== right.length) {
        return at
      }
      for (let index = left.length - 1; index >= 0; index--) {
        stack.push({ a: left[index], b: right[index], at: `${at}/${index}` })
      }
    } else if (isObject(next.a) && isObject(next.b)) {
      const names = [...new Set([...Object.keys(next.a), ...Object.keys(next.b)])]
      for (const name of names.sort(compareCodeUnits).reverse()) {
        const missing = !Object.hasOwn(next.a, name) || !Object.hasOwn(next.b, name)
        stack.push({
          a: next.a[name],
          b: next.b[name],
          at: `${at}/${pointerToken(name)}`,
          ...(missing ? { missing } : {}),
        })
      }
    } else if (isContainer(next.a) || isContainer(next.b) || canonicalJson(next.a) !== canonicalJson(next.b)) {
      return at
    }
  }
  return undefined
}

// Past the cases above, a container differs from what it is compared with.
function isContainer(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

// RFC 6901, section 3.
function pointerToken(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1')
}
