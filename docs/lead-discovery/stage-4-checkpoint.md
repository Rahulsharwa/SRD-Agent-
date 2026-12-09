# Phase 3 Stage 4 checkpoint

## Prior checkpoints

| Stage | Local checkpoint | Scope |
| --- | --- | --- |
| 0 | `cae040f` | Baseline architecture, ownership and regression baseline |
| 1 | `76797ec` | Campaign forms, workspace isolation, immutable revisions, review and approval |
| 2 | `d19e9ab` | Shared execution, identity, budget, recovery, usage and monitoring |
| 3 | `71fe187` | Strategist configuration, recommendation workflow, search memory and refresh policies |

## Keyword execution

- The immutable approved revision seeds one ordered batch per keyword. Every batch starts at page 1 and uses `site:linkedin.com/in {industry} {position} {country}` with the canonical country name. The request uses the actor's documented one-based integer `page` and does not send `start`. The actor's minimum request is a string `limit` of `"10"`; smaller approved values limit local acceptance. [Actor input schema](https://apify.com/scraperlink/google-search-results-serp-scraper/input-schema)
- Each page uses the shared Stage 2 reservation, lease, submission, reconciliation and settlement flow. The mock transport runs the real request/response adapter without a network or workspace credential. The existing fixture scheduler drives work automatically on an opted-in QA database. The existing interactive fixture controls can advance runs in an opted-in local development workspace.
- Page settlement stores normalized individual profile URLs and source attribution, a page checkpoint, and the next durable cursor in the same PostgreSQL transaction. Existing People, CRM identities, pending identity work, and previous discovery results are checked through shared workspace identity reservation. One keyword finishes or reaches a stop condition before another starts. A malformed, repeated or ambiguous terminal response cannot advance the cursor or report exhaustion.
- The existing API Usage Ledger records simulated Apify settlement. Billable cost fields remain null. Campaign ceilings include prior simulated settlements and outstanding holds. Existing tables and JSON fields store all changes, so this stage requires no new migration.
- The execution monitor exposes saved profile URLs and the paginated checkpoint trail. Fixture coverage remains in the execution history to avoid influencing real Strategist search memory.

## Verification

- Complete Bun suite passed with 1,711 tests across 193 files.
- TypeScript, changed-file ESLint, and Git diff checks passed.
- A new disposable local PostgreSQL database bootstrapped successfully from the current schema. The Stage 2 and Stage 4 integration script passed against it, covering authorization, workspace isolation, concurrent claims, pause/resume, retry, ordered page requests, repeated pages, duplicate-only continuation, attribution, usage settlement, and the page, profile and budget limits.
- The internal browser on localhost verified campaign form entry, automatic country code, draft persistence and revision approval. A server-side fixture run then populated the same campaign. The browser showed the completed result, two normalized LinkedIn URLs, all three page checkpoints and simulated budget settlement.

## Execution boundaries

Paid Apify calls are disabled. No enrichment, Baserow synchronization, CRM creation, or outreach ran in this stage. The actor sample confirms positive `next_page` values. Explicit null is the terminal marker used in fixtures and still needs confirmation against an authorized live sample before enabling provider execution. The API charge-cap parameter also needs actor-specific verification before paid use. [Actor output example](https://apify.com/scraperlink/google-search-results-serp-scraper) [Apify run creation](https://docs.apify.com/api/v2/actors-runs-post) [Apify run status](https://docs.apify.com/api/v2/actor-run-get) [Apify dataset items](https://docs.apify.com/api/v2/dataset-items-get)

## Result batching and per-keyword cap

The default mock now provides ten results per non-empty page, with separate synthetic identities per keyword. The parser checks every result, including entries after an invalid or duplicate result. The worker handles valid profiles in configured groups of two or ten inside the page transaction. The documented Apify `limit` accepts `"10"` as its smallest value, so both configurations request a 10-result provider page. [Actor input schema](https://apify.com/scraperlink/google-search-results-serp-scraper/input-schema)

The durable profile cap applies to each approved keyword. Zero removes the profile-count cap while preserving page and budget limits. Earlier revisions and batches retain their saved numeric limit as a per-keyword cap. Completion, duplicates, invalid results, and profile totals are reported from saved page checkpoints. The PostgreSQL mock integration verified 32 profiles per keyword at size two with cap zero and exactly 20 per keyword at size ten with cap 20. No paid provider calls or outreach occurred.
