# Corpus

Language-neutral cases, read by the TypeScript and Rust tests alike.

## Layout

- `format/spec.jsonl`: one case per line: `name`, `base` (a spec file from the repository's root), `edits` applied in turn (`path` and `value`, or `path` and `delete`; a member set anew goes last, and a final `-` appends to a list), and `expected`: `{compiled}`, the spec as `NativeSpec.compiled` describes it (path tries flat, in preorder, each step with its `depth`), a snapshot of the engine's output, or `{refused}`, the error's message, as `test/helpers/test-spec-corpus.ts` states it. Read by `test/graph/graph-spec-corpus.test.ts` (`--update` rewrites it) and `crates/micrograph/src/spec/tests.rs`.
- `specs/<name>.json`: an authored spec, as `compileGraphSpec` and `Spec::compile` read it.
- `documents/<name>.json`: a well-formed micrograph, one record per line; generated ones are recorded through the lockfile encoder.
- `hosts/<name>.json`: host overlays by name, each its subject kind and `[path, value as JSON text]` pairs.
- `queries/*.jsonl`: one case per line: `spec`, `document`, `host` (`overlays` names a hosts file, `unresolvedOverlays` the names the host cannot resolve), `query` (the plan JSON), optional `params` and `options`, `expected`. Read by `test/query/graph-query-corpus.test.ts` and `crates/micrograph/tests/corpus.rs`.
- `options.maxChunkBytes`: the runners stream the answer in chunks of at most that many bytes of items, then join them.
- `format/core.jsonl`: `spec` (a file in `specs/`), a document, and `expected`, every break of the spec's own rules in the order they are reported: `rule`, `block` and `at` where the break has a place, and `detail`. Read by `test/graph/graph-validate.test.ts` and `crates/micrograph/tests/corpus.rs`.
- `format/validate.jsonl`: a document, optional `options.lockfileForm`, its `expected` rule ids, and optional `problems`: each break's `rule`, `block` and `at`, and its `detail` where given, a snapshot even in a `construction` case. Also read by `crates/micrograph/tests/corpus.rs`.
- `format/overlays.jsonl`: a document's overlays as loaded, the document a micrograph in `format/micrographs/` or a `validate` case's: `{overlays}`, each overlay's `key` as §3a keys it, subject `kind` and `[subject's positions in the document, its values as canonical JSON]` pairs, by key in code-unit order; or `{refused}`, the error's message. `rewritten`, for a `validate` case's document that loads: the micrograph text its loaded overlays write again with its nodes; `rewriteRefused` instead, the E8 refusal, for one holding what the reader does not know. `listed`: the overlays it has records of, read from its declarations and its records' names and declarations alone, as `graphDocumentOverlays` gives them, or `{refused}`. Also read by `crates/micrograph/tests/corpus.rs`.
- `format/text.jsonl`: a document's `text` and what a reader of that text answers, `{refused}` with its message or `{rules}`; `parsed`, where loading the parsed value answers otherwise (`{refused}`, or `{rules: []}` where it loads), or `null` for text that is no JSON. Also read by `test/graph/graph-validate.test.ts` and `crates/micrograph/tests/corpus.rs`.
- `format/write.jsonl`: builder input (nodes, overlay values) and the exact micrograph text.
- `format/store.jsonl`: how stores are made (a document loaded, documents added, builder batches), composed in turn, and the micrograph text they write or the first refusal. Also read by `crates/micrograph/tests/corpus.rs`.
- `format/extension.jsonl`: a document of a later grammar (`docs/micro-sbom.md` §9), the reader's spec MicroSBOM's, and `expected`: `validation` (`problems`, `unknown`, the parts it skipped, and `unchecked`, the workspaces whose W13 it cannot judge), `loaded` as in `overlays.jsonl`, `rewrite` (the micrograph its loaded overlays write again, or `{refused}`), and `dropped`, what adding it with `dropUnknown` drops and the micrograph the store writes, or `{refused}`. `base`, where given, is the document without the later parts; the runners check it gives the same problems, overlays and dropped text. `newer` names the spec in `specs/` the document is well-formed under. Read by `test/format/format-corpus.test.ts` and `crates/micrograph/tests/corpus.rs`.
- `format/roundtrip.jsonl`: names a micrograph in `format/micrographs/` and its macrograph in `format/macrographs/`.
- `format/lockfile.jsonl`: lockfile encoder input, members added in turn (`contents`, `children`, `groups`, optional `declarations` and `asked`), and the encoding `expected`; a content is a label shifted left by `flags` bits, labels ordered as numbers. Read by `test/lockfile/lockfile-corpus.test.ts` and `crates/micrograph/tests/lockfile.rs`.
- `format/lockfile-form.jsonl`: a document, optional `declared` (`name` and `subject` of the overlay `lockfileForm` reads, and its `paths` by node position), and the spec's extensions' `expected` problems. Read by the same runners.
- `format/validate.jsonl`, `overlays.jsonl`, `text.jsonl`, `write.jsonl` and `roundtrip.jsonl` cases name an overlay `registry` and are read by `test/format/format-corpus.test.ts`. `micro-sbom` is `src/overlay/micro-sbom-overlays.json`; each other is that set and `registries/<name>.json`, an overlay set (§8 Registry) written by hand and copied into every corpus the generator writes.

## Expected answers

- `{ok: true, value, problems}`, `{ok: false, error: {kind, rule?}, problems}`, `{refused: rule}` from compiling, `{refusedAtBuild: rule}` from the builder.
- Node sets list every node; subject sets list paths; counts past 2^53 − 1 are `{"$bigint": "<digits>"}`.
- No `problems`: the caveat is not checked.
- No steps, stats, time or memory; a budget case fails however the engine counts.

## `from`

- `docs`: the spec's and README's examples, and their rules applied by hand.
- `reference`: brute-force references in `test/helpers` (`test-query-reference.ts`, `test-subjects-reference.ts`, `test-paths-reference.ts`, `test-walk-reference.ts`, `test-chunks-reference.ts`).
- `construction`: known from how the input is built.
- `snapshot`: the engine's own output, not verified.

## Generating

- `pnpm run corpus` writes every file but `format/spec.jsonl` from `test/helpers/test-corpus-generate.ts`; `pnpm test` checks it reproduces them byte for byte.
- The generator refuses a document or round-trip micrograph that does not validate, and a reference case the brute force cannot answer at the default scale.
- `MICROGRAPH_CORPUS_OUT=<dir> MICROGRAPH_CORPUS_SCALE=<n> MICROGRAPH_CORPUS_SEEDS=<n> pnpm run corpus` writes a larger corpus there, without the cases the brute force cannot answer; `MICROGRAPH_CORPUS=<dir>` runs the runners on it.

## Not covered

- C4, which plan JSON cannot express; the earlier `occurrences` and `rewrites`.
