# AgentSDR V2.0 — setup & integration
Approved structure dated 14 December 2026. Four standalone agents, eight prompts, four Draft-07 JSON Schemas and tested synthetic fixtures. This is a new V2 prompt package. The prior prompt pack remains unchanged.

## Deployment order
1. In Campaign Builder store campaign_type, campaign_name, event_name or occasion_name (conditional), event start/end/timezone/location if available, occasion date, confirmed participation details, primary offering, objective, brief, additional instructions, sender and manual/auto mode. Corporate uses null names. Event and Occasion require the relevant name. Date-dependent sending requires actual dates. Do not schedule all three types for the same person at once.
2. Normalise raw lead keys ("Client Name", "Designation", "Company Name") into identity.client_name, designation, company_name. Derive first_name only when unambiguous or supplied. Keep workspace/campaign/enrollment/person IDs from trusted CRM, not the model. For the three-field import use context.mode="preview", null unknown values and the selected campaign brief/approved company knowledge. Preview creates a reviewable draft even if current role or address is unverified. It does not permit sending. Use example-input.json as the full field contract. Before live use, map these fields to the actual AgentSDR schema and fetch current eligibility.
3. Paste each agent's system-prompt.txt into System Message as fixed text. Put user-prompt.txt into the User Message field in expression mode so the date expression and JSON.stringify($json) resolve to the single curated input record. Current runtime context should include an ISO now value and timezone. Connect only tools that exist; label capabilities as in the prompt or adapt tool names. Research requires an actual research connector or supplied evidence. No assumption that a model can browse by itself.
4. Paste each output-schema.json into a structured output parser that supports the schema's keywords, including nullable/anyOf. These are standalone Draft-07 schemas with no external references. If your model node/provider does not support a keyword, use its supported output format and run the full schema plus semantic checks downstream. Test in the installed n8n/provider version before live launch.
5. Agent 01 returns research_ready and workflow passes its nested research object as input.research to Agent 02 onward, retaining original identity, campaign, evidence, assets and state. In production verify matching identity and campaign from the entire Agent 01 result before merging. On research_needed / hold / stop / route_reply / human_review route appropriately. Do not treat research_ready as send authorization.
6. Agent 02 creates one initial draft. Use manual approval or the configured automatic delivery path. Validate schemas, claims, HTML and action. Render the text in the frontend and persist the internal technique record separately. On accepted initial send schedule FU1. Agent 03 receives actual history plus one due sequence. On accepted FU1–3 schedule next; on accepted FU4 complete. Generate on demand to use most recent context. Never send a preview.
7. Gmail inbound ingestion pauses cold outreach immediately. Agent 04 processes newest event and full thread. Use reply_intelligence to route to reply draft, deferred reminder if requested, suppress, close or actual calendar operation. Google Calendar callbacks must be re-fed to Agent 04 with request ID and provider-confirmed event state. Do not say booked until success. Existing meeting updates must use the event ID. Never use model output alone to send an invitation or mail.

## Input contract
The included example-input files are full records. Fields are common across agents. All values are workflow-provided; reserved example.invalid addresses and sim IDs are synthetic. The actual system should pass only information relevant to the current lead.

| Object | Required for |
| --- | --- |
| identity | Stable workspace, campaign, enrollment and person identifiers; client name, role, company. IDs may be null in a preview only. |
| context | mode=preview/live, now ISO with offset, fixture flag. Actual live workflow records cannot have fixture=true. |
| person/account | Verified address, role status, domain, tier and approved contact. |
| campaign | Approved type and name, conditional event/occasion fields, offering, brief, objective, signature context, approval mode, timezone, scheduling rules and eligible experimental variant. |
| company_knowledge | Tenant-specific offering catalogue, verified claims/prices, signature/footer and sender clearance. |
| evidence/assets | IDs, source, fact or asset content, verified status and date where available. Approved asset IDs can be cited in the internal audit. |
| research | Agent 01 result.research, with source evidence and five planned stages. |
| history | Accepted provider events and inbound messages. Use provider ID AND RFC Message-ID, thread ID, subject, plain body, stage, direction, accepted time and status. Include failed and pending stages if relevant. |
| state | record version, campaign state, first_eligible, followup_eligible, sequence, due_at, min_gap_satisfied, suppression, permissions, pending/uncertain action, active reply and meeting status. Unknown is null. |
| inbound | Event ID, processing status, sender, provider and RFC Message-ID, thread, timestamp, actual latest body, callback indicator. |
| calendar | For calendar operations supply owner ID, attendee, duration, timezone, request correlation ID, existing event ID where applicable, full verified free slot list, checked_at/expires_at and actual callback status. |

## Data routing and Emailit
Agent model output is one object (without output wrapper). n8n can wrap it as output; a JSON-string wrapper must be parsed once. Normalise to the wrapper before using these mappings. Use a trusted envelope/read-only metadata record for live execution. This helper is an example n8n Code-node snippet for normalising outputs; integrate only after validation and retain the original record separately.

```javascript
return $input.all().map(item => {
  const raw = item.json.output ?? item.json;
  const output = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw new Error('Invalid agent output; expected one object');
  }
  return { json: { ...item.json, output } };
});
```

Expressions after normalisation (run only when history_draft exists):
- Subject: {{ $json.output.history_draft.Subject }}
- Database and frontend: {{ $json.output.history_draft.Body_Text }}
- Emailit HTML body: {{ $json.output.history_draft.Body_HTML }}
- Internal audit: {{ $json.output.sales_intelligence.techniques_used }}
- Approved sender, recipient, email headers and sender account come from the trusted workflow. The draft To is cross-checked with the actual eligible recipient. Map field names to your existing Emailit adapter, never send the internal JSON object as the email. Keep first-touch subject separate and actual replies on the same thread.
- HTML is only for delivery processing. Retain transiently with the approved immutable draft or restricted outbox for reliable retries, clear according to operational retention. Persist plain text for normal CRM and frontend. Keep subject, stage, IDs, source evidence, approved version, technique audit, status and outcome. If edited after approval regenerate or reverify HTML and actual technique excerpts against the final text; require matching draft hash/version.

## Scheduling and controls
Corporate defaults to day 0, 3, 7, 12, 18. Event defaults to 21, 14, 7 and 2 days before event start for initial/FU1–3; FU4 two days after event end. Occasion defaults are operator-configurable (Christmas example initial near 24 Dec, then January working-day follow-ups spaced by about a week). If date is missing or schedule is in the past, adapt in the scheduler or hold date-dependent sends for operator review. Respect business hours, timezone, holidays, sender capacity, minimum gap and reply state. No catch-up burst. Next action is a proposal, the workflow advances state based on provider acceptance and fresh CRM checks.

Required server-side checks beyond JSON Schema:
- Record, workspace, person, campaign, version, role, approval, sender/address, current contact permissions and exact stage must match. No outbound if mode != live or fixture=true; no sending null recipient. No draft from a paused/replied/closed cold enrollment. Review required means no automatic delivery. An incoming reply invalidates all unsent cold drafts.
- Validate intent/action pair. Agent 1 always has null history_draft. Draft actions require content, other actions require history_draft=null. Sequences: initial 0, FU 1–4, reply null. Verify original threading and no duplicate initial/follow-up. Use idempotency keys workspace + enrollment + stage for cold mail and workspace + inbound event ID (+ action identifier) for reply. For unknown provider acceptance reconcile before retrying. Update stage only after acceptance. Never rely on model to set external state.
- Verify sources, tenant-specific offers, approved assets, price and dates; no unsupported facts. Compare HTML and canonical plain text, validate HTML tag/attribute allowlist, escape interpolated text and check required footer. Verify exact technique excerpt occurs in Body_Text or Subject and IDs use the register. Reject any additional unsupported claims or markup before dispatch. The model can propose explanations; workflow verifies actual wording.
- For inbound: process explicit unsubscribe/spam complaint immediately as person-wide suppression and address block, hard bounce address-only; cancel pending applicable outreach. Explicit no closes cold sequence. Rejections and opt-outs do not generate additional sales messages. Any new inbound pauses first/follow-ups. Respect timing requests. Do not restart a silent final sequence.
- Calendar: require a matching current event or request ID, explicit unambiguous agreement to exact slot, current free/busy and verified owner/attendee/timezone/duration. Recheck before creating/updating, dedupe by request ID. A callback must confirm event ID/status/participants/start/end and match the pending request before setting booked or confirming. On uncertain provider outcomes reconcile. Respect opt-outs; do not infer meeting cancellation. Never execute fixture requests.
- Track per-recipient planned vs actual techniques and post-send outcomes. Compare variant results by delivered unique contacts, positive replies, held meetings, qualified opportunities and unsubscribe/complaint rates. Do not attribute causal effectiveness to a technique from one example.

## File structure and checks
Each agent folder contains System Message, User Message, JSON Schema, example input and output. Additional examples cover independent IMTEX and Christmas campaign previews, explicit opt-out and booking request. All examples are synthetic demonstrations using supplied name/company; current employment, contact address, event attendance and business need are not independently verified. No email or calendar event has been sent or created. The checked files are prompts and schema fixtures, not an installed AgentSDR feature. The HTML follows the supplied markup spec; actual Gmail/Outlook and Emailit delivery still need integration tests.
