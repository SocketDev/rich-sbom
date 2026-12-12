import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, readFileSync } from 'node:fs'

import type { WriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { fleets as shapeFleets, lanes, shape, systemName } from './shape.ts'

import type { Shape } from './shape.ts'

const FLUSH_BYTES = 1 << 20

export type Written = { readonly galaxy: Shape; readonly bytes: number; readonly rules: number; readonly fleets: number }

export async function writeGalaxy(file: string, target: number, seed: number): Promise<Written> {
  const galaxy = shape(target, seed)
  await mkdir(dirname(file), { recursive: true })
  // Its own name per writer: two processes may write the same galaxy at once, and the last rename wins.
  const partial = `${file}.${randomUUID()}.partial`
  const out = createWriteStream(partial)
  try {
    const written = await writeRecords(out, galaxy, seed)
    await rename(partial, file)
    await dropStale(file, target, seed)
    return { galaxy, bytes: written.bytes, rules: written.rules, fleets: written.fleets }
  } catch (error) {
    out.destroy()
    await rm(partial, { force: true })
    throw error
  }
}

async function writeRecords(out: WriteStream, galaxy: Shape, seed: number): Promise<{ readonly bytes: number; readonly rules: number; readonly fleets: number }> {
  let bytes = 0
  let buffer = ''
  const flush = async () => {
    bytes += Buffer.byteLength(buffer)
    const open = out.write(buffer)
    buffer = ''
    if (!open) {
      await once(out, 'drain')
    }
  }
  const put = (text: string): boolean => {
    buffer += text
    return buffer.length >= FLUSH_BYTES
  }
  put(`{"spec":"galaxy","version":1,"s":[`)
  let first = true
  for (let ring = galaxy.rings.length - 1; ring >= 0; ring--) {
    for (let slot = 0; slot < (galaxy.rings[ring] ?? 0); slot++) {
      const flows = lanes(galaxy, ring, slot)
      if (put(`${first ? '' : ','}{"n":"${systemName(ring, slot)}"${flows.length ? `,"l":[${flows.join(',')}]` : ''}}`)) {
        await flush()
      }
      first = false
    }
  }
  const { rules, fleets } = shapeFleets(galaxy)
  put(`],"r":[${rules.map(({ from, to }) => `{"f":${from},"t":${to}}`).join(',')}],"f":[`)
  for (const [at, fleet] of fleets.entries()) {
    if (put(`${at ? ',' : ''}{"f":"${fleet.faction}","p":${fleet.port}${fleet.rules.length ? `,"r":[${fleet.rules.join(',')}]` : ''}}`)) {
      await flush()
    }
  }
  put(`],"g":[{"n":"Seed ${seed}","s":[`)
  for (let at = 0; at < galaxy.systems; at++) {
    if (put(at ? `,${at}` : '0')) {
      await flush()
    }
  }
  const fleetList = fleets.map((_, at) => at)
  put(`],"f":[${fleetList.join(',')}]}]}`)
  await flush()
  out.end()
  await once(out, 'finish')
  return { bytes, rules: rules.length, fleets: fleets.length }
}

async function dropStale(file: string, target: number, seed: number): Promise<void> {
  const prefix = `galaxy-${target}-s${seed}-`
  const dir = dirname(file)
  for (const name of await readdir(dir)) {
    if (name.startsWith(prefix) && name.endsWith('.json') && name !== basename(file)) {
      await rm(join(dir, name), { force: true })
    }
  }
}

// Names the generator's sources, so a galaxy written by an older generator is never read as this one's.
const GENERATOR = createHash('sha256')
  .update(readFileSync(new URL('generate.ts', import.meta.url)))
  .update(readFileSync(new URL('shape.ts', import.meta.url)))
  .digest('hex')
  .slice(0, 8)

export function galaxyFile(dir: string, target: number, seed: number): string {
  return `${dir}/galaxy-${target}-s${seed}-${GENERATOR}.json`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      systems: { type: 'string', default: '1000000' },
      seed: { type: 'string', default: '1' },
      out: { type: 'string', default: fileURLToPath(new URL('../../out/galaxy', import.meta.url)) },
    },
  })
  const target = Number(values.systems)
  const seed = Number(values.seed)
  if (!Number.isInteger(target) || target < 1000 || !Number.isInteger(seed) || seed < 0) {
    throw new RangeError('--systems takes a whole number of at least 1000, --seed a whole number')
  }
  const started = performance.now()
  const written = await writeGalaxy(galaxyFile(values.out, target, seed), target, seed)
  console.log(`${written.galaxy.systems} systems, ${written.rules} rules, ${written.fleets} fleets, ${written.bytes} bytes in ${Math.round(performance.now() - started)} ms`)
}
