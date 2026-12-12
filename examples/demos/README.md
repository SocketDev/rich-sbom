# Demos

One local page where every demo runs live in a small tile; clicking a tile opens its full view.

```sh
pnpm run build:native && pnpm run build && node examples/demos/server.ts
```

Then open http://127.0.0.1:4960/demos; `--port` picks another.

## The page

- Each tile plays a slow loop of real queries and shows one live number, the engine time of its last tick and a 30-second sparkline of it. A refused run shows a red badge.
- Only tiles in view run, at most 8; the others, and every tile behind an open full view or in a hidden tab, stop querying and drawing.
- The server tracks one open full view: opening one in a second tab closes the first tab's.
- Click or Enter opens `/demos/<id>`: the demo's own page, unchanged, in a frame. Back, Esc or "← All demos" return to the same scroll.
- The top bar: live and paused tiles, engine ms per second for the tiles, with the share they used, and for the full view, queries per second, the most one tile run held (query language §8, B5) against its limit, and the server's RSS.

## Budgets

| What | Limit |
|---|---|
| Each tile run | 10⁷ steps, 20 ms, 32 MiB held (`TILE_LIMITS`) |
| All tiles | 100 ms per second of their ticks' wall time (`TILE_SHARE_MS`); a tile's one-time setup takes a turn but not the share; a turn that cannot start within 2 s is skipped |
| A tile's document | 4 MiB (`TILE_DOCUMENT_BYTES`) |
| A full view | no cap; tile ticks wait while one of its requests runs |

## Adding a demo

In `examples/<id>/`, beside the standalone `server.ts` and `index.html`:

- `demo.ts` exports `demo: Demo` ([`demo.ts`](demo.ts)): the tile's engine, setup and `tick`, run through the `TileAsk` it is given, and the full view's `route`, mounted at `/d/<id>/`. Full-view runs go to the meter through `ran`.
- `tile.js` default-exports `{ draw(ctx, view), number(frame, setup, tick) }`; `view` is `{ width, height, dpr, now, setup, frame, age }` in CSS pixels. The page serves the directory's `.js` and `.css` at `/files/<id>/`.
- Data the repo cannot ship: `tile()` answers `{ missing: <the fetch command> }`, which the tile shows instead of running.
- The full view's page uses relative URLs, so it works standalone and mounted.
- A full view that handles Esc itself calls `preventDefault()`; otherwise Esc returns to the demos.
- `demo.test.ts` ticks the tile with `tileAsk(TILE_LIMITS, …)`.
- One line in `DEMOS` in [`server.ts`](server.ts).
