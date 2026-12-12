# Byte X-ray

A local page that shows a micrograph beside the CycloneDX JSON of the same facts, both at true byte size, and lights the bytes a `why` answer reads.

```sh
pnpm run build:native && pnpm run build && node examples/xray/server.ts
```

Then open http://127.0.0.1:4971/. `--input` picks the BOM (0 Go modules, 1 npm packages, 2 Maven artifacts), `--seed` its seed, `--port` the port.

## The documents

- The BOMs are synthetic: `bom.ts` generates a CycloneDX 1.6 BOM from a seed, in the shape and at the scale of real Go, npm and Maven BOMs: an application, its components with hashes, licences and external references, and a dependency graph with long chains and widely shared leaves.
- The server reads a BOM into a store with its CycloneDX overlays, writes the micrograph, and writes the BOM back from it: the same facts twice, as in the size table.
- Each mosaic has one cell per run of bytes, the same run for both, so their heights compare. Cells are tinted by block in the micrograph and by member in the BOM.

## A hover

One plan, compiled once, runs per package with its id as a param:

```
why(named(package, id = $id), k: 6, total: true, cross: all)
```

- **Micrograph bytes read:** the record of each state on a listed path, and the package records they name.
- **CycloneDX bytes read:** the `bom-ref` member and the `dependencies` entry of each of those packages and of the root component.
- Pointing at a cell asks for the package whose bytes cover most of it: a package or state record, or a component, its `bom-ref` or its `dependencies` entry.
- Overlay and chunk records hold values of many packages at once, so pointing at them asks nothing.
- When idle, **Tour** asks for a random package every few seconds; the button turns it off.

## The readout

- **why, engine time:** the engine's `stats.ms` for the hover's run; **steps** and **engine held** (query language §8 B1, B5).
- **paths:** the exact number of paths, and how many are listed.
- **Bytes read** in each document, and the runs of bytes they make.
- **brotli 11:** both documents at brotli quality 11, as `docs/sizes.md` counts them.
- **Server RSS** and heap; **startup**: reading the BOM, writing both documents, and building the engine.
