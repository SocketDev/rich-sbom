import { place, via } from './site.ts'

import type { HolderDef, Opens, PersonDef, PlaceDef, Scope, SiteDef } from './site.ts'

const room = (name: string): PlaceDef => ({ name })
const zone = (name: string, ...within: PlaceDef[]): PlaceDef => ({ name, within })

function member(name: string, team: string, scopes: readonly Scope[], ...more: [Scope, Opens][]): PersonDef {
  const grants: Partial<Record<Scope, Opens[]>> = {}
  for (const scope of scopes) {
    grants[scope] = [via(team)]
  }
  for (const [scope, opens] of more) {
    grants[scope] = [...(grants[scope] ?? []), opens]
  }
  return { name, team, grants }
}

export const NORTHGATE: SiteDef = {
  name: 'Northgate',
  places: [
    zone(
      'Northgate',
      zone(
        'Floor 2',
        zone('Lab wing', room('Wet lab'), room('Clean room'), room('Freezer')),
        zone('Server hall', room('Server room'), room('Network closet')),
        zone('Exec suite', room('CEO office'), room('Boardroom')),
      ),
      zone(
        'Floor 1',
        room('Open office'),
        room('Meeting A'),
        room('Meeting B'),
        room('Print room'),
        zone('Finance wing', room('Finance office'), room('Records'), room('Safe room')),
      ),
      zone('Ground floor', room('Lobby'), room('Café'), room('Mailroom'), room('Loading dock'), room('Security desk')),
      zone('Basement', room('Plant room'), room('Archive'), room('Vault')),
    ),
  ],
  teams: [
    { name: 'Everyone', grants: { enter: [place('Lobby'), place('Café'), place('Open office'), place('Meeting A'), place('Meeting B'), place('Print room')] } },
    { name: 'Visitors', grants: { enter: [place('Lobby'), place('Café'), place('Meeting A')] } },
    { name: 'Engineering', grants: { enter: [via('Everyone'), place('Lab wing')], safe: [place('Freezer')] } },
    { name: 'Finance', grants: { enter: [via('Everyone'), place('Finance wing'), place('Archive')], safe: [place('Safe room'), place('Vault')] } },
    { name: 'IT', grants: { enter: [via('Everyone'), place('Server hall'), place('Basement', 'Vault')], safe: [place('Server room')], admin: [place('Server hall')] } },
    { name: 'Facilities', grants: { enter: [place('Northgate', 'Vault', 'Server room')], admin: [place('Plant room'), place('Loading dock')] } },
    { name: 'Security', grants: { enter: [via('Facilities'), place('Server room'), place('Vault')], safe: [place('Security desk'), place('Vault')], admin: [place('Northgate')] } },
    { name: 'Executives', grants: { enter: [via('Everyone'), place('Exec suite'), place('Finance wing')], safe: [place('Exec suite'), place('Safe room')] } },
    { name: 'Acme Cleaning', grants: { enter: [place('Northgate', 'Server hall', 'Exec suite', 'Vault', 'Safe room')] } },
  ],
  people: [
    member('Ada', 'Engineering', ['enter', 'safe']),
    member('Bruno', 'Engineering', ['enter', 'safe']),
    member('Chen', 'Engineering', ['enter', 'safe']),
    member('Eli', 'Engineering', ['enter']),
    member('Fatima', 'Engineering', ['enter', 'safe'], ['admin', via('IT')]),
    member('Gus', 'Finance', ['enter', 'safe']),
    member('Hana', 'Finance', ['enter', 'safe']),
    member('Ivan', 'Finance', ['enter']),
    member('Jo', 'IT', ['enter', 'safe', 'admin']),
    member('Kai', 'IT', ['enter', 'safe']),
    member('Lena', 'Facilities', ['enter', 'admin']),
    member('Marco', 'Security', ['enter', 'safe', 'admin']),
    member('Nia', 'Security', ['enter', 'safe']),
    member('Olga', 'Executives', ['enter', 'safe'], ['enter', via('Engineering')]),
    member('Pavel', 'Executives', ['enter', 'safe'], ['enter', via('Finance')], ['safe', via('Finance')]),
    member('Quinn', 'Olga', ['enter']),
    member('Rosa', 'Acme Cleaning', ['enter']),
    member('Sam', 'Acme Cleaning', ['enter']),
    member('Tess', 'Facilities', ['enter']),
    member('Uma', 'Visitors', ['enter']),
  ],
}

type Random = () => number

function randomOf(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(list: readonly T[], next: Random): T {
  const chosen = list[Math.floor(next() * list.length)]
  if (chosen === undefined) {
    throw new Error('Nothing to pick from')
  }
  return chosen
}

const FIRST = ['Ada', 'Bo', 'Cy', 'Dee', 'Eli', 'Fay', 'Gil', 'Hal', 'Ida', 'Jun', 'Kit', 'Lou', 'Mo', 'Ned', 'Oz', 'Pia', 'Rae', 'Sol', 'Tam', 'Uli', 'Val', 'Wyn', 'Xia', 'Yan', 'Zed']
const LAST = ['Ash', 'Birch', 'Cedar', 'Dale', 'Elm', 'Fern', 'Glen', 'Heath', 'Ivy', 'Lark', 'Moss', 'Oak', 'Pine', 'Reed', 'Sage', 'Thorn', 'Vale', 'Wren']

export type CampusSize = { readonly buildings: number; readonly people: number }

export const CAMPUS: CampusSize = { buildings: 120, people: 20000 }

export function campus(seed: number, size: CampusSize = CAMPUS): SiteDef {
  const next = randomOf(seed)
  const places: PlaceDef[] = []
  const lobbies: string[] = []
  const zones: { readonly building: string; readonly name: string; readonly rooms: readonly string[] }[] = []
  const secure: string[][] = []
  for (let b = 1; b <= size.buildings; b++) {
    const building = `B${String(b).padStart(2, '0')}`
    const floors: PlaceDef[] = []
    const locked: string[] = []
    const floorCount = 3 + Math.floor(next() * 4)
    for (let f = 0; f < floorCount; f++) {
      const floor = `${building}/${f}`
      const within: PlaceDef[] = []
      if (f === 0) {
        within.push(room(`${floor} lobby`))
        lobbies.push(`${floor} lobby`)
      }
      const wings = 1 + Math.floor(next() * 3)
      for (let w = 0; w < wings; w++) {
        const wing = `${floor}${'ABC'[w]}`
        const rooms = Array.from({ length: 4 + Math.floor(next() * 7) }, (_, r) => `${wing}.${r + 1}`)
        within.push(zone(wing, ...rooms.map(room)))
        zones.push({ building, name: wing, rooms })
        if (next() < 0.15) {
          locked.push(wing)
        }
      }
      floors.unshift(zone(floor, ...within))
    }
    places.push(zone(building, ...floors))
    secure.push(locked)
  }

  const teams: HolderDef[] = [{ name: 'Everyone', grants: { enter: lobbies.map(lobby => place(lobby)) } }]
  const departments: string[] = []
  const departmentCount = Math.max(1, Math.round(size.people / 60))
  for (let d = 1; d <= departmentCount; d++) {
    const name = `Dept ${d}`
    departments.push(name)
    const home = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(zones, next))
    const enter: Opens[] = [via('Everyone'), ...home.map(each => place(each.name))]
    const safe: Opens[] = home.flatMap(each => (next() < 0.5 ? [place(pick(each.rooms, next))] : []))
    const admin: Opens[] = next() < 0.2 ? [place(pick(home, next).name)] : []
    teams.push({ name, grants: { enter, ...(safe.length ? { safe } : {}), ...(admin.length ? { admin } : {}) } })
  }
  for (const [at, building] of places.entries()) {
    const locked = secure[at] ?? []
    teams.push({ name: `${building.name} facilities`, grants: { enter: [place(building.name, ...locked)], admin: [place(building.name)] } })
  }
  teams.push({
    name: 'Security',
    grants: { enter: places.map(each => place(each.name)), safe: departments.map(via), admin: places.map(each => via(`${each.name} facilities`)) },
  })
  const firms = ['North Clean', 'Brightway', 'Keystone']
  for (const firm of firms) {
    const sites = places.filter(() => next() < 0.3)
    teams.push({ name: firm, grants: { enter: sites.map(each => place(each.name, ...(secure[places.indexOf(each)] ?? []))) } })
  }

  const people: PersonDef[] = []
  const names = new Set<string>()
  for (let p = 0; p < size.people; p++) {
    const base = `${pick(FIRST, next)} ${pick(LAST, next)}`
    let name = base
    for (let n = 2; names.has(name); n++) {
      name = `${base} ${n}`
    }
    names.add(name)
    const roll = next()
    if (roll < 0.04) {
      people.push(member(name, pick(firms, next), ['enter']))
    } else if (roll < 0.05) {
      people.push(member(name, 'Security', ['enter', 'safe']))
    } else if (roll < 0.06) {
      people.push(member(name, `${pick(places, next).name} facilities`, ['enter', 'admin']))
    } else {
      const team = pick(departments, next)
      const scopes: Scope[] = next() < 0.6 ? ['enter', 'safe'] : ['enter']
      if (next() < 0.05) {
        scopes.push('admin')
      }
      const more: [Scope, Opens][] = next() < 0.1 ? [['enter', via(pick(departments, next))]] : []
      people.push(member(name, team, scopes, ...more))
    }
  }
  return { name: 'Campus', places, teams, people }
}
