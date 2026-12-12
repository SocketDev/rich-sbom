# Galton board

A Galton board on [lightning](../lightning)'s spec, unchanged: pegs are cells, each with the two below it as `down`, and the bins are the sky's `ground`. The engine counts the paths into each bin exactly; bent pegs are the ball's replacements.

```sh
pnpm run build:native && pnpm run build && node examples/galton/server.ts
```

Then open http://127.0.0.1:4962/; `--port` picks another.

## The board

- Rows 12 to 240; the bins are the last row.
- Cells are listed bins first, then each row above, as the spec's L12 allows no forward references.
- One `bolt`, the ball, starts at the top peg.
- **A bent peg** is a replacement from the peg to its left or right neighbour: every path into it goes on from the neighbour. A bend whose neighbour is bent, or is a bend's target, breaks L10 and is refused.

## What it asks

| Query | Shows |
|---|---|
| `count(paths(strike, nodes(bolt), follow(nodes(sky), ground)))` | the exact number of paths into each bin; a straight board gives the binomial coefficients, any board totals 2^rows |
| `shortest 3 (paths(strike, nodes(bolt), nodes(cell, name = $bin)))` | a bin's first three paths, drawn on the board |

- Counts past 2^53 come back as bigints, sent as decimal strings.
- `count` costs a pass over the board per bin, so its steps grow with the cube of the rows.

## Tile

60 rows. Each tick bends one more peg, at most 12 with the oldest straightened first, then rebuilds the board and counts.
