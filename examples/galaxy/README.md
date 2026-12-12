# Galaxy

A spinning galaxy of up to millions of star systems joined by hyperspace lanes. Clicking a star streams what its lanes reach; picking a port and a star counts every faction's routes between them.

```sh
pnpm run build:native && pnpm run build && node examples/galaxy/server.ts
```

Then open http://127.0.0.1:4953/. `--systems` picks the galaxy (default 1,000,000), `--port` the port. The page offers 50k, 300k, 1M and 3M systems.

## The galaxy

- Synthetic: [`generate.ts`](generate.ts) writes it from a seed, streamed to `out/galaxy/`, never held in memory. `node examples/galaxy/generate.ts --systems <N> --seed <S>`.
- [`shape.ts`](shape.ts) places systems on rings along four spiral arms; positions and names (`ring.slot`) follow from the seed.
- [`spec.json`](spec.json):

| Kind | Slots | Holds |
|---|---|---|
| `system` | `lanes` (set of systems) | lanes to neighbours one or two rings further out |
| `rule` | `from`, `to` (systems) | a blockade: a lane into `from` goes to `to`, in the same ring |
| `fleet` | `port` (a system), `rules` | one per faction at each port |
| `galaxy` | `systems`, `fleets` | the root |

The walk `flight` starts at a fleet's `port`, steps `lanes` and rewrites through its `rules` (query language §1, Reading), so factions at one port fly different routes.

## Queries

| Click | Query |
|---|---|
| a star | `steps(flight, named(system, name, $system))`, streamed in 16 KiB chunks; Upstream uses `reverseSteps` |
| a port, then a star | `count` and `shortest(k: 4)` of `paths(flight, listers(named(system, name, $port), fleet, port), named(system, name, $to))` |
| a flight with no route | `intersect(named(system, name, $to), steps(flight, named(system, name, $port)))`: no lane leads there, or only this faction's blockades stop it |

A route is a distinct lane sequence, port to destination. Edges count per list entry (query language §1, Reading): a lane diverted onto a system another lane already reaches is a route of its own, so the page says "lane routes".

Every click ends on screen: routes with their count, no route and why, refused with the limit hit, or an error.

## The readout

- **First chunk, total:** time to the first streamed chunk and to the end, on the server.
- **Engine, steps, held, built:** the run's stats (query language B2, B5, B6) against its limits.
- **Server RSS:** sampled while the answer streams, beside the systems lit.
- **Galaxy:** generating, reading and building the engine.

## Gallery

[`demo.ts`](demo.ts) plugs it into [demos](../demos): the tile lights what a new star reaches each tick on the 50k galaxy; the full view starts there, and bigger galaxies load from its size picker.
