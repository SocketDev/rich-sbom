export type Role = 'father' | 'mother'

type Sex = 'male' | 'female'

export type Realm = { readonly name: string; readonly male: readonly string[]; readonly female: readonly string[] }

export type House = {
  readonly name: string
  readonly realm: string
  readonly colour: string
  readonly crest: string
  readonly prefixes: readonly string[]
  // Its share of the founders.
  readonly size: number
  // The era from which no son is born to the house, so it ends with its daughters.
  readonly endsIn?: number
  // A cadet branch, founded from a younger son of `of` in era `founded`.
  readonly cadet?: { readonly of: string; readonly founded: number }
}

export type Era = { readonly name: string; readonly from: number }

export const REALMS: readonly Realm[] = [
  { name: 'Vyrmoor', male: ['ion', 'emar', 'oth', 'ard'], female: ['ielle', 'enne', 'yth', 'ara'] },
  { name: 'the Ostmarch', male: ['rik', 'gard', 'ulf', 'vald'], female: ['hild', 'run', 'gerd', 'wyn'] },
  { name: 'Kesh Ardun', male: ['ash', 'ir', 'unek', 'esh'], female: ['ime', 'ani', 'esha', 'iru'] },
]

export const HOUSES: readonly House[] = [
  { name: 'Aurelmont', realm: 'Vyrmoor', colour: '#e3b23c', crest: 'a golden sun', prefixes: ['Aur', 'Cael', 'Ther', 'Ys'], size: 0.35 },
  { name: 'Vane', realm: 'Vyrmoor', colour: '#f1dc94', crest: 'a pale sun', prefixes: ['Aur', 'Vel', 'Ys'], size: 0, cadet: { of: 'Aurelmont', founded: 2 } },
  { name: 'Thornvale', realm: 'Vyrmoor', colour: '#d1495b', crest: 'a red thorn', prefixes: ['Mord', 'Sev', 'Cyr'], size: 3 },
  { name: 'Greymarch', realm: 'Vyrmoor', colour: '#8c9bb4', crest: 'a grey tower', prefixes: ['Hal', 'Orm', 'Bel'], size: 4, endsIn: 5 },
  { name: 'Ostrevan', realm: 'the Ostmarch', colour: '#2ec4b6', crest: 'a teal heron', prefixes: ['Ost', 'Brann', 'Eg'], size: 5 },
  { name: 'Kelvarr', realm: 'the Ostmarch', colour: '#9b6bff', crest: 'a violet raven', prefixes: ['Kel', 'Thrym', 'Ask'], size: 4, endsIn: 4 },
  { name: 'Dunmerrow', realm: 'the Ostmarch', colour: '#5fbf5f', crest: 'a green oak', prefixes: ['Dun', 'Har', 'Sig'], size: 6 },
  { name: 'Sarnhold', realm: 'Kesh Ardun', colour: '#f08a3c', crest: 'an orange drake', prefixes: ['Sar', 'Zeph', 'Tam'], size: 6 },
  { name: 'Ithrask', realm: 'Kesh Ardun', colour: '#4f8fe8', crest: 'a blue spear', prefixes: ['Ith', 'Raz', 'Qar'], size: 6 },
]

export const ERAS: readonly Era[] = [
  { name: 'the Founding', from: 0 },
  { name: 'the War of Three Crowns', from: 3 },
  { name: 'the Concord', from: 7 },
  { name: 'the Usurpation', from: 10 },
  { name: 'the Restoration', from: 12 },
  { name: 'the Waning', from: 15 },
]

// The crown's houses marry among themselves to keep the claim.
const ROYAL = new Set(['Aurelmont', 'Vane'])
const ERA = { war: 1, concord: 2, usurpation: 3, restoration: 4 } as const
const ALLIANCES: readonly (readonly [string, string])[] = [
  ['Aurelmont', 'Ostrevan'],
  ['Thornvale', 'Sarnhold'],
  ['Greymarch', 'Ithrask'],
  ['Kelvarr', 'Dunmerrow'],
]

export const SEED = 10
export const GENERATIONS = 19
const FOUNDERS = 1200
const PEOPLE = 1600
const OUTSIDERS = 0.04
const UNKNOWN = 0.015

export type Person = { readonly id: string; readonly name: string; readonly house: string | null; readonly era: string; readonly chronicle?: string }

export type Claim = { readonly child: string; readonly role: Role } & ({ readonly parent: string } | { readonly unknown: true })

/** A seeded chronicle of the houses; `root` is the heir its last generation crowns. */
export type Lineage = { readonly seed: number; readonly generations: number; readonly root: string; readonly people: readonly Person[]; readonly claims: readonly Claim[] }

type Born = {
  readonly id: string
  readonly name: string
  readonly sex: Sex
  house: House | null
  readonly generation: number
  readonly father?: Born
  readonly mother?: Born
  chronicle?: string
}

function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function at<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) {
    throw new RangeError(`No entry ${index} of ${list.length}`)
  }
  return found
}

export function eraOf(generation: number): number {
  return ERAS.findLastIndex(era => era.from <= generation)
}

export function houseAt(index: number): House {
  return at(HOUSES, index)
}

function realmOf(house: House): Realm {
  const realm = REALMS.find(entry => entry.name === house.realm)
  if (realm === undefined) {
    throw new RangeError(`No realm ${house.realm}`)
  }
  return realm
}

function allied(a: House, b: House): boolean {
  return ALLIANCES.some(([x, y]) => (x === a.name && y === b.name) || (x === b.name && y === a.name))
}

// How strongly an era's custom draws a groom of `groom` to a bride of `bride`.
function draw(era: number, groom: House | null, bride: House | null): { readonly weight: number; readonly why?: string } {
  if (groom === null || bride === null) {
    return { weight: 1 }
  }
  const realm = groom.realm === bride.realm
  if (ROYAL.has(groom.name) && ROYAL.has(bride.name)) {
    return groom === bride ? { weight: 5000, why: 'cousin' } : { weight: 5000, why: era >= ERA.restoration ? 'return' : 'cousin' }
  }
  if (era === ERA.war && groom === bride) {
    return { weight: 24, why: 'cousin' }
  }
  if (era === ERA.concord && allied(groom, bride)) {
    return { weight: 30, why: 'alliance' }
  }
  if (era === ERA.usurpation && groom.name === 'Thornvale' && bride.name === 'Aurelmont') {
    return { weight: 60, why: 'usurpation' }
  }
  if (era >= ERA.restoration && groom.name === 'Vane' && bride.name === 'Aurelmont') {
    return { weight: 60, why: 'return' }
  }
  if (era >= ERA.restoration && groom === bride) {
    return { weight: 10, why: 'cousin' }
  }
  if (era === 0) {
    return { weight: realm ? 6 : 1 }
  }
  return { weight: realm ? 3 : era === ERA.war ? 0.2 : 1 }
}

function siblings(a: Born, b: Born): boolean {
  return (a.father !== undefined && a.father === b.father) || (a.mother !== undefined && a.mother === b.mother)
}

function label(person: Born): string {
  return person.house === null ? person.name : `${person.name} of ${person.house.name}`
}

function chronicled(why: string, groom: Born, bride: Born): string {
  const era = at(ERAS, eraOf(groom.generation)).name
  switch (why) {
    case 'cousin':
      return `In ${era}, ${label(groom)} wed his cousin ${bride.name} to keep the claim of ${groom.house?.name ?? 'his line'}.`
    case 'alliance':
      return `${label(groom)} wed ${label(bride)}, sealing ${era}.`
    case 'usurpation':
      return `${label(groom)} seized the crown in ${era} and wed ${label(bride)} to hold it.`
    default:
      return `${label(groom)} wed ${label(bride)}, returning the cadet branch to the main line in ${era}.`
  }
}

/** The houses' lineage over `generations`, the same for the same seed. */
export function lineage(seed = SEED, generations = GENERATIONS): Lineage {
  const next = random(seed)
  const pick = <T>(list: readonly T[]): T => at(list, Math.floor(next() * list.length))
  let count = 0
  const born: Born[] = []
  const unknown = new Set<Born>()
  const birth = (sex: Sex, house: House | null, generation: number, realm: Realm, father?: Born, mother?: Born): Born => {
    const prefix = house === null ? pick(['El', 'Mira', 'Tob', 'Wen', 'Ros', 'Fen']) : pick(house.prefixes)
    const person: Born = { id: `P${++count}`, name: prefix + pick(sex === 'male' ? realm.male : realm.female), sex, house, generation, ...(father ? { father } : {}), ...(mother ? { mother } : {}) }
    born.push(person)
    return person
  }
  const founding = HOUSES.filter(house => house.size > 0)
  const shares = founding.reduce((sum, house) => sum + house.size, 0)
  let generation: Born[] = []
  for (const house of founding) {
    for (let n = 0; n < Math.round((FOUNDERS * house.size) / shares); n++) {
      const person = birth(n % 2 === 0 ? 'male' : 'female', house, 0, realmOf(house))
      unknown.add(person)
      generation.push(person)
    }
  }
  for (const house of founding) {
    const first = generation.find(person => person.house === house && person.sex === 'male')
    if (first) {
      first.chronicle = `${label(first)} founded the house in ${house.realm}, in ${at(ERAS, 0).name}.`
    }
  }
  const heir: Born[] = []
  for (let g = 0; g < generations - 1; g++) {
    const era = eraOf(g)
    const men = generation.filter(person => person.sex === 'male').sort((a, b) => Number(ROYAL.has(b.house?.name ?? '')) - Number(ROYAL.has(a.house?.name ?? '')))
    const women = new Map<House | null, Born[]>()
    for (const woman of generation.filter(person => person.sex === 'female')) {
      women.set(woman.house, [...(women.get(woman.house) ?? []), woman])
    }
    const couples: [Born, Born][] = []
    for (const groom of men) {
      const royal = ROYAL.has(groom.house?.name ?? '')
      if (!royal && next() < 0.12) {
        continue
      }
      let bride: Born | undefined
      let why: string | undefined
      if (royal || next() >= OUTSIDERS) {
        const groups = [...women].map(([house, list]) => ({ list, ...draw(era, groom.house, house) }))
        let target = next() * groups.reduce((sum, { weight, list }) => sum + weight * list.length, 0)
        const group = groups.find(({ weight, list }) => (target -= weight * list.length) < 0)
        const open = group?.list.filter(candidate => !siblings(groom, candidate)) ?? []
        if (group && open.length > 0) {
          bride = pick(open)
          why = group.why
          group.list.splice(group.list.indexOf(bride), 1)
        }
      }
      if (bride === undefined) {
        bride = birth('female', null, g, groom.house === null ? pick(REALMS) : realmOf(groom.house))
        unknown.add(bride)
      } else {
        if (why !== undefined && groom.chronicle === undefined && next() < (why === 'cousin' ? 0.04 : 0.3)) {
          groom.chronicle = chronicled(why, groom, bride)
        }
      }
      couples.push([groom, bride])
    }
    const children: Born[] = []
    const mean = (PEOPLE * (0.93 + 0.14 * next())) / Math.max(1, couples.length)
    for (const [father, mother] of couples) {
      const many = Math.floor(mean) + (next() < mean % 1 ? 1 : 0)
      for (let c = 0; c < many; c++) {
        const ended = father.house?.endsIn !== undefined && father.house.endsIn <= eraOf(g + 1)
        const sex: Sex = ended || next() < 0.5 ? 'female' : 'male'
        const realm = father.house === null ? at(REALMS, 0) : realmOf(father.house)
        const child = birth(sex, father.house, g + 1, realm, father, mother)
        if (next() < UNKNOWN && g + 1 < generations - 1) {
          unknown.add(child)
        }
        children.push(child)
      }
    }
    const cadets = HOUSES.filter(house => house.cadet !== undefined && house.cadet.founded === eraOf(g + 1) && eraOf(g) < house.cadet.founded)
    for (const cadet of cadets) {
      const sons = children.filter(child => child.sex === 'male' && child.house?.name === cadet.cadet?.of)
      for (const son of sons.slice(1, 1 + Math.ceil(sons.length / 3))) {
        son.house = cadet
      }
      const first = children.find(child => child.house === cadet)
      if (first) {
        first.chronicle = `${label(first)} founded the cadet branch, a younger son of ${cadet.cadet?.of}, in ${at(ERAS, eraOf(g + 1)).name}.`
      }
    }
    for (const house of HOUSES.filter(entry => entry.endsIn === eraOf(g + 1) && eraOf(g) < entry.endsIn)) {
      const last = [...children].reverse().find(child => child.house === house)
      if (last) {
        last.chronicle = `With ${label(last)}, born in ${at(ERAS, eraOf(g + 1)).name}, the line of ${house.name} ended.`
      }
    }
    const royal = children.filter(child => child.house?.name === 'Aurelmont' && child.sex === 'male')
    heir.splice(0, heir.length, ...royal.slice(0, 1))
    generation = children
  }
  const root = heir[0]
  if (root === undefined) {
    throw new Error('The last generation crowns no heir of Aurelmont')
  }
  root.chronicle = `${label(root)}, heir of ${at(ERAS, eraOf(root.generation)).name}.`
  return { seed, generations, root: root.id, people: born.map(personOf), claims: claimsOf(born, unknown, next) }
}

function personOf(person: Born): Person {
  return {
    id: person.id,
    name: person.name,
    house: person.house?.name ?? null,
    era: at(ERAS, eraOf(person.generation)).name,
    ...(person.chronicle === undefined ? {} : { chronicle: person.chronicle }),
  }
}

// A few records disagree, as chronicles do: a child's parents written in each other's roles, or a second father claimed.
const ERRATA = 0.0015

function claimsOf(born: readonly Born[], unknown: ReadonlySet<Born>, next: () => number): Claim[] {
  const claims: Claim[] = []
  const men = born.filter(person => person.sex === 'male')
  for (const child of born) {
    if (unknown.has(child) || child.father === undefined || child.mother === undefined) {
      claims.push({ child: child.id, role: 'father', unknown: true }, { child: child.id, role: 'mother', unknown: true })
      continue
    }
    const errata = next()
    if (errata < ERRATA) {
      claims.push({ child: child.id, role: 'mother', parent: child.father.id }, { child: child.id, role: 'father', parent: child.mother.id })
      continue
    }
    claims.push({ child: child.id, role: 'father', parent: child.father.id }, { child: child.id, role: 'mother', parent: child.mother.id })
    if (errata < 2 * ERRATA) {
      const father = child.father
      const rival = men.find(man => man.generation === father.generation && man.house === father.house && man !== father)
      if (rival) {
        claims.push({ child: child.id, role: 'father', parent: rival.id })
      }
    }
  }
  return claims
}
