# Rush Hour

A metro map with thousands of commuters, each reading the network through their own detours. Close a station and the engine routes every rider again.

```sh
pnpm run build:native && pnpm run build && node examples/rush-hour/server.ts
```

Then open http://127.0.0.1:4956/. `--network small|large`, `--riders` and `--seed` shape the metro, `--port` the port. Node runs `server.ts` by stripping its types (Node 22.18 or later). The metro and its riders are synthetic, generated from the seed.

## The metro

[`spec.json`](spec.json) declares five kinds.

| Kind | Slots | Holds |
|---|---|---|
| `station` | — | a station |
| `stop` | `next` (set of stops), `station` | a station's street, a line's platform there, or a platform's twin |
| `detour` | `from`, `to` (stops) | a platform and its twin |
| `rider` | `home`, `work` (streets), `detours` | a commuter |
| `metro` | `stops`, `riders` | the root |

- **Walk `ride`:** from a rider's `home`, stepping `next`, rewritten through the rider's `detours`.
- **Changing lines** goes platform → street → platform, so a change costs two stops.
- **A twin** steps to its platform's line neighbours but not to the street. A rider who avoids a platform reads its twin instead: they ride through but never get off or change there.
- **Closing a station** takes its stops out of the network, track included. The document is rewritten and the engine rebuilt.
- **Domain:** walk `ride`, package kind `station`, dependencies `{stop, station}`, so `dropped` takes stations.

## What it asks

| Query | Shows |
|---|---|
| `shortest(k: 1, paths(ride, listers(nodes(stop, name = $work), rider, work), nodes(stop, name = $work)))` | each rider's shortest ride to work; one run per destination, over the riders who work there |
| `dropped(nodes(station, name = $station), sources: nodes(rider), bySource)` | per rider, the stops only that station leads to; a rider whose workplace is among them, who lives or works there, or who has no route already would be stranded |

- **Crowding:** the riders on each stretch of line, summed from the routes, set its width.
- **Rerouted, stranded:** riders routed both times whose route changed since the last answer, and riders with no route.
- **Scale:** the network and rider count are picked on the page.
- **Budget:** each run gets the chosen step budget, a time limit and the engine's default memory limit. Riders whose run is refused get no answer: they are drawn grey, and the page says so.

## The readout

- **Riders per second:** riders routed per second of engine time, summed over the runs.
- **Queries, engine time, slowest run, steps, held, built:** the runs' own stats ([query language](../../docs/query-language.md) §6 `Stats`; steps B1, held and built B5, the cache B6).
- **Server, round trip:** wall time in the server, and with HTTP and JSON.
- **Engine:** document size, engine build, the memory limit per run, server RSS and heap.
