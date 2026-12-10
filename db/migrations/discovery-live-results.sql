ALTER TABLE public.discovery_executions
  DROP CONSTRAINT discovery_executions_mode_check,
  ADD CONSTRAINT discovery_executions_mode_check CHECK (
    mode = 'fixture' OR (mode = 'live_recovery' AND status = 'completed')
  );
