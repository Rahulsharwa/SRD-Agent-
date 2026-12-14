# Agent instructions

## UI implementation and verification

- For UI change requests, implement the requested change first and hand off concise manual verification guidance.
- Do not run Playwright, browser automation, screenshots, or lengthy interactive verification unless the user explicitly requests it.
- Prefer lightweight static checks only when they are necessary for the change.
- If browser verification would materially reduce uncertainty, ask the user to verify the behavior or request permission before running it.

## Code graph (Graphify)

This repo has a local, code-only dependency graph built with Graphify
(`graphify` CLI, installed user-locally via `pipx install graphifyy`). Use it
for callers/callees, importers, call chains and "how does X connect to Y"
questions. The full command reference, verified examples and known quirks
are in `.claude/skills/graphify/SKILL.md` — read it before relying on a
graph answer. The essentials:

- **Build first in a fresh worktree or clone.** `graphify-out/` is
  gitignored, so it won't exist there:
  `test -f graphify-out/graph.json || GRAPHIFY_BACKEND=none graphify extract . --code-only`
- **Refresh after code changes** (incremental, no LLM, no network):
  `GRAPHIFY_BACKEND=none graphify extract . --code-only`
- **Always code-only and local.** Keep `GRAPHIFY_BACKEND=none` and
  `--code-only`. Never run `graphify <platform> install` or
  `graphify hook install`, and never commit `graphify-out/`.
- **Same-named files are merged.** `outline`, `importers` and `chain` match
  by basename, so `graphify importers src/lib/discovery/execution/worker.ts`
  also lists importers of the other three `worker.ts` files. Use them only
  on unique basenames, and confirm with `rg` otherwise.
- **Not in the graph:** SQL (`db/schema.sql`, migrations), any directory
  named `build`/`dist`/`target` (including
  `src/app/outreach/campaigns/[id]/build/`), and calls the AST can't
  resolve. Use the graph to find candidates; confirm anything a change
  depends on with `rg` before editing.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
