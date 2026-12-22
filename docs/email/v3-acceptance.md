# V3 acceptance cases: where each is proven

The acceptance matrix of `docs/Complete Implementation Instructions & Execution Plan`
(§ "Acceptance tests"), mapped to the test that proves each case. Unit tests
run with `npm test`; e2e scripts run on a disposable local database
(`DATABASE_SSL=disable DATABASE_URL=…/<throwaway> bun run --conditions=react-server scripts/e2e/<name>.ts`).
"Prompt rule" means the behaviour is asked of the model and cannot be proven
with synthetic model outputs; the deterministic checks around it are listed.

Status at 22 Dec 2026, branch `campaign-types-v2`: every case below passes, with the gaps
named under **Open**.

## Research (R)

| Case | Proven by |
|---|---|
| R01 supplied name/role/company, no outside results | `research/supplied.test.ts` (supplied-context report, intent and temperature Unknown); `v2-sequence-writer.ts` "failed outside research leaves a supplied-context report…", "the lead is still planned and written" |
| R02 SignalHire/Apify timeout | `research/agent.ts` turns enrichment errors into notes; `v2-sequence-writer.ts` thin-research checks (no draft failure) |
| R03 identity mismatch / ineligible address | `supplied.test.ts` (IDENTITY_CONFLICT is a genuine hold); `v2-sequence-writer.ts` "an agent hold: nothing is written"; `v2-campaign-send.ts` "an unverified address is held as preview only" |
| R04 role fit high, intent unsupported | `supplied.test.ts` "temperature and intent stay Unknown, with no buying-signal quote" |
| R05 no reasonable approved offering | `sequence.test.ts` "a genuine blocker writes nothing and is valid as a hold"; Agent 05 rule 3 |

## Preview (P)

| Case | Proven by |
|---|---|
| P01 select 3 of many | `previewRules.test.ts` (limit, dedupe); `v2-sequence-writer.ts` "only the chosen lead was previewed", "one model request wrote five samples" |
| P02 zero selected | `previewRules.test.ts` "nothing chosen is refused (never every lead)" |
| P03 duplicated preview | `v2-sequence-writer.ts` "asking for another sample step does not call the model again", "a preview and the live email never share a cache key" |
| P04 preview sent to the send path | `actions.test.ts` "only a live, reviewed-out, automatic draft queued for validation is eligible"; `v2-sequence-writer.ts` "a sample can never be approved" |
| P05 activate after preview | `v2-sequence-writer.ts` "the live first email is a separate draft from the samples, which stay samples", "approved: nothing was copied from the samples" |
| P06 Suggest with AI | `scripts/e2e/objective-suggest.ts`: runs on the planning slot (`v2Research`, the only prompt it publishes) with its own tool, and saves nothing |
| P07 preview without address / date | `v2-campaign-send.ts` preview-only and `date_missing` checks |

## Initial email (I)

| Case | Proven by |
|---|---|
| I01 initial due | `v2-sequence-writer.ts` "one First-touch request wrote the first email only"; `v2-campaign-live.ts` per campaign type |
| I02 mandatory format | `format.test.ts`; `v2-sequence-writer.ts` "it follows the V3 first-touch format"; `v2-campaign-live.ts` (Corporate, Event, Occasion through Emailit) |
| I03 wrong recipient / identity / extra drafts / placeholders | `validate.test.ts` (identity, recipient, action/draft pairing), `sequence.test.ts` (placeholders, exactly five) |
| I04 no duplicate initial | unique (lead, step) claim; `v2-send-states.ts` S01, S04 "the writer was not asked again"; `v2-campaign-send.ts` "a second tick sends nothing more" |

## Follow-ups (F)

| Case | Proven by |
|---|---|
| F01 FU1 due | `v2-campaign-send.ts` "FU1 was one Follow-up writer run, live, and Agent 05 was never asked"; `v2-sequence-writer.ts` "no follow-up is written before its due date" |
| F02 missing proof → illustrative example | Prompt rule (`FOLLOW_UP_RULES` stage 2); figures check in `sequence.test.ts` "figures must come from approved claims or research" |
| F03 no pretend objection | Prompt rule (`FOLLOW_UP_RULES` stage 3); `format.test.ts` nudge and missed-email checks |
| F04 FU4 accepted | `v2-campaign-send.ts` "FU4 sent completes the sequence; nothing more is due", "a later tick neither writes nor sends" |
| F05 broken thread | `v2/thread.test.ts`; `v2-send-states.ts` "F05 a broken thread holds the follow-up for review" |
| F06 prior body missing, thread proven | Prompt rule (record.history carries what was sent); no fake quotation check — **Open** |

## Campaign types (C)

| Case | Proven by |
|---|---|
| C01 Corporate, no date | `timing.test.ts` "corporate stages fall on days 0/3/7/12/18"; `v2-campaign-send.ts` Corporate run |
| C02 date unavailable | `timing.test.ts` "a missing date holds date-based stages"; `v2-campaign-send.ts` "an event with no date holds as date_missing" |
| C03 event expired | `timing.test.ts` "a pre-event stage after the event started is missed"; `v2-campaign-send.ts` past-expo `schedule_missed` |

## Sending and state (S)

| Case | Proven by |
|---|---|
| S01 two workers | `v2-send-states.ts` S01; `v2-reply-agent.ts` concurrent schedulers; `v2-sequence-writer.ts` "two send workers at once send one email" |
| S02 reply during generation | `v2-send-states.ts` S02 (the reply is ingested while the writer runs) |
| S03 reply / second worker while in flight | `v2-send-states.ts` S03; `send-safety.ts` lease fencing |
| S04 known rejection | `v2-send-states.ts` S04 (same claim, up to `MAX_SEND_ATTEMPTS`) |
| S05 timeout / unknown acceptance | `v2-send-states.ts` S05; `send-safety.ts` reconcile and replay |
| S06 invalid HTML or excerpts | `validate.test.ts` "HTML that differs from the text", "an excerpt that is not in the email" |
| S07 manual edit after approval | `v2-campaign-send.ts` "an edit that drops the footer is refused", "an edit that removes a technique's excerpt marks it stale" |
| S08 automatic mode | `v2-sequence-writer.ts` "the automatic first email went out without approval, as written" |
| S09 Review & Launch per provider (Emailit) | `emailit-launch.ts` (no Google Workspace for Emailit; key and domain asked live; signed webhook required; live agents only; permission; test mode; public HTTPS); `launch/checks.test.ts` |
| S10 delivery statuses and reply stop over Emailit | `emailit-launch.ts` (delivered / bounced / complained / failed apart; bounce and complaint suppress; a reply through the inbound webhook path stops follow-ups; nothing sent twice) |

## Replies and booking (B)

| Case | Proven by |
|---|---|
| B01 opt-out / stop | `v2-reply-agent.ts` "a bare stop on a V2 thread is Do Not Contact and suppressed"; `validate.test.ts` "an opt-out answered with a sales email" |
| B02 one owner per inbound | `v2-reply-agent.ts` "Agent 04 ran once…", "two drafting runs for one inbound store one draft" |
| B03 interest without a slot | `v2-reply-agent.ts` "the agent sees the verified free slots", "a booking where booking is manual goes to a person" |
| B04 matching callback, duplicate | `v2-reply-agent.ts` "an exactly matching, provider-settled booking…", `scheduling/v2Verify.test.ts` |
| B05 stale / mismatch / uncertain | `v2-reply-agent.ts` "a booking that does not match…", "a pending provider booking goes to a person" |

## AI calling (A), discovery (D)

| Case | Proven by |
|---|---|
| A01 AI call routes disabled | Superseded: calling was removed entirely in December 2026 (no call routes, engine or UI remain; see CLAUDE.md "Retired") |
| A02 history kept | Old call, LinkedIn and WhatsApp messages on CRM records stay readable (`src/lib/retired/callLabels.ts`); sending on a retired channel throws `DefiniteCrmSendError` |
| D01 no unauthorized discovery spend | By design: `discovery/strategist.ts` writes only the suggestion set and its usage row; applying needs a person (`applyRecommendations`); the discovery agent's role forbids searches, enrichment, spending, CRM writes and outreach |

## Migration (M)

Not needed locally (the only V2 campaign, IMTEX, has never sent). For production:

- **M01** accepted stages from a legacy campaign: V2 timing counts from the accepted
  first send (`plannedSequenceDates`), and only the next stage is written when due.
- **M02** unknown draft provenance: drafts written before V3 fail `checkDraft`'s
  format rules at send time and go to `needs_review`; nothing is sent automatically.
- **M03** rollback mid-send: `send-safety.ts` (uncertain sends are reconciled before any
  retry; idempotency keys and suppression are kept).

## Tenancy and safety (T)

| Case | Proven by |
|---|---|
| T01 cross-tenant access | `scripts/e2e/tenancy-isolation.ts` against a server on a disposable copy (22 Dec 2026: 157 reads, 44 writes, 94 pages, public API and Baserow as organization B; no isolation failures); every V2 e2e script's "another organization…" checks. The six routes the run flagged (200 on organization A's ids: mailbox signature PATCH, mailbox and campaign DELETE, record referrals, campaign leads and merge fields) now answer 404 |
| T02 prompt injection | `validate.test.ts` "T02: text in the record that tries to redirect the email changes nothing"; every V2 prompt treats record values as data |
| T03 route model incompatibility | `agent-prompts/frameworks.test.ts` (token budget per route); `v2-prompt-editor.ts` (publishing needs a passing fixture test) |

## Open

- **F06**: no automated check that a follow-up does not quote a sent body it was not given.
  It needs a real model run; recommended as a manual review item on the first live campaign.
- **F02/F03** are prompt rules; review the first live follow-ups by hand.
