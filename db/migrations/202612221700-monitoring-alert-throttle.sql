-- When the operator was last emailed about a check (src/lib/monitoring/alerts.ts):
-- at most one alert email per check every hour, across instances.
ALTER TABLE monitoring_checks ADD COLUMN IF NOT EXISTS last_alerted_at timestamptz;
