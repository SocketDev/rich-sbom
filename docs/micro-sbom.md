# MicroSBOM

MicroSBOM is a spec: one directed graph whose nodes have kinds. Producers each record a MicroSBOM graph through the builder (`MicroSBOMStore`). Graphs compose by union. A graph is written as a micrograph (§3), the document, and shown to people as a macrograph (§3a). An assembler projects a graph into another format.

- **In MicroSBOM:** identity and structure.
- **In overlays:** everything stated about it, each kind of statement in records of its own (§8).
- **In the assemblers:** every format-specific join and calculation (§7).

## 0. Names

| MicroSBOM name | Meaning |
|---|---|
| `package` | a package the resolution chose, identified by an opaque string the host chooses |
| `dependency` | one package or one member (a module) with the dependencies it brings in, read through a dependency group; an unresolved one may bring in more than it lists |
| `dependsOn` | an edge from a dependency to the dependencies it brings in, each the usual one of its package or member (§5) |
| `member` | a first-party unit of a workspace that declares its own dependencies; may itself be a package |
| `dependencyGroup` | a named set of direct dependencies of a member that are resolved together, such as those it builds and runs with, or those only its tests use |
| `workspace` | a root member and the members resolved with it; a single-package repository is a workspace of one |
| `declarations` | the overlay of where a member declares a dependency |
| `replacement` | in one dependency group, the dependency used where `dependsOn` names another of the same package or member |
| location | an overlay value: a file, and a place in it, the whole file or a region |
| `producer` | one tool run on one input, which recorded the graph |
| `overlay` | one kind of statement about a MicroSBOM's subjects, which it addresses by their position in an order the core fixes |

## 1. Model

- **Graph:** a MicroSBOM graph is a set of nodes. Nothing points at a producer, so its producers are where it is read from.
- **Node:** a node has a kind, identity fields, and outgoing edges. Each edge kind has a fixed target kind.
  - **Identity fields** are what make it that node: a producer's tool, source and run, a package's `id`, a member's key, a group's or dependency's `unresolved` and `incomplete`.
  - A node has no data outside its identity and edges. Everything else known about the graph, such as where a file defines a member, is in an overlay (§8). An overlay is about subjects, not nodes: a node is shared by every group, member and producer that reaches it alike (§5), and a subject is one place it occurs.
- **Edge:** an edge carries no data. A relation with its own data, or with more than two parties, is a node.
- **What a projection sees:** only nodes reachable from a producer.

| Kind | Identity fields | Outgoing edges (→ target kind) |
|---|---|---|
| `producer` | `tool`, `source`, `run` | `workspaces` → workspace (set) |
| `workspace` | — | `root` → member (one), `members` → member (ordered, root included), `unreached` → dependency (set) |
| `member` | `key` | `package` → package (one, optional), `dependencyGroups` → dependencyGroup (ordered) |
| `dependencyGroup` | `name`, `unresolved`, `incomplete` | `direct` → dependency (ordered), `replacements` → replacement (set) |
| `replacement` | — | `from` → dependency (one), `to` → dependency (one) |
| `dependency` | `unresolved`, `incomplete` (a package dependency's) | either `package` → package (one) or `member` → member (one); `dependsOn` → dependency (set) |
| `package` | `id` | — |

- **dependency:** a package (a `package` edge) or a module (a `member` edge, which brings that member in), with what it brings in. Its subtree is read through a dependency group: each `dependsOn` edge points at the usual dependency of its package or member, and a group whose resolution uses another says so with a replacement (§5).
- **Lists that may not be all.** A package dependency's `dependsOn` and a group's `direct` are all it brings in, unless it is marked:
  - `unresolved`: more may exist. The producer does not know all it brings in, as when a dependency names the package and could not resolve it, or its input does not state all it brings in. What it lists, it knows.
  - `unresolved` and `incomplete`: more exist.
- **replacement:** two dependencies of one package or member. Reading a group that lists it, every `dependsOn` edge to `from` goes to `to`, in one step.
- **producer:** one tool run on one input, named by its `tool` and, when given, its `source` and `run`. Runs named alike are one producer, so composing a graph with itself changes nothing. A host gives runs whose graphs may differ a `source` or `run` of their own; an importer's `run` is its input's digest (§8).
- **package:** a package the resolution chose, identified by its `id` string as the producer gives it. Each package appears once, however many producers and dependencies name it.
- **member:** a first-party unit of the workspace, with its dependency groups. A member that is itself a package (a published module, a workspace package) has a `package` edge. One output is one member: a module's published artifact and its test artifact are two members.
- **Locations** are overlays (§8): where a file defines a member (`definedAt`), where a member declares or constrains a dependency (`declarations`), and where the package manager writes a member's dependency, such as a lockfile entry (`writtenAt`).

## 2. Notation

This is a context-free grammar in EBNF, over JSON values instead of characters.

| Form | Meaning |
|---|---|
| `A ::= …` | a production |
| `X \| Y` | either form; a record's members tell which |
| `{ k: T, k?: T }` | a JSON object with exactly these members, in any order; `?` marks an optional member |
| `[A, B*, …]` | a JSON array of these elements, in this order; `*` marks zero or more |
| `[T*]`, `[T+]` | a JSON array of zero or more, or one or more, `T` |
| `k?: [T+]` | absent, or one or more `T`: an empty list is written by leaving the member out (W5) |
| `Nat` | a JSON integer ≥ 0, written without fraction or exponent |
| `String`, `Json` | any JSON string; any JSON value |
| `-- …` | a comment |

A context-free grammar cannot say that an index names a record of its block or that two records differ. §4 states those rules.

## 3. Micrograph

A micrograph, the document, is one JSON object: `spec`, `version`, then one block per record type, each a list of records. A reference is an index in its target's block, so every document has one numbering per block, and the stored form is the served form.

Its text is I-JSON (RFC 7493): UTF-8 with no lone surrogate or noncharacter in a string or member name (RFC 7493, section 2.1), no number's magnitude past binary64's range (section 2.2's SHOULD NOT, required here; precision is not checked), and no object repeating a member name (section 2.3). Readers refuse other text with a `GraphTextError`, naming one break where there are several; one that reads parsed JSON cannot see a repeated name. Writers refuse such strings with a `TypeError`. Given a value rather than text, a reader refuses one JSON cannot hold with a `GraphTextError`: anything but null, a boolean, a finite number, a string, an array without holes whose own properties are its elements and `length`, or a plain object (own properties all enumerable and named by strings, inheriting no enumerable member) of these, neither with a `toJSON` method.

Its arrays and objects nest at most `GRAPH_MAX_DEPTH` (64) deep: each one level deeper than the array or object holding it, the outermost at 1. Readers refuse deeper text with a `GraphTextError` before reading any record. Values are bounded below the limit (§8 O3), so neither encoding a writer writes reaches it; `canonicalJson` and `macrographText` refuse deeper JSON with a `TypeError`.

The grammar names version 1's members exactly; it has no placeholders for extensions. A later grammar is a superset (§9), and readers parse leniently.

```ebnf
Micrograph       ::= { spec: "micro-sbom", version: 1,
                       package?: [Package+], dependency?: [Dependency+],
                       replacement?: [Replacement+], dependencyGroup?: [DependencyGroup+],
                       member?: [Member+], workspace?: [Workspace+], producer?: [Producer+],
                       declaration?: [Declaration+], chunk?: [Chunk+], overlay?: [Overlay+] }

Package          ::= { id: String }
Dependency       ::= MemberDependency | PackageDependency
MemberDependency ::= { member: MemberAt, dependsOn?: [DependencyAt+] }  -- a module
PackageDependency
                 ::= { package: PackageAt, Listed?,
                       dependsOn?: [DependencyAt+] }                    -- a package
Listed           ::= unresolved: true                                   -- more may exist
                   | unresolved: true, incomplete: true                 -- more exist
Replacement      ::= { from: DependencyAt, to: DependencyAt }
DependencyGroup  ::= { name: String, Listed?,
                       direct?: [DependencyAt+], replacements?: [ReplacementAt+] }
Member           ::= { key: String, package?: PackageAt,
                       dependencyGroups?: [DependencyGroupAt+] }
Workspace        ::= { root: MemberAt, members: [MemberAt+],
                       unreached?: [DependencyAt+] }
Producer         ::= { tool: String, source?: Path,
                       run?: String, workspaces: [WorkspaceAt+] }

Declaration      ::= { name: String, ... }                              -- §8
Chunk            ::= { name: String, declaration?: DeclarationAt,
                       value: Json }                                    -- §8
Overlay          ::= { name: String, declaration?: DeclarationAt,
                       scope: [Nat*], subjects: Nat, (Column | Sparse) } -- §8

PackageAt        ::= Nat   -- an index in the package block; likewise DependencyAt,
                           -- ReplacementAt, DependencyGroupAt, MemberAt, WorkspaceAt,
                           -- DeclarationAt
Path             ::= String                             -- relative to the producer's input
```

- **Keys.** The grammar names blocks and members; the micrograph writes each under its key, declared in the spec's JSON (`src/format/micro-sbom-spec.json`). `spec` and `version` keep their names. A key, once released, never changes.

  | Block | Key | Members by key |
  | --- | --- | --- |
  | package | `k` | `i` id |
  | dependency | `d` | `m` member, `p` package, `u` unresolved, `i` incomplete, `d` dependsOn |
  | replacement | `r` | `f` from, `t` to |
  | dependencyGroup | `g` | `n` name, `u` unresolved, `i` incomplete, `d` direct, `r` replacements |
  | member | `m` | `k` key, `p` package, `d` dependencyGroups |
  | workspace | `w` | `r` root, `m` members, `u` unreached |
  | producer | `p` | `t` tool, `s` source, `r` run, `w` workspaces |
  | declaration | `e` | `n` name, `s` subject, `r` repeatable, `h` shared, `v` value, `u` uses |
  | chunk | `c` | `n` name, `d` declaration, `v` value |
  | overlay | `o` | `n` name, `d` declaration, `s` scope, `u` subjects, `v` values, `c` column, `l` lengths, `a` at, `e` entries |

  A spec editor gives a block the letter its path step has in §8, and a member its name's first letter, or the next letter of its name no other member of the record has taken. Keys are distinct within a record and among blocks; compiling a spec refuses a written member with no key, a key naming no member, and a repeated key.
- `spec` names the spec the document is written in: a document whose `spec` is not exactly `micro-sbom` is not a MicroSBOM (W0). `version` is a positive integer, the version of MicroSBOM the document is written in; a reader takes, converts or refuses it as E5 says.
- Then come the blocks, in the order above (W11); an empty block is left out. Within a block, records are in §6's order.
- A package's `id` is an opaque string the host chooses. MicroSBOM only compares these strings; it never parses or canonicalizes them. A host gives the builder a function from its own package type to that string, and readers a function back.

## 3a. Macrograph

A macrograph is a view of a document for people to read: examples, test expectations, debugging. It is much larger than the micrograph, and reads back to it.

- **In place:** every node of a kind no cycle passes through is written where an edge leads to it, so a node two edges lead to is written twice.
- **Numbered:** dependencies, the kind every cycle passes through (W6), are not. Each workspace lists the dependencies it reaches, and edges to them are indices into that list. So a dependency is written once per workspace, however many paths reach it, and a cycle is written as indices.
- **Modules by key:** a module dependency names its member by key, which is distinct within the workspace (W3c).
- **Values on their subjects:** each overlay value (§8) is written on the object of its subject, under `overlays`, as read: each item and chunked list in full, wherever it occurs. A producer package's values are on a package object of its producer, so its `id` is not written again.
- **Names by namespace:** a namespaced overlay is written in an object for its namespace, the name up to its first `.`: `cyclonedx.name` as `name` in `cyclonedx`. No overlay is named as the namespace of another; the writer refuses such a registry or document. A reader takes a key naming a built-in or declared overlay as that overlay and a namespace of their names as that namespace's object. It refuses any other key unless the host asks it to drop them (E8).
- **Declarations:** `declarations` lists the document's declarations (§8) in block order, each its record without `type`, `uses` as indices into the list. A declared overlay's key is its name, or `name#i`, *i* its declaration's index, where its name is a built-in's or another declared overlay's with values.

```ebnf
Macrograph         ::= { spec: "micro-sbom", encoding: "macrograph", version: 1,
                         declarations?: [MacroDeclaration+],
                         producers: [MacroProducer*],
                         packages?: [MacroPackageValues+] }   -- `package` subjects
MacroProducer      ::= { tool: String, source?: Path, run?: String,
                         workspaces: [MacroWorkspace+],
                         overlays?: MacroOverlays }
MacroWorkspace     ::= { root: String, members: [MacroMember+],
                         dependencies?: [MacroDependency+], unreached?: [Index+],
                         overlays?: MacroOverlays }
MacroMember        ::= { key: String, package?: MacroPackage,
                         dependencyGroups?: [MacroDependencyGroup+],
                         overlays?: MacroOverlays,
                         dependencies?: [MacroDependencyValues+] }
                                                      -- `memberDependency` subjects
MacroDependencyGroup
                   ::= { name: String, Listed?, direct?: [Index+],
                         replacements?: [MacroReplacement+], overlays?: MacroOverlays,
                         uses?: [MacroDependencyValues+] }    -- `use` subjects
MacroReplacement   ::= { from: Index, to: Index }
MacroDependency    ::= MacroMemberDependency | MacroPackageDependency
MacroMemberDependency
                   ::= { member: String, dependsOn?: [Index+] }  -- a module, by its key
MacroPackageDependency
                   ::= { package: MacroPackage, Listed?, dependsOn?: [Index+] }
MacroPackage       ::= { id: String, overlays?: MacroOverlays }
                                                      -- `producerPackage` subjects
MacroPackageValues ::= { package: { id: String }, overlays: MacroOverlays }
MacroDependencyValues
                   ::= { dependency: Index, overlays: MacroOverlays }
MacroDeclaration   ::= Json   -- a Declaration (§8) without `type`, `uses` as [Index+]
                              -- into `declarations`
MacroOverlays      ::= Json   -- an object: each overlay the subject has a value of, by key,
                              -- a namespaced one in its namespace's object
Index              ::= Nat    -- a position in the enclosing workspace's dependencies
```

- **Header.** `spec` and `version` are the micrograph's.
- **A workspace's dependencies** are those its members' groups reach through `direct` and their replacements' `from` and `to`, and its `unreached`, then everything their `dependsOn` reach, in document order: children first, except within a cycle. A dependency two workspaces reach is written in each.
- **Order.** Producers are in block order and a producer's `workspaces` ascending; ordered lists keep their order. `dependsOn` and `unreached` are ascending, and `replacements` are by `from`.
- **Subjects.** A producer, workspace, member or group has its values on its own object. A use is listed in its group's `uses`, and a member dependency in its member's `dependencies`, by its dependency's index, ascending. A producer package has its values on its producer's first object of the package: through the producer's `workspaces` in order, each workspace's members' `package`, then its `dependencies`, each in order. A package is listed in the top-level `packages`, in the order of the package block, its `package` with no values. Only subjects with a value are listed.
- **Values.** A repeatable overlay's value is the list of its values, sorted by their canonical JSON (§6). `overlays` and every value in it have their object members in code-unit order, whatever order the writer gave them in.
- **Writing.** `exportMicroSBOM`, with encoding `macrograph`, writes the macrograph of a loaded overlay set (`MicroSBOMOverlays`): of what a builder recorded without writing the micrograph, or of a micrograph a reader loaded. It refuses a value of a subject the document does not have, as the document's writer does. It writes JSON, each object and list on one line where that fits in 80 columns, and the rest of an object's members in the grammar's order. It streams: of the text, it holds only the chunk and the line it writes. `microSBOMMacrograph` gives the macrograph as an object, and `macrographText` lays that out the same way.
- **Reading.** `importMicroSBOM` reads a micrograph, an object with no `encoding`, or a macrograph, one whose `encoding` is `macrograph`, into a loaded overlay set. A macrograph reads back to the micrograph it was written from. Its layout and member order are free. It refuses members, overlay names and declarations it does not know, as it cannot hold them; it drops the members and overlay names if the host asks (E8). It skips values of overlays writers leave out, and refuses what the micrograph's reader refuses, and text that is not I-JSON (§3). It refuses a macrograph that is not the one its graph writes: one listing a dependency or value twice, or out of the orders above. Once it drops members, entries that differ only in them are one, and it does not check this.

## 4. Well-formedness

A reader may rely on these rules without checking them. The builder writes well-formed documents when its host meets these preconditions, which it does not check:

- Each workspace's dependencies are recorded through the lockfile encoder (`LockfileWorkspace`), so they are in lockfile form (W13).
- A member's groups have distinct names (W3d).
- A module dependency a workspace reaches names one of that workspace's members (W3b). `LockfileWorkspace` refuses a workspace whose own module dependencies do not, with a `MicroSBOMRecordError`.

A write the builder refuses, a node, a batch or a load, leaves the store as it was. A read `addCycloneDX` or `addSPDX` refuses (§8) leaves the store and its overlays as they were.

A node or batch may list a target more than once. Before it checks a rule, the builder reads a set as its distinct targets, an ordered list as each target at its first place, and alike targets (§5) as one.

`validateMicroSBOM` checks every rule but W10's rank order, W13's missing `unreached` entries, and W13 for a workspace that reaches, through edges its reader knows, a record with members it does not know (§9). `microSBOMValidation` also lists those workspaces, and what the reader skipped. The readers that feed composition (§6), `MicroSBOMStore.load` and `addDocument`, refuse every break composition would carry into what it writes, W3b and W3d included, but W13.

- **Composition carries a W13 break** as it is: a group's tree that is not in lockfile form, a dependency listed as `unreached` that should not be, and one missing from `unreached`.
- **`validateMicroSBOM` checks W13** by reading every group's tree, so its cost follows the size of the groups' trees, not of the document. A host that validates untrusted documents skips it with `lockfileForm: false`, or bounds its input. It checks which `unreached` a workspace lists only when its registry has `declarations`.
- **A missing `unreached` entry cannot be seen** from a document: which dependencies a member records is not in it.

**Header and order**

- **W0.** The document is a JSON object whose `spec` is `micro-sbom`.
- **W11.** `spec`, `version` and the blocks are in §3's order, each block a non-empty list. A reader ignores any other member (E3).
- **W10.** Every reference within a block points at an earlier record, but `dependsOn` edges between the dependencies of one cycle. So does a chunk root (§8) within the chunk block, and a declaration's `uses`: their order (§6) puts each after those it holds. A reference to another block needs no order: the blocks' order (W11) puts each kind after those it names, but a module dependency's `member` edge. The dependency block is numbered children first; a cycle's dependencies are numbered together. Every other block is in rank order (§6). The builder numbers the records; producers record and compose in any order.

**References and edges**

- **W1.** Every reference is the index of a record in the block its edge targets, and a record has the members its form requires.
- **W2.** A dependency has the members of exactly one of its forms (`MemberDependency`, `PackageDependency`), and a dependency or group has one of `Listed`'s, or neither flag. So only a package dependency is `unresolved`, and only an `unresolved` one is `incomplete`.
- **W3.** A workspace's `root` is one of its `members`.
- **W3b.** A module dependency reached from a workspace names one of that workspace's members.
- **W3c.** Within a workspace, member keys are distinct.
- **W3d.** Within a member, dependency group names are distinct.

**Lists**

- **W4.** Lists that §1 marks as sets are sorted ascending with no duplicates. Ordered lists have no duplicates either.
- **W5.** No edge list is empty: writers leave an empty one out, and readers read an absent edge list as empty. An unresolved dependency or group with no list lists none, and more may exist.

**Replacements**

- **W12.** A replacement's `from` and `to` are different dependencies of one package or member. In one group, no two replacements have the same `from`, and no `to` is another replacement's `from`.

**Cycles**

- **W6.** Every cycle passes through a `dependsOn` edge or a module dependency's `member` edge, as when workspace members depend on each other.

**Reachability**

- **W7.** Every node is reachable from a producer.
- **W14.** Every producer has a workspace. A run that records none writes no producer.

**Canonical form**

- **W8.** No two records of a block are equal under §5. Every graph the builder writes is fully shared. Two chunks are equal when their names, declarations and the canonical JSON (§6) of their values are. Two declarations are equal when their members but `uses` are, and their `uses` name equal declarations. Members a reader does not know (§9) are one more identity field of their record, compared by canonical JSON (§6), so records differing only in those are not equal.
- **W13.** Every workspace's dependencies are in lockfile form (§5).

## 5. Identity and sharing

**One rule:** two nodes are the same node when they have the same kind, equal identity fields, and outgoing edges to the same nodes.

- **How it is computed:** the graph can be cyclic (W6), so "the same nodes" is computed by partition refinement over the whole graph, which is the coarsest such equivalence. Nodes off every cycle can be merged bottom-up as they are recorded.
- **Order of edges:** ordered edges compare in order, and set edges compare as sets.
- **Packages:** a package's identity is its `id` string. Two strings that differ are two packages; a host that wants them to be one package gives the builder one string for both.
- **Keys:** a producer's `tool`, `source` and `run` and a member's `key` are identity fields, so producers and members merge only when they really are the same.
- **Unresolved:** `unresolved` and `incomplete` are identity fields, so a dependency or group whose list may not be all is never the same node as one whose list is, and one of which more exist never the same as one of which more may.
- **Locations are no identity:** they are overlays, so two dependencies a lockfile writes in different places, or two members different files define, are one node when their structure is the same.
- **This rule is part of MicroSBOM's meaning.** Changing it is a new version (§9).

**Lockfile form.** How a workspace's dependency groups' trees are recorded, so that a difference deep in one group's tree is stated once, not by a copy of every dependency above it.
- **Reading a tree.** A group's tree starts at its `direct` dependencies and follows `dependsOn`, where an edge to one of the group's replacements' `from` goes to its `to`. A module dependency's `member` edge leads to that member, whose own groups are read with their own replacements. A workspace's `unreached` are read with no replacements. A dependency a member declares (`declarations`, §8) is read through each of its member's groups that reach it, whatever they read below it, or as unreached when none does.
- **Exact edges.** A group's tree reaches a package or member *twice* when it reaches it with two different trees, each written out in full. In that group the edges to it are exact. Every edge of a workspace's `unreached` dependencies, which no group reads, is exact. Both follow from the trees alone.
- **Readings.** A group reads each dependency its tree reaches as a reading: its package or member, whether it is unresolved or incomplete, and for each edge the package or member it leads to, or, for an exact edge, the reading it leads to. Alike readings are one reading, by §5's one rule.
- **The usual dependency.** Of the readings of one package or member that a workspace's groups have, the usual one is the one most of those groups have. Two readings that stand for one dependency still count apart. A tie goes to the reading that sorts first: by its children's packages and members (packages before members, a package by its `id` in code-unit order, a member by its key), a resolved reading before an unresolved one, and that before an incomplete one, then by its edges as §6 ranks nodes, an edge to a package or member before any exact edge, and an exact edge by the rank of its reading. No choice depends on another, so all are made at once.
- **Edges.** Each reading stands for a dependency: an edge to a package or member points at its usual dependency, and an exact edge at the dependency its reading stands for. §5's one rule then makes alike dependencies one, so a dependency is what it brings in, whatever lies below.
- **Replacements.** A group has one replacement for each package or member its tree reaches through an edge to a usual dependency it does not use: from that usual dependency to the one it uses. It has none for a package or member its tree reaches as two different dependencies.
- **Unreached.** A workspace lists as `unreached` every dependency its members record, unless a group of the workspace reads it with no replacement in its tree, and every dependency a member declares that no group of that member reaches.
- **The usual dependency is per workspace**, so lockfile form never depends on another workspace, and composition (§6) keeps it.

## 6. Composition

To combine graphs G₁ … Gₙ:
1. Take the union of their nodes.
2. Apply §5 to the union.

Each workspace's dependencies stay in lockfile form (§5): it depends on that workspace alone.

**Determinism.** A document's order depends only on its content, so composition is associative and commutative: the same graphs in any order give the same document.
- **Rank:** §5's refinement numbers its classes in order.
  - The first round sorts nodes by kind, in §1's table order (producer, workspace, member, dependencyGroup, dependency, replacement, package), then by identity fields in §1's order: strings, a package's `id` included, in code-unit order; an absent field before any value. Members the reader does not know (§9) come last, as one field: their canonical JSON.
  - Each later round keeps the previous order and splits a class by its edges' distinct target ranks, edge by edge in §1's order: ordered edges in order, set edges sorted; a shorter list first where one is a prefix of the other. A dependency's `package` or `member` edge is one edge.
  - Once nothing splits, every node has its own rank (W8).
- Every block but the dependency block is in rank order. Set edges are ascending (W4).
- The dependency block is numbered children first (W10), by a walk that goes through each producer in rank order, its `workspaces` in rank order, each workspace's `members` in order, each member's `dependencyGroups` in order with each group's `direct` in order and then its replacements in rank order, each followed by its `to`, then each workspace's `unreached`, and follows each dependency's `dependsOn` in rank order. A cycle's dependencies are numbered together, in rank order.
- Declarations are ordered by level, then the canonical JSON of the record as written. Chunks are ordered by level, then declaration, one with none first, then name, then the canonical JSON of their value as written, in code-unit order. A record's level is 0 if its value, or a declaration's `uses`, holds no index, else one more than the highest level of the records it holds. So each record is written after those it holds, and its JSON depends only on earlier indices. Scoped overlay records follow §8's writing order.
- Each record is written as canonical JSON under its keys, and the document as `spec`, `version`, then its blocks in §3's order, with no whitespace, so the same graph gives the same document, byte for byte. Canonical JSON is JSON with object members sorted by name in code-unit order, members with no value left out, no whitespace, and numbers and strings each in one fixed spelling, the one `canonicalJson` writes. Readers need not check the spelling.
- **Unordered digest.** Given which lists of a JSON value have no order, a list's or object's digest is the SHA-256 (FIPS 180-4), in lowercase hex, of its canonical JSON, with each list or object it holds written as that one's digest, a string; each unordered list's elements sorted by their text so written, in code-unit order; and a member holding an empty unordered list left out. So values equal but for those lists' order, and for such a list being empty or absent, have one digest (`unorderedDigest`).

**Overlays.** Each input's overlays are mapped onto the composed document: a subject's path of nodes becomes the path of the nodes they merged into, and its values are laid out again in the composed document's order (§8). Two inputs that give one subject different values of a single-valued overlay are refused (O3). Item spaces and chunks are written again from the composed values (§8), so equal items of two inputs are one item. Declared overlays are carried whether the composer's registry has them or not, with their declarations; equal declarations are one, and their overlays one overlay. So are built-ins the registry lacks.

**Renumbering.** Composing, or cutting dependencies out of a workspace, renumbers every record through one map per block from old indices to new, overlay scopes and subjects included; item spaces and chunks are written again (§8). An item no remaining value holds is not written.
- **Cutting** takes a set of dependencies out of a workspace, judged on its readings (§5): an edge in a group's `direct`, a `dependsOn` or `unreached` is left out where it reads as one of them, after the group's replacements. So a stored edge to one of them that a replacement leads elsewhere stays, and one a replacement leads to one of them goes. The workspace is then written again in lockfile form (§5).
- Cutting rebinds each overlay value to the new document (`rebindMicroSBOMOverlays`), given the cut. Uses and member dependencies are matched by walking each group's old and new readings side by side, and the workspace's old and new `unreached`. A dependency's counterpart is the new dependency whose reading is alike to its old reading with the cut left out: §5's one rule applied to both readings at once, so every path from the two reads the same. A dependency with no alike counterpart keeps no values, nor does what lies below it; one with two is left unbound and counted. Producers, workspaces, members and packages are matched by their identity fields, a workspace by its root's, and where new ones share those, by §5's one rule over all below them but dependencies and replacements; one that matches none or two of them is left unbound and counted. A new subject takes the values of the old subjects it stands for. Values of removed subjects are dropped. Rebinding takes `treeBudget` or `meter` as loading does (§8), one budget for both documents, charged for every dependency its walks read.

**What composition does not do: anything beyond identity.** Every other join and calculation belongs to an assembler (§7). Composition never joins what overlays state of one package, and never derives anything from overlay values.

## 7. Projections

An assembler reads the graph from its producers and owns its format's joins and calculations. `projectSBOMs` (`src/projection/sbom-projection.ts`) projects each workspace by these rules, and the package's exporters (§8) write its projection.

- **Records.** A flat SBOM of a workspace has one record per package and per member that is no package: its members, and what its groups' trees (§5) and its `unreached` reach. A member that is a package is its package's record.
- **Dependencies.** A record's dependencies are the union over the workspace's readings of it: a member's groups' `direct`, and each reached dependency's `dependsOn`, by package or member. Groups, replacements and exact edges collapse into the union.
- **Completeness.** Each reading of a record, and each group of a member, adds what it lists to the union, and its flags (§1) to the record's completeness:
  - complete, with no unresolved reading or group;
  - incomplete, when an incomplete one lists all of the union: more than it lists exist, and none of the union can be them;
  - otherwise unknown. More than an incomplete reading lists exist, but another reading may list them.
- **Groups.** Whether a dependency is direct follows from the groups' `direct`. Whether it is for development, or anything else a host states of groups, follows from that host's overlays, never from a group's name.
- **Producers.** What several producers state of one package stays apart, as producer-package subjects (§8); the assembler joins them by its format's rules.
- **Files.** A record lists the `file` of its member's `definedAt` and of its dependencies' `writtenAt`.
- **One record per package**, not per dependency: a flat graph cannot carry a group's replacement without a copy of every dependency above it.
- **Refused:** a module dependency on a member outside its workspace (W3b), as `MicroSBOMRecordError`.
- **Cost.** The trees are walked under `treeBudget` or `meter`, as loading does (§8); past it, `GraphBudgetError`.

## 8. Overlays

An overlay is one kind of statement about a MicroSBOM: what one producer, or a host, says beside the structure. A reader asks for the overlays it needs by name. Each overlay depends only on the core, so a writer adds one without touching another.

### Subjects and their order

An overlay's spec names one subject kind. A subject is an occurrence, not a node: workspaces, members and groups are shared when alike (§5), so a group two members list is two subjects. The core alone fixes each kind's order. A subject is written as its **path**, the indices of the records that lead to it, each in its kind's block:

| Subject kind | Path | Order |
|---|---|---|
| `producer` | `[p]` | the producer block |
| `workspace` | `[p, w]` | each producer, then its `workspaces` in order |
| `member` | `[p, w, m]` | each workspace subject, then its `members` in order |
| `group` | `[p, w, m, g]` | each member subject, then its `dependencyGroups` in order |
| `use` | `[p, w, m, g, d]` | each group subject, then its uses in walk order |
| `memberDependency` | `[p, w, m, d]` | each member subject, then the uses of its groups in group order, then the walk of its workspace's `unreached`, each dependency the first time it occurs |
| `package` | `[k]` | the package block |
| `producerPackage` | `[p, k]` | each producer, then the packages it reaches, ascending |

- **A group's walk:** depth first from `direct`, in order, following each dependency's `dependsOn` in order, where an edge to one of the group's replacements' `from` goes to its `to` (§5). A dependency is listed the first time it is reached. A module dependency is listed, and what it brings in is followed; its `member` edge is not.
- **A use** is a group subject and a dependency the group's tree reaches. A group that reaches one package as two dependencies has two uses.
- **A member's dependencies** are what its groups use, and what the workspace's `unreached` bring in: the walk goes through `unreached` in order, depth first through `dependsOn` with no replacements, as a group's walk does. So a dependency the member declares, or writes, that no group of it reaches has a subject.
- **The packages a producer reaches** are its members' `package` and the `package` of every dependency its workspaces reach: through groups' `direct` and replacements, `unreached`, then `dependsOn`.

### Records

```ebnf
Declaration ::= { name: String,
                  (subject: String, repeatable?: true | shared: true)?,
                  value: Type, uses?: [DeclarationAt+] }
Type        ::= { type: "string" | "hex" | "natural" | "true" | "boolean" | "json" }
              | { type: "enum", values: [String*] }
              | { type: "list", items: Type } | { type: "map", values: Type }
              | { type: "object", properties: { (String: Type)* }, required?: [String+] }
              | { type: "union", alternatives: { (String: Type)+ } }
              | { ref: String }         -- the type of `uses` of that name
Chunk       ::= { name: String, declaration?: DeclarationAt, value: [Json+] | Symbols }
Overlay     ::= { name: String,         -- an overlay's, or a spot's (Items)
                  declaration?: DeclarationAt,
                  scope: [Nat*],        -- a prefix of subject paths
                  subjects: Nat,        -- how many subjects of its kind the scope has
                  (Column | Sparse) }
Column      ::= values: List, column: Symbols | Nat, lengths?: List
Sparse      ::= at: List, (entries: List | values: List, column: Symbols | Nat)
              | entries: List             -- every subject, in order
List        ::= [Json+] | Nat           -- in place, or the index of a chunk tree's root
Symbols     ::= String                  -- indices into values, in base 62, of one width
```

- **Declarations.** A built-in overlay or shared type (Registry) is not declared: a record with no `declaration` is of the built-in whose name its name is or starts with, then `/`. Any other overlay or shared type is declared, and each of its records, those of its item spaces and its chunks name the declaration, whose name the record's name is or starts with, then `/`.
- **A declaration** states an overlay's `subject` and `repeatable`, a shared type's `shared`, or, with neither, a named type's. `value` is its value type, `ref` naming a type of `uses` by name, their names distinct; `uses` lists exactly the types `value` names. `value` is in one spelling: no other members, `required` without repeats in code-unit order and left out when empty. A name has no `/` or `#`. No check of its values beyond its type and O3 is declared.
- **One name, two declarations.** Overlays of one name and different declarations are two overlays: documents whose hosts register one name differently compose, each overlay with its own records.
- **Scope.** A record covers the subjects of its overlay's kind whose paths start with `scope`, in walk order; its positions count from the first of them. The scope `[]` covers every subject; a full path covers one subject.
- **One record per subject.** An overlay's records have distinct scopes, and no scope is a prefix of another, so no subject is covered twice. A subject no record covers has no value.
- **Spots.** Each place a value's type gives has a spot: the overlay's name, then a step per level: an object member's name, escaped as in JSON Pointer (RFC 6901, section 3: `~` as `~0`, `/` as `~1`); an empty step for a list's elements or a map's entries; or an alternative's name in a union. A map's entry is the object `{key, value}`, so its key and value are at `<spot>//key` and `<spot>//value`. A repeatable overlay's value is the list of its values (Forms). A shared type's values are at the spot of the type's name, wherever they occur. No overlay or type name holds a `/`, so distinct spots of one declaration have distinct names.
- **Items.** A value of an object or shared type, and each element of a list or map, is an item, never written in place. A spot's items are the distinct values there, sorted by canonical JSON (§6) as read, in code-unit order, and numbered from 0: the spot's item space. A shared type's space holds its values across the document. So equal values are one item, and an item's number follows content, not positions.
- **Written values.** A value is written at its spot as:
  - an object or shared value: its item number;
  - a list: its elements' item numbers, in order; a map: its entries' item numbers, in key order;
  - a `hex` value: the base64 (RFC 4648, section 4, padded) of its bytes;
  - a union value: as the first alternative that accepts it, at that alternative's spot, and at no other;
  - any other, `json` included: itself.

  So each spot has one type, the same in every record, and no value's encoding depends on the records before it.
- **Item spaces as records.** A space's items are the subjects of scoped records with `scope` `[]` and `subjects` the number of items, item *i* being subject *i*: one record per member spot of an object type, or one at the space's own spot for any other type. An item with no value for a member has none in that member's record. A space with no record has as many items as the values holding them need. Every item of an overlay's space is held by one of its values; a shared type's may be held by an overlay a reader does not know.
- **Lists.** Items share values, never membership: each list keeps its order, length and repeats, and belongs to the value holding it, so two producers' equal lists stay each producer's. Equal lists written in chunks are one chunk tree.
- **Example.** In §10's document, a host overlay `example.affects` on packages, whose values are of the shared type `example.advisory`, adds two declarations (0, 1), its space's two items, one record per member, and one scoped record. Both failureaccess packages (0, 1) hold the first item, guava (2) the second:

  ```json
  {"h":true,"n":"example.advisory","v":{"properties":{"aliases":{"items":{"type":"string"},"type":"list"},"id":{"type":"string"},"summary":{"type":"string"}},"required":["id","summary"],"type":"object"}},
  {"n":"example.affects","r":true,"s":"package","u":[0],"v":{"ref":"example.advisory"}},
  {"d":0,"e":["EX-2026-1","EX-2026-2"],"n":"example.advisory/id","s":[],"u":2},
  {"d":0,"e":["A flaw in failureaccess before 1.0.3","A flaw in guava 33"],"n":"example.advisory/summary","s":[],"u":2},
  {"a":[0,1,1],"d":1,"e":[[0],[0],[1]],"n":"example.affects","s":[],"u":5}
  ```

- **Chunks.** A list of at most eight elements, or whose elements' sizes total at most 1024, is written in place; any other as the index of its chunk tree's root in the chunk block. This holds for every list of item numbers a value is written as, and for a scoped record's `at`, `entries`, `values` and `lengths`. A `column` too, its elements its symbols. A `json` value is never chunked.
  - **Leaves:** going through the elements in order, a chunk ends after an element of size *s* whose cut value is below *s*·2<sup>20</sup>; after an element that brings the chunk's sizes to 16384 or more; or at the list's end. Each chunk is a record named `<spot>/chunk` whose value is the chunk's elements as written. A column's is its symbols as one string, which a reader splits by the form's symbol width, whatever the other members' chunks.
  - **Above:** while there is more than one chunk, their indices are chunked into records named `<spot>/chunks`: a chunk ends after an index whose chunk's digest's first 32 bits are below 2<sup>28</sup>, after its 64th index, or at the level's end. The one record left is the root.
  - **Digest:** a record's is the SHA-256 (FIPS 180-4) of its value's canonical JSON, each index it holds replaced by that chunk's digest as a lowercase hex string.
  - **Cut value:** an index's is its chunk's digest's first 32 bits, read big-endian. Any other element's is the XXH32 digest, seed 0 (the xxHash specification 0.2.0, `Cyan4973/xxHash` `doc/xxhash_spec.md`), of its canonical JSON's UTF-8 bytes, as an unsigned 32-bit integer.
  - **Size:** an element's is the number of UTF-8 bytes of its canonical JSON, an index's that of its chunk's digest as a lowercase hex string. A symbol is a string.
  - Cut values, digests and sizes follow content, so renumbering moves no boundary, and equal lists give equal trees whoever writes them.
  - A cut value only chooses where chunks end. No identity rests on it: chunks are equal (W8) by name and canonical JSON, records refer to indices, never to cut values, and elements whose cut values collide stay distinct.
  - **Spot:** the name of the record holding the list, `/`, and the member holding it: `at`, `entries`, `values`, `lengths` or `column`, or `value` for a value's own list. A package's long list of `example.affects` advisories is chunked into `example.affects/value/chunk` records, the record's long `entries` into `example.affects/entries/chunk`, and the long `aliases` of an advisory into `example.advisory/aliases/value/chunk`.
- **Writing.** The builder writes one record per subject's parent scope (its path without the last index) that has a value, and one per item space's spot that has a value: records by declaration, those with none first, then by name, each name's in the order the walk first reaches their scopes. Another writer starts from the parent scope too, and has a reason for any other. It writes the declarations its records name, and those they use.

### Forms

- **`values`** holds each distinct value once, sorted by canonical JSON (§6) in code-unit order. Values sort as read, each item and chunked list in full, so the order follows content, not positions.
- **Symbols:** each index is written in base 62 (`0`–`9`, `a`–`z`, `A`–`Z`, most significant digit first), every index of a column in as many digits as the largest index the form allows needs: `values.length` in a Column, `values.length − 1` in a Sparse.
- **Column:** without `lengths`, the *i*-th symbol is subject *i*'s index. With `lengths`, the *j*-th symbol is the index of the next `lengths[j]` subjects; adjacent symbols differ, and the lengths sum to `subjects`. The index `values.length` means no value.
- **Sparse:** `at` gives the subjects that have a value: the first entry is a position, each later one the gap (at least 1) from the previous position. The *k*-th of them has `entries[k]`, or `values[column[k]]`. With `entries` and no `at`, every subject has a value: subject *i* has `entries[i]`.
- **Choosing a form**, per record. With *n* subjects, *s* of them with a value, *k* distinct values, and *r* runs (maximal stretches of consecutive subjects with the same value, or with none):
  - a writer writes no record when *s* = 0, and a Sparse with `entries` when 3*k* > *s*, with no `at` when *s* = *n*;
  - otherwise it writes the smallest of a Column, *n*·*w*; a Column with `lengths`, *r*·(*w* + *d*(*n*/*r*) + 1); and a Sparse with `values`, *s*·(*w*′ + *d*(*n*/*s*) + 1). A tie goes to the earlier.
  - *w* and *w*′ are the symbol widths of a Column and of a Sparse with `values`, and *d*(*x*) is the number of decimal digits of ⌊*x*⌋.
  - The estimates are the forms' sizes in characters, less what they share, and track their compressed sizes. So the same values give the same bytes, and a composed or re-encoded overlay chooses again, whatever its inputs' forms were.
- A reader reads every form.
- **Repeatable overlays:** a subject's value is the list of its values, sorted by canonical JSON as read, without repeats: its item numbers ascend.

### Checking

- **O1.** A record's scope is a prefix of at least one subject path of its overlay's kind; no two records of one overlay and name have the same scope, or scopes where one is a prefix of the other. A record named for a spot of an item space of an overlay or shared type, other than the overlay's own, has the scope `[]` and is the only record of its overlay and name. A declaration is as Declarations says, declares no built-in as the built-in is, its `subject` a subject kind, a single-valued overlay's value no union, its `uses` earlier declarations, ascending, and `value` a type that compiles; a record's or declaration's `declaration` and `uses` name one; a record's names that of an overlay or shared type, whose name the record's is or starts with, then `/`; and every declaration is, or equals, one a record's `declaration` or a declaration's `uses` names.
- **O2.** A scoped record has `subjects`, the number of subjects its scope covers, and is in one of the forms above: a Column or a Sparse, with no empty `at`, `values`, `entries` or `lengths`, and every symbol an index its form allows. Its form fits that count: every position in range, `lengths` summing to it, `entries` with no `at` holding one entry per subject. The records of one item space give one count.
- **O3.** Every value is one its spec accepts, written as Items says, and a single-valued overlay gives a subject one value: values that meet on one subject are equal. A repeatable overlay's value is a non-empty list, sorted by canonical JSON as read, without repeats. A form's `values` are sorted by canonical JSON as read, without repeats. Every item number is below its space's count. A space's items are sorted by canonical JSON as read, without repeats, and each item of an overlay's space is held by a value. A union's value is at exactly one alternative's spot, and no earlier alternative accepts it. A `hex` value is written as the padded base64 of at least one byte, the one spelling those bytes have. A map's entries are in ascending key order, without repeats. A subject's value as read, a repeatable overlay's list of values, and an item nest at most `GRAPH_MAX_VALUE_DEPTH` (48) deep, each item and chunked list counted in full where it occurs (§3's depth, a scalar at 0). The micrograph writes an item as its number, so a value is shallow there but nests as read, as the macrograph writes it; a value sits at most 13 levels below a macrograph's root, a namespace's object included, so this keeps both encodings within `GRAPH_MAX_DEPTH`. Readers count it from the records before building any value; writers refuse to hold a deeper value.
- **O4.** Every list Chunks does not write in place, and no other, is written as a chunk root: the index of an earlier chunk named for its spot, whose tree is the one Chunks gives its elements, each record after those it holds.
- A reader skips an overlay record with no `declaration` whose name is no built-in's, alone or then `/` (E3).
- A reader skips a declaration whose `subject` is a string that names no subject kind it knows, or whose `value` names a value type it does not know, at any depth, or that uses a declaration it skips. It also skips every record that names a skipped declaration. O1 still holds: such a record's name is, or starts with, the skipped declaration's name, and every skipped declaration is named.
- A reader reads the records of each registered overlay from the declaration equal to the one it registers, or the built-in it registers unchanged. It holds every other declared overlay and built-in too, checked against its type alone, so composition carries it (§6).
- A reader refuses a document whose declarations, scoped records, records of their item spaces, or chunks they hold, break O1 to O4.
- **Size as read.** A chunk may name one record many times, so *k* records may hold 16384·64<sup>*k*−1</sup> elements. A reader may refuse a document whose values as read exceed its limits, counted in resolved values: a value is one, plus those of each list element, object member and map value, each item and chunked list counted in full wherever it occurs; each element of a scoped record's lists and each symbol of its `column` is one more. `MicroSBOMOverlays.load` and `validateMicroSBOM` count them from the records before building any value, and each item of a shared type no value holds once; past `itemBudget` they fail with a `GraphBudgetError` naming the budget. By default the budget is `graphItemBudget` of the document: `GRAPH_ITEMS_PER_VALUE` (256) resolved values for each JSON value it holds, and at least `GRAPH_ITEM_FLOOR` (ten million), so it grows with the document while what a chunk tree resolves grows exponentially. Like `treeBudget`, the host's limit, not a rule of the spec.
- **Reading cost.** `MicroSBOMOverlays.load` keeps each record in its form and answers from it, so its cost follows the document, not its subjects: it walks each group once however many members list it, lists a member's dependencies at most once for each workspace that lists the member, and a producer's packages once. A host may pass `treeBudget`, the most dependencies the loader reads for those lists; past it, loading fails with a `GraphBudgetError` naming the budget. A host that meters its own reads too passes its `GraphTreeMeter` as `meter` instead, so one budget bounds both. `validateMicroSBOM` takes `treeBudget` too, charged for the lists it reads as loading does, and for each subject it checks overlay values under. The budget is the host's limit, not a rule of the spec: a document past it is not broken.

### Registry

The registry is open: a host registers each overlay it writes or reads, with its name, subject kind, whether it is repeatable and its value type; no other check of its values is registered. A host registers each shared type by its name, marked `shared`, with its value type and no subject. A registry is built with `defineGraphOverlayRegistry` from its declarations, an object's `properties` and a union's `alternatives` as objects by name. It types each overlay's values as exactly those its value type accepts, takes a union's alternatives in code-unit order, and refuses one with a `/` or `#` in a name, a single-valued overlay whose value type is a union, a union of fewer than two alternatives, an object requiring a member it does not have, a value type giving one type name two types, or a value type sharing a type it does not register as that shared type. Builders and readers take the registry as a parameter.

The built-ins are the CycloneDX and SPDX overlays (`CYCLONEDX_OVERLAYS`, `SPDX_OVERLAYS`) and these (`MICRO_SBOM_OVERLAYS`, `src/overlay/overlay-registry.ts`): every reader has them, and documents do not declare them. Any other registry entry is declared (Records): Socket's, a host's, and one with a built-in's name and another spec.

| Overlay | Subject | Repeatable | Value |
|---|---|---|---|
| `producer` | producer | no | `{ name, version? }`: the program that generated the producer's data |
| `environment` | workspace | no | toolchain name to version, as in §10 |
| `definedAt` | member | yes | `Location`: a file that defines the member, such as its manifest, or a region of it |
| `declarations` | memberDependency | yes | `Location`: where the member declares, or constrains, the dependency |
| `writtenAt` | memberDependency | yes | `Location`: where the package manager writes the dependency for the member, such as a lockfile entry |

- **Value types:** `string`, `hex` (lowercase hex digits, two to a byte, at least one byte), `natural`, `true`, `boolean`, an `enum` of strings, `json` (any JSON, written in place), a `list`, a `map` from strings, an `object` of named members, a `union` of two or more named alternatives, or a named type by `ref`. An overlay set declares named types under `types` and lists under `shared` those whose values form one item space across the document; a union lists its alternatives in code-unit order. A named type does not hold itself. A reader refuses an overlay set, overlay or type with a member it does not know; a named type may also have a `description`.
- **`Location`** is `{ file: Path, start?: Nat, end?: Nat }`: the whole file, or the region from `start` to `end`, in a unit the producer states.
- **Host overlays** take a namespaced name (`example.source`). Two hosts' overlays of one name are two declarations, so they compose apart (Records).
- **Positions that become one subject.** Several dependencies a producer records can become one node (§5), so one subject. A repeatable overlay's subject then lists every value they had. A single-valued overlay's must agree (O3).
- An absent value means the writer did not state one; it never means "anything".
- `writtenAt` is about a member's dependency, not a use: a lockfile writes an entry once for the member, whichever groups use it.
- Statements a producer makes of a package belong on producer-package subjects, so two producers' statements stay apart and the assembler joins them (§7).

### Socket overlays

The overlays Socket's tools exchange, in their own registry (`SOCKET_OVERLAYS`, `src/socket/socket-overlays.ts`). A host registers them beside MicroSBOM's own, and documents declare them (Registry). MicroSBOM's core does not depend on them.

| Overlay | Subject | Repeatable | Value |
|---|---|---|---|
| `maven.scope` | use | no | the Maven scope the use was resolved in: one of `compile`, `provided`, `runtime`, `test`, `system` |
| `socket.dev` | use | no | `true`: the use is for development |
| `socket.tooling` | use | no | `true`: the use is for build tooling |
| `socket.unknown` | package | no | `true`: Socket has no data for the package, which may be private |

- `socket.dev` and `socket.tooling` are for producers with no native fact to state instead. A producer that has one, such as a Maven scope, states that.
- Equal values of one subject agree; different ones are refused.

### CycloneDX overlays

What a CycloneDX JSON BOM states beyond the core, in a registry of its own (`CYCLONEDX_OVERLAYS`, `src/cyclonedx/cyclonedx-overlays.ts`). `addCycloneDX` reads a BOM of CycloneDX 1.5, 1.6 or 1.7 as one producer; `writeCycloneDX` writes that producer back; `exportCycloneDX` writes any producer. MicroSBOM's core does not depend on them.

| Overlay | Subject | Repeatable | Value |
|---|---|---|---|
| `cyclonedx.bom` | producer | no | the BOM's members but `components` and `dependencies`, with `metadata` but its `component` |
| `cyclonedx.<member>` | producerPackage | no | the component's member of that name; one overlay for each member the schemas define but `bom-ref` and `components`, and no `purl` equal to the bom-ref |
| `cyclonedx.purlIsRef` | producerPackage | no | `true`: the component's `purl` is its bom-ref, character for character |
| `cyclonedx.parent` | producerPackage | no | the bom-ref of the component whose `components` lists it |
| `cyclonedx.provides` | producerPackage | no | its dependencies entry's `provides` |
| `cyclonedx.entry` | producerPackage | no | `true`: it has a dependencies entry with no `dependsOn`, and a composition states its dependencies |

- **Producer.** Tool `cyclonedx`, the source the host gives, and `run` the BOM's unordered digest (§6), with the lists **Equivalence** leaves unordered. So equivalent BOMs read with one source are one producer, and any other BOM another. Its one workspace has one member, `metadata.component`, keyed by its bom-ref.
- **Packages.** Every component, `metadata.component` and nested ones included, is a package whose `id` is its bom-ref, which the schema makes unique within a BOM. Nesting is "not a dependency tree", so it is `cyclonedx.parent`, not an edge. A bom-ref is unique in its BOM only, so packages of two BOMs that use one bom-ref are one package.
- **Dependencies.** A component is a dependency whose `dependsOn` are its entry's. A component that depends on `metadata.component` brings in the member, as a module dependency.
- **Completeness.** A composition that lists a component in `dependencies` states its aggregate of that component's dependencies ("References do not cascade to transitive dependencies"):
  - `complete`: unmarked, entry or none. "No further relationships … are known to exist."
  - `incomplete` and each `incomplete_*`: `unresolved` and `incomplete`. Each is "The relationship is incomplete."; which parties' relationships it represents stays in `cyclonedx.bom`.
  - `unknown`: `unresolved`. "The relationship may be complete or incomplete."
  - `not_specified`, or no composition: unmarked with an entry; `unresolved` without, as the schema says a component the graph does not represent "may have unknown dependencies".
  - `assemblies` state nesting, not dependencies, so they mark nothing.
- **The member's group.** `metadata.component`'s entry and compositions are the member's one group, `dependencies`, with its marks. Components the group does not reach are the workspace's `unreached`.
- **Values.** Members are kept as the BOM gives them. A `purl` equal to the bom-ref is `cyclonedx.purlIsRef`, never `cyclonedx.purl`, so it is written once, as the package's `id`; `writeCycloneDX` writes it back, and refuses a component that also has another `cyclonedx.purl`. A member's value type is its type in the 1.5–1.7 JSON schemas (`CycloneDX/specification` tags `1.5.1`, `1.6.2`, `1.7.2`) taken together: every version's members and enum values, required where every version defining them requires them. A member whose type needs one §8 lacks, a number, an integer that may be negative, an object open to any member or a component within it, is `json`, and so is a choice of forms. A hash's `content` is the union of `hex` and `string`: lowercase hex digits are written as their bytes, any other content as given. The reader checks what the core reads and the value types the registry declares, not the rest of the schema, such as string patterns.
- **Refused**, by a `CycloneDXError` naming the rule: a document that is not a CycloneDX 1.5–1.7 JSON BOM, or not I-JSON or nested past `GRAPH_MAX_DEPTH` (§3); a member that would nest an overlay value past `GRAPH_MAX_VALUE_DEPTH` (O3); no `metadata.component`; a component without a bom-ref, which the core could not name; a bom-ref that a component or service shares with another object; a component member no schema defines; a dependencies entry or `dependsOn` naming a service, or anything but a component; two entries for one ref; an aggregate the schemas do not define; a composition's `dependencies` naming a bom-ref no object of the BOM has, BOM-links aside; two compositions stating one component's dependencies two ways, `not_specified` aside; a signed BOM, or a signed component with a `components` member, as a JSF signature covers the order of their arrays (RFC 8785, section 3.2.3), which the writer does not keep.
- **Equivalence** (`cycloneDXDifference`). Two BOMs are equivalent when they are equal as JSON values but for the order of `components` (top-level, `metadata.component`'s and each component's), of `dependencies` and of each entry's `dependsOn`, and for any of those lists being empty or absent. The schema gives those lists unique items and no order, and an empty `dependsOn` states no dependencies, as an absent one does. Every other list keeps its order. A BOM `writeCycloneDX` writes is equivalent to the one read; it lists components and entries by bom-ref, and leaves those lists out when empty. It writes an entry for a component whose dependency lists any, is unmarked with no composition stating it, or has `cyclonedx.entry`, and refuses a graph its entries and compositions would not read back as, and a BOM that would nest past `GRAPH_MAX_DEPTH`.

#### Export

`exportCycloneDX` writes a producer `addCycloneDX` read as `writeCycloneDX` does. Any other producer gives one CycloneDX 1.6 BOM per workspace, its projection (§7). 1.7 changes only the wording of what it writes. Wording quoted is the 1.6 JSON schema's (`bom-1.6.schema.json`, CycloneDX specification tag 1.6.2).

| MicroSBOM | CycloneDX | Schema |
|---|---|---|
| workspace | one BOM | `metadata.component`: "The component that the BOM describes" |
| root member | `metadata.component` | |
| other member, package | a component in `components` | |
| package `id`; member's package's `id`, or its key | `bom-ref` | as `addCycloneDX` reads it |
| host's `package` or `member` function | the component's other members; `type` and `name` required | "required": ["type", "name"] |
| a record's dependencies (§7) | its `dependencies` entry's `dependsOn` | |
| a record whose readings are all unresolved and list none | no entry | "Components or services that are not represented in the dependency graph may have unknown dependencies." |
| complete, unknown, incomplete dependencies (§7) | `compositions` of `aggregate` `complete`, `unknown`, `incomplete`, by ref in `dependencies` | "No further relationships … are known to exist"; "may be complete or incomplete"; "Additional relationships exist"; "It is recommended to leverage compositions to indicate unknown dependency graphs." |
| `producer` | `metadata.tools.components`, `type` `application` | "The tool(s) used in the creation, enrichment, and validation of the BOM"; "classify as application if no more specific appropriate classification is available or cannot be determined" |
| a record's files (§7) | the component's `evidence.occurrences`, `location` | "The location or path to where the component was found." |

- **Lost:** groups and their names; replacements and exact edges; non-root members' membership; a member's key where it has a package; producer `tool`, `source` and `run`; `environment`; `declarations`, which say where a dependency is declared or constrained, not where the component is; a `Location`'s region, in a unit only the producer states; host overlays, but through the host's functions.
- **Scope** is written only by the host's functions. Without one, "'required' scope SHOULD be assumed by the consumer".
- **Refused,** by a `CycloneDXError`: `invalidRef`, an id or key that is empty or starts with `urn:cdx:` (a bom-ref has "minLength": 1 and "SHOULD not start with the BOM-Link intro 'urn:cdx:'"); `duplicateBomRef`, a member's key that is a package's `id` in its workspace.
- **Read back.** `addCycloneDX` reads the BOM as its root member, one package per component, and a dependency per component with its entry's `dependsOn` and the completeness its composition states.

### SPDX overlays

What an SPDX 2.3 JSON document states beyond the core (`SPDX_OVERLAYS`, `src/spdx/spdx-overlays.ts`). `addSPDX` reads one as a producer; `writeSPDX` writes it back; `exportSPDX` writes any producer.

| Overlay | Subject | Repeatable | Value |
|---|---|---|---|
| `spdx.document` | producer | no | the document's members but `packages` and `relationships` |
| `spdx.relationships` | producer | no | the relationships that state no package's dependencies |
| `spdx.<member>` | producerPackage | no | the package's member of that name; one overlay for each member the schema defines but `SPDXID` |
| `spdx.dependencies` | producerPackage | no | the relationships stating the package's dependencies, unless the graph states them (below) |

- **Producer.** Tool `spdx`, the host's source, and `run` the document's unordered digest (§6), with every list unordered (**Equivalence**). One workspace, one member: the package `DESCRIBES`, `DESCRIBED_BY` or `documentDescribes` names, keyed by its `id`.
- **Packages.** `id` is `documentNamespace#SPDXID`, the element's URI (SPDX 2.3, 6.5).
- **Dependencies.** The relationships stated are the graph. For a package A, `A DEPENDS_ON B` and `B DEPENDENCY_OF A`, `BUILD_`, `DEV_`, `OPTIONAL_`, `PROVIDED_`, `TEST_` or `RUNTIME_DEPENDENCY_OF A` are an edge A → B. `A DEPENDS_ON NOASSERTION` makes A `unresolved`, beside any edges: "there could be some, but the author is not asserting one way or another" (11.1.1). SPDX 2.3 has no way to state that more exist, so no reading is `incomplete`. `A DEPENDS_ON NONE`, or no relationship, gives no edges. Other types, `HAS_PREREQUISITE` and the links included, and dependencies of elements that are not packages, are not edges. So a missing path means the document states none: "If no relationship of a particular type is specified, then the document author is not presumed to be asserting whether or not there are relationships of that type" (11.1.1).
- **The member's group.** `dependencies`, the root's edges, `unresolved` when the root is. Packages it does not reach are `unreached`.
- **Stated by the graph.** A package has no `spdx.dependencies` when its relationships are exactly one `A DEPENDS_ON B` for each package B its dependency lists, and one `A DEPENDS_ON NOASSERTION` where it is `unresolved`, each with only those three members. `writeSPDX` writes those for a package with no `spdx.dependencies`.
- **Values.** `filesAnalyzed` a boolean, `primaryPackagePurpose` the schema's enum, `attributionTexts`, `hasFiles` and `licenseInfoFromFiles` lists of strings, `annotations`, `checksums`, `externalRefs` and `packageVerificationCode` any JSON value, every other member a string.
- **Refused**, by an `SPDXError` naming the rule: not SPDX 2.3 JSON, or not I-JSON or nested past `GRAPH_MAX_DEPTH` (§3); a member that would nest an overlay value past `GRAPH_MAX_VALUE_DEPTH` (O3); `NONE` or `NOASSERTION` as an `spdxElementId`, which 11.1.1 allows only on the right; a member the schema does not define on the document, a package or a relationship; a package with no `name` or `downloadLocation`, which the schema requires, or a member not of the type **Values** gives it; two elements with one SPDXID; no described package, several, or a described element that is not a package; a package depending on an element of another document, or on anything but a package; `NONE` on a package with edges or with `NOASSERTION`. `writeSPDX` refuses a graph its overlays would not read back as, an `incomplete` one included.
- **Equivalence** (`spdxDifference`). Equal as JSON values but for the order of every list, and an empty list being absent. Translation to RDF must be lossless (4.4) and an RDF graph is a set of triples (RDF 1.1 Concepts, 3); the ontology's JSON-LD context makes each list a `@set`. Repeats count. The reader stores lists in one canonical order, so equivalent documents read alike.

#### Export

`exportSPDX` writes a producer `addSPDX` read as `writeSPDX` does. Any other producer gives one SPDX 2.3 document per workspace, its projection (§7). Sections cited are SPDX 2.3's (`spdx/spdx-spec` tag `v2.3.1`).

| MicroSBOM | SPDX 2.3 | Spec |
|---|---|---|
| workspace | one document | |
| root member | the package `SPDXRef-DOCUMENT DESCRIBES` | 11.1: "Is to be used when SPDXRef-DOCUMENT describes SPDXRef-A." |
| other member, package | a package | |
| — | `spdxVersion` `SPDX-2.3`, `dataLicense` `CC0-1.0`, `SPDXID` `SPDXRef-DOCUMENT` | 6.1–6.3 fix them |
| host's `document` function | `name`, `documentNamespace`, `creationInfo` | required (6.4, 6.5, 6.8, 6.9) |
| host's `package` or `member` function | `SPDXID`, `name` and other package members, none about files | required (7.1, 7.2) |
| no `downloadLocation` from the host | `NOASSERTION` | 7.7: "the SPDX Document creator has made no attempt to determine this field" |
| — | `filesAnalyzed` `false` | 7.8: "If `false`, indicates packages that represent metadata or URI references to a project, product, artifact, distribution or a component. If `false`, the package shall not contain any files." |
| a record's dependencies (§7) | `A DEPENDS_ON B` | 11.1: "Is to be used when SPDXRef-A depends on SPDXRef-B." |
| complete and empty | `A DEPENDS_ON NONE` | 11.1: "`NONE` can be used to indicate that an SPDX element … has no other elements connected by some relationship to it." |
| unknown, incomplete (§7) | `A DEPENDS_ON NOASSERTION`, beside the known | 11.1: "the author is not asserting whether there are other SPDX elements … connected by relationships or not" |
| `producer` with a `version` | a creator `Tool: name-version` | 6.8: "If multiple participants or tools were involved, use multiple instances of this field."; "`Tool: toolidentifier-version`" |

- **Lost:** that more dependencies exist, not only may: `NOASSERTION` states the latter; that a non-empty record's dependencies are complete: "If some relationships of a particular type are specified, then the document author is not presumed to be asserting whether there are more possible relationships of that type" (11.1); groups, replacements and exact edges; non-root members' membership; package ids and member keys, but through the host's `SPDXID` and `name`; a `producer` without `version`; producer `tool`, `source` and `run`; `environment`; `definedAt`, `declarations` and `writtenAt`, as a package has no location and a file needs a SHA1 checksum (8.4).
- **Scopes:** `DEPENDS_ON` only; a group's name states no scope (§7).
- **Refused,** by an `SPDXError`: `malformed`, an `SPDXID` that is not `SPDXRef-` and letters, numbers, `.` or `-` (7.2), or a namespace with no scheme or with a `#` (6.5); `duplicateSpdxId`, two packages with one `SPDXID`, or one with `SPDXRef-DOCUMENT`.
- **Read back.** `addSPDX` reads the document as its root member and one package per package, `id` `documentNamespace#SPDXID`, with the `DEPENDS_ON` edges; `NOASSERTION` reads as `unresolved`, beside them.

## 9. Versions and extension

**Extension.** A spec is extended without a new version: new node kinds (blocks), new optional edges and identity fields on existing kinds, and new overlays with their value types. A reader of the spec it extends ignores what it does not know and reads the rest as the extended spec's reader does. An extension meets these conditions:
- A document of the extended spec, without what the reader does not know, keeps every rule of §4 the reader checks. So every node of a kind the reader knows is reachable from a producer through edges it knows (W7).
- New identity fields and edges come after a kind's existing ones in §1's order. So a block is in the reader's rank order (W10), except among records that differ only in what the reader does not know. The reader takes those in any order.

The reader's edges are some of the extended spec's, so W6 and W10's order of references hold without the rest.

- **E1. New overlays.** A new kind of statement is a new overlay in a registry (§8). No new version.
- **E2. A later grammar is a superset.** It may add members to any record (an edge, an optional field) and add blocks, each under a key not yet taken (§3), with no new version. Writers include new edges in a node's identity (§5). A reader treats a record's members it does not know as one identity field: their canonical JSON, ranked after its other fields (§6). So the records it tells apart are the ones the extended spec tells apart (W8).
- **E3. Readers parse leniently.** A reader ignores any object member and block it doesn't know, any overlay record of no declaration and no built-in, and any declaration of a subject kind or value type it doesn't know, with the records naming it (§8). Their text is I-JSON too (§3). Every record is a JSON object; one that is not breaks E3.
- **E4. Closed core.** A change to or removal of an existing identity field or required edge, a new required member, a change to §5, or to the block order is a new `version`. A change to an overlay's subject kind or the meaning of its values is a new overlay name; a change to §8's orders or forms is a new `version`.
- **E5. Converting older versions.** One reader takes the current `version` as is, converts older versions to it, and refuses any other `version`, or a document without one. So assemblers see only the current version. A conversion is never edited after it is written.
- **E6. Rolling out a new version.** A reader of version n+1 is deployed before any writer of n+1.
- **E7. Referenced types.** A change to a type an overlay names for its values is a change to that overlay. One that a reader of the old type cannot read is a new overlay name (E4). One it can, such as a new optional member, is not (E2).
- **E8. Rewrites refuse to drop what they read around.** A reader records what E3 has it ignore, so it can name it. A rewrite (a store's document, adding a document or store, composition, rebinding, writing or reading a macrograph) refuses to drop it. Adding a document or store, composition, rebinding and reading a macrograph (§3a) drop it instead if the host asks, and give the list of what they dropped. Records that differ only in dropped members are then one (§5).

## 10. Example

A Maven reactor: modules `a` and `b` share a parent. `a` uses guava, which uses failureaccess 1.0.2, and declares guava in `a/pom.xml`. `b` depends on module `a` and on jimfs, which uses guava, and `b` manages failureaccess to 1.0.1.

```json
{
  "spec": "micro-sbom",
  "version": 1,
  "k": [
    {"i":"pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar"},
    {"i":"pkg:maven/com.google.guava/failureaccess@1.0.2?type=jar"},
    {"i":"pkg:maven/com.google.guava/guava@33.0.0-jre?type=jar"},
    {"i":"pkg:maven/com.google.jimfs/jimfs@1.3.0?type=jar"},
    {"i":"pkg:maven/org.example/a@1.0"}
  ],
  "d": [
    {"p":1},
    {"d":[0],"p":2},
    {"d":[1],"p":3},
    {"m":0},
    {"p":0},
    {"d":[4],"p":2}
  ],
  "r": [
    {"f":1,"t":5}
  ],
  "g": [
    {"d":[1],"n":"main"},
    {"d":[2,3],"n":"main","r":[0]},
    {"d":[1],"n":"test"}
  ],
  "m": [
    {"d":[0,2],"k":"org.example:a","p":4},
    {"d":[1],"k":"org.example:b"},
    {"k":"org.example:parent"}
  ],
  "w": [
    {"m":[2,0,1],"r":2}
  ],
  "p": [
    {"s":"pom.xml","t":"maven","w":[0]}
  ],
  "o": [
    {"a":[0],"e":[[0]],"n":"declarations","s":[0,0,0],"u":2},
    {"e":[961],"n":"declarations//end","s":[],"u":1},
    {"e":["a/pom.xml"],"n":"declarations//file","s":[],"u":1},
    {"e":[812],"n":"declarations//start","s":[],"u":1},
    {"e":[[2],[0],[1]],"n":"definedAt","s":[0,0],"u":3},
    {"e":["a/pom.xml","b/pom.xml","pom.xml"],"n":"definedAt//file","s":[],"u":3},
    {"e":[[0,1]],"n":"environment","s":[0],"u":1},
    {"e":["java","maven"],"n":"environment//key","s":[],"u":2},
    {"e":["21.0.3","3.9.9"],"n":"environment//value","s":[],"u":2},
    {"e":[0],"n":"producer","s":[],"u":1},
    {"e":["example-tool"],"n":"producer/name","s":[],"u":1},
    {"e":["1.0.0"],"n":"producer/version","s":[],"u":1}
  ]
}
```

- Each reference within a block points back; module `a`'s dependency 3 names member 0, in a later block.
- The same guava dependency 1 serves both of `a`'s dependency groups.
- jimfs's `dependsOn` points at guava's usual dependency 1: two groups use it, one uses the other. `b`'s group replaces it with guava on failureaccess 1.0.1 (dependency 5), so a difference below guava is stated once, not by a copy of jimfs.
- guava is direct in `a`'s groups, and a group's `direct` points at the dependency it uses, so those need no replacement.
- Packages sort by `id` in code-unit order; members sort by key, so the root is member 2.
- `a`'s two groups are one `main` and one `test` node: nothing in the core says `test` is for development. A host that needs that registers an overlay on groups.
- Each overlay has one record, at its subjects' parent scope, and each item space one per spot, all with few mostly distinct values (3*k* > *s*), so each is a Sparse with `entries`.
- A `Location` is an item: `definedAt`'s are sorted by content, so `a/pom.xml` is item 0. The member subjects of workspace `[0, 0]` are the parent, `a` and `b`, in the workspace's order, so `definedAt` lists item 2, `pom.xml`, first.
- `environment`'s map is the list of its entries, items of `environment/`, whose keys and values have records of their own.
- `a`'s member dependencies, under scope `[0, 0, 0]`, are guava (dependency 1) then failureaccess 1.0.2 (dependency 0); guava, the first, is declared in a region of `a/pom.xml`.

The same document as a macrograph (§3a):

```json
{
  "spec": "micro-sbom",
  "encoding": "macrograph",
  "version": 1,
  "producers": [
    {
      "tool": "maven",
      "source": "pom.xml",
      "workspaces": [
        {
          "root": "org.example:parent",
          "members": [
            {
              "key": "org.example:parent",
              "overlays": { "definedAt": [{ "file": "pom.xml" }] }
            },
            {
              "key": "org.example:a",
              "package": { "id": "pkg:maven/org.example/a@1.0" },
              "dependencyGroups": [
                { "name": "main", "direct": [1] },
                { "name": "test", "direct": [1] }
              ],
              "overlays": { "definedAt": [{ "file": "a/pom.xml" }] },
              "dependencies": [
                {
                  "dependency": 1,
                  "overlays": {
                    "declarations": [
                      { "end": 961, "file": "a/pom.xml", "start": 812 }
                    ]
                  }
                }
              ]
            },
            {
              "key": "org.example:b",
              "dependencyGroups": [
                {
                  "name": "main",
                  "direct": [2, 3],
                  "replacements": [{ "from": 1, "to": 5 }]
                }
              ],
              "overlays": { "definedAt": [{ "file": "b/pom.xml" }] }
            }
          ],
          "dependencies": [
            {
              "package": {
                "id": "pkg:maven/com.google.guava/failureaccess@1.0.2?type=jar"
              }
            },
            {
              "package": {
                "id": "pkg:maven/com.google.guava/guava@33.0.0-jre?type=jar"
              },
              "dependsOn": [0]
            },
            {
              "package": {
                "id": "pkg:maven/com.google.jimfs/jimfs@1.3.0?type=jar"
              },
              "dependsOn": [1]
            },
            { "member": "org.example:a" },
            {
              "package": {
                "id": "pkg:maven/com.google.guava/failureaccess@1.0.1?type=jar"
              }
            },
            {
              "package": {
                "id": "pkg:maven/com.google.guava/guava@33.0.0-jre?type=jar"
              },
              "dependsOn": [4]
            }
          ],
          "overlays": { "environment": { "java": "21.0.3", "maven": "3.9.9" } }
        }
      ],
      "overlays": { "producer": { "name": "example-tool", "version": "1.0.0" } }
    }
  ]
}
```

- The workspace numbers its own dependencies: guava is 1, and `b`'s replacement goes from 1 to guava on failureaccess 1.0.1 (5).
- Module `a`'s dependency (3) names its member by key.
- Each overlay value sits on its subject: `definedAt` on each member, `environment` on the workspace, `producer` on the producer, and `a`'s declaration of guava in `a`'s `dependencies`, by guava's index.
