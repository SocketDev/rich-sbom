# AGENTS.md

- Public repository
  - Everything here is public, git history included: code, comments,
    tests, fixtures, docs, commit messages and PR text.
  - Never add customer names or data, scan or org identifiers, internal
    hostnames, URLs or links, names of internal services, repositories,
    tasks or endpoints, internal metrics or measurements, incident details,
    or credentials.
  - Never add host-specific product logic or descriptions of how a host
    stores or serves data. The format, its algorithms and generic overlays
    belong here. Overlays several hosts exchange may live in a module of
    their own, apart from the format's own overlays; anything only one
    host needs stays in that host.
  - Test data is synthetic.
  - Fix a slip by rewriting the commit that introduced it before it is
    pushed. Once pushed, tell the maintainers instead of committing a
    removal.

- Code style
  - Prohibit implicit `any`, type casts, and
    `@ts-expect-error`/`@ts-ignore`/`@ts-nocheck`, including tests;
    declare types instead.
  - No inline dynamic imports.
  - Never create barrel-only `index.ts` files; add one `exports` subpath
    per module in `package.json`.
  - Each module lives in the `src/` folder of its area; `src/` holds
    library code only.
  - ES modules with `.js` import suffixes, but `.ts` in files Node runs
    by type stripping and the modules they import; modules import
    nothing from a host.
  - Zero comments by default; any comment is a terse non-obvious why,
    never restated code or PR/commit context.

- Format
  - `docs/micro-sbom.md` is the spec. A change to the format changes the
    spec in the same commit.
  - Model from the spec; never widen a type, fall back to a default or
    drop structure to make something fit.

- Testing
  - Tests of `src/<area>` are `test/<area>/*.test.ts`; test helpers
    live in `test/helpers`. Examples and scripts keep their
    `*.test.ts` beside them.
  - `pnpm run typecheck` and `pnpm test` pass before every commit.

- Git
  - Commits are signed.
  - Commit subjects ≤50 chars; bodies wrap at 72 columns; describe the
    effect, not jargon.
  - NEVER add Claude co-authorship or Claude signatures to commits.
  - Do NOT include "Generated with Claude Code" or similar AI attribution
    in commit messages.
  - Commit messages should be written as if by a human developer,
    focusing on the what and why of changes.
  - Commit messages, PR text and docs: fewest words that explain the
    change; no filler, hedging, metaphor or narrative. A commit body is
    a few short lines or none; a README bullet is one line.
  - Changes reach `main` through pull requests.
