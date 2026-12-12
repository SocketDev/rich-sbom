# Examples

Each directory in the table shows one idea of MicroSBOM:

- `build.ts` builds it through the package's API.
- `micrograph.json` is the document, one record per line, so a record's position is its line number less two. The writer writes the same records without line breaks.
- `macrograph.json` is the same document as a macrograph (§3a of [the spec](../docs/micro-sbom.md)), for reading.
- `README.md` says what to look at.

| Example | Shows |
|---|---|
| [single-project](single-project) | one project with a few packages |
| [workspace-modules](workspace-modules) | a workspace whose member depends on another as a module |
| [dependency-groups](dependency-groups) | two dependency groups of one member, and an overlay on a use |
| [replacement](replacement) | one member resolving a package differently from the rest |
| [cycle](cycle) | two packages that depend on each other |
| [shared-type](shared-type) | one overlay value shared by several packages |
| [composition](composition) | two producers' documents composed into one |

`pnpm run examples` rewrites the `.json` files from the scripts; `pnpm test` fails when they differ.

## Interactive

- [demos](demos): every demo below live in one page, as tiles that open their full views. `pnpm run build:native && pnpm run build && node examples/demos/server.ts`
- [interactive](interactive): a page that queries the engine as the mouse moves. `pnpm run build:native && pnpm run build && node examples/interactive/server.ts`
- [train-tracks](train-tracks): trains reading one track through their own replacements, with a spec of its own. `pnpm run build:native && pnpm run build && node examples/train-tracks/server.ts`
- [lightning](lightning): a burst of path queries per strike, drawn as bolts. `pnpm run build:native && pnpm run build && node examples/lightning/server.ts`
- [blackout](blackout): a city whose lights go out where only a tripped substation feeds them. `pnpm run build:native && pnpm run build && node examples/blackout/server.ts`
- [rush-hour](rush-hour): commuters rerouted through their own detours when a station closes. `pnpm run build:native && pnpm run build && node examples/rush-hour/server.ts`
- [keycards](keycards): who may do what in each room, through teams whose routes narrow scopes, with a spec of its own. `pnpm run build:native && pnpm run build && node examples/keycards/server.ts`
- [galton](galton): exact path counts into a Galton board's bins, with bent pegs as replacements. `pnpm run build:native && pnpm run build && node examples/galton/server.ts`
- [gauges](gauges): steps, time and memory gauges for engine runs against their limits, refusals included. `pnpm run build:native && pnpm run build && node examples/gauges/server.ts`
- [dungeon](dungeon): heroes whose keys are replacements, and what each loses when a room caves in (`dropped`), on a spec with a domain binding. `pnpm run build:native && pnpm run build && node examples/dungeon/server.ts`
- [strata](strata): weekly snapshots composed into one document, the same bytes in any order. `pnpm run build:native && pnpm run build && node examples/strata/server.ts`
- [galaxy](galaxy): a spinning galaxy of up to millions of systems; reach streams in, and each faction flies its own routes. `pnpm run build:native && pnpm run build && node examples/galaxy/server.ts`
- [rain](rain): paint rain on an island; rivers grow from the count of rain reaching each cell. `pnpm run build:native && pnpm run build && node examples/rain/server.ts`
- [xray](xray): a micrograph beside the CycloneDX JSON of the same facts, lighting the bytes a `why` reads. `pnpm run build:native && pnpm run build && node examples/xray/server.ts`
- [pedigree](pedigree): exact counts of lines of descent in an invented royal lineage, as a fan chart. `pnpm run build:native && pnpm run build && node examples/pedigree/server.ts`
