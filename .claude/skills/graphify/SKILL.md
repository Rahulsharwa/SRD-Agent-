---
name: graphify
description: Query or refresh this repo's local Graphify code graph (callers/callees, call chains, god-nodes, import cycles, "how does X connect to Y"). Use whenever asked about code structure, dependencies, blast radius of a change, or to refresh the graph after edits. Local and code-only — no network calls, no API keys, no semantic/LLM extraction.
---

# Graphify — local, code-only dependency graph

This project uses **Graphify** (`graphifyy` on PyPI, upstream
`Graphify-Labs/graphify`) purely as a local, offline code graph. It was
installed in an isolated user-local environment with `pipx install
graphifyy` (binary: `graphify`, not on any project dependency list).

Pilot scope — deliberately narrow:
- **Local only.** No hosted Graphify MCP, no Graphify Cloud account, no API
  credentials for any LLM backend.
- **Code-only.** Every index/refresh run sets `GRAPHIFY_BACKEND=none` and
  passes `--code-only`, so Graphify does AST/code extraction only — it never
  calls an LLM for semantic extraction or community naming, and never phones
  out. Docs/papers/images in the repo are skipped, not summarized.
- **Manual refresh only.** No git hooks, no file watcher, no CI step. Run
  the refresh command yourself after changes you care about.
- **Output stays local and untracked.** Everything lives under
  `graphify-out/` at the repo root, which is in `.gitignore` — never commit
  it, and don't rely on it being present (it's gitignored precisely because
  it's a disposable, rebuildable cache of the current source tree).

Do **not** run `graphify claude install`, `graphify hook install`, or any
other `graphify <platform> install` / `hook install` subcommand in this
repo — those write a PreToolUse hook and/or auto-edit CLAUDE.md, which is
the automation this pilot intentionally skips. This skill is the manually
maintained substitute.

## Refresh the graph (explicit, code-only, no LLM)

Run from the repo root after pulling or making code changes you want
reflected. This is incremental (only re-extracts changed files) and safe to
re-run any time:

```sh
GRAPHIFY_BACKEND=none graphify extract . --code-only
```

Then regenerate `GRAPH_REPORT.md` / `graph.html` from the updated graph,
still with no LLM (`--no-label` keeps the placeholder "Community N" names
instead of asking an LLM to name clusters):

```sh
GRAPHIFY_BACKEND=none graphify cluster-only . --no-label
```

If a refactor *deleted* a lot of code and the rebuild looks smaller than
expected, force a full rescan instead of the incremental one:

```sh
GRAPHIFY_BACKEND=none graphify extract . --code-only --force
```

This writes/updates, all under `graphify-out/` (gitignored):
- `graph.json` — the graph itself (nodes, edges, communities)
- `GRAPH_REPORT.md` — human-readable summary (counts, community hubs)
- `graph.html` — interactive viewer
- `.graphify_analysis.json`, `.graphify_root`, `manifest.json`, `cache/` —
  Graphify's own bookkeeping

### Fresh worktree or clone: build before you query

`graphify-out/` is gitignored, so a new git worktree (including the ones
Orca creates per task) or a fresh clone has **no graph at all**. Before
relying on any graphify answer there, check and build:

```sh
test -f graphify-out/graph.json || GRAPHIFY_BACKEND=none graphify extract . --code-only
```

A graph copied or left over from another checkout describes *that*
checkout's code, not this one — never point `--graph` at another worktree's
`graphify-out/`. If `graphify` itself is missing (`command -v graphify`),
say so and fall back to `rg`; don't install it from inside an agent run.

## What the graph does not cover

Graphify's answers are only as complete as its scan. In this repo it
deliberately or necessarily leaves out:

- **SQL.** Graphify has no SQL extractor, so `db/schema.sql`, `db/seed.sql`,
  `db/migrations/*.sql` and `docs/prisma-history/**/*.sql` are not in the
  graph. Table/column/foreign-key relationships are invisible to it — read
  `db/schema.sql` and the Drizzle schema files (`src/**/schema.ts`, which
  *are* indexed) directly for anything about the database.
- **Any directory named `build`, `dist` or `target`.** Graphify always
  skips these names as build output, with no override. That drops the real
  Next.js route `src/app/outreach/campaigns/[id]/build/` (`page.tsx`,
  `loading.tsx`) from the graph. Don't name new source directories `build`,
  `dist` or `target`, and use `rg` for anything under that route.
- **Docs, images and other non-code files** (code-only mode, by design).
- **Call sites the AST pass can't resolve** — e.g. calls made through a
  closure passed to a helper (see the `claimBatch` example below). An empty
  or short `callers` list is not proof of no callers.

Rule of thumb: use the graph to *find* candidates fast, then confirm
anything a change depends on (callers, importers, blast radius) with `rg`
before editing.

## Query the graph

All of these read `graphify-out/graph.json` and default to it via `--graph`
if you ever need to point elsewhere; no flags are needed in this repo.

```sh
# Natural-language question, BFS over the graph
graphify query "How does Lead Discovery campaign execution work?"

# Plain-language explanation of one node and its neighbors
graphify explain "ExecutionPanel"

# Shortest path between two nodes (follows any edge type, not just calls)
graphify path ExecutionPanel claimBatch

# Cheap, exact lookups (no traversal/LLM, just reads graph.json)
graphify def claimBatch
graphify callers claimBatch
graphify callees claimBatch
graphify chain advanceFixture claimBatch
graphify importers src/lib/discovery/execution/monitor.ts   # unique basename only — see quirk below
graphify tests claimBatch
graphify outline src/lib/discovery/execution/monitor.ts

# Architecture-level views
graphify god-nodes --top 15
graphify cycles
```

Every command above was run against this repo's real graph and produced
the output described — see "Verified examples" below for what each one
actually returned.

`query`, `path` and `explain` exit `0` with an answer, `3` when a name is
ambiguous (candidates are listed — e.g. `graphify explain request` lists
10 same-named `request` functions across the repo), and `4` when nothing
matches (verified: a nonexistent symbol name exits `4` on both `explain`
and `path`). That 0/3/4 contract is specific to `query`/`path`/`explain`
— don't assume it for `def`/`callers`/`callees`/`chain`/`tests`/`outline`;
`def` just lists every match and exits `0` even when ambiguous, while
`callers` does treat ambiguity as exit `3` (verified for both `callers`
and `explain`).

**Known quirk — `outline`, `importers` and `chain` match by basename, not
path.** This repo has four files named `worker.ts`
(`src/lib/crm/worker.ts`, `src/lib/discovery/execution/worker.ts`,
`src/lib/grid/worker.ts`, `src/lib/outreach/emailit/worker.ts`) and many
same-named `route.ts`/`page.tsx`/`schema.ts`/`types.ts` files. Given a full
path to one of them, these commands do not disambiguate by directory and do
not error:
- `graphify outline src/lib/discovery/execution/worker.ts` silently returns
  `src/lib/crm/worker.ts`'s symbols instead.
- `graphify importers src/lib/discovery/execution/worker.ts` returns the
  **union of importers of all four `worker.ts` files** — 15 files, of which
  only 4 actually import the discovery worker (`monitor.ts`, `scheduled.ts`,
  `src/app/api/lead-discovery/campaigns/[id]/execution/route.ts`,
  `scripts/e2e/discovery-execution.ts`). The other 11 import the grid, CRM
  or emailit workers (e.g. `src/instrumentation.ts`,
  `src/app/api/outreach/tick/route.ts`).

So for any blast-radius / "who depends on this file" question: use
`outline`/`importers` only on a file whose basename is unique in the repo
(check with `git ls-files | grep '/<basename>$'`), and for a non-unique
basename treat the graph's answer as a superset and confirm each hit with
`rg` against the real import specifier (e.g.
`rg -n "execution/worker['\"]|from ['\"]\./worker['\"]" src scripts` and
check the importing file's directory). `def` does take a symbol name
correctly (it lists every match with its path). `chain`
only follows `calls` edges, not `imports`/`contains`, so a real dependency
that `path` finds in 4 hops (see below) can still come back "no call path"
from `chain` for the same two names — that's expected, not a bug; use
`path` for any relationship and `chain` only when you want an actual call
site.

## Verified examples

- `graphify query "How does Lead Discovery campaign execution work?"`
  traced into the real execution code: `src/lib/discovery/execution/
  types.ts`, `src/app/api/lead-discovery/campaigns/[id]/execution/
  route.ts`, `src/lib/discovery/schema.ts` (`discoveryCampaigns`,
  `discoveryConfigVersions`).
- `graphify explain "ExecutionPanel"` returned the real node
  (`src/components/discovery/ExecutionPanel.tsx:14`) with its 6 real
  edges (imported by the campaign detail page, calls `label()`/`amount()`,
  contains `request()`).
- `graphify path ExecutionPanel claimBatch` returned a real 4-hop path:
  `ExecutionPanel() <--contains-- ExecutionPanel.tsx --imports_from-->
  monitor.ts --imports_from--> execution/worker.ts --contains-->
  claimBatch()`.
- `graphify def claimBatch` → `src/lib/discovery/execution/worker.ts:44`.
- `graphify callers claimBatch` → one real call site (`worker.ts:198`,
  inside `advanceFixture()`), plus an honest `rg` cross-check noting 4
  more call sites in `scripts/e2e/discovery-execution.ts` that the AST
  pass didn't turn into graph edges (they're wrapped in a closure passed
  to a helper) — labelled `graph-miss` rather than silently omitted.
- `graphify callees claimBatch` → its real internal calls
  (`currentOrganizationId()`, `lockedExecution()`, `advanceRun()`,
  `reserveIdentity()`, `releaseIdentity()`, `checkpoint()`, …).
- `graphify chain advanceFixture claimBatch` → the real one-hop call site:
  `worker.ts:198  advanceFixture() -> claimBatch()`.
- `graphify importers src/lib/discovery/execution/worker.ts` → **wrong as
  given**: 15 files, but that is the union across all four `worker.ts`
  files; only 4 really import the discovery worker (see the quirk above).
  Re-checked against the source on 2026-12-06.
- `graphify tests claimBatch` → `no tests found exercising claimBatch()`
  (accurate: it's exercised by the `scripts/e2e/discovery-execution.ts`
  fixture harness, not a `*.test.ts` file, so this is the correct answer,
  not a broken command).
- `graphify outline src/lib/discovery/execution/monitor.ts` → that file's
  real symbols with line numbers.
- `graphify god-nodes --top 15` → real hubs topped by `inOrg()` (825
  edges), `cn()` (463), `withOrgContext()` (386) — consistent with the
  multi-tenancy convention in this repo's CLAUDE.md that every scoped
  query goes through `inOrg`/`withOrgContext`.
- `graphify cycles` → 15 real import cycles, e.g. `src/lib/crm/
  conversations.ts <-> src/lib/crm/outreachHistory.ts`.

## Confirmed exclusions (checked against the live graph, not just config)

Read directly out of `graphify-out/graph.json`'s 13,884 nodes — zero hits
for: any `node_modules/` path, any `.env*` path, any `.next*` build-output
path, and the `graphify-out/` directory itself (no self-indexing). The 46
nodes whose path contains "credential" are all legitimate application
source (`src/lib/platform/credentials.ts`,
`src/lib/integrations/credential-crypto.ts`, etc.) — no `*credentials*.json`,
`service-account*.json`, `.env*`, `.key`/`.pem`/`.p12`/`.dump` file ever
appears as a node. This matches `.gitignore` (which Graphify respects by
default) plus Graphify's own secrets heuristic, which separately flagged
and skipped `create-service-account.jpg` during extraction as
"potentially sensitive".
