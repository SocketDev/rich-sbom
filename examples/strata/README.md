# Strata

A local page that composes a year of weekly lockfile snapshots into one document, compares its size with one week and with all weeks apart, and shows that any order gives the same bytes.

```sh
pnpm run build:native && pnpm run build && node examples/strata/server.ts
```

Then open http://127.0.0.1:4973/. `--seed` changes the drift, `--port` the port.

## The snapshots

- A seeded, synthetic registry of names releases new versions; each week each name releases with a fixed chance, picked on the page. A new release may rewire one dependency.
- A workspace of five members lists main and dev dependencies; each week a member may add or drop one.
- Each week's resolution is recorded through `LockfileWorkspace` into a store of its own, with a producer named by the week, and written as its own micrograph.

## Composition

`composeMicroSBOMs` takes the union of the weeks' nodes (spec §6). Identical subtrees are stored once; a release changes the dependency it names and every dependency above it, so those are stored again for that week. The page shows the measured sizes, and brotli quality 11 sizes beside them.

**Shuffle** composes the stores again in a random order and compares the bytes and SHA-256 with the document in week order.

## A scrub

Three plans, compiled once on the composed document, run per week with two params:

```
week    = ends(at(subjects(producerPackage), named(producer, run = $week)))
added   = week($week) − week($before)
dropped = week($before) − week($week)
```

## The readout

- **composed**, **vs one week**, **vs all weeks apart:** bytes and records as written.
- **scrub, engine time:** the engine's `stats.ms` summed over the three runs; **engine held** (query language §8 B5).
- **compose again:** the shuffle's wall time; **startup:** recording the weeks, composing them and building the engine.

## Sources and licences

All data is synthetic, generated from the seed.
