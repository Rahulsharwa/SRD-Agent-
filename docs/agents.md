# AgentSDR's AI agents: what each one uses

This page lists every AI agent in AgentSDR: what it is for, what it reads,
which prompt and model it runs on, what it returns, where the result is kept,
and a short example. The examples are made up (no real people).

## Shared by every agent

| What | Where it comes from |
|---|---|
| **Model** | OpenRouter, with the organization's own key (BYOK). Each agent runs on a *model role* chosen in **Settings → AI models** (primary, alternative and fallback route, temperature, reasoning, output tokens). A role with no model chosen uses the organization's default model (Settings → AI provider). |
| **System prompt** | The agent's published version in **Agent Workflows** (`agent_prompt_versions`: draft → approve → publish). Publishing needs a passing fixture test and a prompt that fits every route model's context. |
| **Fixed rules** | `agents/execution-rules` (Langfuse prompt, copy in `src/lib/prompts/`) wraps every agent prompt: no invented facts, answer only through the tool. |
| **Organization knowledge** | The approved **Organization profile** (what you sell, proof points, tone), and for the CRM the Knowledge documents. |
| **Output check** | The answer must be one tool call matching the agent's schema (zod, or the V2 package's Draft-07 schemas checked with ajv), then code checks (exact quotes, technique register, identity equal to the record). A rejected answer is retried up to 3 times, told what was wrong. Near-miss enum values ("Agent 01" for 1) are corrected before the check. |
| **Tracing and cost** | Every call is traced to the organization's Langfuse project (if connected) and counted in **API Usage**. |

Code: `src/lib/agent-prompts/` (slots, frameworks, V2 package), `src/lib/imported-leads/model.ts` (`prepareLeadAgent`, the runner), `src/lib/agent-models/` (model roles).

## At a glance

| Agent (as listed in Agent Workflows) | Slot | Model role | Used for |
|---|---|---|---|
| Lead research report | `research` | Lead Research | Researching one person, once |
| Campaign email plan | `v2Research` | Lead Research | Planning one person's campaign emails; also campaign suggestions |
| First-touch writer | `v2FirstTouch` | Initial Outreach | Writing the live first email when it is due |
| Follow-up writer | `v2FollowUp` | Follow-up | Writing each live follow-up when it is due, after the one before it was sent |
| Sequence writer | `v2Sequence` | Initial Outreach | Five-email preview samples for leads a person picks (never sent) |
| CRM replies (all channels) | `reply` + CRM writers | Reply Management | Classifying replies and drafting answers in the CRM |
| Campaign reply & booking | `v2Reply` | Reply Management | Answering replies to V2 email campaigns, booking meetings |
| Discovery Strategist | `discovery` | Discovery Strategist | Suggesting Lead Discovery keywords and companies |
| AI calling agent (turned off) | (not a slot) | Gemini Live | Live WhatsApp phone calls; off in this release |

Retired slots: `outreach`, `followUp`. They only write emails for campaigns
created before V2.

**V3 in one line.** Nothing is written ahead: the First-touch writer writes
the first email when it is due, the Follow-up writer each follow-up after the
previous one was sent, and the Sequence writer only writes samples a person
asked to preview. Whether an email waits for approval is the campaign's mode.
The acceptance cases and their tests: `docs/email/v3-acceptance.md`.

---

## 1. Lead research report (`research`)

**Use case.** Before anyone writes to a person, research them once. The
report stays on the person and every campaign reuses it.

**Uses**
- Our own record of the person (`people`, `companies`).
- Apify (LinkedIn profile and posts, if connected).
- SignalHire (profile, experience, skills; the discovery pipeline passes the answer it already bought).
- Task prompt `research/lead-report`.

**Returns.** A summary, facts with numbered sources, ICP fit, temperature and
intent (each with cited evidence), a buying-signal quote, and gaps. A rating
the model cannot cite is stored as **Unknown**; "Hot" or "High" needs a quote
from an external source.

**Stored in.** `lead_research` (the person's report), shown in **Lead details → Research**.

**Code.** `src/lib/research/agent.ts`, `src/lib/research/run.ts`.

**Example**

Input (simplified):
```json
{ "contact": { "First Name": "Asha", "Company": "Kirti Engineering", "Job Title": "Head of L&D" },
  "sources": [{ "id": 1, "label": "SignalHire", "text": "Head of L&D at Kirti Engineering since 2021. Skills: training design, Cloud" }] }
```
Output (simplified):
```json
{ "summary": "Leads learning and development at Kirti Engineering since 2021.",
  "icpFit": { "value": "High", "evidence": [1] },
  "temperature": { "value": "Unknown", "evidence": [] },
  "intent": { "value": "Unknown", "evidence": [] },
  "gaps": ["No public buying signal"] }
```

---

## 2. Campaign email plan (`v2Research`, package Agent 01)

**Use case.** For each person in a V2 email campaign, decide the angle of the
first email and the four follow-ups before anything is written. Its slot also
powers the campaign builder's **Suggest with AI** (objectives, brief, step
refinement; task prompts `outreach/objective-suggest`, `outreach/campaign-strategy`,
`outreach/step-refine`). Thin or failed outside research is not a hold: the
plan is role- and account-based from the supplied name, title and company.

**Uses**
- The **V2 record** (`src/lib/outreach/v2/record.ts`), built only from trusted rows: identity, campaign context (type Corporate / Event / Occasion, event name and dates, offering, objective), the person and company, the Lead research report, the organization profile, history and state.
- The V2.0 package prompt (ten numbered sections; sections 3 and 10 are stripped at run time).
- Minimum 8,000 output tokens, 120 s per request.

**Returns.** `research_ready` with a plan for stage 0 plus follow-ups 1–4
(approach, why this person, why now, techniques), or `research_needed` /
`hold` / `stop` / `human_review` with a reason.

**Stored in.** `outreach_email_drafts` **step 0**, column `agent_output`. It
unlocks writing; it is never sent, queued or counted.

**Example**

Output (simplified):
```json
{ "agent": 1, "action": "research_ready",
  "research": { "outreach_approach": "Research-Gap Selling",
    "why_this_person": "Runs L&D for 400 engineers",
    "why_now": "Annual training plans are set in Q1" } }
```

---

## 3. First-touch writer (`v2FirstTouch`, package Agent 02)

**Use case.** Writes one person's **live first email**, when it is due (the
send worker writes it, in manual mode too; manual then waits for a person).
Also the Initial Outreach composer's first email (`writeContactFirstTouch`).

**Uses**
- The V2 record plus the step-0 plan, through the `outreach/v2-task` prompt's `firstTouch` section.
- The mandatory V3 format (`src/lib/outreach/v2/format.ts`).
- Minimum 4,000 output tokens.

**Code rules on the output.** Subject "<First name>, …"; "Dear <First name>,";
the fixed opener; an intro of at most two sentences; 2–3 bullets; one
question; the fixed closure; "All the best," + signature + footer. Checked by
`checkDraft`, again on every edit and before sending.

**Stored in.** `outreach_email_drafts` step 1, with the whole output in
`agent_output` and `versions` (strategy revision, plan, lead research) shown
as "Written from" in the email's intelligence panel.

**Example** (shortened):
```text
Subject: Asha, technology learning tracks for Kirti Engineering

Dear Asha,

I know you're incredibly busy and probably get a lot of messages, so this
will only take 60 seconds to read.

I represent ProTech Savvy; we design practitioner-led technology training
for engineering teams.

• Role-aligned tracks in AI, Cloud and Data
• Virtual, classroom or blended delivery

Would a short conversation about this be useful?

I totally understand if you're too busy to respond. Even a one- or two-line
reply will completely make my day.

All the best,
<signature>
```

---

## 4. Follow-up writer (`v2FollowUp`, package Agent 03)

**Use case.** Writes **one live follow-up at a time**, when it is due and only
after the email before it was sent (409 otherwise), from the emails actually
sent (`record.history`), on the first email's offer and thread.

**Uses**
- The V2 record with the sent history, through the `outreach/v2-task` prompt's `followUp` section.
- `FOLLOW_UP_RULES` (`src/lib/outreach/v2/format.ts`).
- Minimum 4,000 output tokens.

**Code rules on the output.** No opener or closure; 2–3 bullets, none repeated
from a sent email; FU1–3 one question; FU4 an explicit final note needing no
reply; about 50–100 words; "All the best,"; never "just checking in" or "you
missed my email"; subject "Re: " + the first email's. A follow-up whose earlier
sends lack their message ids is held for review rather than sent as a fake
reply. FU4 sent completes the sequence.

**Stored in.** `outreach_email_drafts` steps 2–5, like the first email.

---

## 5. Sequence writer (`v2Sequence`, Agent 05)

**Use case.** Writes **five-email preview samples** for one person in one run,
only for leads a person picks (up to 10 at a time). Samples are
`preview_only`: never approved, sent, or copied into a live email, and they
never change the lead. Also the Imported Leads sample for a single contact.

**Uses**
- The V2 record plus the step-0 plan; task prompt `outreach/v2-sequence-task`.
- The 33-technique register (`src/lib/agent-prompts/v2/techniques.ts`).
- Minimum 12,000 output tokens, 120 s per request.

**Code rules on the output.** Exactly five emails, one ask each, no
placeholders, figures only from approved material, no "you missed my email",
excerpts must be exact quotes. A rewrite changes one sample and keeps the
other four.

**Stored in.** `outreach_email_drafts` steps 1–5 with status `preview_only`,
keyed apart from live drafts. Shown on the campaign's **Preview** as "Sample —
not sent".

**Code.** `src/lib/outreach/v2/sequence.ts`, `engine.server.ts`, `src/lib/outreach/intelligence/`.

---

## 6. CRM replies (`reply` slot and the CRM writers)

**Use case.** When someone replies on any channel (email, LinkedIn, WhatsApp,
call notes), classify the reply, move the record's stage, and draft the
answer or the next follow-up for a person to send (or send it automatically
if the sequence allows).

**Uses**
- The conversation, the record's stage and sequence step, the sender's name, now in the organization's time zone, sequence progress.
- Knowledge documents (whole, no token cap) and the organization's draft instructions.
- Prompts `crm/classify-*`, `crm/draft-*`, `crm/referral-extract-*`, `crm/classify-call-transcript`.

**Returns.** A category (interested, pricing, objection, referral,
out-of-office, not interested, opt-out, meeting request, …), a summary, a
next action, a draft, and any referrals or a new point of contact.

**Stored in.** `crm_drafts` (with `to_email` / `cc_emails`), classification
on the record, referrals in `crm_referrals`.

**Code.** `src/lib/crm/ai/classify.ts`, `src/lib/crm/ai/draft.ts`, `src/lib/crm/drafts.ts`.

**Example**

Reply: *"Please remove me from your mailing list."*
```json
{ "category": "opt_out", "summary": "The prospect asked to be removed.",
  "nextAction": "suppress", "draft": "" }
```

---

## 7. Campaign reply & booking (`v2Reply`, package Agent 04)

**Use case.** Answers an email reply on a thread that belongs to exactly one
V2 campaign: qualifies the person, handles objections, and books, moves or
cancels meetings through the calendar gateway. Every other conversation
stays with the CRM writer above.

**Uses**
- The V2 record with the inbound message and the thread.
- Calendar gateway (`src/lib/scheduling/`: Google Calendar, Calendly, Cal.com), and only when booking mode is automatic.
- Guards that run **before** the model: Do Not Contact, suppression, stopped enrollment, opt-out wording.
- Minimum 6,000 output tokens.

**Rules.** "Booked" is said only after `scheduling/v2Verify.ts` confirms a
provider-settled booking (same request, time within 60 s, attendee, event id).
One run per inbound. If it fails, the CRM writer drafts instead, always held
for a person (`response.v2.fallback`).

**Stored in.** `crm_drafts.response` (reply and sales intelligence), `meeting_proposals`.

**Code.** `src/lib/outreach/v2/reply.server.ts`, `reply.ts`.

**Example**

Reply: *"Thursday 3pm works, send an invite."*
→ `request_booking` for Thursday 15:00, then a draft saying the invitation is
sent; "confirmed" only after the provider confirms.

---

## 8. Discovery Strategist (`discovery`)

**Use case.** In Lead Discovery, suggests new keyword combinations
(industry, position, country) and companies that fit the ICP, for a person to
approve. It never searches, spends credits or writes to the CRM itself.

**Uses**
- The campaign's current revision, the approved organization profile, CRM qualification totals, and past search history (so exhausted queries are not proposed again).
- Companies the operator typed in.

**Returns.** Keywords and companies, each with a reason and the evidence ids
it relies on, plus what is missing.

**Code.** `src/lib/discovery/strategist.ts`, `recommendation-schema.ts`.

**Example**
```json
{ "keywords": [{ "industry": "Precision Engineering", "position": "Procurement Manager",
  "country": "India", "rationale": "Close to the approved industrial ICP.", "evidence": ["profile"] }],
  "companies": [], "missingInformation": ["No buying-intent evidence supplied."] }
```

---

## 9. AI calling agent (not an Agent Workflows slot)

**Turned off in this release** (`AI_CALLING_AVAILABLE = false`, `src/lib/calls/aiCalling.ts`): it places and answers no calls. A rep's calls, the rep dialer and WhatsApp messaging still work. The rest of this section describes it as built.

**Use case.** Places or answers WhatsApp calls with a lead, from a rep's
browser or a cloud calling station, and records the outcome (booking link,
call-back, hand-off, stop).

**Uses**
- Gemini Live (`GEMINI_API_KEY` in env, trial exception), not OpenRouter.
- Prompts `calls/agent-system`, `calls/agent-brief`, `calls/tool-*`, `calls/note-*`.
- The organization's calling instructions, chosen Knowledge documents, the campaign and step instructions, and the lead's history.
- Tools: `record_outcome`, `wait_for_them`, `end_call`.

**Stored in.** `call_sessions` (outcome, transcript, recording in R2).

**Code.** `src/lib/calls/liveAgent.ts`, `src/lib/calls/aiCampaigns/`.

**Example.** The lead says *"Call me back on Monday afternoon"* →
`record_outcome { outcome: "call_back", when: "Monday afternoon", whenAt: "<Monday 15:00 as a date>" }`, and the
engine schedules the call-back.
