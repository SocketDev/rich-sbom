# Blackout

A night-time city whose lights go out where only a tripped substation feeds them.

```sh
pnpm run build:native && pnpm run build && node examples/blackout/server.ts
```

Then open http://127.0.0.1:4952/. `--seed` changes the city, `--size` the streets across (default 90), `--port` the port. Node runs `server.ts` by stripping its types (Node 22.18 or later). The city is synthetic, generated from the seed.

## The grid

[`spec.json`](spec.json) declares five kinds; the server generates a micrograph of them, validates it and builds the engine.

| Kind | Slots | Holds |
|---|---|---|
| `station` | — | a substation: transmission `T…` or distribution `D…` |
| `point` | `feeds` (set of points), `station` (optional) | homes, street junctions, open tie ends, and each substation's bus |
| `tie` | `from`, `to` (points) | a normally open switch: from its dead end to a junction of a neighbouring district |
| `plant` | `out` (points), `ties` | a power plant: the transmission buses it feeds, and the ties it reads closed |
| `grid` | `plants`, `ties` | the root |

- **Walk `power`:** from a plant through `out`, stepping `feeds`, rewritten through the plant's `ties`.
- **Domain:** walk `power`, package kind `station`, dependencies `{point, station}`, so `dropped` takes substations.
- **Shape:** plants feed transmission stations, which feed distribution stations, which feed a tree of street junctions, which feed homes. Downtown is meshed across districts; the edge is radial. Feeds point back in block order, so the grid has no cycle.

## What it asks

| Query | Shows |
|---|---|
| `dropped(nodes(station, name = $stations), sources: nodes(plant))` | the points every route from the plants reaches only through the tripped stations: what goes dark |
| `count(paths(power, nodes(plant), nodes(point, name = $home)))` | the feed routes to a home, per plant, exact |
| `shortest(k: 1, paths(power, nodes(plant), nodes(point, name = $home)))` | one shortest route per plant, drawn in the plant's colour |

- **Trip:** click a substation; shift-click adds or drops one. Clicking empty map relights.
- **Ties:** click a dashed tie to close it. Every plant then lists it in `ties`, so its reading rewrites the dead end to the junction beyond. The document is rewritten and the engine rebuilt.
- **Budget:** each run gets the chosen step budget, a time limit and the engine's default memory limit. A refused run leaves the map as it was and says why.

## The readout

- **Engine time, steps, held, built:** the run's own stats ([query language](../../docs/query-language.md) §6 `Stats`; steps B1, held and built B5, the cache B6).
- **Server, round trip:** wall time in the server, and with HTTP and JSON.
- **Engine:** document size, generation, validation and engine build, the memory limit per run, server RSS and heap.
