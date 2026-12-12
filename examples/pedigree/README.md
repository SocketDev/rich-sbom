# Pedigree Collapse

A local page that counts, exactly, the lines of descent from one heir to each repeated ancestor in an invented royal lineage, drawn as a fan chart coloured by house.

```sh
pnpm run build:native && pnpm run build && node examples/pedigree/server.ts
```

Then open http://127.0.0.1:4972/. `--port` changes the port.

## The data

The data is synthetic: `realm.ts` generates the lineage from a seed at startup, and the same seed always gives the same document.

- Three realms, each with its own naming style, and nine houses, each with a colour and a crest.
- Six eras: the Founding, the War of Three Crowns, the Concord, the Usurpation, the Restoration and the Waning.
- Marriages follow the eras:
  - the royal house marries its cousins to keep its claim;
  - houses keep to themselves in war;
  - allied houses marry in the Concord;
  - the usurping house marries into the crown;
  - a cadet branch, founded by younger sons, marries back in at the Restoration.
- Two houses die out in the male line, so their last generations bear only daughters.
- Some parents go unrecorded: founders, brides from outside the houses, and a few children.
- A few records disagree: a child's parents written in each other's roles, or a rival father claimed.
- The heir is the first son of the royal house in the last generation.
- Notable unions, foundings and extinctions get a line in the chronicle.

## The document

- `spec.json` is a small spec: a `person` with an id, a set of `parents`, and `unresolved` and `incomplete` flags; a `chronicle` record names the heir.
- Overlays give each person a `label`, `house`, `era` and `chronicle` line, and each parent link its `role`.
- `extract.ts` keeps everyone reached from the heir. Every parent claim is kept as stated, including disagreements, and the report lists each one.
- An unrecorded parent flags the child `incomplete`, or `unresolved` when a parent of that role is listed. The flags reach the queries as caveats (query language §7).

## The queries

Compiled once per rings shown; each run passes ids as params.

```
graph = paths(descent, named(person, id, $person), steps(descent, named(person, id, $person), rings)).graph()
count = paths(descent, named(person, id, $person), steps(descent, named(person, id, $person), rings)).count()
lines = paths(descent, named(person, id, $person), named(person, id, $ancestor)).shortest(6)
```

- `count` counts every line to each ancestor within the rings shown, however long the line.
- `count` takes time linear in the graph per target (query language §4.4), so the page asks only for the ancestors the fan shows.
