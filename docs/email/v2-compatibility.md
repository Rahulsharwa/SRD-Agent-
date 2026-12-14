# AgentSDR V2.0 compatibility audit (email AI campaigns)

The source is the approved V2.0 prompt package of 14 Dec 2026: four agents, eight prompts, four Draft-07 schemas and fixtures. This audit maps the package onto the engine as it stands on branch `campaign-types-v2`. It is the contract the implementation phases follow.

## 1. The four agents on the existing runner

Every agent call goes through `prepareLeadAgent` (`src/lib/imported-leads/model.ts`):

- **System message:** the Langfuse prompt `agents/execution-rules`. It holds the protected rules, then the organization's **published** agent prompt (`agent_prompt_versions`) as `{{editable_instructions}}`.
- **User message:** `JSON.stringify({ task, approvedOrganization, input })`.
- **Models:** the routes from `agent_model_versions` (primary → fallback → alternative). Each has a 30 s timeout and 3 attempts, and a provenance row in `agent_prompt_runs`.

| V2 agent | Package files | Where it runs today | Runtime schema today |
|---|---|---|---|
| 01 Research Intelligence | `agent-01/*` | `src/lib/research/agent.ts` (person research). The campaign research job is `outreach/intelligence/jobs.ts`, kind `research`. | The research report (`research/types.ts`) |
| 02 Initial Outreach | `agent-02/*` | `generatePersonalized` (`outreach/intelligence/personalization.ts`), step 1 | `aiDraft` (subject, body, evidence ids) |
| 03 Follow-Up Intelligence | `agent-03/*` | Same, steps 2–5 | Same |
| 04 Reply & Booking | `agent-04/*` | **Not wired.** Email replies are drafted by the CRM writer (`crm/drafts.ts`, Langfuse `crm/draft-system`) after classification (`crm/classify-*`). | CRM draft schema |

**Contract for V2 campaigns:**

- Each agent runs on the same runner, given its V2 system prompt (published per organization), its V2 user prompt and its Draft-07 schema.
- The runner validates with ajv, then the semantic checks in §6.
- `agents.*.schema` in `agent-prompts/config.ts` is used only by the sandbox. The schema used at runtime is the one the call site passes, as it is today.

## 2. Prompt framework and length

| | Today | V2 |
|---|---|---|
| Sections | 6, unnumbered and ordered (`requiredPromptSections`) | 10, numbered `# 1.` … `# 10.` |
| Stripped before a run (protected) | Available Tools, Output Format, Examples | §3 Available Tools and §10 Output Format. The runner connects no tools, and the schema is enforced by the call. |
| Maximum system prompt | 12,000 characters (`promptDraft`) | 23,639–31,138 characters as delivered. After stripping §3 and §10: 13,739–21,641. |

**Resolution:**
- Prompt frameworks: `legacy6` and `v2-10`, detected from the headings.
- Maximum length per framework: 12,000 and 40,000 characters.
- The column type (`text`) needs no change.
- Existing published 6-section prompts stay valid and run unchanged.

## 3. User prompts and variables

V2 user prompts use two n8n expressions: `{{ $now.toISO() }}` and `{{ JSON.stringify($json) }}`. They resolve to `context.now` and to the curated V2 record. No other expression is evaluated. Today only `organization_name` and `current_datetime` are expanded (`expandPrompt`).

Variable names are inconsistent across the code:

| Namespace | Examples | Rule |
|---|---|---|
| Prompt variables, expanded before the model call | `organization_name`, `current_datetime` | Canonical dotted snake_case (`organization.name`, `campaign.event_name`). Old names stay as aliases. |
| V2 expressions | `$now.toISO()`, `JSON.stringify($json)` | Only in V2 user prompts |
| Send-time merge tokens, filled at send | `{{SIGNATURE}}`, `{{booking_link}}`, CSV fields (`{{firstName}}`, `{{jobTitle}}`) | Unchanged. A separate namespace, never expanded inside agent prompts. |

**Preview and live use one builder** (`buildAgentRequest`), so the two expand identically.

## 4. The input record

The package's input contract has these objects: identity, context, person/account, campaign, company_knowledge, evidence/assets, research, history, state, inbound, calendar. It is assembled from existing rows only:

| V2 object | Source |
|---|---|
| identity | `organizations.id`, `outreach_campaigns.id`, `outreach_leads.id`, `people.id`, the person's name, title, company |
| context | `mode` (`live` / `preview`), `now` with offset in the organization's time zone, `fixture=false` in live mode |
| person/account | `people`, `companies`, email verification from the evidence digest |
| campaign | `outreach_campaigns.intelligence` (`brief`, `steps`, the new `context` key), `status`, `emailit_approval`, mode |
| company_knowledge | The approved Organization Intelligence profile (services, claims, communication, signature) |
| evidence / assets | `leadEvidence()` facts; approved `lead_research` sources |
| research | The validated Agent 01 output stored for the enrollment (§5) |
| history | `outreach_emails` (sent and pending, with message and thread ids) and CRM conversation messages |
| state | `outreach_leads` (`sequence_status`, `current_step`, `next_send_at`, `hold_reason`), `isSuppressed`, Do Not Contact, pending meeting proposal |
| inbound | The CRM inbound message being processed (Agent 04) |
| calendar | The scheduling gateway: settings, free slots (`googleSlots` / `calendlySlots`), pending proposal |

## 5. Persistence: reuse first

| Data | Storage | New? |
|---|---|---|
| Campaign type, context, schedule configuration | `outreach_campaigns.intelligence` → `context` key, versioned in `outreach_campaign_revisions.campaign_snapshot` on approval | no |
| Step timing | `intelligence.steps[].timing` | no |
| Agent 01 research result | `outreach_email_drafts` row with **step 0** for the enrollment | no new table |
| Agent 02/03 output (`sales_intelligence`, the full validated object) | `outreach_email_drafts.agent_output` | **one column** (`jsonb NULL`) |
| Body_Text | `outreach_email_drafts.body` → `outreach_emails.body` (history, frontend) | no |
| Body_HTML | Rendered at send from the approved Body_Text into `outreach_emails.body_html` (Emailit) | no |
| Agent 04 output | `crm_drafts.response` (jsonb) | no |
| Bookings | `meeting_proposals` (one pending per record: `meeting_proposals_pending_uq`) | no |

Steps are numbered 1–5 for emails, so step 0 never collides. The drafts' partial unique indexes are per (lead, step). Code that reads drafts must ignore step 0 unless it asks for research. There are five readers: `buildQueue.ts`, `review.ts`, `personalization.ts`, `drafts.ts` and `strategy.ts`. They get an explicit `step >= 1` filter where they aggregate.

## 6. Validation beyond the JSON Schema (package README, "Required server-side checks")

- The action pairs with the draft. The Sequence matches the stage: 0, follow-ups 1–4, null for a reply. Agent 01 always has `history_draft = null`.
- Identity and campaign equal the trusted record. IDs never come from the model.
- Technique IDs and names come from the 33-technique register. Each excerpt is an exact contiguous substring of the Subject or Body_Text. Routing techniques (23, 24, 28, 33) have a null excerpt and a state location.
- Format:
  - Initial: name and purpose in the subject, "Dear …", exactly 2–3 bullets, one question.
  - Follow-ups: the original subject with one `Re:`, 2–3 bullets.
- Live mode: no fixture data, no null recipient, no suppressed or blocked address.
- Body_HTML must match what is rendered from Body_Text. Only the server's rendering is ever sent.

## 7. Execution, concurrency and recovery (existing, reused)

| Concern | Existing mechanism |
|---|---|
| One generation per lead and step | Draft claim (`outreach_email_drafts_generating_uq`); an expired claim fails and backs off |
| Bulk jobs survive a restart | `outreach_generation_jobs` heartbeat; stale after 90 s and resumed |
| One send per lead and step | `outreach_emails` unique (lead, step) insert as the provider-call claim; `lease_version` fences stale workers |
| Uncertain provider outcome | Status `uncertain`, then `sendReconcile.ts` settles from the provider. Never blindly resent. |
| Advance only after acceptance | `advanceLeadAfterSend` (only while still on that step) |
| Two scheduler instances | Queue rows claimed with `FOR UPDATE SKIP LOCKED` |
| A reply pauses outreach before model work | `ingestInboundReplyInTransaction` stops the person's enrollments in the transaction that enqueues classification |
| Suppression and Do Not Contact | `isSuppressed` before the claim; Do Not Contact re-checked after the claim, just before the provider call |
| Calendar duplicates | One pending `meeting_proposals` row per record; durable claim before the provider call; `reconcileMeeting` |

## 8. Gaps to build

1. Prompt frameworks, the 40k limit, the variable registry and the V2 expressions; one request builder.
2. V2 prompt assets in the repo, a register of the 33 techniques, ajv Draft-07 validation (`ajv` becomes a direct dependency; it is already in the lockfile), and semantic validators.
3. Campaign context and type-specific schedule:
   - Corporate: days 0/3/7/12/18.
   - Event: 21/14/7/2 days before the start; FU4 2 days after the end.
   - Occasion: operator offsets.
   - Due times are computed in `advanceLeadAfterSend`, and in enrollment for the first step. V2 campaigns have exactly 5 steps.
4. V2 execution for Agents 01–03, preview-only drafts, and send-time checks (event freshness, re-validation).
5. The nested-table HTML renderer for V2 Emailit sends (`initial-outreach/content.ts` renders a single table today).
6. The Agent 04 path in the CRM for V2 enrollments, mapped onto the scheduling gateway. A Google event reschedule goes to human review.
7. The n8n-style editor for system prompts.

## 9. Tenant text in the package

The prompts say "…for AgentSDR", and §4 uses ProTechSavvy as an example tenant. The seed keeps the text verbatim for the ProTechSavvy organization. For any other organization it replaces "AgentSDR" with the organization's name and drops the ProTechSavvy example sentence, so no tenant's name reaches another tenant.

## 10. Final engineering requirements (approved 15 Dec 2026)

| Requirement | Decision |
|---|---|
| Explicit versioning | `intelligence.context.architecture = "v2"`. One predicate, `isV2Campaign()`. Legacy campaigns are untouched. |
| Token budgets | The request built by `buildAgentRequest` is estimated against each route model's context window, minus the output reserve and a margin. A route that would overflow is refused at publish time and skipped at run time. |
| Action eligibility | A table per agent covering `action`, `next_action`, forced review and preview restrictions. `executionEligibility()` gates queueing and sending. |
| Reply fallback | Runs only after the shared pre-model guards. The draft is forced to `needs_review` and is never auto-sent, and the same text validators apply. |
| Step-0 isolation | Every draft and email reader filters on `step >= 1`, and research is reached through its own accessor. A CHECK constraint forces `outreach_emails.step_number >= 1`. |
| HTML storage | Body_Text is canonical. The model's Body_HTML is reduced to a hash. Only the HTML actually sent through Emailit is stored. |
| Calendar validation | The settled proposal must match the request ID, the window, the time zone, the attendee, the event ID and the provider status. |
| Concurrency | Tests cover: concurrent replies, a reply during a send, uncertain reconciliation, two schedulers, and a stale generation claim. |
| Schedules | No catch-up bursts. A stage whose window has closed goes to a `schedule_missed` hold. An event change creates a revision and recomputes only the unsent stages. Times are computed DST-safe in the campaign time zone. Expired invitations are handled. |
| Live-path tests | A synthetic end-to-end test on a local database, with stubbed model, email and calendar. |

There is one migration script, `scripts/add-draft-agent-output.ts`. It adds the `agent_output` column and the step CHECK constraint.

## 11. Phase 3 result: campaign types, context and timing (15 Dec 2026)

- **Context.** `src/lib/outreach/v2/context.ts` holds the contract: type, event or occasion fields, participation, time zone, offering, objective, minimum gap and schedule. It is stored in `intelligence.context` and copied into each approved revision's `campaign_snapshot.context`; the revision's `prompt_versions` also records the four V2 prompts. `createCampaign` and `POST /api/outreach/campaigns` take it optionally. **Without a context a campaign is legacy, exactly as before.**
- **Five stages.** A V2 campaign starts with five steps (`v2/steps.ts`). `saveCampaignIntelligence` and `suggestCampaign` refuse any other count, and `waitDays` always follows the schedule. A save never drops the context.
- **Context changes.** These go through `PATCH /api/outreach/campaigns/:id/context`, using `updateCampaignContext`:
  - Each change is a new, unapproved revision, and the old context stays in history.
  - The type is fixed after creation.
  - A change is refused while the campaign is active or a send is still settling.
  - Unsent drafts, including step-0 research, are retired; sent ones stay.
- **Timing** (`v2/timing.ts`, pure). A due time is computed from the current context each time it is checked:
  - **Corporate:** days after the first send. **Event:** before the start, then after the end. **Occasion:** relative to the date.
  - Each stage is due at 09:00 local time in the campaign's zone. DST is handled through `Intl`, and a time that falls in a spring-forward gap resolves to just after the gap.
  - A stage is never due sooner than `minGapHours` after the previous send.
  - A stage whose window has closed returns `missed`: the scheduler holds it as `schedule_missed`, never sends it late. A missing date returns `hold`.
- **One type at a time.** `v2/enrollment.server.ts` stops a person who is open in a V2 campaign of one type from being enrolled in a V2 campaign of another type. This applies to People selection and to CSV/API import, and the import reports the reason per row. Legacy campaigns and same-type campaigns are unaffected.
- **UI:**
  - The New campaign form gains the type choice, event and occasion fields, the offering dropdown (from the approved profile's services), time zone, objective, schedule and a "Selected campaign configuration" summary. The classic campaign is one click away.
  - The Brief step gains a context panel.
  - The Sequence step shows the five fixed stages with their timing in words.
- **Verified:**
  - Unit tests: `v2/timing.test.ts` (11), `v2/steps.test.ts` (5) and `leadImportPlan.test.ts` (2).
  - `scripts/e2e/v2-campaign-context.ts`: 22 checks on a disposable local database, all passing.
  - `tsc` passes. Lint shows 0 errors and the 90-warning baseline. `npm test`: 2041 pass, 0 fail. The build succeeds.
- **Found, not caused by this work.** `db/schema.sql` is behind the migrations. It lacks 12 tables (including `outreach_campaign_revisions` and `outreach_send_attempts`) and the Baserow `version` and `import_runs` columns. A disposable database needs those `scripts/` migrations after `db:setup`. The snapshot is left as it is.
- **Known limit.** The cross-type check runs in the enrolling transaction but takes no lock per person. Two enrolments of the same person into campaigns of different types, made at the same instant, could both pass.
