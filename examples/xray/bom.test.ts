import { describe, expect, it } from 'vitest'

import { isJsonObject } from '@socketsecurity/micrograph/canonical-json'

import { SHAPES, syntheticBom } from './bom.ts'
import { xray } from './server.ts'

import type { JsonValue } from '@socketsecurity/micrograph/canonical-json'

function refsOf(list: JsonValue | undefined, key: string): string[] {
  return Array.isArray(list) ? list.flatMap(item => (isJsonObject(item) && typeof item[key] === 'string' ? [item[key]] : [])) : []
}

describe('the synthetic BOMs', () => {
  it('are the same for the same seed, and differ for another', () => {
    for (const shape of SHAPES) {
      expect(JSON.stringify(syntheticBom(shape, 3))).toBe(JSON.stringify(syntheticBom(shape, 3)))
      expect(JSON.stringify(syntheticBom(shape, 4))).not.toBe(JSON.stringify(syntheticBom(shape, 3)))
    }
  })

  it('reach every component from the application through its dependencies', () => {
    for (const shape of SHAPES) {
      const bom = syntheticBom(shape)
      const components = refsOf(bom.components, 'bom-ref')
      expect(new Set(components).size).toBe(shape.components)
      const metadata = bom.metadata
      const app = isJsonObject(metadata) && isJsonObject(metadata.component) ? metadata.component['bom-ref'] : undefined
      if (typeof app !== 'string') {
        throw new Error('The BOM names no application')
      }
      const edges = new Map<string, string[]>()
      for (const entry of Array.isArray(bom.dependencies) ? bom.dependencies : []) {
        if (isJsonObject(entry) && typeof entry.ref === 'string') {
          edges.set(entry.ref, Array.isArray(entry.dependsOn) ? entry.dependsOn.filter(ref => typeof ref === 'string') : [])
        }
      }
      const reached = new Set([app])
      for (const at of reached) {
        for (const to of edges.get(at) ?? []) {
          reached.add(to)
        }
      }
      expect(reached).toEqual(new Set([app, ...components]))
    }
  })

  it('read into a micrograph smaller than the BOM written back from it', async () => {
    const [shape] = SHAPES
    if (shape === undefined) {
      throw new Error('No BOM shapes')
    }
    const found = await xray(syntheticBom(shape))
    expect(found.micro.packageIds).toHaveLength(shape.components + 1)
    expect(found.micro.bytes.length * 2).toBeLessThan(found.bom.bytes)
  })
})
