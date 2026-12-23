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

## 12. Phase 4 result: Agents 01–03 on the engine, preview mode and send-time checks (15 Dec 2026)

- **The record** (`v2/record.ts`, pure). It is built from trusted rows only, through the same builder in preview and live:
  - identity comes from the campaign, lead, person and company rows;
  - the context, brief and offering;
  - the approved signature (the profile's own, else `Team <brand>` plus the site) and the required footer "Reply stop to end follow-ups.";
  - the evidence, with only verified research marked verified;
  - the history: sent stages as plain text, without the platform's unsubscribe line;
  - the state.
- **A company name is required.** The package's input contract requires a non-empty `identity.company_name`, so a V2 enrollment needs a company name to be eligible. The e2e found this: without a company every Agent 01 run failed the schema.
- **Agent 01** (`v2/engine.server.ts` `runV2Research`). It runs once per enrollment, under the same generating claim as drafts, and is stored as the enrollment's step-0 draft row:
  - `research_ready` gives `ready`; any other decision gives `needs_review` with the reason.
  - Its key covers the context, recipient, evidence, prompt version and profile, so a change re-runs it.
  - Failures back off. After the usual number of attempts a person decides (422).
  - It runs from the research job, after the person's research, or inline before the first draft.
  - The draft key includes the research row, so research made during drafting reloads the context instead of wasting the draft. The e2e found this too.
- **Agents 02/03** (`generatePersonalized`, V2 path):
  - The whole email is written at once: part regeneration is refused so the audit matches the text.
  - The output is validated in the runner (ajv plus the semantic checks, retried up to 3 times).
  - Body_Text becomes the draft's `subject`/`body`.
  - `agent_output` keeps the audit with the model's Body_HTML replaced by `{sha256, matchesRendered}`.
  - Earlier `preview_only` rows for the step are superseded.
  - Status comes from `v2DraftStatus`:
    - preview gives `preview_only`;
    - an eligible output gives `ready`;
    - manual mode gives `ready`, which waits for approval;
    - a forced or model-flagged review gives `needs_review`.
  - A hold, stop or human-review decision is stored as a `failed` row carrying `agent_output` and is never retried by the scheduler.
- **Preview mode.** A run is `live` only with an approved strategy, a verified sender and a verified recipient (research row with a verified address). Otherwise the run is a preview:
  - the scheduler holds the lead as `preview_only` without writing anything;
  - a writer run (job or builder) produces `preview_only` drafts, which are never sendable: `draftStillCurrent` allows only `ready`/`approved`.
- **Edits.** A person's edit of a V2 draft is re-checked by `checkEditedV2Text`:
  - The footer must appear exactly once, the signature must stay, there must be 2–3 bullets, the subject must have the right form, and the text must not claim a booking the calendar has not confirmed. Otherwise the edit is refused.
  - Techniques whose excerpt the edit removed are recorded as `agent_output.edited.staleExcerpts`.
  - An edited draft in automatic mode goes to review.
- **The send path** (`draftForCampaignSend`, V2 branch, before any model work), in order:
  1. Stage timing: `wait` parks the lead (`nextSendAt`, no hold), `missed` holds it as `schedule_missed`, a missing date holds it as `date_missing`.
  2. An unsettled send means nothing happens.
  3. Preview mode holds the lead as `preview_only`.
  4. Review or decline holds it as `needs_review`.
  5. Automatic generation, where research still being written holds it as `research_pending`.
  6. A final re-check of the stored text.
  The four new hold reasons are labelled in the builder.
- **Scheduler:**
  - A V2 follow-up replies on the first touch's thread: In-Reply-To is the last sent message and References are all of them; the subject is "Re: <original>", checked by the validator.
  - Emailit gets the package's nested-table HTML rendered from Body_Text, plus the unsubscribe footer.
  - `outreach_emails.body_html` is stored for Emailit sends only; a V2 Gmail send stores no HTML copy.
  - **Known limit:** `outreach_send_attempts.payload` still records the HTML that was sent, as it does for every send (an existing audit table, unchanged).
- **Queue.** Stages are due at 09:00 local time, which the once-a-day queue build usually precedes. So `buildQueue` queues V2 leads due within 24 hours, including parked first touches. The send worker puts one that is not yet due back at the end of its mailbox queue, and a lead parked to a time within 24 hours goes straight back in. Legacy campaigns are unchanged.
- **Advancing a lead.** `advanceLeadAfterSend` reads the campaign context itself, so all five callers (scheduler, reconcile, review, recovery, Emailit worker) time the next V2 stage from the schedule. A stage that cannot be timed is due at once, so the worker records its hold.
- **Changing the context.** A context change also re-times running leads: pending ones lose their parked time, sending ones are due for re-evaluation.
- **Step-0 isolation:**
  - The draft list, bulk review and approval routes all take step ≥ 1.
  - `reviewDrafts` refuses step 0, and the launch review counts only step ≥ 1.
  - `outreach_emails.step_number >= 1` is a database CHECK constraint.
  - The scheduler reads drafts only through the per-step context.
- **Verified:**
  - Unit tests: `v2/engine.test.ts`, 12 tests covering the record, edit checks and status mapping.
  - `scripts/e2e/v2-campaign-send.ts`: 29 checks on a disposable database, with a synthetic OpenRouter stub (`scripts/e2e/v2/synthetic.ts`: new names, not the package fixtures) and a fake Gmail transport. They cover:
    - research once, a live first touch sent once, text without HTML, the audit kept;
    - FU1 at 09:00 IST three days on, threaded; FU2 waiting; one send per stage;
    - preview hold, agent hold not retried;
    - step-0 isolation including the database CHECK;
    - schedule_missed, date_missing, a parked event first touch not re-queued, no catch-up burst for a late enrollment;
    - manual mode, edit refusal and stale excerpts, part regeneration refused;
    - tenancy.
  - Legacy regression on fresh databases: `campaign-drafts`, `campaign-intelligence`, `campaign-revisions` (8), `failure-scenarios` (11) and `v2-campaign-context` (22) all pass.
  - `tsc` passes. Lint shows 0 errors and the 90-warning baseline. `npm test`: 2053 pass, 0 fail. The build succeeds.

## 13. Phase 5 result: n8n-style V2 prompt editor (15 Dec 2026)

- **Section-locked editing.** A V2 agent's system prompt is edited section by section (`src/lib/agent-prompts/sections.ts`, `V2PromptTools.tsx`). Sections 3 (Available Tools) and 10 (Output Format) are shown read-only, "Fixed by the platform". The API enforces it too: a submitted V2 draft whose protected sections differ from the organization's rendering of the package (or the neutral one) is refused. Variables are inserted at the cursor from the registry chips.
- **The request as it will run.** "Show request" calls `buildAgentRequest` through the same path a live run uses (`previewRequest`), with the token estimate against each route's model (`promptRouteBudgets`).
- **Sandbox with validation.** A preview run of a V2 agent returns the package's validation result (ajv + the semantic checks) against the preview record. Samples come from the package fixtures (`v2/fixtures.ts`: Corporate, Event/IMTEX and Occasion/Christmas for research and first touch; Corporate for follow-up; Corporate, opt-out and booking for reply).
- **Publish gate.** Publishing a V2 version needs a passing *package fixture test* for that version (`runFixtureTest`, recorded as an `agent_prompt_runs` row with purpose `fixture_test`; the column is text, so no migration), else 422 `fixture_test_required`. The confirm dialog shows the impact: unsent drafts written by other versions (`publishImpact`). Draft → approve → publish and restore are unchanged.
- **Verified:**
  - `sections.test.ts`: 3 tests.
  - `scripts/e2e/v2-prompt-editor.ts`: 11 checks on a disposable database (protected-section refusal, request preview, fixture listing, fixture test recorded, publish refused then allowed, impact, tenancy).
  - `scripts/e2e/v2-editor-render.tsx`: 9 render checks of the editor components (run without the `react-server` condition, which cannot render client components).
  - `tsc` passes; lint 0 errors, 90-warning baseline; `npm test` 2056 pass; the build succeeds.

## 14. Phase 6 result: Agent 04 in the CRM reply engine (15 Dec 2026)

- **Scope.** Agent 04 answers only an email reply step (the immediate reply, or the no-sequence reply) on a thread that belongs to exactly one V2 enrollment (`v2ReplyScope`: the person's enrollment whose sent emails carry the thread, or the Emailit route's id). Every other conversation keeps the CRM writer unchanged. Classification, stages, Action required and follow-up sequences are untouched; Agent 04 replaces only the reply writer.
- **Guards before any model** (`outreach/v2/reply.ts` `v2ReplyGuard`, shared by the agent and the fallback): Do Not Contact, a suppressed address, a stopped enrollment, an explicit opt-out. On a V2 thread a bare "stop" or a spam complaint also counts (`crm/optOut.ts`): the V2 footer asks people to reply stop. Classification already sets Do Not Contact for these, so no draft job is enqueued; the guard repeats the check at drafting. (The classifier call itself still runs, as for every reply; it writes nothing.)
- **Record** (`reply.server.ts` `buildV2ReplyRecord`): the enrollment's V2 record with no stage, plus:
  - the CRM thread as history;
  - the inbound being answered, with its RFC Message-ID and thread;
  - the calendar as the gateway and provider know it: the open proposal's id as `request_id`, verified free slots with stable `slot_id`s, `existing_event_id`, and `callback_status`.
  An invitation whose times have all passed is closed first (`meeting_expired`), so the agent may ask again.
- **Exact calendar verification** (`scheduling/v2Verify.ts`). `callback_status = confirmed` and an `event_id` are given only when all of these hold:
  - the proposal is provider-settled (`booked`);
  - a CRM meeting carries the provider event id;
  - the request id is the proposal;
  - start and end are within a minute;
  - the time zone matches;
  - the attendee is the record's person.
  Otherwise the status is pending or mismatch, and the validator refuses any text that states a booking.
- **Decisions** (`planV2Reply`, on `executionEligibility`):
  - a draft follows the sequence's automatic-reply setting only when eligible (live, not review_required, `queue_for_validation`); otherwise it waits for a person;
  - suppress and block_address apply even from a preview;
  - availability, booking and cancellation run through the gateway (`proposeMeeting` / `confirmMeeting` / `cancelMeeting`), and only where the organization books automatically and the request matches the open proposal exactly (request id, slot, attendee, event id); the agent is then asked once more with the result;
  - a reschedule, a hold, human_review, a mismatch, a pending booking or a refused operation goes to Action required as a failed draft that says why;
  - defer parks the record until the due date; close idles it.
- **Fallback.** Any Agent 04 failure (no valid output after the runner's retries, a record that cannot be built) falls back to the CRM writer. The fallback runs after the same guards. Its draft must pass `fallbackDraftIssues`: no booking stated without a confirmed calendar, and no recipient outside the conversation. It is always held for a person (`finishGeneratedDraft` `forceReview`: never auto-sent) and marked `response.v2.fallback = true`.
- **One run per inbound.** The CRM job queue keeps one draft job per classification. A V2 run also claims its draft revision (`response.v2Claim`); a concurrent prepare is refused while the claim is fresh (3 minutes). `failDraftGeneration` no longer fails a revision a newer run took over (a fix that applies to every CRM draft).
- **Emailit.** A CRM reply on a V2 enrollment's Emailit route sends the package's nested-table HTML rendered from the approved text (`crm/send.ts`), and Body_Text stays canonical.
- **Storage.** No migration. Agent 04's validated output goes to `crm_drafts.response.v2`, with the model's Body_HTML replaced by its hash. The decision is recorded as a `draft.v2_decision` CRM event.
- **Verified:**
  - `v2Verify.test.ts` and `reply.test.ts`: 16 tests.
  - `scripts/e2e/v2-reply-agent.ts`: 20 checks on a disposable database, through the real Gmail ingest, classification and draft jobs. They cover:
    - the reply pausing the campaign, Agent 04 live on the right inbound, Body_Text with the audit, eligibility, and no further campaign sends;
    - a bare stop suppressed with no run;
    - fallback marked and never auto-sent;
    - unconfirmed booking refused for both writers;
    - an exact provider-settled booking stated; a 10-minute mismatch refused;
    - pending booking to a person with no run; manual booking mode to a person with nothing booked;
    - expired invitation closed;
    - a superseded inbound never answered, and concurrent drafting giving one run and one draft;
    - three concurrent schedulers sending FU1 once;
    - tenancy.
  - Regression on fresh databases: `referral-campaign-thread`, `crm-auto-follow-ups` (31), `meeting-scheduling`, `v2-campaign-send` (29), `failure-scenarios` (11), `campaign-drafts` and `suppression-scopes` all pass.
  - `tsc` passes. Lint shows 0 errors and the 90-warning baseline. `npm test`: 2072 pass. The build succeeds.

## 15. Phase 7 result: documentation and the live-path test (15 Dec 2026)

- **User guide.** `docs/email/campaign-types.mdx` (in the Email group of `docs/docs.json`). It covers:
  - choosing a type, filling in the context and the timing;
  - what happens for each lead;
  - Email intelligence and the preview-only state;
  - how the HTML relates to the text;
  - what the Reply agent does with opt-outs, questions and meetings, plus its fallback;
  - editing the agents in Agent Workflows.
- **Engineer notes.** A CLAUDE.md section, "V2 email campaigns". It covers:
  - the version predicate, types and timing;
  - step-0 isolation and the validation and eligibility rules;
  - the HTML rule, the prompt frameworks and protected sections;
  - the variable namespaces;
  - Agent 04's scope, guards, calendar gating, fallback and claim.
- **Live-path test.** `scripts/e2e/v2-campaign-live.ts` refuses a non-local database. It stubs only the outside services:
  - an OpenRouter-compatible model answering with synthetic outputs (new names, not the package fixtures);
  - a fake Emailit API.

  Any other network call throws. It makes one Emailit mailbox and a Corporate, an Event (20 days out) and an Occasion (today) campaign, each approved and active with consent evidence. The checks, per type (24 in all):
  - research runs once, then a **live** first touch from that campaign type;
  - one Emailit send;
  - the text part is Body_Text;
  - the HTML part is `renderV2EmailHtml(Body_Text)` (nested `role="presentation"` tables, no `<p>`) plus the footer;
  - `outreach_emails.body_html` is exactly the HTML sent;
  - the draft keeps the technique audit with Body_HTML replaced by its hash.

  Then a reply on the Corporate lead's Emailit route goes through the real CRM ingest, classification and draft job:
  - the campaign pauses;
  - Agent 04 drafts live (not the fallback);
  - a person's `sendDraft` sends it once through Emailit, to the person, with the nested-table HTML rendered from the approved text, on the thread with one `Re:`.

  Result: all 24 checks pass.
- **Tenancy.** `scripts/e2e/tenancy-isolation.ts` ran against a local server on a disposable database. Organization A held the live test's V2 campaigns, six drafts with `agent_output`, and an Agent 04 CRM draft with `response.v2`; B was a fresh sign-up. Result: **no isolation failures** (157 reads, 48 writes, 94 pages, 5 public API calls as B; positive control 16/85). The 13 review items are:
  - 4 reads that returned 200 with nothing of A in them;
  - 6 writes that left A's rows unchanged (the existing silent no-op answers; none of those routes changed on this branch);
  - 3 errors from this disposable database's setup: no `CALL_WORKER_SECRET`, and Social Media missing a column (`row_filter`).
- **Gates.**
  - `tsc` passes.
  - Lint: 0 errors, 90 warnings (the baseline).
  - `npm test`: 2072 pass, 0 fail.
  - The production build succeeds (the 2 baseline "Can't resolve" warnings).
