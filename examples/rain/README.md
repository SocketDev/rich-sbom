# Rain → rivers

A local page where you paint rain onto a generated island. The engine counts where that rain goes, and rivers grow below it.

```sh
pnpm run build:native && pnpm run build && node examples/rain/server.ts
```

Then open http://127.0.0.1:4990/. `--size` picks the terrain (`small` to `vast`), `--seed` the island, `--port` the port.

## The island

[`terrain.ts`](terrain.ts) generates heights from a seed and fills pits with Priority-Flood (Barnes, Lehman, Mulla, *Computers & Geosciences* 62, 2014). Each land cell then drains to its steepest lower neighbour (D8; O'Callaghan, Mark, *Computer Vision, Graphics and Image Processing* 28, 1984). The drainage is a forest, and every drop has one way to the sea.

[`spec.json`](spec.json) declares two kinds:

| Kind | Slots | Holds |
|---|---|---|
| `site` | — | one per cell, named by its grid index; the domain's package, so `dropped` can name any cell |
| `cell` | `site`, `up` (set of cells) | the cells that drain into it, and `cloud` where rain falls |

- Cells run from the `cloud`, through land highest first, to the `sea`, which lists the cells that drain into it. Every reference points to an earlier cell.
- The walk `rain` starts at a cell's `up` and steps along `up`.
- Painting rain, a dam or a landslide writes the document again, validates it and builds a new engine. The page shows that rebuild time beside the query times.

## The queries

| Query | Answers |
|---|---|
| `count(paths(rain, every cell, cloud))` | per cell, the wet cells whose rain passes it: the river size |
| `graph(paths(rain, sea, cells listing cloud))` | the downhill steps from the wet cells to the sea, which the drops follow |
| `nodes(cells listing cloud)` | the wet cells |
| `steps(rain, cell)` with the cell, `reverseSteps(rain, cell)` | a cell's catchment and its way to the sea |
| `count(paths(rain, cell, cloud))` | the wet cells whose rain reaches one cell |
| `dropped(sites of a dam, sources: sea)` | the cells whose way to the sea passes the dam: the lake |
| every cell − `steps(rain, sea)` | after a dam, the cells with no way to the sea |

A path is a sequence of `up` edges, and two paths differ when their edges differ (query language §1, §4.5). On a forest there is one path from a cell up to each wet cell above it. So the count is the number of wet cells upstream, the cell itself included.

## The page

- **Rain:** paint with the brush. Storm, Rain everywhere and Clear sky set the whole sky.
- **Look:** hover a cell to light its catchment (gold) and its way to the sea (white).
- **Dam, Landslide:** block a valley. The lake is `dropped`'s answer; the page does not raise the water to a spill height.
- **Readout:** each engine answer with its engine time, steps, held memory and built cache (§8); also the terrain size, the last edit's rebuild and the server's RSS.
- Larger terrains are an explicit choice: each edit rebuilds the whole document.
