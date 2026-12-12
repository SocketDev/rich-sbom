# Gauges

Steps, time and memory gauges for one engine run against its limits (query language §8: B2 to B5), and preset runs that hit each limit. The boards are [galton](../galton)'s.

```sh
pnpm run build:native && pnpm run build && node examples/gauges/server.ts
```

Then open http://127.0.0.1:4963/; `--port` picks another.

## The gauges

- One dial per limit: `steps` of `budget`, `ms` of `timeLimitMs`, `held` of `memoryLimit`.
- A refused run turns the dial it hit red and is stamped `REFUSED · <kind>`. A run is refused whole, never cut short.
- `shortest k` checks its listing's steps before listing (B3), so it can be refused below the budget.

## Presets

Each preset tightens the limits it runs under: the tile's, or on the page the tile's with a 1 s time limit. Runs are `count`, `all` or `shortest 1000` over a board of 60, 120 or 240 rows.

## Embedding

`gauges.js` exports `drawGauges(ctx, box, run, options)`; `run` is `{ stats, limits, error? }` as a run answers it. A tile imports it as `/files/gauges/gauges.js`.

## Tile

Runs the presets in turn under the tile's limits.
