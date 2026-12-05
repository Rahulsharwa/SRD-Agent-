# Campaign Intelligence implementation plan

| Existing architecture | Gap | Planned extension |
| --- | --- | --- |
| People picker, workspace scoped People/CRM, Baserow Imported Leads, saved Discovery criteria | Picker stops after 100 results and outbound selection comes from separate source screens | Use paged filters and server-resolved bulk selection. Resolve Baserow records to canonical People. Use saved Discovery criteria as a filter for stored leads because Discovery currently stores criteria rather than provider results. |
| Campaign and enrollment schemas, sequence and approval APIs | No strategy version or per-recipient draft state | Add JSON columns to existing campaign and enrollment tables. Save strategy revisions and a bounded draft history. |
| Published Research, Initial Outreach, Follow-up, and Reply prompts, approved Organization Intelligence, structured inference, API usage | Shared campaign templates skip agent context | Reuse the agent runner with evidence and approved strategy. Render canonical email HTML from validated text. |
| Campaign detail, wizard, sequence editor, activity and provider settings | No per-lead AI preview or launch readiness view | Add Intelligence and Review & Launch to campaign detail. Keep existing template and provider controls. |
| Daily queue, provider claim, reconciliation, reply and opt-out processing | Fixed templates can send without personalized approval | Use the existing worker for automatic drafts at send time. For manual mode require a current approved version. Keep the claim and final recipient checks. |

The existing campaign People route gains pagination and bulk selection. A campaign intelligence endpoint manages strategy and draft revisions, AI generation, review and launch readiness. The campaign mutation route guards launch for AI campaigns. Database changes extend `outreach_campaigns` and `outreach_leads`, leaving existing campaign, message, and scheduling identities intact.

Acceptance covers cross-page and cross-workspace selection, approval invalidation after input changes, lead-specific content with evidence, independently regenerated subject and body, reviewed and automatic execution, provider and unsubscribe validation, duplicate prevention, reply and suppression regression, and Baserow reconciliation.

## Operating the feature

- In a draft campaign, add recipients in **Leads → Add People**. All-matching selections are bounded to 5,000 People results or 200 Baserow records per submission. Saved Discovery criteria filter contacts already stored in People.
- In **Intelligence**, suggest or write a brief and sequence, save a version, then approve it. Approve the current sequence in the existing Emailit settings when using Emailit. Record recipient permission in the lead's activity panel.
- Select a lead and step to see the current draft and its evidence. For Baserow contacts, run Lead Research and approve its sources in Imported Leads before using research details. People and CRM contacts without an approved research record use stored contact facts and existing interactions. Editing an email or regenerating one field creates a new unapproved version.
- In **Review & Launch**, check exclusions, the mailbox schedule and the AI estimate. The estimate uses catalog prices and an assumed token count, so actual costs depend on context, retries, and provider pricing. Manual mode queues approved current steps. Follow-up previews can need a fresh approval after a previous step sends because actual history has changed. Automatic mode generates missing drafts when the existing scheduler reaches eligible recipients.
- Linked Baserow leads sync into the optional **Campaign Outreach History** long text field. Use **Sync Baserow history** from a selected preview to retry a failed update. Set the public HTTPS app origin used in unsubscribe links.
- Apply `scripts/add-campaign-intelligence.ts` to existing databases. No new tables or scheduler are required.

## Research from the campaign preview

Open **Builder → Preview**, select an enrolled lead, and use **Research lead** or **Refresh research** below the evidence. The panel shows research confidence, verification, freshness, and source links. Workspace integration managers can approve or reject the current version for a People or CRM contact. Baserow contacts are reviewed in Imported Leads. Rejected or expired research cannot qualify an email for automatic sending.

On existing installations, apply `scripts/add-research-intelligence.ts` before opening the new research panel. Research runs use the published Lead Research prompt and the workspace's configured research and email verification integrations.
