# Phase 3 Stage 0 baseline

- Audited branch: main. Baseline commit: `5089992`.
- Recorded baseline checks: 1,702 passing tests, zero failed. TypeScript and `git diff --check` passed.
- Existing local research changes include the research route, preview components, research service, research test additions, agent instructions and Campaign Intelligence documentation. Those changes are outside both Phase 3 checkpoints.

## Reuse and boundaries

- Lead Discovery currently saves search criteria in `lead_discovery_searches`. The campaign audience picker consumes those saved criteria. Keep that contract and distinguish saved criteria from a discovery campaign.
- Reuse the workspace auth context, navigation, Drizzle schema registry, migration runner pattern, internal scheduler, provider settings, Agent Configurator, API usage ledger and Lead Research Agent. Stage 1 stores and approves discovery configuration only.
- Baserow is authoritative for linked professional business records and confirmed corrections. PostgreSQL People stores the operational identity and a projection used in AgentSDR. PostgreSQL CRM owns workflow state, conversations, approvals, jobs and outreach. Existing legacy records without a Baserow link remain operational and require review before linking.
- Stage 7 will resolve linked records by workspace, Baserow table reference and row ID, preserve confirmed corrections, and reconcile confirmed writes back to the PostgreSQL projection. Provider data is evidence for proposed changes. Stages 0 and 1 perform no synchronization or provider operations.
- Stage 2 will establish shared identity, budget and durable execution before the discovery methods run. Discovery never automatically enrolls outreach leads or sends messages.
