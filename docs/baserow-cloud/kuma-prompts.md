# Kuma prompts: one per AgentSDR workspace

Paste each prompt into Kuma (Baserow's AI assistant) **inside the workspace
it is for**. AgentSDR reads and writes these tables by their exact names, so
the prompts ask Kuma not to rename anything. After Kuma finishes, run
**Settings → Baserow → Check structure** in AgentSDR; it lists anything Kuma
built differently, and **Fix automatically** completes it.

Once Phase 1 is built, these prompts come from the app's blueprints
(`src/lib/baserow/blueprints/`); this file is the first version of them.

Common rules (included in every prompt):

- Use the table and field names exactly as written, including capitals and spaces.
- Use exactly the field types and select options given; no extra options.
- Do not add sample rows. Do not add fields that are not listed.
- The first field of each table is its primary field.

---

## 1. Workspace "AgentSDR Access & Keys"

```text
Create a database named "Access" in this workspace with the tables below.
Use the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field.

Table "API Keys":
- Name: single line text
- Provider: single select with options OpenRouter, Emailit, Gmail, Unipile, Zernio, Apify, SignalHire, EmailVerify, Apollo, Langfuse, Cal.com, Cloudflare R2, GoLogin, Baserow, Other
- Key Type: single select with options API key, Token, Webhook secret, Service account JSON, OAuth client, Password
- Value: long text
- Organization ID: single line text
- Environment: single select with options Production, Test
- Status: single select with options Active, Rotating, Revoked
- Last Checked At: date with time
- Last Check Result: long text
- Expires At: date
- Owner: single line text
- Notes: long text
- Updated At: last modified (date and time)

Table "Baserow Accounts":
- Account Email: email
- Password: single line text
- Purpose: single select with options AgentSDR service, Admin, Team member
- Workspaces: multiple select with options Access & Keys, Leads & CRM, Campaigns & Analytics, Social Media
- Role: single select with options Admin, Builder, Editor, Commenter, Viewer
- Person: single line text
- Status: single select with options Active, Disabled
- Created At: created on (date and time)
- Notes: long text

Table "Team Access":
- Person: single line text
- Email: email
- AgentSDR Role: single select with options Owner, Admin, Member
- Workspaces: multiple select with options Access & Keys, Leads & CRM, Campaigns & Analytics, Social Media
- Can See Keys: boolean
- Status: single select with options Active, Removed
- Added By: single line text
- Added At: created on (date and time)

Table "Workspace Registry":
- Workspace: single line text
- Purpose: single select with options Access & Keys, Leads & CRM, Campaigns & Analytics, Social Media, Other
- Workspace ID: number (no decimals)
- Database ID: number (no decimals)
- Blueprint Version: single line text
- Structure Status: single select with options OK, Missing fields, Broken, Not checked
- Last Structure Check: date with time
- Notes: long text

Table "Audit Log":
- Event: single line text
- At: date with time
- Actor: single line text
- Workspace: single line text
- Table: single line text
- Row ID: number (no decimals)
- Details: long text
```

---

## 2. Workspace "AgentSDR Leads & CRM"

```text
Create a database named "Leads CRM" in this workspace with the tables below.
Use the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field.
Create "Companies" and "Lead Lists" before "Leads" so the links can be made.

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
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Lead Lists":
- List: single line text
- Source: single select with options CSV import, Excel import, Google Sheet, Baserow table, Lead Discovery, API, Manual
- File Name: single line text
- Total Rows: number (no decimals)
- Imported: number (no decimals)
- Skipped: number (no decimals)
- Skipped Report: long text
- Column Mapping: long text
- Imported By: single line text
- Imported At: date with time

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
- Lead List: link to table "Lead Lists"
- Lead Source: single select with options CSV import, Excel import, Google Sheet, Baserow table, Lead Discovery, API, Referral, Manual
- Owner: single line text
- Tags: multiple select with no options yet
- Lead Status: single select with options New, Researching, Ready, In campaign, Replied, Interested, Meeting booked, Not interested, Do not contact, Bounced
- Do Not Contact: boolean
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
- Updated At: last modified (date and time)

Table "Notes & Tasks":
- Title: single line text
- Lead: link to table "Leads"
- Type: single select with options Note, Task, Call note
- Body: long text
- Due At: date with time
- Done: boolean
- Author: single line text
- Created At: created on (date and time)

Table "Suppressions":
- Email: email
- Reason: single select with options Unsubscribed, Bounced, Complained, Do not contact, Manual
- Source: single line text
- Added At: date with time
```

---

## 3. Workspace "AgentSDR Campaigns & Analytics"

```text
Create a database named "Campaigns" in this workspace with the tables below.
Use the table and field names exactly as written (same capitals and spaces),
exactly the field types and select options given, no extra fields, no extra
options and no sample rows. The first field listed is the primary field.
Leads live in another workspace, so "Lead ID", "Lead Name", "Lead Email" and
"Company" are plain text fields, not links. Create "Campaigns" first, then
"Sequence Steps", then "Enrollments", then "Emails", so the links can be made.

Table "Campaigns":
- Name: single line text
- Channel: single select with options Email, LinkedIn, WhatsApp, Calling
- Status: single select with options Draft, Active, Paused, Completed, Archived
- Priority: single select with options Urgent, High, Medium, Low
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
- Created At: created on (date and time)
- Updated At: last modified (date and time)

Table "Sequence Steps":
- Step: single line text
- Campaign: link to table "Campaigns"
- Step Number: number (no decimals)
- Type: single select with options First mail, Follow-up
- Wait Days: number (no decimals)
- Subject Template: single line text
- Body Template: long text
- Step Instructions: long text
- AgentSDR ID: single line text

Table "Enrollments":
- Enrollment: single line text
- Campaign: link to table "Campaigns"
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
- Updated At: last modified (date and time)

Table "Emails":
- Subject: single line text
- Campaign: link to table "Campaigns"
- Enrollment: link to table "Enrollments"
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
- Status: single select with options Draft, Waiting approval, Approved, Scheduled, Sending, Sent, Bounced, Failed, Cancelled
- Scheduled For: date with time
- Sent At: date with time
- Opened: boolean
- Clicked: boolean
- Error: long text
- Provider Message ID: single line text
- Thread ID: single line text
- AgentSDR ID: single line text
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

Table "Comments":
- Comment: long text
- Campaign: link to table "Campaigns"
- Lead ID: single line text
- About: single select with options Lead, Email, Reply, Campaign
- Author: single line text
- Created At: created on (date and time)

Table "Daily Analytics":
- Day: single line text
- Date: date
- Campaign: link to table "Campaigns"
- Channel: single select with options Email, LinkedIn, WhatsApp, Calling, Social
- Sent: number (no decimals)
- Delivered: number (no decimals)
- Opened: number (no decimals)
- Clicked: number (no decimals)
- Replied: number (no decimals)
- Positive Replies: number (no decimals)
- Bounced: number (no decimals)
- Unsubscribed: number (no decimals)
- Meetings Booked: number (no decimals)

Table "API Usage":
- Day: single line text
- Date: date
- Provider: single select with options OpenRouter, Emailit, Gmail, Unipile, Zernio, Apify, SignalHire, EmailVerify, Apollo, Baserow, Other
- Action: single line text
- Requests: number (no decimals)
- Errors: number (no decimals)
- Cost USD: number with 4 decimals
```

---

## 4. Template for a future workspace

```text
Create a database named "<Database name>" in this workspace with the tables
below. Use the table and field names exactly as written (same capitals and
spaces), exactly the field types and select options given, no extra fields,
no extra options and no sample rows. The first field listed is the primary
field. Create linked tables before the tables that link to them.

Table "<Table name>":
- <Field name>: <type: single line text | long text | email | URL | phone number |
  number (no decimals) | number with N decimals | boolean | date | date with time |
  single select with options A, B | multiple select with options A, B |
  link to table "<Table>" | created on | last modified>
- AgentSDR ID: single line text
```

Every table AgentSDR writes needs an `AgentSDR ID` field; it is how the app
finds the row again without creating a duplicate.
