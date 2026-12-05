# Phase 3 Stage 3 checkpoint

This checkpoint extends Stage 2 (`d19e9ab`) with the Discovery Strategist, keyword and company recommendations, and workspace search memory. It covers preparation through approval of a configuration revision.

## Configuration and recommendation flow

- Discovery Strategist uses the existing Agent Configurator and independent OpenRouter model settings. The editor offers the six-section system prompt, a separate user prompt, fixture proposals and previews, publication, version history and restore-as-draft. The four operational roles keep their existing paths.
- Recommendation sets pin the campaign revision, published prompt version (or starter), approved Organization Intelligence revision, and selected model and model-settings version. The request context contains the campaign, approved products and services, ICP and exclusions, documented search history and aggregate CRM categories. Missing approved information appears as a warning. Fixture scores are illustrative assessments.
- The model boundary checks strict output schemas, recognized country codes, allowed evidence references and supplied company identities. Company metadata, when present, comes from operator-supplied candidates and remains unverified. Existing campaign-wide titles, equivalent titles and filters are preserved.
- Keyword selection writes only the selected specifications, in displayed order, to a new draft. Manual entry and editing remain available. Separate review and approval bind that exact revision. Recommendation creation and selection do not enqueue discovery.
- Fixture calls use the existing API Usage Ledger with simulated tokens and latency. Real provider-cost fields stay empty. Model failures and invalid responses are recorded without saving a recommendation set.

## Search memory

The keyword fingerprint combines normalized industry, position, country and material filters. Pagination and retry policy are outside the identity. Approval records establish planning history. Executed coverage is accepted only from an explicit, scoped Stage 2 checkpoint attached to the matching execution and immutable configuration. Normal fixture enrichment results cannot establish search coverage. Checkpoint replay is idempotent.

Exact completed and provider-confirmed exhausted searches require a budgeted refresh in a newly approved revision. Partial searches can be prepared with continuation from the stored checkpoint. Related criteria display a warning and remain selectable. Suggestions and approvals alone do not become executed history. Per-event records retain page coverage and supplied discovery, qualification and provider metrics.

## Database and APIs

Apply the additive migration with `bun --env-file=.env.local scripts/add-discovery-strategist.ts`. The fresh schema contains the same tables.

| Table | Responsibility |
| --- | --- |
| `discovery_search_identities` | Workspace-scoped normalized keyword and company identities |
| `discovery_search_history` | Revision approvals and checkpoint-backed coverage, with workspace ownership keys |
| `discovery_recommendation_sets` | Idempotent recommendation requests, context/model versions and validated results |

`GET /api/lead-discovery/campaigns/[id]/recommendations` returns recommendation sets for the current revision and saved keyword history. `POST` with `suggest` produces a fixture set. `apply` saves a new draft from explicitly selected indexes. Writes require a same-origin request and integration-management permission. Prompt and model settings reuse their existing APIs.

## Limitations and next-stage dependencies

Live AI requests and discovery providers remain disabled for the strategist. The fixture adapter demonstrates the structured path without performing live research or incurring costs. An authorized live adapter still needs paid-call budget reservations and provider contract checks. Stage 4 must implement actual query execution, checkpoint production and continuation. Provider-confirmed coverage is tested with synthetic evidence. Historical searches without explicit observed coverage are not backfilled as executed. No Baserow synchronization or outreach is part of this checkpoint.

## Architecture references reviewed

The six Lead Discovery references place the strategist and search memory before campaign approval. They place the shared queue, identity and budget controls, enrichment, Baserow and research downstream. The Stage 3 overview links to strategist configuration and the usage ledger. The keyword editor covers preparation and history. The company editor applies a single set of titles, equivalents and filters to all selected companies. Provider-specific filters, query execution, spreadsheets, and downstream operations remain later-stage work.

## Verification

- Full Bun regression suite passed with 1,705 tests and zero failures. The Stage 1 and Stage 2 integration suites passed six and seven regression scenarios respectively.
- Four Stage 3 integration scenarios passed on a fresh database and an upgrade from the Stage 2 schema. Rerunning the migration preserved saved recommendation rows. The local migration and workspace-scope contract passed.
- The internal browser verified the strategist role and model settings, both prompt editors, prompt publishing, structured sandbox results, exact historical exhaustion, selection of four from ten rows, approval of those four ordered keywords, unverified company suggestions with supplied metadata, and simulated ledger entries.
- QA used synthetic data in a separate localhost database. No external provider operations, charges, outreach enrollments or messages were recorded. No GitHub push was performed.
- TypeScript passed. ESLint reported 0 errors and 91 existing repository warnings. Changed discovery and prompt files passed with zero warnings.
- The production Next.js build passed on retry. Turbopack still warned about the existing dynamic import in the Grid sandbox.
