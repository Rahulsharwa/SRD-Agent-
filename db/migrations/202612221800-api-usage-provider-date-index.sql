-- migrate:no-transaction
-- Model spend across every organization this month (PLATFORM_MONTHLY_AI_CAP_USD,
-- src/lib/api-usage/budgets.ts platformMonthSpend, and its monitoring check)
-- filters by provider and date without an organization; every other index
-- here starts with organization_id.
CREATE INDEX CONCURRENTLY IF NOT EXISTS api_usage_events_provider_date_idx
  ON api_usage_events (provider, occurred_at);
