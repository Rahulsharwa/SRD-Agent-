/**
 * Which tables belong to an organization, and how. The one list that the
 * scope migration (scripts/add-organization-scope.ts), the scope audit
 * (scripts/check-organization-scope.ts) and the isolation tests all read, so
 * they cannot disagree. Pure data — safe to import anywhere.
 *
 * A table is here when it holds an organization's data and either has no
 * NOT NULL path to a scoped parent, or is read often enough without its
 * parent that filtering it directly matters. Tables not listed are either
 * children that inherit scope through a NOT NULL foreign key to a listed
 * table (they are named in `INHERITED`), or genuinely global (`GLOBAL`).
 *
 * Live-only legacy tables with no code (crm_linkedin_*, campaign_members,
 * crm_lead_events, _category_map, the channel audit) are
 * deliberately left alone: nothing reads or writes them.
 */

export type ScopedTable = {
  table: string;
  /** organization_id, or "organizationId" on the ex-Prisma LinkedIn tables. */
  column: string;
};

const snake = (table: string): ScopedTable => ({ table, column: "organization_id" });
const pascal = (table: string): ScopedTable => ({ table, column: "organizationId" });

export const SCOPED_TABLES: readonly ScopedTable[] = [
  // Lead database
  snake("people"),
  snake("companies"),
  snake("entity_columns"),
  snake("import_runs"),
  snake("lead_identities"),
  snake("lead_duplicate_reviews"),
  snake("lead_lists"),
  snake("lead_list_memberships"),
  snake("import_chunks"),
  snake("email_events"),
  snake("email_engagement"),
  snake("campaign_daily_metrics"),
  snake("api_usage_daily"),
  // Prospecting / qualification
  snake("campaigns"),
  snake("targeted_domains"),
  // Email outreach
  snake("outreach_mailboxes"),
  snake("outreach_suppression_list"),
  snake("outreach_campaigns"),
  snake("outreach_email_drafts"),
  snake("outreach_generation_jobs"),
  snake("outreach_generation_job_items"),
  // Research intelligence (ADR-006)
  snake("lead_research"),
  // CRM
  snake("crm_pipelines"),
  snake("crm_records"),
  snake("crm_conversations"),
  snake("crm_events"),
  snake("crm_identity_exceptions"),
  snake("crm_sequences"),
  snake("crm_sequence_runs"),
  snake("crm_knowledge_documents"),
  snake("crm_jobs"),
  snake("crm_meetings"),
  snake("meeting_proposals"),
  snake("crm_referrals"),
  snake("crm_board_views"),
  // Legacy email CRM (Master Inbox)
  snake("crm_leads"),
  snake("crm_notes"),
  snake("crm_tasks"),
  snake("crm_webhook_events"),
  // Tables (grid)
  snake("grid_folders"),
  snake("grid_workbooks"),
  snake("grid_tables"),
  snake("grid_providers"),
  snake("agent_workflow_versions"),
  snake("organization_profile_versions"),
  snake("api_usage_events"),
  snake("agent_model_versions"),
  snake("agent_prompt_versions"),
  snake("agent_prompt_runs"),
  snake("imported_lead_verifications"),
  snake("initial_outreach_emails"),
  snake("initial_outreach_settings"),
  snake("initial_research_approvals"),
  snake("lead_discovery_searches"),
  snake("discovery_campaigns"),
  snake("discovery_config_versions"),
  snake("discovery_executions"),
  snake("discovery_identities"),
  snake("discovery_identity_keys"),
  snake("discovery_batches"),
  snake("discovery_checkpoints"),
  snake("discovery_attributions"),
  snake("discovery_search_identities"),
  snake("discovery_search_history"),
  snake("discovery_recommendation_sets"),
  snake("discovery_leads"),
  // Sending rules
  snake("channel_settings"),
  // Public API keys
  snake("api_keys"),
  // Calling and WhatsApp
  snake("call_campaigns"),
  snake("call_sessions"),
  snake("calling_proxies"),
  snake("calling_stations"),
  snake("call_messages"),
  snake("station_message_jobs"),
  snake("whatsapp_accounts"),
  snake("whatsapp_campaigns"),
  // Retired module switch (src/lib/retired/modules.ts); table kept
  snake("organization_modules"),
  // Baserow connections (src/lib/baserow/schema.ts)
  snake("baserow_quota_groups"),
  snake("baserow_connections"),
  snake("baserow_workspaces"),
  snake("baserow_credential_versions"),
  snake("baserow_tables"),
  snake("baserow_fields"),
  snake("baserow_schema_migrations"),
  // Baserow sync (Phase 7)
  snake("baserow_row_map"),
  snake("baserow_field_backups"),
  snake("baserow_sync_outbox"),
  snake("baserow_sync_conflicts"),
  snake("baserow_rate_slots"),
  snake("baserow_reconcile_cursors"),
  // Audit trail (src/lib/audit/schema.ts)
  snake("audit_events"),
  snake("outreach_campaign_revisions"),
  snake("outreach_send_attempts"),
  // Social Media (src/lib/social/schema.ts)
  snake("social_settings"),
  snake("social_accounts"),
  snake("social_reviews"),
  snake("social_dispatches"),
  snake("social_outbox"),
  snake("social_webhook_events"),
  snake("social_analytics_snapshots"),
  // LinkedIn (ex-Prisma, camelCase columns)
  pascal("LinkedInAccount"),
  pascal("Campaign"),
  pascal("Lead"),
  pascal("Connection"),
  pascal("Message"),
  pascal("SearchBatch"),
  pascal("WebhookEvent"),
];

/** Children scoped through a NOT NULL foreign key to a scoped table. */
export const INHERITED: Readonly<Record<string, string>> = {
  qualification_jobs: "campaigns",
  outreach_leads: "outreach_campaigns",
  outreach_emails: "outreach_leads",
  outreach_mailbox_queue: "outreach_mailboxes",
  outreach_emailit_connections: "outreach_mailboxes",
  crm_settings: "crm_pipelines",
  crm_subcategories: "crm_pipelines",
  crm_person_contact_policies: "people",
  crm_conversation_messages: "crm_conversations",
  crm_classifications: "crm_records",
  crm_sequence_versions: "crm_sequences",
  crm_sequence_steps: "crm_sequence_versions",
  crm_subcategory_sequence_assignments: "crm_subcategories",
  crm_record_sequence_overrides: "crm_records",
  crm_sequence_step_runs: "crm_sequence_runs",
  crm_drafts: "crm_records",
  crm_send_attempts: "crm_drafts",
  crm_knowledge_document_versions: "crm_knowledge_documents",
  crm_draft_knowledge_citations: "crm_drafts",
  crm_messages: "crm_leads",
  crm_lead_ccs: "crm_leads",
  crm_email_drafts: "crm_leads",
  grid_columns: "grid_tables",
  grid_rows: "grid_tables",
  grid_jobs: "grid_tables",
  grid_cell_runs: "grid_tables",
  grid_provider_credentials: "grid_providers",
  call_campaign_contacts: "call_campaigns",
  call_campaign_stations: "call_campaigns",
  call_campaign_step_runs: "call_campaign_contacts",
  whatsapp_chats: "whatsapp_accounts",
  whatsapp_messages: "whatsapp_chats",
  whatsapp_campaign_accounts: "whatsapp_campaigns",
  whatsapp_campaign_leads: "whatsapp_campaigns",
  whatsapp_campaign_sends: "whatsapp_campaign_leads",
  CampaignAccount: "Campaign",
  SearchQuery: "SearchBatch",
  SearchResult: "SearchQuery",
};

/** Shared by every organization: public reference data, fixed system rows, job logs. */
export const GLOBAL: readonly string[] = [
  "domains",
  "clean_domains",
  "crm_categories",
  // Legacy Master Inbox lead statuses; nothing writes them now, but
  // crm_leads.current_status_key still references them.
  "crm_status_config",
  "JobRun",
  "JobLog",
  // The scheduler's slot claims; a per-organization job names its
  // organization in `job` (src/lib/scheduler/schema.ts).
  "scheduled_job_runs",
  // Engine monitoring (src/lib/monitoring/schema.ts): background loops' beats,
  // and each check's current result (organization_id names the organization a
  // check is about, null for the platform's own); read by the platform
  // operator, and by an organization's admins for their own rows only.
  "worker_heartbeats",
  "monitoring_checks",
  // Backups and restore drills of the database server, recorded by its
  // pgBackRest scripts (docker/postgres/); platform-wide.
  "database_backups",
  // Phase 12 (scripts/create-recovery-offboarding-tables.ts): the recovery
  // hold after a restore, and organization deletion jobs. A deletion job names
  // its organization without a foreign key so it outlives it; only the
  // platform operator reads these.
  "recovery_holds",
  "tenant_deletion_jobs",
  "tenant_deletion_resources",
  // The schema migrations applied after the fresh-install snapshot
  // (scripts/db/migrate.ts); platform-wide, never organization data.
  "schema_migrations",
];

/**
 * Uniques that held "per workspace" and now hold per organization. The
 * per-org index is added first; the global one is dropped only in the
 * contract step, once no code's ON CONFLICT targets it.
 *
 * Provider identities stay globally unique on purpose — a Unipile account,
 * LinkedIn id, Gmail mailbox or provider message id belongs to exactly one
 * organization, and inbound webhooks find the organization through them.
 */
export const PER_ORG_UNIQUES: readonly { table: string; name: string; global: string; definition: string }[] = [
  { table: "people", name: "people_org_email_uq", global: "people_email_uq", definition: "(organization_id, lower(email)) WHERE email IS NOT NULL" },
  { table: "people", name: "people_org_linkedin_url_uq", global: "people_linkedin_url_uq", definition: "(organization_id, linkedin_url) WHERE linkedin_url IS NOT NULL" },
  { table: "companies", name: "companies_org_domain_uq", global: "companies_domain_key", definition: "(organization_id, domain)" },
  { table: "entity_columns", name: "entity_columns_org_entity_key_uq", global: "entity_columns_entity_key_uq", definition: "(organization_id, entity, key)" },
  { table: "outreach_suppression_list", name: "outreach_suppression_org_email_uq", global: "outreach_suppression_list_email_key", definition: "(organization_id, email)" },
  { table: "crm_pipelines", name: "crm_pipelines_org_name_uq", global: "crm_pipelines_name_uq", definition: "(organization_id, name)" },
  { table: "crm_pipelines", name: "crm_pipelines_org_one_default_uq", global: "crm_pipelines_one_default_uq", definition: "(organization_id) WHERE is_default IS TRUE" },
  { table: "grid_providers", name: "grid_providers_org_key_uq", global: "grid_providers_key_key", definition: "(organization_id, key)" },
  { table: "targeted_domains", name: "targeted_domains_org_domain_uq", global: "targeted_domains_domain_key", definition: "(organization_id, domain)" },
  { table: "crm_leads", name: "crm_leads_org_email_uq", global: "crm_leads_email_key", definition: "(organization_id, email)" },
  { table: "lead_identities", name: "lead_identities_org_type_value_uq", global: "lead_identities_type_value_key", definition: "(organization_id, type, value) WHERE type IN ('email', 'linkedin')" },
  { table: "lead_duplicate_reviews", name: "lead_duplicate_reviews_org_person_reason_uq", global: "lead_duplicate_reviews_person_id_reason_key", definition: "(organization_id, person_id, reason)" },
  { table: "outreach_campaign_revisions", name: "outreach_campaign_revisions_org_campaign_revision_uq", global: "outreach_campaign_revisions_campaign_id_revision_key", definition: "(organization_id, campaign_id, revision)" },
  { table: "outreach_send_attempts", name: "outreach_send_attempts_org_email_attempt_uq", global: "outreach_send_attempts_email_id_attempt_key", definition: "(organization_id, email_id, attempt)" },
  // Baserow (scripts/create-baserow-connection-tables.ts, create-baserow-registry-tables.ts): never global; `global` names the plain unique that must not appear.
  { table: "baserow_connections", name: "baserow_connections_org_name_uq", global: "baserow_connections_name_key", definition: "(organization_id, lower(name)) WHERE disconnected_at IS NULL" },
  { table: "baserow_connections", name: "baserow_connections_org_one_default_uq", global: "baserow_connections_one_default_uq", definition: "(organization_id) WHERE is_default" },
  { table: "baserow_connections", name: "baserow_connections_org_provider_key_uq", global: "baserow_connections_provider_key_key", definition: "(organization_id, provider_key)" },
  { table: "baserow_quota_groups", name: "baserow_quota_groups_org_name_uq", global: "baserow_quota_groups_name_key", definition: "(organization_id, lower(name))" },
  { table: "baserow_workspaces", name: "baserow_workspaces_org_purpose_uq", global: "baserow_workspaces_purpose_key", definition: "(organization_id, purpose) WHERE purpose <> 'custom'" },
  { table: "baserow_credential_versions", name: "baserow_credential_versions_org_connection_version_uq", global: "baserow_credential_versions_connection_id_version_key", definition: "(organization_id, connection_id, version)" },
  { table: "baserow_tables", name: "baserow_tables_org_workspace_key_uq", global: "baserow_tables_workspace_id_key_key", definition: "(organization_id, workspace_id, key)" },
  { table: "baserow_fields", name: "baserow_fields_org_table_key_uq", global: "baserow_fields_table_id_key_key", definition: "(organization_id, table_id, key)" },
  { table: "baserow_schema_migrations", name: "baserow_schema_migrations_one_running_uq", global: "baserow_schema_migrations_workspace_id_key", definition: "(organization_id, workspace_id) WHERE status = 'running'" },
  { table: "baserow_row_map", name: "baserow_row_map_org_table_entity_uq", global: "baserow_row_map_table_id_entity_id_key", definition: "(organization_id, table_id, entity_id)" },
  { table: "baserow_row_map", name: "baserow_row_map_org_table_row_uq", global: "baserow_row_map_table_id_baserow_row_id_key", definition: "(organization_id, table_id, baserow_row_id) WHERE baserow_row_id IS NOT NULL" },
  { table: "baserow_field_backups", name: "baserow_field_backups_org_migration_row_uq", global: "baserow_field_backups_migration_id_baserow_row_id_key", definition: "(organization_id, migration_id, baserow_row_id)" },
  { table: "baserow_rate_slots", name: "baserow_rate_slots_org_group_slot_uq", global: "baserow_rate_slots_quota_group_id_slot_key", definition: "(organization_id, quota_group_id, slot)" },
  { table: "baserow_reconcile_cursors", name: "baserow_reconcile_cursors_org_table_uq", global: "baserow_reconcile_cursors_table_id_key", definition: "(organization_id, table_id)" },
  { table: "lead_lists", name: "lead_lists_org_name_uq", global: "lead_lists_name_key", definition: "(organization_id, lower(btrim(name)))" },
  { table: "lead_list_memberships", name: "lead_list_memberships_org_list_person_uq", global: "lead_list_memberships_list_id_person_id_key", definition: "(organization_id, list_id, person_id)" },
  { table: "email_events", name: "email_events_org_provider_event_uq", global: "email_events_provider_provider_event_id_key", definition: "(organization_id, provider, provider_event_id)" },
  { table: "campaign_daily_metrics", name: "campaign_daily_metrics_org_campaign_channel_day_uq", global: "campaign_daily_metrics_campaign_id_channel_day_key", definition: "(organization_id, campaign_id, channel, day)" },
  { table: "api_usage_daily", name: "api_usage_daily_org_day_provider_action_uq", global: "api_usage_daily_day_provider_action_key", definition: "(organization_id, day, provider, action)" },
  { table: "baserow_sync_outbox", name: "baserow_sync_outbox_org_table_entity_uq", global: "baserow_sync_outbox_table_id_entity_id_key", definition: "(organization_id, table_id, entity_id)" },
];

/** Live tables no code reads or writes (legacy imports and one-off audits); left as they are. */
export const LEGACY_UNUSED: readonly string[] = [
  // Prisma's migration ledger from before the move to Drizzle; only in
  // databases that came from that era.
  "_prisma_migrations",
  "campaign_members",
  "crm_lead_events",
  "crm_linkedin_leads",
  "crm_linkedin_accounts",
  "crm_linkedin_messages",
  "crm_linkedin_lead_events",
  "crm_sequence_channel_migration_audit",
  "_category_map",
];

/** Better Auth's own tables (src/lib/auth/schema.ts) — the tenancy itself, not tenant data. */
export const AUTH_TABLES: readonly string[] = [
  "users",
  "sessions",
  "accounts",
  "verifications",
  "organizations",
  "members",
  "invitations",
  "teams",
  "team_members",
  // OAuth provider for MCP clients (scripts/create-oauth-provider-tables.ts)
  "jwks",
  "oauth_clients",
  "oauth_resources",
  "oauth_client_resources",
  "oauth_refresh_tokens",
  "oauth_access_tokens",
  "oauth_consents",
  "oauth_client_assertions",
];
