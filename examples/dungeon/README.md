# Dungeon keys

A local page where heroes with different keys explore a dungeon: their routes to the treasure, the rooms they reach, and what they lose when a room caves in.

```sh
pnpm run build:native && pnpm run build && node examples/dungeon/server.ts
```

Then open http://127.0.0.1:4964/. Node runs `server.ts` by stripping its types (Node 22.18 or later). `--port` changes the port.

## The dungeon

[`spec.json`](spec.json) declares five kinds; the server generates a micrograph of them from a seed, validates it and builds the engine once.

| Kind | Slots | Holds |
|---|---|---|
| `place` | | a room, named `level.column` |
| `spot` | `place`, `leads` (set of spots) | where a hero can stand; a door adds a locked spot in no room that leads nowhere |
| `replacement` | `from`, `to` (spots) | a key: from a door's locked spot to its open one |
| `hero` | `start`, `replacements` | one per set of keys |
| `dungeon` | `places`, `spots`, `heroes`, `treasure` | the root |

- The walk `explore` starts at a hero's `start`, steps `leads` and rewrites through the hero's `replacements`.
- The domain binding makes places the packages and a spot's `place` its dependency, so `dropped` answers per room.

## The queries

Each with the hero as `$hero`:

- **Routes:** `count(paths(explore, hero, treasure))`.
- **Route:** `shortest(k: 1, …)` of the same paths.
- **Reached:** `graph(paths(explore, hero, every spot))`.
- **Caved in:** `dropped(place = $place, sources: hero)`, the rooms the hero reaches only through that room.

## The tile

A smaller dungeon. Each hero in turn explores, then caves in the middle room of their route.
