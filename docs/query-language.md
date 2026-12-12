# micrograph query language

One query language for graphs of any spec. A query is a JSON tree (§2) that `Q` builds. It is compiled against a spec and a host's overlay registry, then run over one micrograph. MicroSBOM (`docs/micro-sbom.md`, cited as RS) is the worked example.

## 0. Foundations

- **Sets:** relational algebra under set semantics (Codd, CACM 1970, §2.1; Abiteboul, Hull, Vianu, *Foundations of Databases*, 1995, ch. 4–5). `at`, `under` and `where` are semi-joins (ibid. §6.4).
- **Reachability:** regular path queries with non-counting `*`/`+`, as in SPARQL 1.1 property paths (W3C Recommendation 2013, §9.4, §18.4). Polynomial by the product construction (Mendelzon, Wood, SIAM J. Comput. 1995, Lemma 1).
- **Fixpoints:** crossings, `reaches`, `dependents`, `dependencies` and `introducedBy` are least fixpoints of positive Datalog (AHV Thm 12.3.4). Negation (`except`, `where … not`, and `dropped`'s difference of two searches) applies only to finished operands, so every query is stratified (AHV §15.2).
- **Removal:** the states a set dominates are those every path from the root states to them passes through it (Lengauer, Tarjan, ACM TOPLAS 1979, §1). The General Step they recount there finds them, the set contracted to one vertex: a search from the roots that avoids the set misses exactly them.
- **Paths:** path modes and selectors from GQL and SQL/PGQ (Deutsch et al., SIGMOD 2022, §5, §5.1). An unbounded repetition needs a restrictor or a selector, and a selector partitions paths by their endpoints.
- **Counts:** the counting semiring ℕ (Green, Karvounarakis, Tannen, PODS 2007, §3).
  - Walk counts are infinite on cycles (ibid. §5, ℕ∞).
  - Counting simple paths is #P-complete (Valiant, SIAM J. Comput. 1979, Thm 1; Arenas, Conca, Pérez, WWW 2012, Thm 6.3).
  - So paths are *condensed* (§4.5): finite, and counted exactly by dynamic programming over the strongly connected components (Tarjan, SIAM J. Comput. 1972).
- **Domain operators** answer what `npm explain`, `pnpm why`, `cargo tree -i`/`-d`, `mvn dependency:tree`, Gradle `dependencyInsight`, `go mod why`, GUAC and Dependency-Track answer (§5).

## 1. Model

A spec declares node kinds with identity fields and slots, subject kinds (RS §8), and walks. A node is its record's position: its place among the records of the node blocks its spec knows (RS §3, §9), in block order, from 0.

- **Walk** `W`: `from` (source kind), `roots` (a slot of `from`), `step` (a slot of the node kind `N`, the target kind of `roots`), and optionally:
  - `rewrite {slot, from, to}`;
  - `cross {via, into, enter, match}`;
  - `unresolved` and `incomplete`, each a flag of `N`, of `from`, or of both.
- **Reading** of a source `s` (RS §5): start at `roots(s)`, in order and not rewritten. A node `n` has an edge to `ρₛ(m)` for each `m` in `step(n)`, where `ρₛ` maps the `from` of each of `s`'s rewrite pairs to its `to`.
  - Edges are counted per list entry, so two entries that `ρₛ` maps to one node are two edges.
- **Crossing:** a node `n` of `N` whose `via` slot names a node `c` of kind `into` crosses into `c`. Under an entry rule it enters these sources:
  - `all`: every source in `enter(c)`;
  - `matching`: those whose `match` field equals the crossing source's.
- **Crossed reading graph** of `W` under entry rule `e`:
  - Its states are pairs `(s, n)` with `n` in `s`'s reading.
  - Edges are `s`'s reading edges, plus `(s, n) → (s′, r)` for each source `s′` that `n` enters and each `r` in `roots(s′)`.
  - A crossing node's own steps are still followed.
  - Without `e`, crossing nodes are ordinary nodes and states are `(s, n)` of one source.
- **Subjects:** a subject of kind `K` is a path of positions, one per level of `K` (RS §8, which writes each as an index in its block). Subjects of `K` are ordered as RS §8 orders them.
- **Lifts** take a subject to one subject of another kind, or to none. A spec declares each lift in `lifts` as `{from, to, form}`, and is refused (`spec`) where a lift's kinds do not fit its form:
  - **end:** drop the last position; `to`'s levels are `from`'s without the last.
  - **level:** drop the second-to-last position; `to` replaces a slot level and the walk below it with a union that walks each entry of that slot.
  - **reach:** go to `[first position, node]` for the node the last node names; `to` is a block level and a `reach` over `from`'s walk, whose step is the walk's and whose roots include the walk's roots and rewrite targets.
  - **name:** go to `[node]`; `to` is a single block level of kind `k`, and `from`'s last node kind has exactly one slot that can hold `k`.
  - The lift from `K` to `K′` is the shortest chain of declared lifts, a chain of end lifts alone first. A spec in which two distinct shortest chains join one pair of kinds is refused (`spec`).
- **Domain binding:** a spec may declare `domain` as `{walk, package, dependencies: {kind, slot}, uses?, unreached?, workspace?, reads?}`, which the domain operators (§5) read. `deps(x)` = `listers(x, kind, slot)` are the dependencies naming package `x`; `uses` is a subject kind whose last level is `walk`; `unreached` is a further walk over `kind` whose readings `dependents` and `dependencies` also search; `reads` is a subject kind ending in `kind` that `variants` groups by its `workspace` subjects.
  - Refused (`spec`) unless `walk` and the kinds exist, `kind` is the walk's `N`, some form of `kind` holds a node of `package` in `slot`, `uses`, if given, ends in `walk`, `unreached`, if given, is a walk over `kind`, and `reads`, if given, ends in `kind` and, with `workspace`, lifts to it by end lifts.
  - `why`'s and `explain`'s sources default to every node of the walk's `into`, or of `from` when it does not cross.
  - A node of `kind` reached on the walk counts its package as reached. A node the walk reaches without entering the package, such as a gate it may not pass, leaves `slot` unset.
- **Unresolved nodes** of `W` (§7): nodes of `N` and `from` with `W`'s `unresolved` or `incomplete` flag, and nodes of `N` a host marks.
  - Refused (`spec`) where `unresolved` or `incomplete` is a flag of neither `N` nor `from`.

## 2. Grammar

Notation as RS §2.

```ebnf
Query    ::= Nodes | Subjects | Answer
Nodes    ::= { op: "nodes", kind: Name, field?: Name, match?: Arg, exact?: true }
           | { op: "follow", input: Nodes, slot: Name }
           | { op: "listers", input: Nodes, kind: Name, slot: Name }
           | { op: "steps" | "reverseSteps", walk: Name, input: Nodes, depth?: Pos }
           | { op: "ends", input: Subjects }
           | { op: "sources", input: Paths }
           | { op: "dependents" | "dependencies", packages: Nodes, depth?: Pos,
               cross?: Entry }                                                -- §5
           | Set<Nodes> | Let<Nodes> | Ref
Subjects ::= { op: "subjects", kind: Name, field?: Name, match?: Arg }      -- field: §11
           | { op: "at", input: Subjects, nodes: Nodes }
           | { op: "direct", input: Subjects }
           | { op: "up" | "under", input: Subjects, kind: Name }
           | { op: "where", input: Subjects, overlay: Name, test: "exists", negate: Bool,
               via?: Name }                                                   -- via: §11
           | { op: "where", input: Subjects, overlay: Name, test: "eq", equals: Json,
               negate: Bool, via?: Name }                                     -- via: §11
           | { op: "introducedBy", packages: Nodes, cross?: Entry }            -- §5
           | Set<Subjects> | Let<Subjects> | Ref
Paths    ::= { op: "paths", walk: Name, cross?: Entry, sources: Nodes, targets: Nodes }
           | Let<Paths> | Ref
Answer   ::= { op: "count" | "all" | "reaches" | "graph", input: Paths }
           | { op: "shortest", input: Paths, k: Pos }
           | { op: "why", packages: Nodes, k: Pos, sources?: Nodes, cross?: Entry,
               total: Bool, bySource: Bool }                                  -- §5
           | { op: "dropped", packages: Nodes, sources?: Nodes, cross?: Entry,
               bySource: Bool }                                               -- §5
           | { op: "variants", workspaces?: Subjects }                         -- §5
           | { op: "explain", packages: Nodes, overlays: [Name*], sources?: Nodes,
               cross?: Entry }                                                -- §5
           | Let<Answer>
Set<S>   ::= { op: "set", operation: "union" | "intersect" | "except", left: S, right: S }
Let<S>   ::= { op: "let", name: Name, value: Nodes | Subjects | Paths, body: S }
Ref      ::= { op: "ref", name: Name }
Arg      ::= { arg: "literal", value: String } | { arg: "param", name: Name }
Entry    ::= "all" | "matching"
Pos      ::= Nat   -- ≥ 1
Name     ::= String
Bool     ::= true | false
```

## 3. Compilation

Compilation decides each node's sort and its static kinds, and refuses what the AST, the spec and the host's registry rule out. Only params and budgets fail a run.

**Sorts and static kinds**

| Node | Sort | Kinds |
|---|---|---|
| `nodes` | nodes | `{kind}` |
| `follow` | nodes | the target kinds of `slot` on the input's kinds |
| `listers` | nodes | `{kind}` |
| `steps`, `reverseSteps` | nodes | `{N}` of the walk |
| `ends` | nodes | the node kinds of `K`'s last level |
| `sources` | nodes | the input's source kinds |
| `set` | operands' sort | union: both; intersect: common; except: left |
| `subjects`, `up`, `under` | subjects of `kind` | — |
| `at`, `direct`, `where`, `set` | input's sort | — |
| `paths` | paths of the walk | — |

**Refused at compile**, with the error's rule:

- **C1 `spec`:** a kind, subject kind, walk, field or slot the spec lacks.
  - `field` on a kind without it, or on `subjects` whose anchor (§11) is of such a kind; a slot on none of the input's kinds.
  - `cross` on a walk without `cross`.
  - `up`/`under` with no lift between the kinds, or an earlier `where` with `via` (§11) with none from the input's kind to `via`.
  - `direct` on a kind whose last level is not a walk.
  - A domain operator on a spec without `domain`, or whose `domain` lacks a field it reads: `uses` for `introducedBy`, `unreached` for `dependents` and `dependencies`, `workspace` and `reads` for `variants`.
- **C2 `sort`:** an operand of the wrong sort.
  - `nodes` or `subjects` with only one of `field` and `match`.
  - A set operation over two sorts, or over subjects of two kinds.
  - `at` whose nodes' kinds are not each at exactly one level of `K`, or `subjects` with `field` whose anchor's kind is not.
  - `paths` whose `sources` kinds are not `from` (or `into`, with `cross`) or whose `targets` kinds are not `N`.
  - `why`, `explain`, `introducedBy`, `dependents`, `dependencies` or `dropped` whose `packages` are not of the domain's `package` kind, or `why`, `explain` or `dropped` whose `sources` kinds are not `from` or `into`.
  - `explain` naming an overlay whose subject kind's last level is not of kind `N`, `from` or `into`.
  - `variants` whose `workspaces` are not of the domain's `workspace` kind.
- **C3 `overlay`:** `where` or `explain` naming an overlay the registry lacks, `where` naming one whose subject kind is not `K`, or `explain` naming one twice. Also a host with no overlays.
- **C4 `value`:** an `equals` that is not a JSON value, such as a non-finite number.
- **C5 `ref`:** a `ref` no enclosing `let` binds. An inner `let` shadows an outer one.
- **C6 `limit`:** a `Pos` that is not a whole number ≥ 1; nesting deeper, or more nodes, than the host's limits.

## 4. Operators

`⟦e⟧` is the value of `e`. Nodes are sets of positions; subjects are sets of subject paths.

### 4.1 Nodes

- **`nodes`:** every node of `kind`. With `field` and `match`, those whose `field` matches one of `match`'s values.
  - With `exact`, a match is string equality.
  - Otherwise it is a glob: `*` matches any run of code points, `?` one code point, and every other character itself.
  - A node without the field matches nothing. An empty param list matches nothing.
  - Matching takes time linear in glob × text.
- **`follow`:** every node that a node of `⟦input⟧` lists in `slot`. Nodes whose kind lacks `slot` add nothing.
- **`listers`:** every node of `kind` that lists a node of `⟦input⟧` in `slot`.
- **`steps`:** every node reached from `⟦input⟧` by 1 to `depth` `step` edges (∞ without `depth`), not rewritten. A seed is in the answer when some seed reaches it. Set semantics.
- **`reverseSteps`:** the same against `step` edges.
- **`ends`:** the last position of each subject.
- **`set`:** ∪, ∩, −.

### 4.2 Subjects

- **`subjects`:** every subject of `kind`.
- **`at`:** the subjects of `⟦input⟧` whose position, at the level of one of the nodes' kinds, is in `⟦nodes⟧`.
- **`direct`:** the subjects whose last node is in `roots` of the second-to-last node.
- **`up`:** `{ lift(t) | t ∈ ⟦input⟧ }`.
- **`under`:** `{ t ∈ subjects(kind) | lift(t) ∈ ⟦input⟧ }`, the preimage of the lift from `kind`.
- **`where`:** the subjects of `⟦input⟧` with a value of `overlay`.
  - With `eq`, the value must have canonical JSON (RS §6) equal to `equals`'s. For a repeatable overlay, any one of its values counts. A value that references a body is compared as the body's value.
  - `negate` gives `⟦input⟧` minus the matches.
  - To test a lifted subject `V`: `input ∩ under(where(subjects(V), …), K)`.
- **`set`:** ∪, ∩, −, over subjects of one kind.

### 4.3 Let and params

- **`let`** binds `name` to `⟦value⟧` in `body`. It is evaluated once.
- A **param** is a string or a list of strings the run supplies.
  - A run first checks every param the plan reads. A missing one fails with `param`; one with more values than the host's limit fails with `limit`.
  - Any string is a valid param name.

### 4.4 Paths

`paths` denotes the relation `P = {(s, t, p)}` over the crossed reading graph under `cross`, or the reading graph without it:

- `s ∈ ⟦sources⟧`;
- `t ∈ ⟦targets⟧`;
- `p` is a condensed path (§4.5) from a root state of `s` to a state `(·, t)`.

Targets are walk nodes; package targets go through `deps(x)` (§5). `cross` names the entry rule; without it, nothing is crossed.

Root states of a source `s` of kind `from` are `(s, r)` for `r ∈ roots(s)`. A source `c` of kind `into` stands for every source in `enter(c)`. A path may pass through other targets.

`all` writes its paths as places, and `shortest` and `why` write theirs as chains (§6).

The **graph** of `s` is the states and edges on some walk from a root state of `s` to a target. Its states fall into **reads**, the sources of kind `from` they belong to. The **block** of a read `r` is the states of `r` reached from its root states that reach a target, both over the crossed graph, with the edges between them. A block depends only on its read, so sources that share a read share its block.

**Selectors**, per partition:

| Selector | Partition | Answer per partition | Cost |
|---|---|---|---|
| `count` | `(s, t)` | the number of paths, exact | linear in the graph once, then in each source's graph or in the states with a path to each target, for whichever of the sources and targets with a path are fewer |
| `shortest k` | `(s, t)` | the first `k` paths in path order | bounded before listing (§6) |
| `all` | `(s, t)` | every path, as places, and their exact count (§6) | as `count`, then linear in its canonical routes (§4.5) and places |
| `reaches` | `s` | whether any path exists, and the caveat from `s` (§7) | linear |
| `graph` | `s` | the graph of `s`, as the blocks of its reads (§6) | linear |
| `sources` | — | the sources with a path, as nodes | linear |

**Path order:** fewer states first, then the lexicographically lesser sequence of `(source, node)` positions.

### 4.5 Condensed paths

A path is **condensed** when, in each strongly connected component of the graph it lies in, the states it visits form that component's canonical route between its first and last state there. The canonical route is the shortest, and the lexicographically least among the shortest. Among parallel edges, a canonical route takes the earliest list entry.

- Condensed paths are simple, since a simple path visits each component in one run.
- The first simple path in path order is condensed: swapping in a component's canonical route never makes a path later. So `shortest 1` is GQL's `ANY SHORTEST`, made deterministic.
- The count from a component depends only on that component, and so does the count into it from a source's root states. Counts are a sum over the acyclic condensation, forward from a source to every target at once or backward from a target to every source at once, and exact at any size.
- Two paths differ when their edges differ (§1).

## 5. MicroSBOM

In MicroSBOM:

- **Walks:** `group` runs from `dependencyGroup` through `direct`, steps `dependsOn`, and rewrites through `replacements`. It crosses via a dependency's `subject` into `member`, entering `dependencyGroups` matched by `name`, and has `unresolved` and `incomplete` flags on both. `unreached` runs from `workspace` through `unreached`, with the same flags on `dependency`.
- **Lifts:**
  - end: `use`→`group`→`member`→`workspace`→`producer`, `memberDependency`→`member` and `producerPackage`→`producer`;
  - level: `use`→`memberDependency`;
  - reach: `use`→`producerPackage`;
  - name: `use`, `memberDependency` and `member` → `package`.
- **Domain:** walk `group`, package kind `package`, dependencies `{dependency, subject}`, uses `use`, unreached `unreached`, workspace `workspace` and reads `memberDependency`, so `deps(x)` = `listers(x, "dependency", "subject")`.

**Direct operators.** These are not compositions of the core: each defines its answer, cost and budget behaviour, and its definition is the test oracle.

- **`why(packages, k, sources, cross, total, bySource)`:** why each package is present.
  - Per package `x` and source `s`, it gives the first `k` paths, in path order, of `⋃ₜ P(s, t)` for `t ∈ deps(x)`, and with `total`, their exact count.
  - `sources` are members or groups; the default is every member.
  - Without `bySource`, one partition per `x`.
  - Ordered by `x`, then `s`. Partitions with no path are left out.
  - Cost: as `count` and `shortest k`.
- **`introducedBy(packages, cross)`:** the direct dependencies that bring a package in.
  - It gives the `use` subjects `(…, g, r)` with `r ∈ direct(g)` such that some path of `P(g, ·, ⋃ deps(x))` starts at `r`. The case `r ∈ deps(x)` counts.
  - Composing it from `all` would count and place every path. It is answered by one backward reachability per reading graph, at linear cost.
- **`dependents(packages, depth, cross)`:** packages that bring a package in.
  - It gives the packages named by a node `a` in some source's reading, or in a workspace's `unreached` walk, with a path of 1 to `depth` edges (∞ without `depth`) from `a` to `deps(x)` in that reading, crossed under `cross` (§1) where its walk crosses, a crossing being one edge.
  - Reachability is per reading, because two dependencies of one package differ below (RS §5). So it is not `reverseSteps` lifted to packages.
  - Cost: linear in the reading graphs.
- **`dependencies(packages, depth, cross)`:** packages a package brings in.
  - It gives the packages named by a node `b` with a path of 1 to `depth` edges (∞ without `depth`) from a node of `deps(x)` to `b` in some source's reading, or in a workspace's `unreached` walk, crossed under `cross` (§1) where its walk crosses, a crossing being one edge.
  - The mirror of `dependents`. Reachability is per reading, so each source's replacements apply: it is not `steps` lifted to packages, whose steps are not rewritten and need lie in no reading.
  - Cost: linear in the reading graphs.
- **`dropped(packages, sources, cross, bySource)`:** what taking packages out would take with them.
  - Per source `s`: `R` is the states of its graph (§1, crossed under `cross`) reached from its root states, `D` those of `R` whose node is in `deps(x)` for an `x` in `packages`, and `K` those reached from root states outside `D` along edges between states outside `D`. The states of `R − D − K` are those `D` dominates (§0).
  - It gives the nodes in no `deps(x)` with a state in `R` and none in `K`, and the packages, not in `packages`, named by a node with a state in `R` and by none with a state in `K`, each with `s`'s caveat (§7).
  - With `bySource`, one item per source, ordered by source; without, one item for all sources, read as one source whose root states are theirs. Items with no node are left out.
  - `sources` are as in `why`. A crossing node is never in `D`, but it can be dominated, and what it enters with it. Nothing is resolved again: removal is from the micrograph as stated.
  - Composing it would need a path that avoids nodes, which `paths` has not.
  - Cost: linear in the graph once, then per item in the states of `R` with a path to a state of `D`, or to a node below `D` or one naming a package such a node names.
- **`variants(workspaces)`:** packages that one workspace reads in several ways.
  - Per workspace subject (default: all), it lists each package named by two or more distinct dependencies that the workspace's `reads` subjects end in, with those dependencies.
  - These are the packages the workspace reads in two ways (RS §5, "twice"). Package ids are opaque (RS §3), so versions of one name are not compared.
  - Cost: linear in the lists and walks the `reads` subjects read.
- **`explain(packages, overlays, sources, cross)`:** why each package is present, as one graph with what overlays say of it.
  - Per package `x`, the graphs (§4.4) of `paths(W, cross, sources, deps(x))`, united over sources. Packages with no path are left out. `sources` are as in `why`.
  - A state `(g, n)` carries the values of each overlay on its subjects of the overlay's kind `K`: those ending in `n` when `K` ends in `N`, and at a root state (`n ∈ roots(g)`) those ending in `g` or in a member entering `g`.
  - A subject is the state's when each of its levels of kind `from` holds `g` and each of kind `into` holds a member entering `g`.
  - Members enter `g` by the routes that reach it on a path: a member source entering `g`, the member a crossing into `g` names, and, for `g` as a source, every member whose `enter` lists `g`. Attributions belong to a state, not to a route.
  - Cost: linear in the reading graphs per package, plus per state, edge, subject and value.

**Compositions.** These need no direct operator:

- Members affected by `x`: `at(subjects("member"), sources(paths("group", e, nodes("member"), deps(x))))`.
- Packages `U` uses only through `S` (dev or test only, `S` from a host overlay): `ends(up(U ∩ S, "package")) − ends(up(U − S, "package"))`.
- Uses reaching `D` through crossings: `at(subjects("use"), D ∪ listers(sources(paths("group", "all", nodes("member"), D)), "dependency", "subject"))`.
- Direct dependents: `dependents(…, depth: 1)`; direct dependencies as read: `dependencies(…, depth: 1)`.

## 6. Answers

A run returns its value or a failure, never both, with its caveat and stats. A stream yields the value's items in chunks, then an `end` with the rest:

```ebnf
Result  ::= { ok: true, value: Value, problems: [Problem*], stats: Stats }
          | { ok: false, error: Error, problems: [Problem*], stats: Stats }
Chunk   ::= { chunk: "items", value: Value }                -- a run of the value's items
          | { chunk: "end", status: "ok", problems: [Problem*], stats: Stats }
          | { chunk: "end", status: "error", error: Error, problems: [Problem*], stats: Stats }
Error   ::= { kind: Failure, rule?: Rule, message: String } -- rule on query only
Problem ::= { kind: "unresolved" | "incomplete",
              nodes: [Nat+] }                               -- §7, ascending
Stats   ::= { ms: Number, steps: Nat, held: Nat, built: Nat } -- held, built in bytes
Failure ::= "steps" | "time" | "memory" | "query"
Rule    ::= "param" | "limit"                              -- §9
```

| Sort | Value | Order |
|---|---|---|
| nodes | positions | ascending |
| subjects | subject paths | RS §8 order of the kind |
| `count` | `{source, target, count}`, count exact | source, then target |
| `shortest` | `{source, target, chains: [Chain*], paths: [Nat+]}` | source, target; paths in path order |
| `all` | `{source, target, count, places: [Place*], starts: [Nat+]}` | source, target; places as numbered; starts ascending |
| `reaches` | `{source, reaches, unresolved: [Nat*], incomplete: [Nat*]}`, every source | source |
| `graph` | `{read, nodes: [Nat+], edges: [[Nat, Nat]*], crossings: [[Nat, Nat, Nat]*]}` or `{source, reads: [Nat+]}` | by source: the blocks of its reads not listed before, by read, then the source; nodes ascending; edges and crossings ascending |
| `why` | `{package, source?, chains: [Chain*], paths: [Nat+], total?}` | package, then source; paths in path order |
| `dropped` | `{source?, nodes: [Nat+], packages: [Nat*], unresolved: [Nat*], incomplete: [Nat*]}` | source; nodes, packages and caveat ascending |
| `variants` | `{workspace: path, package, dependencies: [Nat+]}` | workspace in RS §8 order, then package |
| `explain` | `{package, states: [[source, node]+], edges: [[Nat, Nat]*], attributions: [{state: Nat, overlay, subject: path, value}*]}` | package; states in position order; edges as indices into `states`, one per list entry, ascending; attributions by state, then overlay as given, then subject in RS §8 order |

- A value's items are its list entries, but a `subjects` or `occurrences` value, and a `nodes` value given as every node of a kind but some, is one item. A stream's `items` chunks hold them in order; joined, they are the value. Each holds at least one item, but an empty value is one chunk. A stream option bounds the bytes of a chunk's items in the engine's encoding, which one item may exceed; where chunks break is the engine's, only their join is specified.
- A `graph` block of read `r` lists its states `(r, n)` as `nodes`, by `n`. `edges` are `[i, j]` per edge between them, as indices into `nodes`; a crossing from `r` into `r` is one of them. `crossings` are `[i, r′, j]` per edge into another read `r′`, `j` indexing `r′`'s `nodes`. Both are one per edge of the crossed graph (§1).
- A source's `reads` are its graph's reads, ascending; every `r′` their blocks' crossings name is among them. Its graph is rebuilt from their blocks:
  - states: `(r, n)` for each `r` in `reads` in order, then each `n` in `r`'s `nodes`;
  - edges, ascending: `[o(r) + i, o(r) + j]` per `[i, j]` in `r`'s `edges`, and `[o(r) + i, o(r′) + j]` per `[i, r′, j]` in its `crossings`, where `o(r)` counts the states before `r`'s.
- `shortest` and `why` write paths as **chains**, one per distinct suffix of a listed path by its states: `[r, n]` for a last state `(r, n)`, and `[r, n, c]` for a state `(r, n)` followed by chain `c`'s states.
  - Chains are numbered from 0 across the value's items in order: chain `i` is entry `i` of the items' `chains` joined, so an item may name an earlier item's chains.
  - An item's `chains` are the suffixes of its paths no earlier item lists: per path in order, from its last state back to its first, each suffix not yet listed takes the next number. So `c` precedes its chain.
  - A path is the number of its first state's chain. Its states are that chain's state, then those of its `c`, until a chain without one.
  - Paths whose states are equal but whose parallel edges differ (§1) are **copies**: each counts toward `k` and is written as the same number.
- `all` writes paths as **places** `[r, n, c*]`: a state `(r, n)` and the places a path may take after it.
  - The place of a prefix `q` of a path of the value is its last state and, ascending by `y`, the place of `q` extended by each state `y` a path of the value takes after `q`, once per edge to `y` such a path takes there. Places with the same state and the same `c` are one.
  - `starts` are the places of `s`'s root states that begin a path of the value from `s` to any target, ascending by state. A path of `(s, t)` is a start, then one entry of each place's `c` in turn, ending at a place of a state `(·, t)`. Equal entries are separate, so copies are separate paths; `count` counts them.
  - Places are numbered from 0 across the value's items in order: place `i` is entry `i` of the items' `places` joined. An item's `places` are those reached from its `starts` that no earlier item lists: depth first from each start in order, along `c` in order, each place takes the next number after its `c`. So `c` precedes its place.
- Walk answers are keyed by node, not subject: a reading depends only on its source node (RS §5). `at(subjects(K), …)` maps nodes to subjects.
- Counts are natural numbers of any size.
- `count`, `shortest` and `all` leave out pairs with no path; only `reaches` lists every source.

## 7. Unresolved nodes and the caveat

- **Host marks.** A host names overlays whose subjects it could not resolve. A mark is the node's, whatever walk reads it: a node of `N` is marked when such a subject ends in it, or when the `via` slot of a walk over its kind names a node one ends in.
  - Every name must be in the host's registry; a misspelt name is refused when the engine is built (`overlay`).
- **What a node hides.** An unresolved node of `N` may have steps beyond those it lists, and an unresolved source roots beyond those it lists. An incomplete one has them. An answer is exact for the micrograph as stated, and the caveat lists every unresolved node that could change it.
- **Caveat.** An operator adds each unresolved node whose list it reads, through a walk or a slot: a source's roots or a node's steps. Reading a walk from a source reads its roots, whether or not it lists any, and the steps of each node it reaches, through crossings when it crosses.
  - A walk read from an `into` source reads from each source it stands for, and a crossing reads from the source it enters. `introducedBy` reads from every source, and `dependencies` from every source of both its walks.
  - `follow` and `steps` read the slot of each node they step from; `listers` reads it on every node of its kind.
  - `subjects` reads, below each path through the levels above a level: a walk level, alone or in a union, from each source it names, a slot level the slot of the node the path ends in, and a reach level each list its reach reads from the node the path ends in. `direct` reads the roots of its input's sources.
  - `under` reads as `subjects` does, below the paths in `⟦input⟧` or lifting into it when its lift starts with an end lift, and below every path otherwise.
  - `subjects` with `field` and `where` with `via` (§11) read what their rewrites read.
  - An operator that asks what reaches a node adds what may hide a way to it: `reverseSteps` every unresolved node of `N`, and `dependents` every unresolved node and source of its walks.
  - `reaches` also gives each source's own caveat, and `dropped` each item's.
  - Hidden steps cut both ways in `dropped`: one from a state of `K` may keep a node it lists, and one below `D` may reach a node it leaves out.
- **Problems.** The run's caveat is its `problems`, kept on failure too: `incomplete` the nodes whose record carries a flag some walk declares as `incomplete`, of which more exist, and `unresolved` the rest, of which more may exist. Each is left out when empty. `reaches` splits each source's caveat the same way.

## 8. Budgets

- **B1 Steps bound all work.** Every unit of work is charged:
  - a node, edge, state or subject visited or written;
  - a row and a bitset word in a set operation;
  - a place or chain built, and a path listed as a chain;
  - an answer item written, and each node, state, edge, place, `c` entry, start, chain and attribution in it;
  - a machine word of a count added.

  Every loop proportional to subjects, writing answers and expanding sets included, is charged per subject it touches. An engine's work in a run is at most a constant times its steps.
- **B2 Past the step budget,** the run fails `steps`. Work is charged before it is done, and a charge the budget left cannot pay fails unspent, so `steps` never passes the budget.
- **B3 Listings check first.** `shortest k` and `why` bound their listing's steps before listing and fail if the budget left cannot pay.
- **B4 Time limit:** wall-clock milliseconds from the run's start, checked at least once per fixed amount of work in every phase, writing included. Past it, the run fails `time` within that amount of work or the rest of one charge in progress, such as a sort, plus one copy or release of memory the run holds. A stream's clock stops in the pauses between its chunks.
- **B5 Memory limit:** the bytes the run holds at once of everything that grows with its input or answer: subject sets, relations, graphs, listings, scratch, the answer, the cache entries it uses (B6), and the chunk or listing being written; `held` is the most. Bytes are counted before they are allocated, as an upper bound when their number is not yet known, and a run fails `memory` instead of taking them past its limit, so `held` never passes it; a listing fails as it is written, not after. `built` is the bytes of the cache entries the run keeps for later runs. Each engine counts its own bytes, so engines need not agree on `held` or `built`. A stream holds its answer, or what it needs to write the rest of it, until it is closed or fails, which releases it. An item, listing or `end` beyond the host's largest string fails `memory`, the `end` then without its problems; a failed listing or `end` still beyond it is thrown. The check counts a listing's or `end`'s stats at their longest in the engine's encoding, so no stat decides it. A run or listing whose host sets no limit gets the engine's default: 8 bytes per byte the engine holds for its document's records, overlays aside, at least 64 MB and at most 500 MB.
- **B6 Cache.** An entry is built when a run first needs it and kept for later runs, failed ones' too. The first time a run uses an entry, building it or finding it kept, it is charged the steps the build charged and holds the entry's bytes until it ends; finding it also raises `held` to the most the build held. A run that cannot pay for a kept entry builds it again, and fails as that build does. So a run's value, steps, `held` and the limit it fails do not depend on the cache; its time and `built` do. The engine keeps its entries' bytes within its cache limit, which the host may set; by default it is the bytes the engine holds for its document's records (B5), at least 64 MB and at most the default memory limit. Past it, when a run starts or ends, the entries that no unended run uses and no value still holds go, those larger than the limit first, then the least recently used; an entry larger than the limit lasts only while a run or value holds it.
- **B7 Fails whole.** A failed run returns no part of an answer. A stream ends with exactly one `end`, its last chunk, unless it is thrown (B5); items it yields before an error `end` or a throw are partial.

## 9. Failures

| Where | Kind | Rule | Cause |
|---|---|---|---|
| compile | — (thrown) | `spec`, `sort`, `overlay`, `value`, `ref`, `limit` | C1–C6 |
| engine build | — (thrown) | `overlay` | §7 host marks |
| engine build | — (thrown) | — | more than 2<sup>32</sup> − 2 distinct nonempty values of the string fields its kinds declare, or more than 2<sup>32</sup> − 1 bytes of their UTF-8 in all |
| run | `query` | `param` | a missing param |
| run | `query` | `limit` | too many param values; a budget, time or memory limit that is no number |
| run | `steps`, `time`, `memory` | — | B2, B4, B5 |
| run | — (thrown) | — | a failed listing or `end` beyond the host's largest string (B5) |

No well-sorted query is refused for its shape. An engine that cannot answer a shape efficiently answers it at the cost of listing, within budget.

## 10. Example

RS §10's micrograph.

- `at(subjects("use"), nodes("dependencyGroup", "name", "test"))` is `[[19,18,15,14,6], [19,18,15,14,5]]`: `a`'s `test` group reads guava, then failureaccess 1.0.2.
- `why(named("package", "id", "pkg:maven/com.google.guava/failureaccess@1.0.2?type=jar"), k: 3, cross: "all", total: true, bySource: true)` gives:

  ```json
  [{"package":1,"source":15,"chains":[[12,5],[12,6,0],[14,5],[14,6,2]],"paths":[1,3],"total":2},
   {"package":1,"source":16,"chains":[[13,8,1],[13,8,3]],"paths":[4,5],"total":2}]
  ```

  - `a` reads 1.0.2 through guava (6) in `main` (12) and `test` (14). `b` reaches it only by crossing from its dependency on `a` (8) into both, so its paths continue `a`'s chains 1 and 3. Its own reading rewrites jimfs's guava (6) to 10, which brings in 1.0.1.
  - With `cross: "matching"`, `b`'s `main` enters only `a`'s `main` (12), and `b`'s total is 1.
- `introducedBy` of the same package with `cross: "all"` is `[[19,18,15,12,6], [19,18,15,14,6], [19,18,16,13,8]]`.
- `dependents` of failureaccess 1.0.1 is `[2, 3]`: in `b`'s reading, jimfs steps to the replacing guava (10), which brings in 1.0.1. With `depth: 1` it is `[2]`.
- `dependencies` of jimfs is `[0, 2]`, by the same reading. With `depth: 1` it is `[2]`. `follow(steps("group", deps(jimfs)), "subject")`, unrewritten, is `[1, 2]`.
- `dropped` of guava with `cross: "all"` and `bySource` gives `a` (15) nodes `[5]` and packages `[1]`, and `b` (16) nodes `[5, 9]` and packages `[0, 1]`: under its replacing guava `b` loses 1.0.1, and beyond its crossing `a`'s 1.0.2.
  - Of jimfs, only `b`, with nodes `[9, 10]` and packages `[0]`: guava 10 goes, but guava stays, since `b` still reads `a`'s guava (6) through the crossing. Without `cross`, the packages are `[0, 2]`.
- `variants()` is `[{"workspace":[19,18],"package":2,"dependencies":[6,10]}]`: guava is read with failureaccess 1.0.2 and with 1.0.1.
- `explain` of failureaccess 1.0.2 with overlays `declarations` and `definedAt` and `cross: "all"` gives states `[[12,5],[12,6],[13,8],[14,5],[14,6]]` and edges `[[1,0],[2,1],[2,4],[4,3]]`.
  - `a`'s declaration of guava, `[19,18,15,6]`, is on states 1 and 4, its reads of guava in `main` and `test`.
  - `definedAt` of `a` is on the root states 1 and 4, and of `b` on state 2.
  - With `cross: "matching"`, the edge `[2,4]` goes. State 4 keeps `a`'s values, since `a` is a source itself.

## 11. Earlier operators

| Earlier | Here | Why |
|---|---|---|
| `nodes`, `named` | kept | |
| `follow(slot, kind)` | `follow(slot)` | the slot fixes the target kind |
| `listers(slot, kind)` | kept | |
| set operations, `let`, `ref`, params | kept | |
| `subjects(kind)` | kept | |
| `subjects(kind, field, glob)` | `at(subjects(kind), nodes(anchor, field, glob))` | selection on any level; defined on paths; `anchor` is the kind of the last level, or of the one before it when the last is a walk, union or reach |
| `up`, `under` | kept; `under` is any lift's preimage | relational image and semi-join |
| `where` | kept | |
| `where(test.on(via))` | `∩ under(where(subjects(via), test), kind)`; `∖` with `negate` | redundant |
| `ends` | kept | |
| `occurrences(kind, D)` | `at(subjects(kind), D)` | a semi-join on the last level |
| `.direct()` | `direct` | |
| `.reaching()` | composition (§5) | |
| `steps`, `reverseSteps` | kept | seeds reached from seeds included; `depth` checked |
| `rewrites` | `listers(D, "replacement", "from")` | redundant |
| `subgraph` | `paths` | a path relation with selectors |
| `count` | `count` | per `(source, target)`, through other targets |
| `shortest` | `shortest 1` | path order |
| `paths(limit)` | `shortest k` | deterministic order |
| `allPaths` | `all` | as places |
| `into` | `reaches` over `paths` with `cross` | |
| `chains` | `why`, or `shortest k` over `paths` with `cross` | packages as targets via `deps` |
| `GraphAttribution`, `identityCounts` | removed | |
| — | `graph`, `sources`, `introducedBy`, `dependents`, `dependencies`, `dropped`, `variants`, `explain` | §4.4, §5 |
