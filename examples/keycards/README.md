# Keycards

A local page where each person's keycard opens rooms of a building with some scopes (`enter`, `safe`, `admin`), through teams and other people whose routes narrow them. Hover a person to tint every room by their scopes there; hover a room to see who holds which scope in it, and the routes that gave it.

```sh
pnpm run build:native && pnpm run build && node examples/keycards/server.ts
```

Then open http://127.0.0.1:4970/; `--port` picks another. Node runs `server.ts` by stripping its types (Node 22.18 or later).

## The spec

[`spec.json`](spec.json), a spec of its own. The server builds the micrograph through the spec's builder ([`site.ts`](site.ts)) from a building or a generated campus ([`sites.ts`](sites.ts)), validates it and builds the engine.

| Kind | Identity | Slots |
|---|---|---|
| `place` | `name` | — |
| `access` | — | `place` → place or `holder` → holder (one), `within` → access (set) |
| `replacement` | — | `from`, `to` → access |
| `grant` | `scope` | `opens` → access (ordered), `replacements` → replacement (set) |
| `holder` | `name` | `grants` → grant (ordered) |
| `site` | `name` | `places` (set), `teams`, `people` (ordered) |

- **Walk `card`:** from a grant, roots `opens`, step `within`, rewritten through the grant's `replacements`.
- **Crossing:** an access naming a holder enters that holder's grants. Under `matching`, only the grant whose `scope` equals the crossing grant's: a route keeps the scope it was granted in. Under `all`, every grant: a route takes every scope the holder has.
- **Narrowing a zone:** a grant that leaves rooms out of a zone opens the zone's usual access and replaces the access of each zone holding a left-out room with one listing the rest. A grant's replacements apply to its whole reading, so the builder refuses one that would narrow a zone another of its places holds. Equal accesses, grants and holders are one record, so people of one team share their grants.
- **A place's scopes** for a person are the scopes of the grants whose reading reaches an access of it, over the person's grants.
- **Rules:** K10 a holder's grants have distinct scopes, K11 no two replacements of a grant share a `from` and no `to` is a `from`, K12 a replacement's `from` and `to` name one place or holder, K13 every cycle passes through `within` or a holder access, K14 forward references only within a cycle, K15 accesses are numbered children first, K16 a rewrite refuses to drop members its reader does not know.
- **Domain:** walk `card`, package kind `place`, dependencies `access.target`, so the query language's domain operators answer for places.

## What it asks

| Query | Shows |
|---|---|
| `graph(paths(card, cross, holder = $who, listers(nodes(place), access, target)))` | the places a person reaches, by the grants each route reads: the tint |
| `graph(paths(card, cross, people's grants, listers(place = $room, access, target)))` | which grants reach a room, and through which grants' scopes |
| `why(place = $room, k: 2, sources: people's grants, cross, total, bySource)` | the first routes from each grant to the room, and how many there are |
| `graph(paths(card, cross, people, listers(nodes(place), access, target)))` | every person × place → scopes at once: the relation's size |

- A holder source stands for its grants (query language §4.4), so the engine joins people to their grants. The room queries keep grants as sources, so people sharing a grant share its routes.
- The relation is counted from one answer, a person at a time. Its size, and the bytes it would take as JSON rows, sit beside the document's.
- **Campus:** many buildings, departments spread over them, contractors whose firms skip locked wings, and thousands of people; built on the first click.

## The readout

- **Document:** the micrograph's bytes; **person × room → scopes:** pairs and (person, room, scope) triples; **as JSON:** the relation written as rows, against the document.
- **Relation query, last hover:** the engine's `stats.ms` and steps; **held:** the most a run held against the engine's default limit (query language §8, B5).
- **Server RSS**, and the time to write, validate and load the document.
- Runs take a budget of 10⁸ steps and 2 s; a refused run shows `refused · <kind>`.
