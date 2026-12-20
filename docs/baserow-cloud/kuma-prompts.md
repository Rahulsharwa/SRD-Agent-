# Kuma prompts: one per AgentSDR workspace

Paste each prompt into Kuma (Baserow's AI assistant) **inside the workspace
it is for**. AgentSDR reads and writes these tables by their exact names, so
the prompts ask Kuma not to rename anything. After Kuma finishes, run
**Settings → Baserow → Check structure** in AgentSDR; it lists anything Kuma
built differently, and **Fix automatically** completes it.

The prompt blocks below are generated from the app's blueprints
(`src/lib/baserow/blueprints/`, version 1) by
`bun run scripts/generate-kuma-prompts.ts`; a test fails if they drift. Edit
a blueprint, not this file. Settings → Integrations → Data sources → Baserow
shows the same prompts with a Copy button.

Common rules (included in every prompt):

- Use the table and field names exactly as written, including capitals and spaces.
- Use exactly the field types and select options given; no extra options.
- Do not add sample rows. Do not add fields that are not listed.
- The first field of each table is its primary field.
- Create tables in the order given, so links can be made.

**System fields.** Every table AgentSDR writes ends with the same block,
written out in each prompt:

- `AgentSDR ID` (single line text): the PostgreSQL id. Never edit it; a row
  whose ID is changed is ignored and restored.
- `AgentSDR Version` (number): AgentSDR's version of the row.
- `Created At` (created on), `Updated At` (last modified).

Audit Log is the only append-only table: it has only `AgentSDR ID` and
`Created At`.

**Adding rows by hand.** Leave `AgentSDR ID` and `AgentSDR Version` empty;
AgentSDR checks the row, matches it to an existing lead where the email or
LinkedIn URL is already known, and fills both in. Rows can be added by hand
in Companies, Leads, Lead Lists, Notes & Tasks, CRM Pipeline, Suppressions,
Comments, and in Campaigns and Sequence Steps as Draft. Rows added by hand in
any other table (Emails, Enrollments, Replies, Meetings, Import History,
analytics, Access) are flagged and ignored.

**Do Not Contact is about the person; Suppressions can be about one
address.** Ticking Do Not Contact, or setting Lead Status or CRM Stage to Do
not contact, stops the person: AgentSDR then sets all three plus a
Suppressions row (Scope = Person). A Suppressions row with Scope = Address
(for example a hard bounce) blocks only that address and leaves Do Not
Contact unticked, so a new address for the same lead can still be used.
Leads → Outreach Eligibility (set by AgentSDR) shows why a lead cannot be
contacted. Unticking or deleting in Baserow does **not** restart outreach; an
admin clears it in AgentSDR.

---

## 1. Workspace "AgentSDR Access"

No secrets are stored here: API keys, tokens and passwords stay encrypted in
AgentSDR. Everything here is written by AgentSDR; edits are not read back.

```text
Create a database named "Access" in this workspace with the tables below. Use
the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field.

Table "Connections":
- Name: single line text
- Provider: single select with options OpenRouter, Emailit, Gmail, Unipile, Zernio, Apify, SignalHire, EmailVerify, Apollo, Langfuse, Cal.com, Cloudflare R2, GoLogin, Baserow, Other
- Purpose: single line text
- Key Type: single select with options API key, Token, Webhook secret, Service account, OAuth, Login
- Key Hint: single line text
- Status: single select with options Connected, Failing, Rotating, Revoked, Not connected
- Default: boolean
- Last Checked At: date with time
- Last Check Result: long text
- Key Version: number (no decimals)
- Last Rotated At: date with time
- Connected By: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Team Access":
(one row per person and workspace)
- Access: single line text
- Person ID: single line text
- Person Name: single line text
- Email: email
- AgentSDR Role: single select with options Owner, Admin, Member
- Workspace Name: single line text
- Workspace ID: number (no decimals)
- Workspace Role: single select with options Admin, Builder, Editor, Commenter, Viewer, No access
- Status: single select with options Active, Invited, Removed
- Granted By: single line text
- Granted At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Workspace Registry":
- Workspace: single line text
- Purpose: single select with options Access, Leads & CRM, Campaigns & Analytics, Social Media, Other
- Connection: single line text
- Workspace ID: number (no decimals)
- Database ID: number (no decimals)
- Blueprint Version: single line text
- Structure Status: single select with options OK, Missing fields, Broken, Not checked
- Last Structure Check: date with time
- Sync Status: single select with options Synced, Behind, Paused, Failing
- Last Synced At: date with time
- Rows Used: number (no decimals)
- Row Limit: number (no decimals)
- Notes: long text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Sync Health":
(one row per synced table)
- Table: single line text
- Workspace: single line text
- Status: single select with options Healthy, Behind, Blocked, Conflicts, Failing
- Pending: number (no decimals)
- Blocked: number (no decimals)
- Conflicts: number (no decimals)
- Dead Letters: number (no decimals)
- Oldest Pending At: date with time
- Last Reconciled At: date with time
- Last Error: long text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Audit Log":
- Event: single line text
- At: date with time
- Actor: single line text
- Action: single line text
- Target Type: single line text
- Target ID: single line text
- Workspace: single line text
- Details: long text
- AgentSDR ID: single line text
- Created At: created on (date and time)
```

---

## 2. Workspace "AgentSDR Leads & CRM"

```text
Create a database named "Leads CRM" in this workspace with the tables below.
Use the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field.
Create the tables in this order: "Companies", "Lead Lists", "Import History",
"Leads", "Discovery Campaigns", "Discovered Leads", "CRM Pipeline", "Notes &
Tasks", "Suppressions", so the links can be made.

Table "Companies":
- Name: single line text
- Domain: single line text
- Website: URL
- Industry: single line text
- Company Size: single select with options 1-10, 11-50, 51-200, 201-500, 501-1000, 1001-5000, 5000+
- Location: single line text
- LinkedIn URL: URL
- Company Research: long text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Lead Lists":
(a reusable audience; one lead can be in many lists)
- List: single line text
- Description: long text
- Source: single select with options CSV import, Excel import, Google Sheet, Baserow table, Lead Discovery, API, Manual, Mixed
- Owner: single line text
- Members: number (no decimals)
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Import History":
(one row per uploaded file)
- Import: single line text
- Lead List: link to table "Lead Lists"
- Source: single select with options CSV import, Excel import, Google Sheet, Baserow table, Lead Discovery, API
- File Name: single line text
- Status: single select with options Queued, Running, Completed, Completed with issues, Failed, Cancelled
- Total Rows: number (no decimals)
- Processed: number (no decimals)
- Inserted: number (no decimals)
- Duplicates: number (no decimals)
- Invalid: number (no decimals)
- Needs Review: number (no decimals)
- Skipped Report: long text
- Column Mapping: long text
- Imported By: single line text
- Started At: date with time
- Finished At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Leads":
- Full Name: single line text
- First Name: single line text
- Last Name: single line text
- Email: email
- Email Status: single select with options Unverified, Valid, Risky, Invalid, Unknown
- Phone: phone number
- LinkedIn URL: URL
- Job Title: single line text
- Department: single line text
- Seniority: single select with options Owner, C-level, VP, Director, Manager, Senior, Entry, Unknown
- Location: single line text
- Company: link to table "Companies" (one company per lead)
- Company Website: URL
- Industry: single line text
- Lead Lists: link to table "Lead Lists" (a lead can be in several lists)
- Lead Source: single select with options CSV import, Excel import, Google Sheet, Baserow table, Lead Discovery, API, Referral, Manual
- Owner: single line text
- Tags: multiple select with no options yet
- Lead Status: single select with options New, Researching, Ready, In campaign, Replied, Interested, Meeting booked, Not interested, Do not contact, Bounced
- Do Not Contact: boolean
- Outreach Eligibility: single select with options Eligible, Person suppressed, Address suppressed, Invalid email, Verification required, Temporarily paused
- Research Status: single select with options Pending, Complete, Partial, Failed
- Research Summary: long text
- ICP Fit: single select with options Strong, Medium, Weak, Unknown
- ICP Reason: long text
- Lead Temperature: single select with options Hot, Warm, Cold, Unknown
- Buying Intent: single select with options High, Medium, Low, Unknown
- Intent Evidence: long text
- Suggested Email Angle: long text
- Research Sources: long text
- Researched At: date with time
- Current Campaign: single line text
- Last Contacted At: date with time
- Last Reply At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Discovery Campaigns":
(one row per Lead Discovery campaign; written by AgentSDR)
- Campaign: single line text
- Method: single select with options Keyword, Company, Profile
- Description: long text
- Keywords: long text
- Max Profiles: number (no decimals)
- Revision: number (no decimals)
- Approval: single select with options Draft, Awaiting approval, Approved
- Discovery Status: single select with options Not started, Queued, Running, Paused, Completed, Failed, Cancelled
- Enrichment Status: single select with options Not started, Queued, Running, Paused, Completed, Failed, Cancelled
- Research Status: single select with options Not started, Queued, Running, Paused, Completed, Failed, Cancelled
- Sync Status: single select with options Not started, Queued, Running, Paused, Completed, Failed, Cancelled
- Pipeline Paused: boolean
- Pipeline Note: long text
- Leads Found: number (no decimals)
- Leads Finished: number (no decimals)
- Leads Stopped: number (no decimals)
- Started At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Discovered Leads":
(one row per person a discovery campaign found; written by AgentSDR)
- Name: single line text
- Lead: link to table "Leads" (the person in Leads)
- Discovery Campaign: link to table "Discovery Campaigns"
- Qualification Status: single select with options Ready, Review, Missing contact (Ready: one current role and an email; Review: none or several current roles)
- Stage: single select with options Enrich, Verify, Research, Sync, Done, Stopped
- Job Title: single line text
- Company: single line text
- Location: single line text
- Headline: single line text
- Outreach Email: email
- Email 1: email
- Email 2: email
- Mobile 1: phone number
- Mobile 2: phone number
- Contact Status: single select with options Contacts found, Email only, Phone only, No contacts
- Total Emails: number (no decimals)
- Total Mobiles: number (no decimals)
- LinkedIn URL: URL
- Experience Years: number with 1 decimals
- Short Summary: long text
- Key Expertise: long text
- All Skills: long text
- Company Website: URL
- Company LinkedIn: URL
- Company Industry: single line text
- Company Size: single line text
- Company Staff Count: single line text
- Current Job Since: single line text
- Current Job Location: single line text
- Current Job Summary: long text
- Last Job Title: single line text
- Last Company: single line text
- Last Company Website: URL
- Last Company LinkedIn: URL
- Last Company Industry: single line text
- Last Job Location: single line text
- Last Job Start: single line text
- Last Job End: single line text
- Last Job Summary: long text
- Total Positions: number (no decimals)
- Current Positions: number (no decimals)
- Previous Positions: number (no decimals)
- Experience History: long text
- Education: long text
- Professional Summary: long text
- Research Hook: long text
- Research Summary: long text
- Keyword: single line text
- Search Query: single line text
- Email Checks: long text
- Enrich Status: single select with options Pending, Running, Done, Skipped, Failed, Invalid
- Verify Status: single select with options Pending, Running, Done, Skipped, Failed, Invalid
- Research Status: single select with options Pending, Running, Done, Skipped, Failed, Invalid
- Sync Status: single select with options Pending, Running, Done, Skipped, Failed, Invalid
- Stop Reason: single line text
- Last Error: long text
- SignalHire UID: single line text
- Data Source: single line text
- Source Status: single line text
- SignalHire Credits Left: number (no decimals)
- CRM Record ID: single line text
- Discovered At: date with time
- Enriched At: date with time
- Verified At: date with time
- Researched At: date with time
- Synced At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "CRM Pipeline":
- Title: single line text
- Lead: link to table "Leads"
- Pipeline: single line text
- Stage: single select with options New reply, Interested, Meeting requested, Meeting booked, Meeting done, No-show, Pilot, Customer, Not interested, Do not contact, Closed
- Category: single line text
- Subcategory: single line text
- Owner: single line text
- Next Action: single line text
- Next Action At: date with time
- Last Contacted At: date with time
- Last Reply At: date with time
- Sequence: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Notes & Tasks":
- Title: single line text
- Lead: link to table "Leads"
- Type: single select with options Note, Task, Call note
- Body: long text
- Due At: date with time
- Done: boolean
- Author: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Suppressions":
- Email: email
- Lead: link to table "Leads"
- Scope: single select with options Address, Person
- Reason: single select with options Unsubscribed, Bounced, Complained, Do not contact, Manual
- Source: single select with options Unsubscribe link, Bounce, Complaint, Reply, Leads table, CRM Pipeline, Suppressions table, AgentSDR, API
- Status: single select with options Active, Cleared
- Added By: single line text
- Added At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)
```

A row added by hand in Suppressions has no `AgentSDR ID` yet. AgentSDR
applies it by its Scope (Person: the lead with that email, or the linked
Lead, is stopped; Address: only that address is blocked), then fills the ID
in. A row without a Scope is treated as Address.

---

## 3. Workspace "AgentSDR Campaigns & Analytics"

```text
Create a database named "Campaigns" in this workspace with the tables below.
Use the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field. Leads
live in another workspace, so "Lead ID", "Lead Name", "Lead Email" and
"Company" are plain text fields, not links. Create the tables in this order:
"Campaigns", "Sequence Steps", "Enrollments", "Emails", "Replies", "Meetings",
"Comments", "Daily Analytics", "API Usage", so the links can be made.

Table "Campaigns":
- Name: single line text
- Channel: single select with options Email, LinkedIn, WhatsApp, Calling
- Status: single select with options Draft, Active, Paused, Completed, Archived
- Priority: single select with options Urgent, High, Medium, Low
- Revision: number (no decimals)
- Revision Status: single select with options Draft, Waiting approval, Approved
- Approved By: single line text
- Approved At: date with time
- Mailboxes: long text
- Audience: long text
- AI Instructions: long text
- Approval Mode: single select with options Approve every email, Approve first email, Send automatically
- Enrolled: number (no decimals)
- Sent: number (no decimals)
- Replied: number (no decimals)
- Positive Replies: number (no decimals)
- Bounced: number (no decimals)
- Unsubscribed: number (no decimals)
- Meetings Booked: number (no decimals)
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Sequence Steps":
- Step: single line text
- Campaign: link to table "Campaigns"
- Revision: number (no decimals)
- Step Number: number (no decimals)
- Type: single select with options First mail, Follow-up
- Wait Days: number (no decimals)
- Subject Template: single line text
- Body Template: long text
- Step Instructions: long text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Enrollments":
- Enrollment: single line text
- Campaign: link to table "Campaigns"
- Campaign Revision: number (no decimals)
- Lead ID: single line text
- Lead Name: single line text
- Lead Email: email
- Company: single line text
- Status: single select with options Active, Waiting approval, Completed, Replied, Paused, Stopped, Bounced, Failed
- Current Step: number (no decimals)
- Next Send At: date with time
- Mailbox: single line text
- Stopped Reason: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Emails":
- Subject: single line text
- Campaign: link to table "Campaigns"
- Enrollment: link to table "Enrollments"
- Campaign Revision: number (no decimals)
- Lead ID: single line text
- Lead Name: single line text
- Lead Email: email
- Company: single line text
- Step Number: number (no decimals)
- Type: single select with options First mail, Follow-up, Reply to lead, CRM follow-up
- Body: long text
- From: single line text
- To: single line text
- Cc: single line text
- Status: single select with options Draft, Waiting approval, Approved, Scheduled, Sending, Uncertain, Manual review, Sent, Delivered, Bounced, Failed, Cancelled
- Scheduled For: date with time
- Sent At: date with time
- Delivered At: date with time
- First Opened At: date with time
- First Clicked At: date with time
- Replied At: date with time
- Open Count: number (no decimals)
- Click Count: number (no decimals)
- Error: long text
- Provider Message ID: single line text
- Thread ID: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Replies":
- Summary: single line text
- Campaign: link to table "Campaigns"
- In Reply To: link to table "Emails"
- Lead ID: single line text
- Lead Name: single line text
- Lead Email: email
- Channel: single select with options Email, LinkedIn, WhatsApp, Call
- Subject: single line text
- Body: long text
- Received At: date with time
- Classification: single select with options Interested, Meeting request, Question, Referral, Not now, Not interested, Unsubscribe, Out of office, Bounce, Other
- Classification Reason: long text
- Answered: boolean
- Answered At: date with time
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Meetings":
- Title: single line text
- Campaign: link to table "Campaigns"
- Lead ID: single line text
- Lead Name: single line text
- Lead Email: email
- Start: date with time
- End: date with time
- Time Zone: single line text
- Status: single select with options Booked, Rescheduled, Cancelled, Done, No-show
- Join URL: URL
- Booked Via: single select with options Booking link, Reply, Call, Manual
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Comments":
- Comment: long text
- Target Type: single select with options Campaign, Lead, Email, Reply
- Target ID: single line text
- Campaign: link to table "Campaigns"
- Email: link to table "Emails"
- Reply: link to table "Replies"
- Lead ID: single line text
- Author: single line text
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Daily Analytics":
(one row per campaign, channel and day, in the organization's time zone)
- Day: single line text
- Date: date
- Campaign: link to table "Campaigns"
- Channel: single select with options Email, LinkedIn, WhatsApp, Calling, Social
- Sent: number (no decimals)
- Delivered: number (no decimals)
- Unique Opens: number (no decimals)
- Unique Clicks: number (no decimals)
- Replied: number (no decimals)
- Positive Replies: number (no decimals)
- Bounced: number (no decimals)
- Unsubscribed: number (no decimals)
- Meetings Booked: number (no decimals)
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "API Usage":
- Day: single line text
- Date: date
- Provider: single select with options OpenRouter, Emailit, Gmail, Unipile, Zernio, Apify, SignalHire, EmailVerify, Apollo, Baserow, Other
- Action: single line text
- Requests: number (no decimals)
- Errors: number (no decimals)
- Cost USD: number with 4 decimals
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)
```

AgentSDR keeps updating Daily Analytics and API Usage rows during the day
(and corrects earlier days when late events arrive), so treat them as
read-only. Their IDs are `daily:<campaign>:<channel>:<date>` and
`usage:<provider>:<action>:<date>`.

---

## 4. Workspace "Social Media"

This workspace already exists and works; **do not ask Kuma to rebuild it**.
The n8n workflow owns the content table ("Social_Assets": Asset ID, Content
Title, Content Campaign, and caption / hashtag / CTA / media fields per
platform). AgentSDR only writes the approval fields and, if configured, a
Dispatches table. The field names below are the defaults in
`src/lib/social/mapping.ts`; Settings → Social → Baserow can map others.

If the approval fields are missing from the content table, add them:

```text
In the table "Social_Assets", add these fields and change nothing else (no
renames, no extra fields, no sample rows):
- Approval Status: single line text
- Approval Feedback: long text
- Approved By: single line text
- Approved At: date with time
- Content Updated At: date with time
- Publish Status: single line text
```

Optional Dispatches table (one row per platform post, upserted by Dispatch ID):

```text
Create a table named "Dispatches" in the same database as "Social_Assets". Use
the field names exactly as written, no extra fields, no sample rows. The first
field listed is the primary field.
- Dispatch ID: single line text
- Asset ID: single line text
- Content Record ID: number (no decimals)
- Platform: single line text
- Account ID: single line text
- Approved At: date with time
- Scheduled For: date with time
- Publish Status: single line text
- Zernio Post ID: single line text
- Platform Post ID: single line text
- Published At: date with time
- Post URL: URL
- Last Error: long text
- Retry Count: number (no decimals)
- Last Attempt At: date with time
```

Social keeps its own identities (`Asset ID`, `Dispatch ID`) instead of
`AgentSDR ID`. Social analytics stay in PostgreSQL.

Status and platform fields are plain text on purpose: AgentSDR writes the
labels from `src/lib/social/contract.ts` (`REVIEW_STATUS_LABEL`: Waiting
Approval, Approved, Changes Requested, Rejected; `DISPATCH_STATUS_LABEL`:
Waiting Approval, Scheduled, Publishing, Published, Failed, Cancelled), and
the current Social code accepts text, long text or date fields here.

---

## 5. Template for a future workspace

```text
Create a database named "<Database name>" in this workspace with the tables
below. Use the table and field names exactly as written (same capitals and
spaces), exactly the field types and select options given, no extra fields,
no extra options and no sample rows. The first field listed is the primary
field. Create the tables in this order: <Table A>, <Table B>, … so the links
can be made.

Table "<Table name>":
- <Field name>: <type: single line text | long text | email | URL | phone number |
  number (no decimals) | number with N decimals | boolean | date | date with time |
  single select with options A, B | multiple select with options A, B |
  link to table "<Table>" | created on | last modified>
- AgentSDR ID: single line text
- AgentSDR Version: number (no decimals)
- Created At: created on (date and time)
- Updated At: last modified (date and time)
```

Every table AgentSDR writes needs these four system fields (an append-only
log: `AgentSDR ID` and `Created At` only). Say in the blueprint whether
customers may add rows by hand.
