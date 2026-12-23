-- AgentSDR database schema — GENERATED, do not edit by hand.
--
-- Regenerate with `bun run db:schema:dump` after applying a migration;
-- apply to an empty database with `bun run db:setup`.
-- The migrations that built it, in order, are in scripts/ (see CLAUDE.md).

--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA IF NOT EXISTS public;

--
-- Name: AccountStatus; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."AccountStatus" AS ENUM (
    'CONNECTED',
    'DISCONNECTED'
);

--
-- Name: CampaignStatus; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."CampaignStatus" AS ENUM (
    'ACTIVE',
    'PAUSED'
);

--
-- Name: CampaignType; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."CampaignType" AS ENUM (
    'REGULAR',
    'PERSONAL'
);

--
-- Name: LeadStatus; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."LeadStatus" AS ENUM (
    'PENDING',
    'REQUEST_SENT',
    'CONNECTED',
    'ACCEPT_MESSAGE_SENT',
    'FOLLOW_UP_1_SENT',
    'FOLLOW_UP_2_SENT',
    'REPLIED',
    'FAILED',
    'FOLLOW_UP_3_SENT',
    'COMPLETED',
    'CANCELLED'
);

--
-- Name: MessageType; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."MessageType" AS ENUM (
    'INVITATION',
    'ACCEPTANCE',
    'FOLLOW_UP_1',
    'FOLLOW_UP_2',
    'RECEIVED',
    'CUSTOM_SENT',
    'FOLLOW_UP_3'
);

--
-- Name: SearchBatchKind; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."SearchBatchKind" AS ENUM (
    'SINGLE',
    'BULK'
);

--
-- Name: SearchQueryStatus; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public."SearchQueryStatus" AS ENUM (
    'QUEUED',
    'RUNNING',
    'PAUSED_LIMIT',
    'COMPLETED',
    'FAILED',
    'CANCELLED'
);

--
-- Name: api_usage_daily_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.api_usage_daily_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   DECLARE r api_usage_daily%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'api_usage', 'campaigns',
       'usage:' || r.provider || ':' || r.action || ':' || to_char(r.day, 'YYYY-MM-DD'),
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$;

--
-- Name: baserow_bump_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.baserow_bump_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF row(NEW.*) IS DISTINCT FROM row(OLD.*) AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
       NEW.version := OLD.version + 1;
     END IF;
     RETURN NEW;
   END $$;

--
-- Name: baserow_enqueue(uuid, text, text, text, bigint, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.baserow_enqueue(p_org uuid, p_key text, p_purpose text, p_entity text, p_version bigint, p_op text) RETURNS void
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF p_org IS NULL THEN RETURN; END IF;
     INSERT INTO baserow_sync_outbox (organization_id, table_id, entity_id, operation, desired_version, status, next_attempt_at)
     SELECT p_org, t.id, p_entity, p_op, p_version, 'pending', now()
       FROM baserow_tables t
       JOIN baserow_workspaces w ON w.organization_id = t.organization_id AND w.id = t.workspace_id
      WHERE t.organization_id = p_org AND t.key = p_key AND w.purpose = p_purpose AND w.sync_enabled
        AND t.baserow_table_id IS NOT NULL AND t.direction IN ('push', 'both')
     ON CONFLICT (organization_id, table_id, entity_id) DO UPDATE SET
       desired_version = greatest(baserow_sync_outbox.desired_version, excluded.desired_version),
       operation = excluded.operation,
       status = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN 'pending' ELSE baserow_sync_outbox.status END,
       attempts = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN 0 ELSE baserow_sync_outbox.attempts END,
       next_attempt_at = CASE WHEN baserow_sync_outbox.status IN ('synced', 'dead_letter') THEN now() ELSE baserow_sync_outbox.next_attempt_at END,
       updated_at = now();
   END $$;

--
-- Name: campaign_daily_metrics_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.campaign_daily_metrics_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   DECLARE r campaign_daily_metrics%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'daily_analytics', 'campaigns',
       'daily:' || r.campaign_id || ':' || r.channel || ':' || to_char(r.day, 'YYYY-MM-DD'),
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$;

--
-- Name: companies_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.companies_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r companies%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'companies', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: crm_categories_protect_system_rows(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_categories_protect_system_rows() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'system CRM categories cannot be deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.key IS DISTINCT FROM NEW.key
     OR OLD.label IS DISTINCT FROM NEW.label
     OR OLD.sort_order IS DISTINCT FROM NEW.sort_order
     OR OLD.is_system IS DISTINCT FROM NEW.is_system THEN
    RAISE EXCEPTION 'system CRM categories cannot be changed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_classifications_validate_scope(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_classifications_validate_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  record_pipeline_id uuid;
BEGIN
  SELECT pipeline_id INTO record_pipeline_id
    FROM crm_records
   WHERE id = NEW.crm_record_id;

  IF NOT EXISTS (
    SELECT 1
      FROM crm_conversation_messages message
      JOIN crm_conversations conversation ON conversation.id = message.conversation_id
     WHERE message.id = NEW.message_id
       AND message.direction = 'inbound'
       AND conversation.crm_record_id = NEW.crm_record_id
  ) THEN
    RAISE EXCEPTION 'classification message must be inbound and belong to its CRM record'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.previous_subcategory_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_subcategories
     WHERE id = NEW.previous_subcategory_id
       AND pipeline_id = record_pipeline_id
       AND category_key = NEW.previous_category_key
  ) THEN
    RAISE EXCEPTION 'previous classification subcategory does not match its category and pipeline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.proposed_subcategory_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_subcategories
     WHERE id = NEW.proposed_subcategory_id
       AND pipeline_id = record_pipeline_id
       AND category_key = NEW.proposed_category_key
  ) THEN
    RAISE EXCEPTION 'proposed classification subcategory does not match its category and pipeline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.applied_subcategory_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_subcategories
     WHERE id = NEW.applied_subcategory_id
       AND pipeline_id = record_pipeline_id
       AND category_key = NEW.applied_category_key
  ) THEN
    RAISE EXCEPTION 'applied classification subcategory does not match its category and pipeline'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_conversation_messages_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_conversation_messages_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'crm_conversation_messages is append-only; % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

--
-- Name: crm_conversations_immutable_identity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_conversations_immutable_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
     OR OLD.crm_record_id IS DISTINCT FROM NEW.crm_record_id
     OR OLD.person_id IS DISTINCT FROM NEW.person_id
     OR OLD.channel IS DISTINCT FROM NEW.channel
     OR OLD.account_ref IS DISTINCT FROM NEW.account_ref THEN
    RAISE EXCEPTION
      'crm_conversations id, crm_record_id, person_id, channel, and account_ref are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_drafts_validate_scope(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_drafts_validate_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE conversation_channel text;
BEGIN
  SELECT channel INTO conversation_channel FROM crm_conversations
   WHERE id = NEW.conversation_id AND crm_record_id = NEW.crm_record_id;
  IF conversation_channel IS NULL OR conversation_channel <> NEW.channel THEN
    RAISE EXCEPTION 'draft channel and record must match its conversation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.reply_for_message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_conversation_messages
     WHERE id = NEW.reply_for_message_id AND conversation_id = NEW.conversation_id AND direction = 'inbound'
  ) THEN
    RAISE EXCEPTION 'reply draft target must be inbound in its conversation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.sequence_step_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_sequence_step_runs step_run
      JOIN crm_sequence_runs run ON run.id = step_run.sequence_run_id
     WHERE step_run.id = NEW.sequence_step_run_id
       AND run.crm_record_id = NEW.crm_record_id
       AND run.conversation_id = NEW.conversation_id
  ) THEN
    RAISE EXCEPTION 'draft step run must belong to its record and conversation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_events_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'crm_events is append-only; % is not permitted', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

--
-- Name: crm_jobs_validate_entity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_jobs_validate_entity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.entity_type = 'message'
     AND NOT EXISTS (SELECT 1 FROM crm_conversation_messages WHERE id = NEW.entity_id) THEN
    RAISE EXCEPTION 'classification job message does not exist' USING ERRCODE = 'foreign_key_violation';
  ELSIF NEW.entity_type = 'classification'
     AND NOT EXISTS (SELECT 1 FROM crm_classifications WHERE id = NEW.entity_id) THEN
    RAISE EXCEPTION 'initial draft job classification does not exist' USING ERRCODE = 'foreign_key_violation';
  ELSIF NEW.entity_type = 'sequence_step_run'
     AND NOT EXISTS (SELECT 1 FROM crm_sequence_step_runs WHERE id = NEW.entity_id) THEN
    RAISE EXCEPTION 'follow-up draft job step run does not exist' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_knowledge_documents_validate_latest(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_knowledge_documents_validate_latest() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE maximum_version integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.latest_version < OLD.latest_version THEN
    RAISE EXCEPTION 'Knowledge latest version cannot move backwards' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.latest_version IS DISTINCT FROM OLD.latest_version THEN
    SELECT max(version) INTO maximum_version
      FROM crm_knowledge_document_versions WHERE document_id = NEW.id;
    IF maximum_version IS NULL OR NEW.latest_version <> maximum_version THEN
      RAISE EXCEPTION 'latest_version must point at the newest Knowledge version'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_knowledge_versions_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_knowledge_versions_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Knowledge document versions are append-only' USING ERRCODE = 'restrict_violation';
END;
$$;

--
-- Name: crm_knowledge_versions_validate_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_knowledge_versions_validate_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE expected_version integer;
BEGIN
  SELECT COALESCE(max(version), 0) + 1 INTO expected_version
    FROM crm_knowledge_document_versions WHERE document_id = NEW.document_id;
  IF NEW.version <> expected_version THEN
    RAISE EXCEPTION 'Knowledge versions must be consecutive; expected %', expected_version
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_knowledge_versions_validate_owner_latest(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_knowledge_versions_validate_owner_latest() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE owner_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.document_id ELSE NEW.document_id END;
        declared_latest integer; maximum_version integer;
BEGIN
  SELECT latest_version INTO declared_latest FROM crm_knowledge_documents WHERE id = owner_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT max(version) INTO maximum_version
    FROM crm_knowledge_document_versions WHERE document_id = owner_id;
  IF declared_latest IS DISTINCT FROM maximum_version THEN
    RAISE EXCEPTION 'Knowledge latest_version must identify its newest version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

--
-- Name: crm_person_contact_policies_baserow_touch(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_person_contact_policies_baserow_touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     UPDATE people SET version = version + 1 WHERE id = coalesce(NEW.person_id, OLD.person_id);
     RETURN NULL;
   END $$;

--
-- Name: crm_records_validate_latest_inbound(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_records_validate_latest_inbound() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.latest_inbound_message_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM crm_conversation_messages message
      JOIN crm_conversations conversation ON conversation.id = message.conversation_id
     WHERE message.id = NEW.latest_inbound_message_id
       AND message.direction = 'inbound'
       AND message.person_id = NEW.person_id
       AND conversation.crm_record_id = NEW.id
  ) THEN
    RAISE EXCEPTION
      'latest_inbound_message_id must reference an inbound message for this CRM record'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_send_attempts_protect_terminal(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_send_attempts_protect_terminal() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.status IN ('sent', 'reconciled') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'a terminal send attempt cannot change status'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'delivery_uncertain'
     AND NEW.status NOT IN ('delivery_uncertain', 'reconciled') THEN
    RAISE EXCEPTION 'delivery-uncertain attempts require reconciliation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_send_attempts_validate_account(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_send_attempts_validate_account() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM crm_drafts draft
      JOIN crm_conversations conversation ON conversation.id = draft.conversation_id
     WHERE draft.id = NEW.draft_id AND conversation.account_ref = NEW.account_ref
  ) THEN
    RAISE EXCEPTION 'send attempt account must match the draft conversation account'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_sequence_runs_validate_scope(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequence_runs_validate_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE record_pipeline uuid; conversation_channel text;
BEGIN
  SELECT pipeline_id INTO record_pipeline FROM crm_records WHERE id = NEW.crm_record_id;
  SELECT channel INTO conversation_channel FROM crm_conversations
   WHERE id = NEW.conversation_id AND crm_record_id = NEW.crm_record_id;
  IF conversation_channel IS NULL THEN
    RAISE EXCEPTION 'sequence run conversation must belong to its CRM record'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_sequence_versions
     WHERE id = NEW.sequence_version_id AND sequence_id = NEW.sequence_id AND status = 'published'
  ) THEN
    RAISE EXCEPTION 'sequence runs must pin a published version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_subcategories WHERE id = NEW.subcategory_id AND pipeline_id = record_pipeline
  ) THEN
    RAISE EXCEPTION 'sequence run subcategory must belong to its record pipeline'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_conversation_messages
     WHERE id = NEW.trigger_message_id AND conversation_id = NEW.conversation_id AND direction = 'inbound'
  ) THEN
    RAISE EXCEPTION 'sequence run trigger must be an inbound message in its conversation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_sequence_steps
     WHERE sequence_version_id = NEW.sequence_version_id AND position = NEW.start_step_position
  ) THEN
    RAISE EXCEPTION 'sequence run start step must exist in the pinned version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_sequence_step_runs_validate_scope(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequence_step_runs_validate_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE pinned_version uuid; run_conversation uuid;
BEGIN
  SELECT sequence_version_id, conversation_id INTO pinned_version, run_conversation
    FROM crm_sequence_runs WHERE id = NEW.sequence_run_id;
  IF NOT EXISTS (
    SELECT 1 FROM crm_sequence_steps WHERE id = NEW.sequence_step_id AND sequence_version_id = pinned_version
  ) THEN
    RAISE EXCEPTION 'step run step must belong to the run pinned version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.sent_message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_conversation_messages
     WHERE id = NEW.sent_message_id AND conversation_id = run_conversation AND direction = 'outbound'
  ) THEN
    RAISE EXCEPTION 'sent message must be outbound in the sequence run conversation'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_sequence_steps_require_draft(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequence_steps_require_draft() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE target_version_id uuid := COALESCE(NEW.sequence_version_id, OLD.sequence_version_id);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm_sequence_versions WHERE id = target_version_id AND status = 'draft') THEN
    RAISE EXCEPTION 'sequence steps can be changed only on a draft version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_sequence_versions_protect_published(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequence_versions_protect_published() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'published sequence versions are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'published' THEN
    RAISE EXCEPTION 'published sequence versions are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'published' AND OLD.status = 'draft' AND NOT EXISTS (
    SELECT 1 FROM crm_sequence_steps
     WHERE sequence_version_id = NEW.id AND position = 1 AND step_type = 'reply' AND delay_minutes = 0
  ) THEN
    RAISE EXCEPTION 'a sequence cannot be published without an immediate reply step'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.sequence_id IS DISTINCT FROM NEW.sequence_id
    OR OLD.version IS DISTINCT FROM NEW.version
  ) THEN
    RAISE EXCEPTION 'sequence version identity is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_sequence_versions_validate_owner_pointers(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequence_versions_validate_owner_pointers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE owner_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.sequence_id ELSE NEW.sequence_id END;
        current_draft uuid; current_published uuid; expected_published uuid;
BEGIN
  SELECT draft_version_id, latest_published_version_id
    INTO current_draft, current_published FROM crm_sequences WHERE id = owner_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_sequence_versions
     WHERE id = current_draft AND sequence_id = owner_id AND status = 'draft'
  ) THEN
    RAISE EXCEPTION 'sequence must point to its mutable draft version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO expected_published FROM crm_sequence_versions
   WHERE sequence_id = owner_id AND status = 'published'
   ORDER BY version DESC LIMIT 1;
  IF current_published IS DISTINCT FROM expected_published THEN
    RAISE EXCEPTION 'sequence must point to its newest published version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

--
-- Name: crm_sequences_validate_version_pointers(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_sequences_validate_version_pointers() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE current_draft uuid; current_published uuid; expected_published uuid;
BEGIN
  SELECT draft_version_id, latest_published_version_id
    INTO current_draft, current_published
    FROM crm_sequences WHERE id = NEW.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM crm_sequence_versions
     WHERE id = current_draft AND sequence_id = NEW.id AND status = 'draft'
  ) THEN
    RAISE EXCEPTION 'draft_version_id must identify this sequence draft version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_published IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM crm_sequence_versions
     WHERE id = current_published AND sequence_id = NEW.id AND status = 'published'
  ) THEN
    RAISE EXCEPTION 'latest_published_version_id must identify this sequence published version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT id INTO expected_published FROM crm_sequence_versions
   WHERE sequence_id = NEW.id AND status = 'published'
   ORDER BY version DESC LIMIT 1;
  IF current_published IS DISTINCT FROM expected_published THEN
    RAISE EXCEPTION 'latest_published_version_id must identify the newest published version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: crm_subcategories_immutable_fields(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.crm_subcategories_immutable_fields() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.key IS DISTINCT FROM NEW.key
     OR OLD.pipeline_id IS DISTINCT FROM NEW.pipeline_id
     OR OLD.category_key IS DISTINCT FROM NEW.category_key THEN
    RAISE EXCEPTION
      'crm_subcategories key, pipeline_id, and category_key are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: discovery_campaigns_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.discovery_campaigns_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   DECLARE r discovery_campaigns%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'discovery_campaigns', 'leads_crm', r.id::text,
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     RETURN NULL;
   END $$;

--
-- Name: discovery_executions_baserow_touch(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.discovery_executions_baserow_touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
       UPDATE discovery_campaigns SET version = version + 1 WHERE organization_id = NEW.organization_id AND id = NEW.campaign_id;
     END IF;
     RETURN NULL;
   END $$;

--
-- Name: discovery_leads_baserow_bump(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.discovery_leads_baserow_bump() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF row(NEW.campaign_id, NEW.execution_id, NEW.person_id, NEW.linkedin_url, NEW.stage, NEW.stop_reason, NEW.enrich_status, NEW.verify_status, NEW.research_status, NEW.sync_status, NEW.enrichment, NEW.enriched_at, NEW.credits_left, NEW.email_checks, NEW.outreach_email, NEW.verified_at, NEW.researched_at, NEW.crm_record_id, NEW.synced_at, NEW.last_error) IS DISTINCT FROM row(OLD.campaign_id, OLD.execution_id, OLD.person_id, OLD.linkedin_url, OLD.stage, OLD.stop_reason, OLD.enrich_status, OLD.verify_status, OLD.research_status, OLD.sync_status, OLD.enrichment, OLD.enriched_at, OLD.credits_left, OLD.email_checks, OLD.outreach_email, OLD.verified_at, OLD.researched_at, OLD.crm_record_id, OLD.synced_at, OLD.last_error) AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
       NEW.version := OLD.version + 1;
     END IF;
     RETURN NEW;
   END $$;

--
-- Name: discovery_leads_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.discovery_leads_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   DECLARE r discovery_leads%ROWTYPE;
   BEGIN
     IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
     IF TG_OP = 'UPDATE' AND NEW.version IS NOT DISTINCT FROM OLD.version THEN RETURN NULL; END IF;
     PERFORM baserow_enqueue(r.organization_id, 'discovered_leads', 'leads_crm', r.id::text,
       CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
       CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
     -- A delete is a cascade (campaign or person going): their own triggers handle them.
     IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.stage IS DISTINCT FROM OLD.stage) THEN
       UPDATE discovery_campaigns SET version = version + 1 WHERE organization_id = r.organization_id AND id = r.campaign_id;
     END IF;
     IF TG_OP = 'UPDATE' AND (NEW.verify_status IS DISTINCT FROM OLD.verify_status OR NEW.outreach_email IS DISTINCT FROM OLD.outreach_email) THEN
       UPDATE people SET version = version + 1 WHERE id = r.person_id;
     END IF;
     RETURN NULL;
   END $$;

--
-- Name: discovery_record_deleted_identity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.discovery_record_deleted_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
DECLARE
  identity_key text;
  evidence text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('discovery-identity:' || OLD.organization_id::text, 0));
  IF TG_TABLE_NAME = 'people' THEN
    evidence := ARRAY['email:' || lower(btrim(OLD.email)), 'linkedin:' || OLD.linkedin_url];
  ELSE
    evidence := ARRAY['email:' || lower(btrim(OLD.email))];
  END IF;
  EXECUTE format(
    'UPDATE %I.discovery_identity_keys k SET deleted = true FROM %I.discovery_identities i
       WHERE i.organization_id = $1 AND i.%I = $2 AND k.organization_id = i.organization_id AND k.identity_id = i.id',
    TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, CASE WHEN TG_TABLE_NAME = 'people' THEN 'person_id' ELSE 'legacy_crm_id' END
  ) USING OLD.organization_id, OLD.id;
  FOREACH identity_key IN ARRAY evidence LOOP
    IF identity_key IS NOT NULL THEN
      EXECUTE format(
        'INSERT INTO %I.discovery_identity_keys (organization_id, key_hash, deleted) VALUES ($1, $2, true)
         ON CONFLICT (organization_id, key_hash) DO UPDATE SET deleted = true', TG_TABLE_SCHEMA
      ) USING OLD.organization_id, encode(sha256(convert_to(identity_key, 'UTF8')), 'hex');
    END IF;
  END LOOP;
  RETURN OLD;
END;
$_$;

--
-- Name: import_runs_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.import_runs_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r import_runs%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'import_history', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: lead_duplicate_review_open(uuid, uuid, uuid[], text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_duplicate_review_open(p_org uuid, p_id uuid, p_matches uuid[], p_reason text) RETURNS void
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF p_matches IS NULL OR cardinality(p_matches) = 0 THEN RETURN; END IF;
     INSERT INTO lead_duplicate_reviews (organization_id, person_id, matched_person_ids, reason)
     VALUES (p_org, p_id, p_matches, p_reason)
     ON CONFLICT (organization_id, person_id, reason) DO UPDATE
       SET matched_person_ids = EXCLUDED.matched_person_ids, updated_at = now()
       WHERE lead_duplicate_reviews.status = 'open';
   END $$;

--
-- Name: lead_identities_companies_trg(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_identities_companies_trg() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     PERFORM lead_identities_refresh(p.id) FROM people p WHERE p.company_id = NEW.id;
     RETURN NULL;
   END $$;

--
-- Name: lead_identities_people_trg(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_identities_people_trg() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     PERFORM lead_identities_refresh(NEW.id);
     RETURN NULL;
   END $$;

--
-- Name: lead_identities_refresh(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_identities_refresh(p_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
   DECLARE p people%ROWTYPE; v_key text; v_inserted int; v_matches uuid[];
   BEGIN
     SELECT * INTO p FROM people WHERE id = p_id;
     IF NOT FOUND THEN RETURN; END IF;
     DELETE FROM lead_identities WHERE person_id = p_id;

     IF nullif(btrim(p.email), '') IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value)
       VALUES (p.organization_id, p_id, 'email', left(lower(btrim(p.email)), 1000)) ON CONFLICT DO NOTHING;
       GET DIAGNOSTICS v_inserted = ROW_COUNT;
       IF v_inserted = 0 THEN
         SELECT array_agg(person_id) INTO v_matches FROM lead_identities
          WHERE organization_id = p.organization_id AND type = 'email' AND value = left(lower(btrim(p.email)), 1000) AND person_id <> p_id;
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_email');
       END IF;
     END IF;

     IF nullif(btrim(p.linkedin_url), '') IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value)
       VALUES (p.organization_id, p_id, 'linkedin', left(lower(btrim(p.linkedin_url)), 1000)) ON CONFLICT DO NOTHING;
       GET DIAGNOSTICS v_inserted = ROW_COUNT;
       IF v_inserted = 0 THEN
         SELECT array_agg(person_id) INTO v_matches FROM lead_identities
          WHERE organization_id = p.organization_id AND type = 'linkedin' AND value = left(lower(btrim(p.linkedin_url)), 1000) AND person_id <> p_id;
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_linkedin');
       END IF;
     END IF;

     v_key := lead_name_company_key(p.full_name, p.first_name, p.last_name, p.company_id, p.raw);
     IF v_key IS NOT NULL THEN
       INSERT INTO lead_identities (organization_id, person_id, type, value) VALUES (p.organization_id, p_id, 'name_company', v_key);
       -- Only the newer of a pair is reviewed, so one pair makes one review.
       SELECT array_agg(i.person_id ORDER BY i.person_id) INTO v_matches FROM lead_identities i JOIN people o ON o.id = i.person_id
        WHERE i.organization_id = p.organization_id AND i.type = 'name_company' AND i.value = v_key AND i.person_id <> p_id
          AND (o.created_at, o.id) < (p.created_at, p.id);
       IF v_matches IS NOT NULL THEN
         PERFORM lead_duplicate_review_open(p.organization_id, p_id, v_matches, 'same_name_company');
       END IF;
     END IF;
   END $$;

--
-- Name: lead_list_memberships_baserow_touch(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_list_memberships_baserow_touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     UPDATE people SET version = version + 1 WHERE id = coalesce(NEW.person_id, OLD.person_id);
     UPDATE lead_lists SET version = version + 1 WHERE id = coalesce(NEW.list_id, OLD.list_id);
     RETURN NULL;
   END $$;

--
-- Name: lead_lists_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_lists_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r lead_lists%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'lead_lists', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: lead_name_company_key(text, text, text, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_name_company_key(p_full text, p_first text, p_last text, p_company_id uuid, p_raw jsonb) RETURNS text
    LANGUAGE plpgsql STABLE
    AS $$
   DECLARE v_name text; v_company text;
   BEGIN
     v_name := lower(regexp_replace(btrim(coalesce(nullif(btrim(p_full), ''), concat_ws(' ', nullif(btrim(p_first), ''), nullif(btrim(p_last), '')), '')), '\s+', ' ', 'g'));
     IF length(v_name) < 3 THEN RETURN NULL; END IF;
     IF p_company_id IS NOT NULL THEN
       SELECT coalesce(nullif(lower(btrim(c.domain)), ''), nullif(lower(regexp_replace(btrim(c.name), '\s+', ' ', 'g')), '')) INTO v_company FROM companies c WHERE c.id = p_company_id;
     END IF;
     v_company := coalesce(v_company, nullif(lower(regexp_replace(btrim(coalesce(p_raw->>'companyName', p_raw->>'company', '')), '\s+', ' ', 'g')), ''));
     IF v_company IS NULL THEN RETURN NULL; END IF;
     RETURN left(v_name || '|' || v_company, 1000);
   END $$;

--
-- Name: lead_research_baserow_touch(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.lead_research_baserow_touch() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF NEW.person_id IS NOT NULL THEN UPDATE people SET version = version + 1 WHERE id = NEW.person_id; END IF;
     RETURN NULL;
   END $$;

--
-- Name: outreach_campaign_revisions_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_campaign_revisions_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     RAISE EXCEPTION 'outreach_campaign_revisions is append-only; UPDATE is not permitted';
   END $$;

--
-- Name: outreach_campaigns_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_campaigns_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r outreach_campaigns%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'campaigns', 'campaigns', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: outreach_emails_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_emails_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r outreach_emails%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue((SELECT c.organization_id FROM outreach_leads l JOIN outreach_campaigns c ON c.id = l.campaign_id WHERE l.id = r.lead_id), 'emails', 'campaigns', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: outreach_leads_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_leads_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r outreach_leads%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue((SELECT c.organization_id FROM outreach_campaigns c WHERE c.id = r.campaign_id), 'enrollments', 'campaigns', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: outreach_leads_stamp_revision(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_leads_stamp_revision() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF NEW.campaign_revision IS NULL THEN
       SELECT max(r.revision) INTO NEW.campaign_revision FROM outreach_campaign_revisions r WHERE r.campaign_id = NEW.campaign_id;
     END IF;
     RETURN NEW;
   END $$;

--
-- Name: outreach_suppression_list_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.outreach_suppression_list_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r outreach_suppression_list%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'suppressions', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: people_baserow_enqueue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.people_baserow_enqueue() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
     DECLARE r people%ROWTYPE;
     BEGIN
       IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
       PERFORM baserow_enqueue(r.organization_id, 'leads', 'leads_crm', r.id::text,
         CASE WHEN TG_OP = 'DELETE' THEN r.version + 1 ELSE r.version END,
         CASE WHEN TG_OP = 'DELETE' THEN 'delete' ELSE 'upsert' END);
       RETURN NULL;
     END $$;

--
-- Name: protect_discovery_config_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.protect_discovery_config_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.organization_id = OLD.organization_id AND NEW.campaign_id = OLD.campaign_id
    AND NEW.revision = OLD.revision AND NEW.config = OLD.config AND NEW.created_at = OLD.created_at
    AND (NEW.created_by IS NOT DISTINCT FROM OLD.created_by OR NEW.created_by IS NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Discovery configuration revisions are immutable' USING ERRCODE = '23514';
END;
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: Campaign; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Campaign" (
    id text NOT NULL,
    name text NOT NULL,
    description text,
    status public."CampaignStatus" DEFAULT 'ACTIVE'::public."CampaignStatus" NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    type public."CampaignType" DEFAULT 'REGULAR'::public."CampaignType" NOT NULL,
    "invitationMessage" text,
    "acceptanceMessage" text,
    "followUp1Message" text,
    "followUp2Message" text,
    "followUp3Message" text,
    "organizationId" uuid NOT NULL,
    priority text DEFAULT 'medium'::text NOT NULL,
    CONSTRAINT "Campaign_priority_chk" CHECK ((priority = ANY (ARRAY['urgent'::text, 'high'::text, 'medium'::text, 'low'::text])))
);

--
-- Name: CampaignAccount; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."CampaignAccount" (
    "campaignId" text NOT NULL,
    "linkedinAccountId" text NOT NULL
);

--
-- Name: Connection; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Connection" (
    id text NOT NULL,
    "providerId" text NOT NULL,
    name text,
    headline text,
    "profilePictureUrl" text,
    "linkedinUrl" text,
    "chatId" text,
    "leadId" text,
    "linkedinAccountId" text,
    "connectedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "organizationId" uuid NOT NULL
);

--
-- Name: JobLog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."JobLog" (
    id text NOT NULL,
    "jobRunId" text NOT NULL,
    level text NOT NULL,
    message text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: JobRun; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."JobRun" (
    id text NOT NULL,
    job text NOT NULL,
    status text DEFAULT 'RUNNING'::text NOT NULL,
    "startedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "finishedAt" timestamp(3) without time zone,
    error text
);

--
-- Name: Lead; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Lead" (
    id text NOT NULL,
    "linkedinUrl" text,
    status public."LeadStatus" DEFAULT 'PENDING'::public."LeadStatus" NOT NULL,
    "requestSentAt" timestamp(3) without time zone,
    "invitationMessage" text,
    "acceptanceMessage" text,
    "followUp1Message" text,
    "followUp1SentAt" timestamp(3) without time zone,
    "followUp2Message" text,
    "followUp2SentAt" timestamp(3) without time zone,
    "linkedinAccountId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "providerId" text,
    "leadData" jsonb,
    "profilePictureUrl" text,
    headline text,
    location text,
    name text,
    "campaignId" text,
    "acceptMessageSentAt" timestamp(3) without time zone,
    "inviteRetryCount" integer DEFAULT 0 NOT NULL,
    "followUp3Message" text,
    "followUp3SentAt" timestamp(3) without time zone,
    "personId" uuid NOT NULL,
    "sourceLinkedinIdentifier" text,
    "sourceLinkedinApi" text,
    "resolveRetryCount" integer DEFAULT 0 NOT NULL,
    "resolveNextAttemptAt" timestamp(3) without time zone,
    "resolveLastError" text,
    "supersededByLeadId" text,
    "organizationId" uuid NOT NULL
);

--
-- Name: LinkedInAccount; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."LinkedInAccount" (
    id text NOT NULL,
    "linkedinId" text NOT NULL,
    username text NOT NULL,
    status public."AccountStatus" DEFAULT 'CONNECTED'::public."AccountStatus" NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "limitReached" boolean DEFAULT false NOT NULL,
    name text,
    headline text,
    "profileData" jsonb,
    "profilePictureUrl" text,
    "isPremium" boolean DEFAULT false NOT NULL,
    "workTimezone" text,
    "workStartTime" text,
    "workEndTime" text,
    "workDays" text,
    "nextAllowedRun" timestamp(3) without time zone,
    "searchLeadsToday" integer DEFAULT 0 NOT NULL,
    "organizationId" uuid NOT NULL,
    "dailyInviteLimit" integer
);

--
-- Name: Message; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Message" (
    id text NOT NULL,
    type public."MessageType" NOT NULL,
    text text NOT NULL,
    "connectionId" text,
    "leadId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "linkedinMessageId" text,
    seen boolean DEFAULT false NOT NULL,
    "duplicateOfMessageId" text,
    "organizationId" uuid NOT NULL
);

--
-- Name: SearchBatch; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SearchBatch" (
    id text NOT NULL,
    name text NOT NULL,
    kind public."SearchBatchKind" DEFAULT 'BULK'::public."SearchBatchKind" NOT NULL,
    "accountIds" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "organizationId" uuid NOT NULL
);

--
-- Name: SearchQuery; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SearchQuery" (
    id text NOT NULL,
    url text NOT NULL,
    status public."SearchQueryStatus" DEFAULT 'QUEUED'::public."SearchQueryStatus" NOT NULL,
    cursor text,
    "totalCount" integer,
    "leadsFetched" integer DEFAULT 0 NOT NULL,
    "lastError" text,
    "currentAccountId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "startedAt" timestamp(3) without time zone,
    "completedAt" timestamp(3) without time zone,
    "companyName" text,
    "batchId" text NOT NULL
);

--
-- Name: SearchResult; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SearchResult" (
    id text NOT NULL,
    "searchQueryId" text NOT NULL,
    "linkedinUrl" text NOT NULL,
    name text,
    headline text,
    location text,
    "profilePictureUrl" text,
    "networkDistance" text,
    "followersCount" integer,
    "sharedConnectionsCount" integer,
    raw jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "sourceLinkedinApi" text
);

--
-- Name: WebhookEvent; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."WebhookEvent" (
    id text NOT NULL,
    event text NOT NULL,
    "accountType" text,
    "accountId" text,
    "senderId" text,
    "chatId" text,
    "messageText" text,
    "rawBody" jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "connectionId" text,
    "processingLog" jsonb,
    "processingStatus" text,
    "providerEventKey" text,
    "processingAttempt" integer DEFAULT 0 NOT NULL,
    "processingStartedAt" timestamp(3) without time zone,
    "nextAttemptAt" timestamp(3) without time zone,
    "processedAt" timestamp(3) without time zone,
    "organizationId" uuid NOT NULL
);

--
-- Name: accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id uuid NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    scope text,
    password text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_model_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_model_versions (
    organization_id uuid NOT NULL,
    agent text NOT NULL,
    version integer NOT NULL,
    settings jsonb NOT NULL,
    saved_by uuid,
    saved_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: agent_prompt_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_prompt_runs (
    id uuid NOT NULL,
    organization_id uuid NOT NULL,
    agent text NOT NULL,
    purpose text NOT NULL,
    prompt_version integer,
    profile_version integer,
    model text NOT NULL,
    status text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone
);

--
-- Name: agent_prompt_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_prompt_versions (
    organization_id uuid NOT NULL,
    agent text NOT NULL,
    version integer NOT NULL,
    system_prompt text NOT NULL,
    user_prompt text NOT NULL,
    summary text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_by uuid,
    approved_at timestamp with time zone,
    published_by uuid,
    published_at timestamp with time zone
);

--
-- Name: agent_workflow_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_workflow_versions (
    organization_id uuid NOT NULL,
    agent_id text NOT NULL,
    version integer NOT NULL,
    status text NOT NULL,
    graph jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_workflow_versions_agent_check CHECK ((agent_id = ANY (ARRAY['first-outreach'::text, 'follow-up'::text, 'reply-management'::text]))),
    CONSTRAINT agent_workflow_versions_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text]))),
    CONSTRAINT agent_workflow_versions_version_check CHECK ((version > 0))
);

--
-- Name: api_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name text NOT NULL,
    key_prefix text NOT NULL,
    key_hash text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    scopes text[]
);

--
-- Name: api_usage_daily; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_usage_daily (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    day date NOT NULL,
    provider text NOT NULL,
    action text NOT NULL,
    requests integer DEFAULT 0 NOT NULL,
    errors integer DEFAULT 0 NOT NULL,
    cost_usd numeric(20,6) DEFAULT 0 NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    computed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: api_usage_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_usage_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provider text NOT NULL,
    action text NOT NULL,
    agent text,
    model text,
    lead_id text,
    campaign_id text,
    execution_id text,
    request_id text,
    prompt_version integer,
    profile_version integer,
    input_tokens integer,
    output_tokens integer,
    reasoning_tokens integer,
    cached_tokens integer,
    total_tokens integer,
    credits numeric,
    actual_cost numeric(20,10),
    estimated_cost numeric(20,10),
    currency text,
    pricing_snapshot jsonb,
    latency_ms integer NOT NULL,
    http_status integer,
    status text NOT NULL,
    error_code text,
    retry_count integer DEFAULT 0 NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_events (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor text,
    action text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: baserow_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_connections (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_key text NOT NULL,
    storage text NOT NULL,
    name text NOT NULL,
    purpose text DEFAULT 'general'::text NOT NULL,
    origin text NOT NULL,
    deployment text NOT NULL,
    auth_method text NOT NULL,
    account_email text,
    is_default boolean DEFAULT false NOT NULL,
    quota_group_id uuid NOT NULL,
    status text DEFAULT 'unchecked'::text NOT NULL,
    last_checked_at timestamp with time zone,
    last_success_at timestamp with time zone,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    last_error text,
    last_http_status integer,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    disconnected_at timestamp with time zone,
    CONSTRAINT baserow_connections_auth_method_check CHECK ((auth_method = ANY (ARRAY['token'::text, 'password'::text]))),
    CONSTRAINT baserow_connections_default_is_general CHECK (((NOT is_default) OR ((purpose = 'general'::text) AND (disconnected_at IS NULL)))),
    CONSTRAINT baserow_connections_deployment_check CHECK ((deployment = ANY (ARRAY['cloud'::text, 'self_hosted'::text]))),
    CONSTRAINT baserow_connections_purpose_check CHECK ((purpose = ANY (ARRAY['general'::text, 'social'::text, 'provisioning'::text]))),
    CONSTRAINT baserow_connections_status_check CHECK ((status = ANY (ARRAY['unchecked'::text, 'healthy'::text, 'failing'::text, 'auth_failed'::text, 'disconnected'::text]))),
    CONSTRAINT baserow_connections_storage_check CHECK ((storage = ANY (ARRAY['native'::text, 'social'::text, 'imported_leads'::text]))),
    CONSTRAINT baserow_connections_storage_key CHECK ((((storage = 'native'::text) AND (provider_key = ('baserow-conn-'::text || (id)::text))) OR ((storage = 'social'::text) AND (provider_key = 'social-baserow'::text)) OR ((storage = 'imported_leads'::text) AND (provider_key = 'v2-provider-baserow'::text))))
);

--
-- Name: baserow_credential_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_credential_versions (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connection_id uuid NOT NULL,
    version integer NOT NULL,
    source text NOT NULL,
    auth_method text NOT NULL,
    key_hint text,
    origin text NOT NULL,
    changed_by text,
    credential_updated_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT baserow_credential_versions_auth_method_check CHECK ((auth_method = ANY (ARRAY['token'::text, 'password'::text]))),
    CONSTRAINT baserow_credential_versions_source_check CHECK ((source = ANY (ARRAY['created'::text, 'rotated'::text, 'legacy_settings'::text, 'backfill'::text, 'revoked'::text]))),
    CONSTRAINT baserow_credential_versions_version_check CHECK ((version > 0))
);

--
-- Name: baserow_field_backups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_field_backups (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    migration_id uuid NOT NULL,
    table_id uuid NOT NULL,
    field_key text NOT NULL,
    baserow_row_id integer NOT NULL,
    entity_id text,
    old_type text NOT NULL,
    old_value jsonb NOT NULL,
    converted jsonb,
    outcome text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_field_backups_baserow_row_id_check CHECK ((baserow_row_id > 0)),
    CONSTRAINT baserow_field_backups_outcome_check CHECK ((outcome = ANY (ARRAY['converted'::text, 'lost'::text])))
);

--
-- Name: baserow_fields; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_fields (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    expected_type text NOT NULL,
    expected jsonb DEFAULT '{}'::jsonb NOT NULL,
    baserow_field_id integer,
    actual_name text,
    actual_type text,
    required boolean DEFAULT false NOT NULL,
    owner text NOT NULL,
    status text DEFAULT 'unchecked'::text NOT NULL,
    detail text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_fields_baserow_field_id_check CHECK ((baserow_field_id > 0)),
    CONSTRAINT baserow_fields_owner_check CHECK ((owner = ANY (ARRAY['agentsdr'::text, 'baserow'::text, 'both'::text]))),
    CONSTRAINT baserow_fields_status_check CHECK ((status = ANY (ARRAY['unchecked'::text, 'ok'::text, 'compatible'::text, 'missing'::text, 'wrong_type'::text, 'missing_options'::text, 'wrong_link'::text])))
);

--
-- Name: baserow_quota_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_quota_groups (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    origin text NOT NULL,
    scope text DEFAULT 'account'::text NOT NULL,
    max_concurrency integer DEFAULT 8 NOT NULL,
    cooldown_until timestamp with time zone,
    circuit_state text DEFAULT 'closed'::text NOT NULL,
    circuit_opened_at timestamp with time zone,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_quota_groups_circuit_state_check CHECK ((circuit_state = ANY (ARRAY['closed'::text, 'open'::text, 'half_open'::text]))),
    CONSTRAINT baserow_quota_groups_max_concurrency_check CHECK (((max_concurrency >= 1) AND (max_concurrency <= 100))),
    CONSTRAINT baserow_quota_groups_scope_check CHECK ((scope = ANY (ARRAY['account'::text, 'workspace'::text, 'instance'::text])))
);

--
-- Name: baserow_rate_slots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_rate_slots (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    quota_group_id uuid NOT NULL,
    slot integer NOT NULL,
    holder text,
    lease_until timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_rate_slots_slot_check CHECK ((slot > 0))
);

--
-- Name: baserow_reconcile_cursors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_reconcile_cursors (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    cursor_at timestamp with time zone,
    last_incremental_at timestamp with time zone,
    last_full_at timestamp with time zone,
    rows_checked integer DEFAULT 0 NOT NULL,
    drift_found integer DEFAULT 0 NOT NULL,
    last_error text,
    lease_holder text,
    lease_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: baserow_row_map; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_row_map (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    entity_id text NOT NULL,
    baserow_row_id integer,
    local_version bigint DEFAULT 0 NOT NULL,
    last_synced_version bigint DEFAULT 0 NOT NULL,
    last_synced_hash text,
    last_synced_values jsonb DEFAULT '{}'::jsonb NOT NULL,
    remote_modified_at timestamp with time zone,
    last_synced_at timestamp with time zone,
    tombstoned_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: baserow_schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_schema_migrations (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    blueprint_key text NOT NULL,
    from_version text,
    to_version text NOT NULL,
    kind text DEFAULT 'fix'::text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    differences jsonb DEFAULT '{}'::jsonb NOT NULL,
    plan jsonb DEFAULT '{}'::jsonb NOT NULL,
    results jsonb DEFAULT '[]'::jsonb NOT NULL,
    error text,
    started_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_at timestamp with time zone,
    verified_at timestamp with time zone,
    table_key text,
    field_key text,
    CONSTRAINT baserow_schema_migrations_kind_check CHECK ((kind = ANY (ARRAY['fix'::text, 'upgrade'::text, 'conversion'::text]))),
    CONSTRAINT baserow_schema_migrations_status_check CHECK ((status = ANY (ARRAY['running'::text, 'applied'::text, 'partial'::text, 'failed'::text])))
);

--
-- Name: baserow_sync_conflicts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_sync_conflicts (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    entity_id text,
    baserow_row_id integer,
    field text,
    kind text NOT NULL,
    base_value jsonb,
    agentsdr_value jsonb,
    baserow_value jsonb,
    rule text NOT NULL,
    detail text,
    status text DEFAULT 'open'::text NOT NULL,
    resolution text,
    resolved_by text,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_sync_conflicts_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])))
);

--
-- Name: baserow_sync_outbox; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_sync_outbox (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    entity_id text NOT NULL,
    operation text DEFAULT 'upsert'::text NOT NULL,
    desired_version bigint DEFAULT 0 NOT NULL,
    claimed_version bigint,
    completed_version bigint DEFAULT 0 NOT NULL,
    lease_version bigint DEFAULT 0 NOT NULL,
    lease_until timestamp with time zone,
    request_started_at timestamp with time zone,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    repair boolean DEFAULT false NOT NULL,
    error_code text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baserow_sync_outbox_operation_check CHECK ((operation = ANY (ARRAY['upsert'::text, 'delete'::text]))),
    CONSTRAINT baserow_sync_outbox_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'uncertain'::text, 'reconciling'::text, 'synced'::text, 'retry_wait'::text, 'conflict'::text, 'manual_review'::text, 'blocked'::text, 'dead_letter'::text])))
);

--
-- Name: baserow_tables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_tables (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    baserow_table_id integer,
    direction text NOT NULL,
    customer_creates text NOT NULL,
    optional boolean DEFAULT false NOT NULL,
    status text DEFAULT 'unchecked'::text NOT NULL,
    row_count integer,
    sync_status text DEFAULT 'not_started'::text NOT NULL,
    last_checked_at timestamp with time zone,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_reconciled_at timestamp with time zone,
    webhook_id integer,
    webhook_secret text,
    CONSTRAINT baserow_tables_baserow_table_id_check CHECK ((baserow_table_id > 0)),
    CONSTRAINT baserow_tables_customer_creates_check CHECK ((customer_creates = ANY (ARRAY['yes'::text, 'validated'::text, 'draft'::text, 'no'::text]))),
    CONSTRAINT baserow_tables_direction_check CHECK ((direction = ANY (ARRAY['push'::text, 'pull'::text, 'both'::text]))),
    CONSTRAINT baserow_tables_status_check CHECK ((status = ANY (ARRAY['unchecked'::text, 'ok'::text, 'missing_fields'::text, 'broken'::text, 'missing'::text])))
);

--
-- Name: baserow_workspaces; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baserow_workspaces (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connection_id uuid NOT NULL,
    purpose text NOT NULL,
    name text NOT NULL,
    baserow_workspace_id integer,
    database_id integer,
    blueprint_key text,
    blueprint_version text,
    status text DEFAULT 'unchecked'::text NOT NULL,
    rows_used integer,
    row_limit integer,
    rows_checked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    checked_at timestamp with time zone,
    sync_enabled boolean DEFAULT false NOT NULL,
    sync_enabled_at timestamp with time zone,
    sync_enabled_by text,
    CONSTRAINT baserow_workspaces_purpose_check CHECK ((purpose = ANY (ARRAY['access'::text, 'leads_crm'::text, 'campaigns'::text, 'social'::text, 'custom'::text])))
);

--
-- Name: call_campaign_contacts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_campaign_contacts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    person_id uuid NOT NULL,
    stage text DEFAULT 'to_call'::text NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    status_updated_at timestamp with time zone,
    follow_up_at timestamp with time zone,
    notes text,
    call_count integer DEFAULT 0 NOT NULL,
    last_called_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    call_status text DEFAULT 'new'::text NOT NULL,
    unanswered_attempts integer DEFAULT 0 NOT NULL,
    ai_status text,
    ai_step integer DEFAULT 0 NOT NULL,
    ai_next_at timestamp with time zone,
    ai_station_id uuid,
    ai_callbacks integer DEFAULT 0 NOT NULL,
    ai_failures integer DEFAULT 0 NOT NULL,
    ai_note text,
    ai_booked_at timestamp with time zone,
    ai_instructions text,
    ai_booking_code text,
    ai_meeting_at timestamp with time zone,
    CONSTRAINT call_campaign_contacts_ai_status_chk CHECK (((ai_status IS NULL) OR (ai_status = ANY (ARRAY['queued'::text, 'reaching'::text, 'callback'::text, 'chasing'::text, 'booked'::text, 'handoff'::text, 'not_interested'::text, 'unreached'::text, 'replied'::text, 'stopped'::text, 'failed'::text])))),
    CONSTRAINT call_campaign_contacts_call_count_chk CHECK ((call_count >= 0)),
    CONSTRAINT call_campaign_contacts_call_status_chk CHECK ((call_status = ANY (ARRAY['new'::text, 'calling'::text, 'no_answer'::text, 'busy'::text, 'connected'::text, 'not_on_whatsapp'::text, 'wrong_number'::text, 'failed'::text]))),
    CONSTRAINT call_campaign_contacts_stage_chk CHECK ((stage = ANY (ARRAY['to_call'::text, 'follow_up'::text, 'done'::text]))),
    CONSTRAINT call_campaign_contacts_unanswered_attempts_chk CHECK ((unanswered_attempts >= 0))
);

--
-- Name: call_campaign_stations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_campaign_stations (
    campaign_id uuid NOT NULL,
    station_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: call_campaign_step_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_campaign_step_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    contact_id uuid NOT NULL,
    step_key text NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'started'::text NOT NULL,
    station_id uuid,
    call_session_id uuid,
    whatsapp_message_id uuid,
    result text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT call_campaign_step_runs_kind_chk CHECK ((kind = ANY (ARRAY['call'::text, 'message'::text]))),
    CONSTRAINT call_campaign_step_runs_status_chk CHECK ((status = ANY (ARRAY['started'::text, 'done'::text, 'failed'::text])))
);

--
-- Name: call_campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_campaigns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    organization_id uuid NOT NULL,
    run_by text DEFAULT 'rep'::text NOT NULL,
    ai_goal text DEFAULT 'book_meeting'::text NOT NULL,
    ai_instructions text DEFAULT ''::text NOT NULL,
    ai_agent_name text,
    ai_agent_voice text,
    ai_steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    ai_chase_steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    ai_booking_url text,
    ai_booking_message text,
    ai_max_callbacks integer DEFAULT 2 NOT NULL,
    ai_launched_at timestamp with time zone,
    ai_knowledge_ids uuid[],
    ai_voice_engine text DEFAULT 'gemini'::text NOT NULL,
    ai_elevenlabs_voice text,
    ai_caller text DEFAULT 'agent'::text NOT NULL,
    CONSTRAINT call_campaigns_ai_caller_check CHECK ((ai_caller = ANY (ARRAY['agent'::text, 'rep'::text]))),
    CONSTRAINT call_campaigns_ai_goal_chk CHECK ((ai_goal = ANY (ARRAY['book_meeting'::text, 'human_callback'::text, 'either'::text]))),
    CONSTRAINT call_campaigns_ai_max_callbacks_chk CHECK (((ai_max_callbacks >= 0) AND (ai_max_callbacks <= 3))),
    CONSTRAINT call_campaigns_ai_voice_engine_check CHECK ((ai_voice_engine = ANY (ARRAY['gemini'::text, 'elevenlabs'::text]))),
    CONSTRAINT call_campaigns_name_chk CHECK ((length(btrim(name)) > 0)),
    CONSTRAINT call_campaigns_run_by_chk CHECK ((run_by = ANY (ARRAY['rep'::text, 'ai'::text]))),
    CONSTRAINT call_campaigns_status_chk CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text])))
);

--
-- Name: call_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    campaign_contact_id uuid,
    call_session_id uuid,
    phone text NOT NULL,
    body text NOT NULL,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT call_messages_body_chk CHECK ((length(btrim(body)) > 0))
);

--
-- Name: call_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.call_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    crm_record_id uuid,
    phone text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    upload_token_hash text NOT NULL,
    token_expires_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    duration_ms integer,
    recording_key text,
    recording_bytes integer,
    recording_content_type text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    campaign_contact_id uuid,
    disposition text,
    transcript_status text DEFAULT 'none'::text NOT NULL,
    transcript jsonb,
    transcript_error text,
    transcribed_at timestamp with time zone,
    recording_offset_ms integer,
    organization_id uuid NOT NULL,
    mode text DEFAULT 'rep'::text NOT NULL,
    station_id uuid,
    agent_brief text,
    live_phase jsonb,
    claimed_at timestamp with time zone,
    claimed_by text,
    timeline jsonb,
    agent_name text,
    agent_voice text,
    agent_outcome jsonb,
    direction text DEFAULT 'outbound'::text NOT NULL,
    remote_rep jsonb,
    CONSTRAINT call_sessions_direction_chk CHECK ((direction = ANY (ARRAY['outbound'::text, 'inbound'::text]))),
    CONSTRAINT call_sessions_duration_chk CHECK (((duration_ms IS NULL) OR (duration_ms >= 0))),
    CONSTRAINT call_sessions_mode_chk CHECK ((mode = ANY (ARRAY['rep'::text, 'agent'::text, 'agent_cloud'::text]))),
    CONSTRAINT call_sessions_recording_chk CHECK (((status = 'recorded'::text) = (recording_key IS NOT NULL))),
    CONSTRAINT call_sessions_status_chk CHECK ((status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'recorded'::text, 'no_recording'::text, 'failed'::text]))),
    CONSTRAINT call_sessions_transcript_status_chk CHECK ((transcript_status = ANY (ARRAY['none'::text, 'pending'::text, 'done'::text, 'failed'::text])))
);

--
-- Name: calling_proxies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.calling_proxies (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    label text NOT NULL,
    protocol text NOT NULL,
    host text NOT NULL,
    port integer NOT NULL,
    username text,
    password_encrypted text,
    country text,
    timezone text,
    provider text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT calling_proxies_port_chk CHECK (((port >= 1) AND (port <= 65535))),
    CONSTRAINT calling_proxies_protocol_chk CHECK ((protocol = ANY (ARRAY['http'::text, 'socks5'::text])))
);

--
-- Name: calling_stations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.calling_stations (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    phone text NOT NULL,
    launcher text DEFAULT 'cloak'::text NOT NULL,
    gologin_profile_id text,
    status text DEFAULT 'onboarding'::text NOT NULL,
    link_requested_at timestamp with time zone,
    link_code text,
    link_screenshot text,
    link_updated_at timestamp with time zone,
    worker_id text,
    last_seen_at timestamp with time zone,
    last_call_at timestamp with time zone,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    proxy_id uuid,
    fingerprint_seed integer DEFAULT ((floor((random() * (90000)::double precision)) + (10000)::double precision))::integer NOT NULL,
    profile_key text,
    profile_bytes integer,
    profile_version integer DEFAULT 0 NOT NULL,
    profile_saved_at timestamp with time zone,
    linked_phone text,
    link_fresh boolean DEFAULT false NOT NULL,
    lease_holder text,
    lease_until timestamp with time zone,
    calls_per_day integer,
    calling_hours jsonb,
    next_call_at timestamp with time zone,
    automation_started_at timestamp with time zone,
    CONSTRAINT calling_stations_launcher_chk CHECK ((launcher = ANY (ARRAY['cloak'::text, 'local'::text, 'gologin_sdk'::text, 'gologin_cloud'::text]))),
    CONSTRAINT calling_stations_seed_chk CHECK (((fingerprint_seed >= 10000) AND (fingerprint_seed <= 99999))),
    CONSTRAINT calling_stations_status_chk CHECK ((status = ANY (ARRAY['onboarding'::text, 'active'::text, 'paused'::text, 'logged_out'::text, 'banned'::text])))
);

--
-- Name: campaign_daily_metrics; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_daily_metrics (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    channel text DEFAULT 'email'::text NOT NULL,
    day date NOT NULL,
    sent integer DEFAULT 0 NOT NULL,
    delivered integer DEFAULT 0 NOT NULL,
    unique_opens integer DEFAULT 0 NOT NULL,
    unique_clicks integer DEFAULT 0 NOT NULL,
    replies integer DEFAULT 0 NOT NULL,
    positive_replies integer DEFAULT 0 NOT NULL,
    bounces integer DEFAULT 0 NOT NULL,
    unsubscribes integer DEFAULT 0 NOT NULL,
    meetings integer DEFAULT 0 NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    computed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT campaign_daily_metrics_channel_check CHECK ((channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text, 'calling'::text, 'social'::text])))
);

--
-- Name: campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaigns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    input_mode text NOT NULL,
    filters jsonb,
    job_titles text[],
    target_lead_count integer DEFAULT 3000 NOT NULL,
    accumulated_lead_count integer DEFAULT 0 NOT NULL,
    apollo_link text,
    status text DEFAULT 'building'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    target_mode text DEFAULT 'leads'::text NOT NULL,
    target_domain_count integer,
    organization_id uuid NOT NULL
);

--
-- Name: channel_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_settings (
    organization_id uuid NOT NULL,
    channel text NOT NULL,
    "values" jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: clean_domains; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.clean_domains (
    domain text NOT NULL,
    merchant_name text,
    platform text,
    rank bigint,
    country_code text,
    annual_sales numeric,
    categories text,
    installed_apps text,
    installed_apps_names text,
    emails text,
    phones text,
    c1 text,
    c2 text,
    c3 text,
    installed_apps_array text[]
);

--
-- Name: companies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.companies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    domain text NOT NULL,
    name text,
    linkedin_url text,
    raw jsonb DEFAULT '{}'::jsonb NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    custom jsonb DEFAULT '{}'::jsonb NOT NULL,
    version bigint DEFAULT 1 NOT NULL
);

--
-- Name: crm_board_views; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_board_views (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by_user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: crm_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_categories (
    key text NOT NULL,
    label text NOT NULL,
    sort_order integer NOT NULL,
    is_system boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_categories_is_system_chk CHECK ((is_system IS TRUE)),
    CONSTRAINT crm_categories_key_chk CHECK ((key = ANY (ARRAY['customer'::text, 'interested'::text, 'not_interested'::text, 'other'::text]))),
    CONSTRAINT crm_categories_label_chk CHECK ((length(btrim(label)) > 0))
);

--
-- Name: crm_classifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_classifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    message_id uuid NOT NULL,
    expected_context_version integer NOT NULL,
    previous_category_key text,
    previous_subcategory_id uuid,
    proposed_category_key text,
    proposed_subcategory_id uuid,
    applied_category_key text,
    applied_subcategory_id uuid,
    confidence numeric(5,4),
    reasoning text,
    status text NOT NULL,
    provider text,
    model text,
    request jsonb,
    response jsonb,
    error text,
    acknowledged_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_classifications_confidence_chk CHECK (((confidence IS NULL) OR ((confidence >= (0)::numeric) AND (confidence <= (1)::numeric)))),
    CONSTRAINT crm_classifications_context_version_chk CHECK ((expected_context_version >= 0)),
    CONSTRAINT crm_classifications_failed_confidence_chk CHECK (((status = 'failed'::text) OR (confidence IS NOT NULL))),
    CONSTRAINT crm_classifications_status_chk CHECK ((status = ANY (ARRAY['proposed'::text, 'auto_applied'::text, 'accepted'::text, 'rejected'::text, 'overridden'::text, 'stale'::text, 'failed'::text])))
);

--
-- Name: crm_conversation_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_conversation_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    person_id uuid NOT NULL,
    channel text NOT NULL,
    account_ref text NOT NULL,
    direction text NOT NULL,
    idempotency_key text NOT NULL,
    provider_message_id text,
    subject text,
    body_text text NOT NULL,
    body_html text,
    raw jsonb,
    sent_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_conversation_messages_body_chk CHECK ((length(btrim(body_text)) > 0)),
    CONSTRAINT crm_conversation_messages_channel_chk CHECK ((channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text]))),
    CONSTRAINT crm_conversation_messages_direction_chk CHECK ((direction = ANY (ARRAY['inbound'::text, 'outbound'::text]))),
    CONSTRAINT crm_conversation_messages_idempotency_chk CHECK ((length(btrim(idempotency_key)) > 0))
);

--
-- Name: crm_conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    person_id uuid NOT NULL,
    channel text NOT NULL,
    account_ref text NOT NULL,
    provider_thread_id text,
    provider_contact_id text,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_conversations_account_ref_chk CHECK ((length(btrim(account_ref)) > 0)),
    CONSTRAINT crm_conversations_channel_chk CHECK ((channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text]))),
    CONSTRAINT crm_conversations_status_chk CHECK ((status = ANY (ARRAY['active'::text, 'closed'::text])))
);

--
-- Name: crm_draft_knowledge_citations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_draft_knowledge_citations (
    draft_id uuid NOT NULL,
    document_version_id uuid NOT NULL,
    excerpt text NOT NULL,
    excerpt_hash text NOT NULL,
    rank numeric NOT NULL,
    CONSTRAINT crm_draft_knowledge_citations_excerpt_chk CHECK ((length(btrim(excerpt)) > 0)),
    CONSTRAINT crm_draft_knowledge_citations_hash_chk CHECK ((length(btrim(excerpt_hash)) > 0)),
    CONSTRAINT crm_draft_knowledge_citations_rank_chk CHECK ((rank >= (0)::numeric))
);

--
-- Name: crm_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    reply_for_message_id uuid,
    sequence_step_run_id uuid,
    expected_context_version integer NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    channel text NOT NULL,
    subject text,
    ai_body_text text,
    ai_body_html text,
    edited_body_text text,
    edited_body_html text,
    status text DEFAULT 'generating'::text NOT NULL,
    provider text,
    model text,
    request jsonb,
    response jsonb,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    auto_send_at timestamp with time zone,
    to_email text,
    cc_emails jsonb,
    CONSTRAINT crm_drafts_channel_chk CHECK ((channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text]))),
    CONSTRAINT crm_drafts_context_chk CHECK ((expected_context_version >= 0)),
    CONSTRAINT crm_drafts_linkedin_subject_chk CHECK (((channel <> 'linkedin'::text) OR (subject IS NULL))),
    CONSTRAINT crm_drafts_revision_chk CHECK ((revision > 0)),
    CONSTRAINT crm_drafts_status_chk CHECK ((status = ANY (ARRAY['generating'::text, 'awaiting_review'::text, 'sending'::text, 'sent'::text, 'discarded'::text, 'stale'::text, 'failed'::text, 'delivery_uncertain'::text]))),
    CONSTRAINT crm_drafts_whatsapp_subject_chk CHECK (((channel <> 'whatsapp'::text) OR (subject IS NULL)))
);

--
-- Name: crm_email_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_email_drafts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    reply_for_message_id uuid,
    subject text,
    body_html text NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: crm_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    crm_record_id uuid,
    pipeline_id uuid,
    event_type text NOT NULL,
    actor_type text NOT NULL,
    actor_ref text,
    from_data jsonb,
    to_data jsonb,
    meta jsonb,
    context_version integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_events_actor_type_chk CHECK ((actor_type = ANY (ARRAY['ai'::text, 'human'::text, 'system'::text, 'integration'::text, 'authenticated_operator'::text]))),
    CONSTRAINT crm_events_context_version_chk CHECK (((context_version IS NULL) OR (context_version >= 0))),
    CONSTRAINT crm_events_event_type_chk CHECK ((length(btrim(event_type)) > 0)),
    CONSTRAINT crm_events_record_scope_chk CHECK ((((crm_record_id IS NULL) AND (pipeline_id IS NULL)) OR ((crm_record_id IS NOT NULL) AND (pipeline_id IS NOT NULL))))
);

--
-- Name: crm_identity_exceptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_identity_exceptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    channel text NOT NULL,
    account_ref text NOT NULL,
    source_event_key text NOT NULL,
    identity_value text,
    reason text NOT NULL,
    payload jsonb NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    resolved_person_id uuid,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_identity_exceptions_channel_chk CHECK ((channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text]))),
    CONSTRAINT crm_identity_exceptions_reason_chk CHECK ((length(btrim(reason)) > 0)),
    CONSTRAINT crm_identity_exceptions_resolution_chk CHECK ((((status = 'open'::text) AND (resolved_person_id IS NULL) AND (resolved_at IS NULL)) OR ((status = 'resolved'::text) AND (resolved_person_id IS NOT NULL) AND (resolved_at IS NOT NULL)) OR ((status = 'ignored'::text) AND (resolved_person_id IS NULL) AND (resolved_at IS NOT NULL)))),
    CONSTRAINT crm_identity_exceptions_status_chk CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text, 'ignored'::text])))
);

--
-- Name: crm_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 3 NOT NULL,
    run_after timestamp with time zone DEFAULT now() NOT NULL,
    locked_at timestamp with time zone,
    locked_by text,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    failed_at timestamp with time zone,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_jobs_attempts_chk CHECK (((attempts >= 0) AND (max_attempts > 0) AND (attempts <= max_attempts))),
    CONSTRAINT crm_jobs_completion_chk CHECK (((status = ANY (ARRAY['succeeded'::text, 'failed'::text])) = (completed_at IS NOT NULL))),
    CONSTRAINT crm_jobs_entity_type_chk CHECK ((entity_type = ANY (ARRAY['message'::text, 'classification'::text, 'sequence_step_run'::text]))),
    CONSTRAINT crm_jobs_failure_chk CHECK ((((status = 'failed'::text) = (failed_at IS NOT NULL)) AND ((status <> 'failed'::text) OR (length(btrim(last_error)) > 0)))),
    CONSTRAINT crm_jobs_idempotency_chk CHECK ((length(btrim(idempotency_key)) > 0)),
    CONSTRAINT crm_jobs_kind_chk CHECK ((kind = ANY (ARRAY['classification'::text, 'initial_draft'::text, 'due_followup_draft'::text]))),
    CONSTRAINT crm_jobs_kind_entity_chk CHECK ((((kind = 'classification'::text) AND (entity_type = 'message'::text)) OR ((kind = 'initial_draft'::text) AND (entity_type = 'classification'::text)) OR ((kind = 'due_followup_draft'::text) AND (entity_type = 'sequence_step_run'::text)))),
    CONSTRAINT crm_jobs_lock_chk CHECK ((((status = 'running'::text) AND (locked_at IS NOT NULL) AND (locked_by IS NOT NULL) AND (started_at IS NOT NULL)) OR ((status <> 'running'::text) AND (locked_at IS NULL) AND (locked_by IS NULL)))),
    CONSTRAINT crm_jobs_status_chk CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text])))
);

--
-- Name: crm_knowledge_document_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_knowledge_document_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    document_id uuid NOT NULL,
    version integer NOT NULL,
    content text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_knowledge_document_versions_content_chk CHECK ((length(btrim(content)) > 0)),
    CONSTRAINT crm_knowledge_document_versions_version_chk CHECK ((version > 0))
);

--
-- Name: crm_knowledge_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_knowledge_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    kind text NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    always_include boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    latest_version integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_knowledge_documents_kind_chk CHECK ((kind = ANY (ARRAY['company'::text, 'product'::text, 'pricing'::text, 'faq'::text, 'case_study'::text, 'objection'::text, 'scheduling'::text, 'custom'::text]))),
    CONSTRAINT crm_knowledge_documents_latest_version_chk CHECK ((latest_version > 0)),
    CONSTRAINT crm_knowledge_documents_title_chk CHECK ((length(btrim(title)) > 0))
);

--
-- Name: crm_lead_ccs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_lead_ccs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    lead_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: crm_leads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_leads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    first_name text,
    last_name text,
    company text,
    domain text,
    smartlead_lead_id text,
    smartlead_campaign_id text,
    campaign_id uuid,
    current_status_key text,
    previous_status_key text,
    state text DEFAULT 'pending'::text NOT NULL,
    followups_sent integer DEFAULT 0 NOT NULL,
    next_action_at timestamp with time zone,
    last_reply_at timestamp with time zone,
    last_action_at timestamp with time zone,
    do_not_contact boolean DEFAULT false NOT NULL,
    ai_confidence numeric,
    needs_review boolean DEFAULT false NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    mailbox text,
    organization_id uuid NOT NULL
);

--
-- Name: crm_meetings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_meetings (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    person_id uuid NOT NULL,
    provider text DEFAULT 'calcom'::text NOT NULL,
    provider_booking_uid text,
    status text DEFAULT 'booked'::text NOT NULL,
    start_at timestamp with time zone NOT NULL,
    end_at timestamp with time zone NOT NULL,
    booked_at timestamp with time zone DEFAULT now() NOT NULL,
    cancelled_at timestamp with time zone,
    outcome text,
    outcome_at timestamp with time zone,
    outcome_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider_target text,
    join_url text,
    reschedule_url text,
    meeting_timezone text,
    CONSTRAINT crm_meetings_outcome_at_chk CHECK (((outcome IS NULL) = (outcome_at IS NULL))),
    CONSTRAINT crm_meetings_outcome_chk CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['showed'::text, 'no_show'::text])))),
    CONSTRAINT crm_meetings_provider_chk CHECK ((provider = ANY (ARRAY['calcom'::text, 'calendly'::text, 'google'::text]))),
    CONSTRAINT crm_meetings_status_chk CHECK ((status = ANY (ARRAY['booked'::text, 'cancelled'::text]))),
    CONSTRAINT crm_meetings_time_chk CHECK ((end_at >= start_at))
);

--
-- Name: crm_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    direction text NOT NULL,
    smartlead_message_id text,
    subject text,
    body_text text,
    body_html text,
    from_email text,
    to_email text,
    sent_at timestamp with time zone,
    raw jsonb,
    created_at timestamp with time zone DEFAULT now(),
    important boolean DEFAULT false NOT NULL,
    opened_at timestamp with time zone
);

--
-- Name: crm_notes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid,
    title text NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL
);

--
-- Name: crm_person_contact_policies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_person_contact_policies (
    person_id uuid NOT NULL,
    do_not_contact boolean DEFAULT false NOT NULL,
    reason text,
    source text,
    set_at timestamp with time zone,
    cleared_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_person_contact_policies_reason_chk CHECK (((reason IS NULL) OR (length(btrim(reason)) > 0))),
    CONSTRAINT crm_person_contact_policies_source_chk CHECK (((source IS NULL) OR (source = ANY (ARRAY['human'::text, 'integration'::text, 'inbound_request'::text])))),
    CONSTRAINT crm_person_contact_policies_state_chk CHECK ((((do_not_contact IS TRUE) AND (source IS NOT NULL) AND (set_at IS NOT NULL) AND (cleared_at IS NULL)) OR ((do_not_contact IS FALSE) AND (source IS NOT NULL) AND (set_at IS NOT NULL) AND (cleared_at IS NOT NULL)) OR ((do_not_contact IS FALSE) AND (source IS NULL) AND (set_at IS NULL) AND (cleared_at IS NULL)))),
    CONSTRAINT crm_person_contact_policies_timestamp_chk CHECK (((set_at IS NULL) OR (cleared_at IS NULL) OR (cleared_at >= set_at)))
);

--
-- Name: crm_pipelines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_pipelines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_pipelines_name_chk CHECK ((length(btrim(name)) > 0))
);

--
-- Name: crm_record_sequence_overrides; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_record_sequence_overrides (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    sequence_id uuid NOT NULL,
    source text NOT NULL,
    effective_at timestamp with time zone DEFAULT now() NOT NULL,
    cleared_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_record_sequence_overrides_source_chk CHECK ((source = ANY (ARRAY['human'::text, 'integration'::text]))),
    CONSTRAINT crm_record_sequence_overrides_time_chk CHECK (((cleared_at IS NULL) OR (cleared_at >= effective_at)))
);

--
-- Name: crm_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    pipeline_id uuid NOT NULL,
    category_key text,
    subcategory_id uuid,
    workflow_state text DEFAULT 'unclassified'::text NOT NULL,
    category_source text,
    category_locked boolean DEFAULT false NOT NULL,
    active_channel text,
    latest_inbound_message_id uuid,
    context_version integer DEFAULT 0 NOT NULL,
    last_inbound_at timestamp with time zone,
    last_outbound_at timestamp with time zone,
    last_interaction_at timestamp with time zone,
    next_action_at timestamp with time zone,
    closed_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    booking_code text,
    booking_link_first_sent_at timestamp with time zone,
    booking_link_sent_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT crm_records_active_channel_chk CHECK (((active_channel IS NULL) OR (active_channel = ANY (ARRAY['email'::text, 'linkedin'::text, 'whatsapp'::text])))),
    CONSTRAINT crm_records_category_lock_chk CHECK (((category_locked IS FALSE) OR (NOT (category_key IS DISTINCT FROM 'customer'::text)))),
    CONSTRAINT crm_records_category_source_chk CHECK (((category_source IS NULL) OR (category_source = ANY (ARRAY['ai'::text, 'human'::text, 'integration'::text])))),
    CONSTRAINT crm_records_category_source_presence_chk CHECK (((category_key IS NULL) = (category_source IS NULL))),
    CONSTRAINT crm_records_closed_reason_chk CHECK (((closed_reason IS NULL) OR (length(btrim(closed_reason)) > 0))),
    CONSTRAINT crm_records_context_version_chk CHECK ((context_version >= 0)),
    CONSTRAINT crm_records_subcategory_category_chk CHECK (((subcategory_id IS NULL) OR (category_key IS NOT NULL))),
    CONSTRAINT crm_records_workflow_state_chk CHECK ((workflow_state = ANY (ARRAY['unclassified'::text, 'classifying'::text, 'action_required'::text, 'waiting'::text, 'idle'::text, 'paused'::text, 'closed'::text, 'error'::text])))
);

--
-- Name: crm_referrals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_referrals (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    referrer_person_id uuid NOT NULL,
    source_message_id uuid,
    name text,
    email text,
    phone text,
    linkedin_url text,
    role text,
    company_name text,
    context text,
    anonymous boolean DEFAULT false NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    source text NOT NULL,
    referred_person_id uuid,
    channels jsonb,
    decided_by text,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_referrals_contact_chk CHECK (((name IS NOT NULL) OR (email IS NOT NULL) OR (phone IS NOT NULL) OR (linkedin_url IS NOT NULL))),
    CONSTRAINT crm_referrals_source_chk CHECK ((source = ANY (ARRAY['ai'::text, 'human'::text]))),
    CONSTRAINT crm_referrals_status_chk CHECK ((status = ANY (ARRAY['pending'::text, 'started'::text, 'dismissed'::text])))
);

--
-- Name: crm_send_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_send_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    draft_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    status text DEFAULT 'prepared'::text NOT NULL,
    actor_type text DEFAULT 'authenticated_operator'::text NOT NULL,
    request_id text NOT NULL,
    provider text NOT NULL,
    account_ref text NOT NULL,
    provider_request_id text,
    provider_message_id text,
    request jsonb,
    response jsonb,
    error text,
    reconciled_at timestamp with time zone,
    reconciliation_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_send_attempts_account_chk CHECK ((length(btrim(account_ref)) > 0)),
    CONSTRAINT crm_send_attempts_actor_chk CHECK ((actor_type = ANY (ARRAY['authenticated_operator'::text, 'system'::text]))),
    CONSTRAINT crm_send_attempts_idempotency_chk CHECK ((length(btrim(idempotency_key)) > 0)),
    CONSTRAINT crm_send_attempts_provider_chk CHECK ((length(btrim(provider)) > 0)),
    CONSTRAINT crm_send_attempts_reconciliation_chk CHECK (((status <> 'reconciled'::text) OR ((reconciled_at IS NOT NULL) AND (length(btrim(reconciliation_note)) > 0)))),
    CONSTRAINT crm_send_attempts_request_id_chk CHECK ((length(btrim(request_id)) > 0)),
    CONSTRAINT crm_send_attempts_status_chk CHECK ((status = ANY (ARRAY['prepared'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'delivery_uncertain'::text, 'reconciled'::text])))
);

--
-- Name: crm_sequence_channel_migration_audit_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.crm_sequence_channel_migration_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: crm_sequence_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_sequence_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    crm_record_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    sequence_id uuid NOT NULL,
    sequence_version_id uuid NOT NULL,
    subcategory_id uuid NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    current_step_position integer DEFAULT 1 NOT NULL,
    start_step_position integer DEFAULT 1 NOT NULL,
    started_by text NOT NULL,
    trigger_message_id uuid NOT NULL,
    last_inbound_at_start timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    CONSTRAINT crm_sequence_runs_positions_chk CHECK (((start_step_position > 0) AND (current_step_position >= start_step_position))),
    CONSTRAINT crm_sequence_runs_started_by_chk CHECK ((started_by = ANY (ARRAY['ai_assignment'::text, 'human_override'::text]))),
    CONSTRAINT crm_sequence_runs_status_chk CHECK ((status = ANY (ARRAY['active'::text, 'interrupted'::text, 'paused'::text, 'completed'::text, 'cancelled'::text])))
);

--
-- Name: crm_sequence_step_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_sequence_step_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sequence_run_id uuid NOT NULL,
    sequence_step_id uuid NOT NULL,
    status text DEFAULT 'scheduled'::text NOT NULL,
    due_at timestamp with time zone NOT NULL,
    draft_id uuid,
    sent_message_id uuid,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_error text,
    expected_context_version integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_sequence_step_runs_attempts_chk CHECK ((attempt_count >= 0)),
    CONSTRAINT crm_sequence_step_runs_context_chk CHECK ((expected_context_version >= 0)),
    CONSTRAINT crm_sequence_step_runs_sent_message_chk CHECK (((status <> 'sent'::text) OR (sent_message_id IS NOT NULL))),
    CONSTRAINT crm_sequence_step_runs_status_chk CHECK ((status = ANY (ARRAY['scheduled'::text, 'drafting'::text, 'awaiting_review'::text, 'sent'::text, 'skipped'::text, 'cancelled'::text, 'failed'::text])))
);

--
-- Name: crm_sequence_steps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_sequence_steps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sequence_version_id uuid NOT NULL,
    "position" integer NOT NULL,
    step_type text NOT NULL,
    name text NOT NULL,
    delay_minutes integer NOT NULL,
    subject_template text,
    body_template text,
    ai_instructions text NOT NULL,
    knowledge_tags text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    timing text DEFAULT 'after_previous'::text NOT NULL,
    channel text DEFAULT 'same'::text NOT NULL,
    CONSTRAINT crm_sequence_steps_ai_instructions_chk CHECK ((length(btrim(ai_instructions)) > 0)),
    CONSTRAINT crm_sequence_steps_channel_chk CHECK (((channel = ANY (ARRAY['same'::text, 'other'::text])) AND (("position" > 1) OR (channel = 'same'::text)))),
    CONSTRAINT crm_sequence_steps_delay_chk CHECK ((delay_minutes >= 0)),
    CONSTRAINT crm_sequence_steps_name_chk CHECK ((length(btrim(name)) > 0)),
    CONSTRAINT crm_sequence_steps_position_chk CHECK (("position" > 0)),
    CONSTRAINT crm_sequence_steps_semantics_chk CHECK (((("position" = 1) AND (step_type = 'reply'::text) AND (delay_minutes = 0)) OR (("position" > 1) AND (step_type = 'follow_up'::text)))),
    CONSTRAINT crm_sequence_steps_timing_chk CHECK (((timing = ANY (ARRAY['after_previous'::text, 'before_meeting'::text])) AND (("position" > 1) OR (timing = 'after_previous'::text))))
);

--
-- Name: crm_sequence_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_sequence_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sequence_id uuid NOT NULL,
    version integer NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    published_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT crm_sequence_versions_published_at_chk CHECK ((((status = 'draft'::text) AND (published_at IS NULL)) OR ((status = 'published'::text) AND (published_at IS NOT NULL)))),
    CONSTRAINT crm_sequence_versions_status_chk CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text]))),
    CONSTRAINT crm_sequence_versions_version_chk CHECK ((version > 0))
);

--
-- Name: crm_sequences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_sequences (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    status text DEFAULT 'active'::text NOT NULL,
    draft_version_id uuid NOT NULL,
    latest_published_version_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    auto_send_follow_ups boolean DEFAULT false NOT NULL,
    auto_send_reply boolean DEFAULT false NOT NULL,
    then_sequence_id uuid,
    CONSTRAINT crm_sequences_name_chk CHECK ((length(btrim(name)) > 0)),
    CONSTRAINT crm_sequences_status_chk CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

--
-- Name: crm_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_settings (
    pipeline_id uuid NOT NULL,
    auto_apply_confidence numeric(4,3) DEFAULT 0.85 NOT NULL,
    review_other boolean DEFAULT true NOT NULL,
    customer_requires_review boolean DEFAULT true NOT NULL,
    human_send_only boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    draft_instructions jsonb,
    classification_instructions jsonb,
    calling_instructions jsonb,
    booking_url text,
    CONSTRAINT crm_settings_booking_url_chk CHECK (((booking_url IS NULL) OR ((booking_url ~ '^https?://'::text) AND (length(booking_url) <= 2000)))),
    CONSTRAINT crm_settings_calling_instructions_shape_chk CHECK (((calling_instructions IS NULL) OR ((jsonb_typeof(calling_instructions) = 'array'::text) AND (length((calling_instructions)::text) <= 60000)))),
    CONSTRAINT crm_settings_confidence_chk CHECK (((auto_apply_confidence >= (0)::numeric) AND (auto_apply_confidence <= (1)::numeric))),
    CONSTRAINT crm_settings_human_send_only_chk CHECK ((human_send_only IS TRUE)),
    CONSTRAINT crm_settings_instructions_shape_chk CHECK ((((draft_instructions IS NULL) OR ((jsonb_typeof(draft_instructions) = 'array'::text) AND (length((draft_instructions)::text) <= 60000))) AND ((classification_instructions IS NULL) OR ((jsonb_typeof(classification_instructions) = 'array'::text) AND (length((classification_instructions)::text) <= 60000)))))
);

--
-- Name: crm_status_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_status_config (
    status_key text NOT NULL,
    label text NOT NULL,
    status_group text NOT NULL,
    pending_action text NOT NULL,
    followup_plan jsonb NOT NULL,
    closing_action text,
    is_terminal boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    active boolean DEFAULT true NOT NULL
);

--
-- Name: crm_subcategories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_subcategories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pipeline_id uuid NOT NULL,
    category_key text NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    description text,
    classification_guidance text,
    active boolean DEFAULT true NOT NULL,
    review_required boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    stage_rank integer,
    CONSTRAINT crm_subcategories_key_chk CHECK ((key ~ '^[a-z][a-z0-9_]*$'::text)),
    CONSTRAINT crm_subcategories_name_chk CHECK ((length(btrim(name)) > 0)),
    CONSTRAINT crm_subcategories_sort_order_chk CHECK ((sort_order >= 0)),
    CONSTRAINT crm_subcategories_stage_rank_chk CHECK (((stage_rank IS NULL) OR (stage_rank >= 1)))
);

--
-- Name: crm_subcategory_sequence_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_subcategory_sequence_assignments (
    subcategory_id uuid NOT NULL,
    sequence_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: crm_tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid,
    name text NOT NULL,
    description text,
    is_completed boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL
);

--
-- Name: crm_webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.crm_webhook_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text DEFAULT 'smartlead'::text NOT NULL,
    event_type text,
    payload jsonb NOT NULL,
    processed boolean DEFAULT false NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now(),
    title text,
    status text DEFAULT 'ok'::text NOT NULL,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    organization_id uuid NOT NULL,
    provider_event_key text,
    attempts integer DEFAULT 0 NOT NULL,
    retry_at timestamp with time zone
);

--
-- Name: database_backups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.database_backups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    ok boolean NOT NULL,
    label text,
    started_at timestamp with time zone,
    finished_at timestamp with time zone DEFAULT now() NOT NULL,
    size_bytes bigint,
    repo_size_bytes bigint,
    detail jsonb,
    CONSTRAINT database_backups_kind_check CHECK ((kind = ANY (ARRAY['full'::text, 'diff'::text, 'incr'::text, 'restore_drill'::text])))
);

--
-- Name: discovery_attributions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_attributions (
    organization_id uuid NOT NULL,
    execution_id uuid NOT NULL,
    source_ref text NOT NULL,
    reference text,
    identity_id uuid,
    disposition text NOT NULL,
    discovered_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: discovery_batches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_batches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    execution_id uuid NOT NULL,
    "position" integer NOT NULL,
    source_ref text NOT NULL,
    reference text,
    candidate jsonb NOT NULL,
    normalized_result jsonb,
    status text DEFAULT 'queued'::text NOT NULL,
    disposition text,
    identity_id uuid,
    attempt integer DEFAULT 0 NOT NULL,
    operation_version integer DEFAULT 1 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    provider_ref text,
    estimate_micros bigint,
    held_micros bigint DEFAULT 0 NOT NULL,
    settled_micros bigint,
    released_micros bigint DEFAULT 0 NOT NULL,
    CONSTRAINT discovery_batches_attempt_check CHECK ((attempt >= 0)),
    CONSTRAINT discovery_batches_check CHECK (((lease_token IS NULL) = (lease_until IS NULL))),
    CONSTRAINT discovery_batches_check1 CHECK (((held_micros = 0) OR (status = ANY (ARRAY['reserved'::text, 'in_flight'::text, 'reconciling'::text])))),
    CONSTRAINT discovery_batches_estimate_micros_check CHECK ((estimate_micros >= 0)),
    CONSTRAINT discovery_batches_held_micros_check CHECK ((held_micros >= 0)),
    CONSTRAINT discovery_batches_operation_version_check CHECK ((operation_version > 0)),
    CONSTRAINT discovery_batches_position_check CHECK (("position" > 0)),
    CONSTRAINT discovery_batches_released_micros_check CHECK ((released_micros >= 0)),
    CONSTRAINT discovery_batches_settled_micros_check CHECK ((settled_micros >= 0)),
    CONSTRAINT discovery_batches_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'reserved'::text, 'in_flight'::text, 'reconciling'::text, 'completed'::text, 'skipped'::text, 'failed'::text, 'cancelled'::text])))
);

--
-- Name: discovery_campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_campaigns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    method text NOT NULL,
    name text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    approval_status text DEFAULT 'draft'::text NOT NULL,
    approved_revision integer,
    approved_by uuid,
    approved_at timestamp with time zone,
    discovery_status text DEFAULT 'not_started'::text NOT NULL,
    enrichment_status text DEFAULT 'not_started'::text NOT NULL,
    synchronization_status text DEFAULT 'not_started'::text NOT NULL,
    research_status text DEFAULT 'not_started'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    pipeline_paused boolean DEFAULT false NOT NULL,
    pipeline_note text,
    pipeline_phases jsonb DEFAULT '{}'::jsonb NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT discovery_campaign_approval_ck CHECK (((approval_status = ANY (ARRAY['draft'::text, 'awaiting_approval'::text, 'approved'::text])) AND (((approval_status = 'approved'::text) AND (approved_revision IS NOT NULL) AND (approved_revision = revision) AND (approved_at IS NOT NULL)) OR ((approval_status <> 'approved'::text) AND (approved_revision IS NULL) AND (approved_at IS NULL))))),
    CONSTRAINT discovery_campaign_method_ck CHECK ((method = ANY (ARRAY['keyword'::text, 'company'::text, 'profile'::text]))),
    CONSTRAINT discovery_campaign_revision_ck CHECK ((revision > 0))
);

--
-- Name: discovery_checkpoints; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_checkpoints (
    id bigint NOT NULL,
    organization_id uuid NOT NULL,
    execution_id uuid NOT NULL,
    batch_id uuid,
    actor_id uuid,
    event text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: discovery_checkpoints_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.discovery_checkpoints ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.discovery_checkpoints_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: discovery_config_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_config_versions (
    organization_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    revision integer NOT NULL,
    config jsonb NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT discovery_config_version_revision_ck CHECK ((revision > 0))
);

--
-- Name: discovery_executions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_executions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    revision integer NOT NULL,
    request_key uuid NOT NULL,
    mode text DEFAULT 'fixture'::text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    budget_micros bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT discovery_executions_budget_micros_check CHECK ((budget_micros >= 0)),
    CONSTRAINT discovery_executions_mode_check CHECK (((mode = ANY (ARRAY['fixture'::text, 'live'::text])) OR ((mode = 'live_recovery'::text) AND (status = 'completed'::text)))),
    CONSTRAINT discovery_executions_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'cancelling'::text, 'cancelled'::text, 'completed'::text, 'failed'::text, 'reconciling'::text])))
);

--
-- Name: discovery_identities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_identities (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid,
    legacy_crm_id uuid,
    enrichment_job_id uuid
);

--
-- Name: discovery_identity_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_identity_keys (
    organization_id uuid NOT NULL,
    key_hash text NOT NULL,
    identity_id uuid,
    deleted boolean DEFAULT false NOT NULL,
    CONSTRAINT discovery_identity_keys_check CHECK ((deleted OR (identity_id IS NOT NULL))),
    CONSTRAINT discovery_identity_keys_key_hash_check CHECK ((length(key_hash) = 64))
);

--
-- Name: discovery_leads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_leads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    execution_id uuid,
    person_id uuid NOT NULL,
    linkedin_url text NOT NULL,
    stage text DEFAULT 'enrich'::text NOT NULL,
    stop_reason text,
    enrich_status text DEFAULT 'pending'::text NOT NULL,
    verify_status text DEFAULT 'pending'::text NOT NULL,
    research_status text DEFAULT 'pending'::text NOT NULL,
    sync_status text DEFAULT 'pending'::text NOT NULL,
    enrichment jsonb,
    enriched_at timestamp with time zone,
    credits_left integer,
    email_checks jsonb DEFAULT '[]'::jsonb NOT NULL,
    outreach_email text,
    verified_at timestamp with time zone,
    researched_at timestamp with time zone,
    crm_record_id uuid,
    baserow_row_id integer,
    synced_at timestamp with time zone,
    last_error text,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT discovery_leads_stage_ck CHECK ((stage = ANY (ARRAY['enrich'::text, 'verify'::text, 'research'::text, 'sync'::text, 'done'::text, 'stopped'::text])))
);

--
-- Name: discovery_recommendation_sets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_recommendation_sets (
    organization_id uuid NOT NULL,
    id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    revision integer NOT NULL,
    prompt_version integer,
    profile_version integer,
    model_version integer,
    model text NOT NULL,
    provider text NOT NULL,
    requested_by uuid,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: discovery_search_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_search_history (
    organization_id uuid NOT NULL,
    fingerprint text NOT NULL,
    campaign_id uuid NOT NULL,
    revision integer NOT NULL,
    event_key text NOT NULL,
    execution_id uuid,
    state text NOT NULL,
    details jsonb DEFAULT '{"pages": []}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT discovery_search_history_check CHECK (((state = 'approved'::text) = (execution_id IS NULL))),
    CONSTRAINT discovery_search_history_state_check CHECK ((state = ANY (ARRAY['approved'::text, 'partial'::text, 'completed'::text, 'exhausted'::text])))
);

--
-- Name: discovery_search_identities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discovery_search_identities (
    organization_id uuid NOT NULL,
    fingerprint text NOT NULL,
    kind text NOT NULL,
    original jsonb NOT NULL,
    normalized jsonb NOT NULL,
    CONSTRAINT discovery_search_identities_fingerprint_check CHECK ((length(fingerprint) = 64)),
    CONSTRAINT discovery_search_identities_kind_check CHECK ((kind = ANY (ARRAY['keyword'::text, 'company'::text])))
);

--
-- Name: domains; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.domains (
    domain text NOT NULL,
    about_us_url text,
    aliases text,
    android_app_id text,
    average_product_price numeric,
    average_product_price_usd numeric,
    average_product_weight numeric,
    brands_page_url text,
    categories text,
    city text,
    cluster_domains text,
    combined_avgrating numeric,
    combined_followers bigint,
    combined_reviews bigint,
    common_crawl_centrality numeric,
    common_crawl_pagerank numeric,
    company_ids text,
    company_location text,
    contact_page_url text,
    country_code text,
    created text,
    currency text,
    description text,
    domain_count bigint,
    domain_tld1 text,
    domain_url text,
    emails text,
    employee_count bigint,
    estimated_monthly_pageviews bigint,
    estimated_monthly_sales text,
    estimated_monthly_visits bigint,
    estimated_yearly_sales text,
    facebook text,
    facebook_group text,
    facebook_group_url text,
    facebook_url text,
    faq_page_url text,
    favicon_url text,
    features text,
    financing_page_url text,
    has_cms boolean,
    headless boolean,
    instagram text,
    instagram_url text,
    installed_apps text,
    installed_apps_count bigint,
    installed_apps_names text,
    ios_app_id text,
    judgeme_avgrating numeric,
    judgeme_reviews bigint,
    language_code text,
    last_plan text,
    last_plan_changed text,
    last_platform text,
    last_platform_changed text,
    last_theme text,
    last_theme_changed text,
    linkedin_account text,
    linkedin_url text,
    loox_avgrating numeric,
    loox_reviews bigint,
    maximum_product_price numeric,
    maximum_product_weight numeric,
    merchant_name text,
    meta_description text,
    meta_keywords text,
    minimum_product_price numeric,
    minimum_product_weight numeric,
    monthly_app_spend numeric,
    most_recent_product_image_url text,
    most_recent_product_title text,
    most_recent_product_url text,
    notes text,
    okendo_avgrating numeric,
    okendo_reviews bigint,
    open_graph_image_url text,
    phones text,
    pinterest text,
    pinterest_followers bigint,
    pinterest_followers_30d bigint,
    pinterest_followers_90d bigint,
    pinterest_posts bigint,
    pinterest_url text,
    plan text,
    platform text,
    platform_domain text,
    platform_rank bigint,
    platform_rank_percentile numeric,
    platform_version text,
    product_images bigint,
    product_images_created_30 bigint,
    product_images_created_365 bigint,
    product_images_created_90 bigint,
    product_to_vendor numeric,
    product_variants bigint,
    products_created_30 bigint,
    products_created_365 bigint,
    products_created_90 bigint,
    products_sold bigint,
    rank bigint,
    rank_percentile numeric,
    region text,
    retailer_url text,
    returns_page_url text,
    rio_avgrating numeric,
    rio_reviews bigint,
    sales_channel_abound text,
    sales_channel_amazon text,
    sales_channel_chownow text,
    sales_channel_doordash text,
    sales_channel_ebay text,
    sales_channel_etsy text,
    sales_channel_grubhub text,
    sales_channel_postmates text,
    sales_channel_ubereats text,
    sales_channels text,
    shipping_carriers text,
    ships_to_countries text,
    stamped_avgrating numeric,
    stamped_reviews bigint,
    state text,
    status text,
    store_locator_url text,
    street_address text,
    subregion text,
    tags text,
    technologies text,
    technologies_count bigint,
    theme text,
    theme_change_30 bigint,
    theme_change_90 bigint,
    theme_spend numeric,
    theme_style text,
    theme_vendor text,
    tiktok text,
    tiktok_followers bigint,
    tiktok_followers_30d bigint,
    tiktok_followers_90d bigint,
    tiktok_url text,
    title text,
    tracking_page_url text,
    trustpilot_avgrating numeric,
    trustpilot_reviews bigint,
    twitter text,
    twitter_followers bigint,
    twitter_followers_30d bigint,
    twitter_followers_90d bigint,
    twitter_posts bigint,
    twitter_url text,
    vendor_count bigint,
    warranty_page_url text,
    whatsapp text,
    whatsapp_url text,
    yotpo_avgrating numeric,
    yotpo_reviews bigint,
    youtube text,
    youtube_channel_url text,
    youtube_followers bigint,
    youtube_followers_30d bigint,
    youtube_followers_90d bigint,
    youtube_url text,
    zip text,
    annual_sales numeric
);

--
-- Name: email_engagement; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_engagement (
    organization_id uuid NOT NULL,
    email_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    first_delivered_at timestamp with time zone,
    first_opened_at timestamp with time zone,
    first_clicked_at timestamp with time zone,
    first_replied_at timestamp with time zone,
    open_count integer DEFAULT 0 NOT NULL,
    click_count integer DEFAULT 0 NOT NULL,
    machine_open_count integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: email_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_events (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    channel text DEFAULT 'email'::text NOT NULL,
    provider text NOT NULL,
    provider_event_id text NOT NULL,
    type text NOT NULL,
    machine boolean DEFAULT false NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT email_events_type_check CHECK ((type = ANY (ARRAY['delivered'::text, 'opened'::text, 'clicked'::text, 'bounced'::text, 'complained'::text, 'unsubscribed'::text, 'replied'::text])))
);

--
-- Name: entity_columns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entity_columns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entity text NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    pg_type text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_core boolean DEFAULT false NOT NULL,
    "position" double precision NOT NULL,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL
);

--
-- Name: grid_cell_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_cell_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    row_id uuid NOT NULL,
    column_key text NOT NULL,
    provider text,
    outcome text NOT NULL,
    cost_cents numeric(12,6) DEFAULT 0 NOT NULL,
    latency_ms integer,
    request jsonb,
    response jsonb,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: grid_columns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_columns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    depends_on text[] DEFAULT '{}'::text[] NOT NULL,
    "position" double precision NOT NULL,
    auto_run boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: grid_folders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_folders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    parent_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL
);

--
-- Name: grid_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    row_id uuid NOT NULL,
    column_key text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 3 NOT NULL,
    run_after timestamp with time zone DEFAULT now(),
    locked_at timestamp with time zone,
    error text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    provider_state jsonb
);

--
-- Name: grid_provider_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_provider_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_id uuid NOT NULL,
    encrypted_payload text NOT NULL,
    encryption_version text DEFAULT 'v1'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: grid_providers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_providers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    base_url text,
    auth_env_var text,
    default_cost_cents numeric(12,6) DEFAULT 0 NOT NULL,
    rate_limit_per_min integer,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL
);

--
-- Name: grid_row_version_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.grid_row_version_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: grid_rows; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_rows (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    table_id uuid NOT NULL,
    "position" double precision NOT NULL,
    cells jsonb DEFAULT '{}'::jsonb NOT NULL,
    cell_meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    version bigint DEFAULT nextval('public.grid_row_version_seq'::regclass) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: grid_tables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_tables (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    auto_run boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    "position" double precision NOT NULL,
    workbook_id uuid NOT NULL,
    view jsonb DEFAULT '{}'::jsonb NOT NULL,
    organization_id uuid NOT NULL
);

--
-- Name: grid_workbooks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.grid_workbooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    folder_id uuid,
    organization_id uuid NOT NULL
);

--
-- Name: import_chunks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.import_chunks (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    chunk_number integer NOT NULL,
    start_row integer NOT NULL,
    end_row integer NOT NULL,
    rows jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_holder text,
    lease_until timestamp with time zone,
    result jsonb,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT import_chunks_chunk_number_check CHECK ((chunk_number >= 0)),
    CONSTRAINT import_chunks_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text])))
);

--
-- Name: import_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.import_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text NOT NULL,
    grid_table_id uuid,
    filename text,
    destination text NOT NULL,
    mapping jsonb NOT NULL,
    stats jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    destination_campaign_id text,
    organization_id uuid NOT NULL,
    status text DEFAULT 'completed'::text NOT NULL,
    target_key text DEFAULT 'leads'::text NOT NULL,
    target_list_id uuid,
    total_rows integer DEFAULT 0 NOT NULL,
    processed integer DEFAULT 0 NOT NULL,
    inserted integer DEFAULT 0 NOT NULL,
    duplicates integer DEFAULT 0 NOT NULL,
    invalid integer DEFAULT 0 NOT NULL,
    review integer DEFAULT 0 NOT NULL,
    file_hash text,
    file_size integer,
    headers jsonb,
    report jsonb,
    error text,
    created_by text,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT import_runs_status_check CHECK ((status = ANY (ARRAY['uploaded'::text, 'queued'::text, 'running'::text, 'completed'::text, 'completed_with_issues'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT import_runs_target_key_check CHECK ((target_key = ANY (ARRAY['leads'::text, 'companies'::text, 'suppressions'::text])))
);

--
-- Name: imported_lead_verifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.imported_lead_verifications (
    organization_id uuid NOT NULL,
    origin text NOT NULL,
    table_id bigint NOT NULL,
    row_id bigint NOT NULL,
    email_digest text NOT NULL,
    status text NOT NULL,
    checked_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: initial_outreach_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.initial_outreach_emails (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    lead_key text NOT NULL,
    version integer NOT NULL,
    research_digest text NOT NULL,
    recipient text NOT NULL,
    content jsonb NOT NULL,
    choice jsonb NOT NULL,
    sender text NOT NULL,
    campaign_id uuid,
    status text DEFAULT 'draft'::text NOT NULL,
    created_by uuid,
    approved_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_at timestamp with time zone,
    attempted_at timestamp with time zone,
    final_content jsonb,
    provider_id text,
    message_id text,
    thread_id text,
    provider_status text,
    provider_created_at text,
    encrypted_receipt text,
    synced_at timestamp with time zone
);

--
-- Name: initial_outreach_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.initial_outreach_settings (
    organization_id uuid NOT NULL,
    scope text NOT NULL,
    mode text NOT NULL
);

--
-- Name: initial_research_approvals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.initial_research_approvals (
    organization_id uuid NOT NULL,
    lead_key text NOT NULL,
    digest text NOT NULL,
    approved_by uuid,
    approved_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: invitations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    email text NOT NULL,
    role text,
    team_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    inviter_id uuid NOT NULL
);

--
-- Name: jwks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.jwks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    public_key text NOT NULL,
    private_key text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    alg text,
    crv text
);

--
-- Name: lead_discovery_searches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_discovery_searches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    kind text NOT NULL,
    criteria jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_discovery_searches_kind_check CHECK ((kind = ANY (ARRAY['saved'::text, 'preview'::text])))
);

--
-- Name: lead_duplicate_reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_duplicate_reviews (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    matched_person_ids uuid[] NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    resolved_by text,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_duplicate_reviews_reason_check CHECK ((reason = ANY (ARRAY['same_name_company'::text, 'same_email'::text, 'same_linkedin'::text]))),
    CONSTRAINT lead_duplicate_reviews_status_check CHECK ((status = ANY (ARRAY['open'::text, 'not_duplicate'::text, 'duplicate'::text])))
);

--
-- Name: lead_identities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_identities (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    person_id uuid NOT NULL,
    type text NOT NULL,
    value text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_identities_type_check CHECK ((type = ANY (ARRAY['email'::text, 'linkedin'::text, 'name_company'::text]))),
    CONSTRAINT lead_identities_value_check CHECK (((length(value) >= 1) AND (length(value) <= 1000)))
);

--
-- Name: lead_list_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_list_memberships (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    list_id uuid NOT NULL,
    person_id uuid NOT NULL,
    added_by_type text NOT NULL,
    added_by text,
    import_run_id uuid,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_list_memberships_added_by_type_check CHECK ((added_by_type = ANY (ARRAY['import'::text, 'person'::text, 'baserow'::text, 'api'::text])))
);

--
-- Name: lead_lists; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_lists (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    source text DEFAULT 'manual'::text NOT NULL,
    created_by text,
    version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_lists_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
    CONSTRAINT lead_lists_source_check CHECK ((source = ANY (ARRAY['csv'::text, 'excel'::text, 'google_sheet'::text, 'baserow'::text, 'discovery'::text, 'api'::text, 'manual'::text, 'mixed'::text])))
);

--
-- Name: lead_research; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lead_research (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subject_key text NOT NULL,
    person_id uuid,
    origin text NOT NULL,
    status text NOT NULL,
    report jsonb,
    sources jsonb DEFAULT '[]'::jsonb NOT NULL,
    facts jsonb DEFAULT '[]'::jsonb NOT NULL,
    confidence text,
    confidence_score integer,
    verification text DEFAULT 'needs_review'::text NOT NULL,
    verified_by uuid,
    verified_at timestamp with time zone,
    verified_digest text,
    verification_notes jsonb DEFAULT '[]'::jsonb NOT NULL,
    digest text NOT NULL,
    email_digest text,
    email_status text,
    email_checked_at timestamp with time zone,
    researched_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    model text,
    execution_id uuid,
    agent_prompt_version integer,
    task_prompt_version integer,
    profile_version integer,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lead_research_confidence_check CHECK ((confidence = ANY (ARRAY['High'::text, 'Medium'::text, 'Low'::text]))),
    CONSTRAINT lead_research_confidence_score_check CHECK (((confidence_score >= 0) AND (confidence_score <= 100))),
    CONSTRAINT lead_research_origin_check CHECK ((origin = ANY (ARRAY['agent'::text, 'baserow'::text]))),
    CONSTRAINT lead_research_status_check CHECK ((status = ANY (ARRAY['complete'::text, 'partial'::text, 'failed'::text]))),
    CONSTRAINT lead_research_verification_check CHECK ((verification = ANY (ARRAY['verified'::text, 'needs_review'::text, 'rejected'::text])))
);

--
-- Name: meeting_proposals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meeting_proposals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    record_id uuid NOT NULL,
    enrollment_id uuid,
    provider text NOT NULL,
    target text NOT NULL,
    email text NOT NULL,
    timezone text NOT NULL,
    slots jsonb NOT NULL,
    selected jsonb,
    status text NOT NULL,
    confirmed_by text,
    provider_uid text,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    crm_sync text,
    CONSTRAINT meeting_proposals_provider_check CHECK ((provider = ANY (ARRAY['calendly'::text, 'google'::text]))),
    CONSTRAINT meeting_proposals_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'link'::text, 'submitting'::text, 'uncertain'::text, 'booked'::text, 'closed'::text])))
);

--
-- Name: members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: monitoring_checks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.monitoring_checks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    check_key text NOT NULL,
    organization_id uuid,
    status text NOT NULL,
    value double precision,
    message text,
    detail jsonb,
    first_failed_at timestamp with time zone,
    checked_at timestamp with time zone DEFAULT now() NOT NULL,
    last_alerted_at timestamp with time zone,
    CONSTRAINT monitoring_checks_status_check CHECK ((status = ANY (ARRAY['ok'::text, 'warning'::text, 'critical'::text, 'unknown'::text])))
);

--
-- Name: oauth_access_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_access_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    refresh_id uuid,
    expires_at timestamp with time zone,
    created_at timestamp with time zone,
    revoked timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

--
-- Name: oauth_client_assertions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_client_assertions (
    id text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

--
-- Name: oauth_client_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_client_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone
);

--
-- Name: oauth_clients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_clients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    client_secret text,
    client_discovery_id text,
    disabled boolean DEFAULT false,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes text[],
    client_credentials_scopes text[] DEFAULT '{}'::text[],
    user_id uuid,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    name text,
    uri text,
    icon text,
    contacts text[],
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris text[] NOT NULL,
    post_logout_redirect_uris text[],
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    application_type text,
    jwks text,
    jwks_uri text,
    grant_types text[],
    response_types text[],
    require_pkce boolean,
    dpop_bound_access_tokens boolean DEFAULT false,
    reference_id text,
    metadata jsonb
);

--
-- Name: oauth_consents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_consents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id text NOT NULL,
    user_id uuid,
    reference_id text,
    resources text[],
    requested_user_info_claims text[],
    scopes text[] NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);

--
-- Name: oauth_refresh_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_refresh_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    expires_at timestamp with time zone,
    created_at timestamp with time zone,
    revoked timestamp with time zone,
    rotated_at timestamp with time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp with time zone,
    auth_time timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

--
-- Name: oauth_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes text[],
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean DEFAULT false,
    disabled boolean DEFAULT false,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    policy_version integer DEFAULT 1,
    metadata jsonb
);

--
-- Name: organization_modules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_modules (
    organization_id uuid NOT NULL,
    modules jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: organization_profile_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_profile_versions (
    organization_id uuid NOT NULL,
    version integer NOT NULL,
    profile jsonb NOT NULL,
    approved_by uuid,
    approved_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT organization_profile_versions_version_check CHECK ((version > 0))
);

--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    logo text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata text
);

--
-- Name: outreach_campaign_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_campaign_revisions (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    revision integer NOT NULL,
    mode text NOT NULL,
    brief jsonb NOT NULL,
    steps jsonb NOT NULL,
    campaign_snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    audience jsonb DEFAULT '{}'::jsonb NOT NULL,
    prompt_versions jsonb DEFAULT '{}'::jsonb NOT NULL,
    approved_by text,
    approved_at timestamp with time zone,
    source text DEFAULT 'approval'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT outreach_campaign_revisions_mode_check CHECK ((mode = ANY (ARRAY['manual'::text, 'automatic'::text]))),
    CONSTRAINT outreach_campaign_revisions_revision_check CHECK ((revision > 0)),
    CONSTRAINT outreach_campaign_revisions_source_check CHECK ((source = ANY (ARRAY['approval'::text, 'backfill'::text])))
);

--
-- Name: outreach_campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_campaigns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    sequence jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL,
    mailbox_ids uuid[],
    priority text DEFAULT 'medium'::text NOT NULL,
    emailit_mailbox_id uuid,
    emailit_approval text,
    scheduling jsonb,
    intelligence jsonb,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT outreach_campaigns_priority_chk CHECK ((priority = ANY (ARRAY['urgent'::text, 'high'::text, 'medium'::text, 'low'::text])))
);

--
-- Name: outreach_email_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_email_drafts (
    organization_id uuid NOT NULL,
    id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    step integer NOT NULL,
    strategy_revision integer NOT NULL,
    cache_key text NOT NULL,
    status text NOT NULL,
    subject text,
    body text,
    evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    agent text,
    agent_prompt_version integer,
    task_prompt_version integer,
    profile_version integer,
    model text,
    execution_id uuid,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    next_attempt_at timestamp with time zone,
    generated_at timestamp with time zone,
    approved_at timestamp with time zone,
    approved_by uuid,
    edited_by uuid,
    sent_email_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    agent_output jsonb,
    CONSTRAINT outreach_email_drafts_content_chk CHECK (((step = 0) OR (status = ANY (ARRAY['generating'::text, 'failed'::text, 'superseded'::text])) OR ((subject IS NOT NULL) AND (body IS NOT NULL)))),
    CONSTRAINT outreach_email_drafts_status_chk CHECK ((status = ANY (ARRAY['generating'::text, 'ready'::text, 'approved'::text, 'needs_review'::text, 'failed'::text, 'superseded'::text, 'sent'::text, 'preview_only'::text]))),
    CONSTRAINT outreach_email_drafts_step_chk CHECK (((step >= 0) AND (step <= 8)))
);

--
-- Name: outreach_emailit_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_emailit_connections (
    mailbox_id uuid NOT NULL,
    name text NOT NULL,
    workspace_id text,
    inbound_domain text NOT NULL,
    reply_to text,
    encrypted_credentials text NOT NULL,
    webhook_id text,
    api_verified boolean DEFAULT false NOT NULL,
    sending_verified boolean DEFAULT false NOT NULL,
    dns_verified boolean DEFAULT false NOT NULL,
    received_at timestamp with time zone,
    webhook_at timestamp with time zone,
    verified_at timestamp with time zone
);

--
-- Name: outreach_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_emails (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    mailbox_id uuid,
    step_number integer NOT NULL,
    subject text,
    body text,
    status text DEFAULT 'scheduled'::text NOT NULL,
    sent_at timestamp with time zone,
    gmail_message_id text,
    message_id text,
    thread_id text,
    in_reply_to text,
    "references" text[],
    error text,
    created_at timestamp with time zone DEFAULT now(),
    emailit_message_id text,
    emailit_status text,
    emailit_opened_at timestamp with time zone,
    emailit_clicked_at timestamp with time zone,
    body_html text,
    attempts integer DEFAULT 1 NOT NULL,
    strategy_revision integer,
    draft_id uuid,
    recipient text,
    payload_hash text,
    lease_version bigint DEFAULT 0 NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT outreach_emails_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'sent'::text, 'failed'::text, 'uncertain'::text, 'manual_review'::text]))),
    CONSTRAINT outreach_emails_step_number_chk CHECK ((step_number >= 1))
);

--
-- Name: outreach_generation_job_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_generation_job_items (
    organization_id uuid NOT NULL,
    job_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    step integer NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT outreach_generation_job_items_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'review'::text, 'failed'::text, 'skipped'::text]))),
    CONSTRAINT outreach_generation_job_items_step_check CHECK (((step >= 0) AND (step <= 8)))
);

--
-- Name: outreach_generation_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_generation_jobs (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    kind text NOT NULL,
    status text NOT NULL,
    steps integer[] NOT NULL,
    concurrency integer DEFAULT 3 NOT NULL,
    total integer DEFAULT 0 NOT NULL,
    created_by uuid,
    organization_name text DEFAULT ''::text NOT NULL,
    last_error text,
    heartbeat_at timestamp with time zone,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT outreach_generation_jobs_concurrency_check CHECK (((concurrency >= 1) AND (concurrency <= 8))),
    CONSTRAINT outreach_generation_jobs_kind_check CHECK ((kind = ANY (ARRAY['generate'::text, 'research'::text, 'preview'::text]))),
    CONSTRAINT outreach_generation_jobs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text, 'cancelled'::text, 'completed'::text, 'failed'::text])))
);

--
-- Name: outreach_leads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_leads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    email text,
    first_name text,
    last_name text,
    company text,
    custom_fields jsonb DEFAULT '{}'::jsonb,
    sequence_status text DEFAULT 'pending'::text NOT NULL,
    current_step integer DEFAULT 0 NOT NULL,
    next_send_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    mailbox_id uuid,
    person_id uuid NOT NULL,
    reply_thread jsonb,
    cc_emails text[],
    bcc_emails text[],
    emailit_consent jsonb,
    emailit_route uuid,
    emailit_reply_category text,
    personalized_drafts jsonb,
    hold_reason text,
    campaign_revision integer,
    version bigint DEFAULT 1 NOT NULL
);

--
-- Name: outreach_mailbox_queue; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_mailbox_queue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    mailbox_id uuid NOT NULL,
    lead_id uuid NOT NULL,
    "position" integer NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: outreach_mailboxes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_mailboxes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email_address text NOT NULL,
    display_name text,
    status text DEFAULT 'connecting'::text NOT NULL,
    last_error text,
    last_tested_at timestamp with time zone,
    last_history_id text,
    daily_send_limit integer DEFAULT 30 NOT NULL,
    today_emails_sent integer DEFAULT 0 NOT NULL,
    send_counter_reset_at timestamp with time zone,
    next_email_time timestamp with time zone,
    signature_html text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    working_hours jsonb DEFAULT '{"days": {"friday": {"to": "18:00", "from": "09:00", "enabled": true}, "monday": {"to": "18:00", "from": "09:00", "enabled": true}, "sunday": {"to": "18:00", "from": "09:00", "enabled": false}, "tuesday": {"to": "18:00", "from": "09:00", "enabled": true}, "saturday": {"to": "18:00", "from": "09:00", "enabled": false}, "thursday": {"to": "18:00", "from": "09:00", "enabled": true}, "wednesday": {"to": "18:00", "from": "09:00", "enabled": true}}, "timezone": "America/New_York"}'::jsonb NOT NULL,
    organization_id uuid NOT NULL,
    provider text DEFAULT 'gmail'::text NOT NULL
);

--
-- Name: outreach_send_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_send_attempts (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email_id uuid NOT NULL,
    attempt integer NOT NULL,
    kind text DEFAULT 'send'::text NOT NULL,
    worker text NOT NULL,
    lease_version bigint NOT NULL,
    provider text NOT NULL,
    provider_account_id text NOT NULL,
    idempotency_key text NOT NULL,
    payload_hash text NOT NULL,
    recipient text NOT NULL,
    first_attempt_at timestamp with time zone NOT NULL,
    safe_retry_until timestamp with time zone NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    provider_status text,
    provider_message_id text,
    error text,
    outcome text,
    CONSTRAINT outreach_send_attempts_attempt_check CHECK ((attempt > 0)),
    CONSTRAINT outreach_send_attempts_kind_check CHECK ((kind = ANY (ARRAY['send'::text, 'replay'::text]))),
    CONSTRAINT outreach_send_attempts_outcome_check CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['accepted'::text, 'rejected'::text, 'uncertain'::text])))),
    CONSTRAINT outreach_send_attempts_provider_check CHECK ((provider = ANY (ARRAY['gmail'::text, 'emailit'::text])))
);

--
-- Name: outreach_suppression_list; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outreach_suppression_list (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    reason text NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now(),
    organization_id uuid NOT NULL,
    scope text DEFAULT 'address'::text NOT NULL,
    person_id uuid,
    source text,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT outreach_suppression_list_scope_check CHECK ((scope = ANY (ARRAY['address'::text, 'person'::text])))
);

--
-- Name: people; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.people (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text,
    linkedin_url text,
    first_name text,
    last_name text,
    full_name text,
    title text,
    company_id uuid,
    raw jsonb DEFAULT '{}'::jsonb NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    profile_picture_url text,
    phone text,
    organization_id uuid NOT NULL,
    custom jsonb DEFAULT '{}'::jsonb NOT NULL,
    version bigint DEFAULT 1 NOT NULL
);

--
-- Name: qualification_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.qualification_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    domains_processed integer DEFAULT 0 NOT NULL,
    domains_qualified integer DEFAULT 0 NOT NULL,
    started_at timestamp with time zone DEFAULT now(),
    finished_at timestamp with time zone,
    requested_limit integer,
    current_domain text,
    last_heartbeat_at timestamp with time zone
);

--
-- Name: recovery_holds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recovery_holds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    reason text NOT NULL,
    restore_point timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text,
    released_at timestamp with time zone,
    released_by text,
    report jsonb
);

--
-- Name: scheduled_job_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduled_job_runs (
    job text NOT NULL,
    slot timestamp with time zone NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    error text
);

--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    name text NOT NULL,
    checksum text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ip_address text,
    user_agent text,
    user_id uuid NOT NULL,
    active_organization_id text,
    active_team_id text
);

--
-- Name: social_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    platform text NOT NULL,
    zernio_account_id text NOT NULL,
    zernio_profile_id text,
    username text,
    display_name text,
    status text DEFAULT 'unknown'::text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    last_checked_at timestamp with time zone,
    last_check_message text,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    disconnected_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: social_analytics_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_analytics_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    dispatch_id uuid NOT NULL,
    social_account_id uuid NOT NULL,
    table_id integer NOT NULL,
    record_id integer NOT NULL,
    platform text NOT NULL,
    zernio_post_id text NOT NULL,
    platform_post_id text,
    metrics jsonb NOT NULL,
    unavailable jsonb NOT NULL,
    provider_synced_at timestamp with time zone,
    raw jsonb,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: social_dispatches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_dispatches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    table_id integer NOT NULL,
    record_id integer NOT NULL,
    asset_id text NOT NULL,
    platform text NOT NULL,
    social_account_id uuid NOT NULL,
    status text NOT NULL,
    revision text NOT NULL,
    snapshot jsonb NOT NULL,
    approved_at timestamp with time zone,
    scheduled_for timestamp with time zone,
    idempotency_key uuid DEFAULT gen_random_uuid() NOT NULL,
    first_attempt_at timestamp with time zone,
    zernio_post_id text,
    platform_post_id text,
    post_url text,
    published_at timestamp with time zone,
    last_error text,
    last_error_category text,
    last_failure_definitive boolean DEFAULT false NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    last_attempt_at timestamp with time zone,
    next_attempt_at timestamp with time zone,
    locked_until timestamp with time zone,
    baserow_row_id integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT social_dispatches_status_ck CHECK ((status = ANY (ARRAY['waiting_approval'::text, 'scheduled'::text, 'publishing'::text, 'published'::text, 'failed'::text, 'cancelled'::text])))
);

--
-- Name: social_outbox; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    kind text NOT NULL,
    target text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    done_at timestamp with time zone
);

--
-- Name: social_reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    table_id integer NOT NULL,
    record_id integer NOT NULL,
    status text NOT NULL,
    revision text NOT NULL,
    feedback text,
    reviewer_user_id text,
    reviewer_name text,
    reviewed_at timestamp with time zone,
    content_updated_at timestamp with time zone,
    invalidated boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: social_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_settings (
    organization_id uuid NOT NULL,
    baserow_table_id integer,
    mapping jsonb,
    mapping_check jsonb,
    writes_enabled boolean DEFAULT false NOT NULL,
    schedule jsonb,
    zernio_profile_id text,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    row_filter jsonb
);

--
-- Name: social_webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.social_webhook_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provider_event_id text NOT NULL,
    event text NOT NULL,
    payload jsonb NOT NULL,
    status text DEFAULT 'received'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    error text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone
);

--
-- Name: station_message_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.station_message_jobs (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    station_id uuid NOT NULL,
    whatsapp_message_id uuid NOT NULL,
    phone text NOT NULL,
    body text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    claimed_by text,
    claimed_at timestamp with time zone,
    sent_at timestamp with time zone,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT station_message_jobs_status_chk CHECK ((status = ANY (ARRAY['queued'::text, 'claimed'::text, 'sent'::text, 'failed'::text])))
);

--
-- Name: targeted_domains; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.targeted_domains (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    domain text NOT NULL,
    campaign_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    is_live boolean,
    is_running_ads boolean,
    apollo_org_id text,
    apollo_lead_count integer,
    apollo_org_employee_estimate integer,
    expected_employee_count integer,
    coverage_ratio numeric,
    parent_company text,
    parent_domain text,
    reason text,
    checked_at timestamp with time zone DEFAULT now(),
    verified_employee_count integer,
    parent_pending boolean DEFAULT false NOT NULL,
    all_lead_count integer,
    parent_id uuid,
    qualification_debug jsonb,
    is_parent_company boolean DEFAULT false NOT NULL,
    revenue numeric,
    organization_id uuid NOT NULL
);

--
-- Name: team_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.team_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    team_id uuid NOT NULL,
    user_id uuid NOT NULL,
    membership_key text,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: teams; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.teams (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    member_count integer DEFAULT 0 NOT NULL,
    organization_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);

--
-- Name: tenant_deletion_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_deletion_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    organization_name text NOT NULL,
    requested_by text NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    delete_baserow_workspaces boolean DEFAULT false NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    step integer DEFAULT 0 NOT NULL,
    step_key text,
    attempts integer DEFAULT 0 NOT NULL,
    error text,
    lease_until timestamp with time zone,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    evidence jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_deletion_jobs_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);

--
-- Name: tenant_deletion_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_deletion_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job_id uuid NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    label text NOT NULL,
    action text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    count integer,
    detail text,
    verified_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_deletion_resources_action_check CHECK ((action = ANY (ARRAY['delete'::text, 'disconnect'::text, 'revoke'::text]))),
    CONSTRAINT tenant_deletion_resources_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'done'::text, 'failed'::text, 'skipped'::text])))
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: verifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.verifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: whatsapp_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unipile_account_id text NOT NULL,
    name text,
    phone text,
    status text DEFAULT 'connected'::text NOT NULL,
    connected_at timestamp with time zone,
    is_default boolean DEFAULT false NOT NULL,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    organization_id uuid NOT NULL,
    new_chats_per_day integer,
    provider text DEFAULT 'unipile'::text NOT NULL,
    station_id uuid,
    CONSTRAINT whatsapp_accounts_provider_chk CHECK (((provider = ANY (ARRAY['unipile'::text, 'station'::text])) AND ((provider = 'station'::text) = (station_id IS NOT NULL)))),
    CONSTRAINT whatsapp_accounts_status_chk CHECK ((status = ANY (ARRAY['connected'::text, 'disconnected'::text, 'credentials'::text, 'error'::text])))
);

--
-- Name: whatsapp_campaign_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_campaign_accounts (
    campaign_id uuid NOT NULL,
    account_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: whatsapp_campaign_leads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_campaign_leads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    person_id uuid NOT NULL,
    phone text NOT NULL,
    custom_fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    current_step integer DEFAULT 0 NOT NULL,
    next_send_at timestamp with time zone,
    account_id uuid,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    last_sent_at timestamp with time zone,
    replied_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT whatsapp_campaign_leads_status_chk CHECK ((status = ANY (ARRAY['queued'::text, 'in_sequence'::text, 'completed'::text, 'replied'::text, 'stopped'::text, 'failed'::text]))),
    CONSTRAINT whatsapp_campaign_leads_step_chk CHECK ((current_step >= 0))
);

--
-- Name: whatsapp_campaign_sends; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_campaign_sends (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    lead_id uuid NOT NULL,
    step integer NOT NULL,
    step_id text,
    status text DEFAULT 'sending'::text NOT NULL,
    account_id uuid,
    whatsapp_message_id uuid,
    body text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT whatsapp_campaign_sends_status_chk CHECK ((status = ANY (ARRAY['sending'::text, 'sent'::text, 'failed'::text])))
);

--
-- Name: whatsapp_campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_campaigns (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    status text DEFAULT 'paused'::text NOT NULL,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    priority text DEFAULT 'medium'::text NOT NULL,
    CONSTRAINT whatsapp_campaigns_priority_chk CHECK ((priority = ANY (ARRAY['urgent'::text, 'high'::text, 'medium'::text, 'low'::text]))),
    CONSTRAINT whatsapp_campaigns_status_chk CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text])))
);

--
-- Name: whatsapp_chats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_chats (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    account_id uuid NOT NULL,
    unipile_chat_id text NOT NULL,
    provider_id text,
    phone text,
    person_id uuid,
    name text,
    last_message_at timestamp with time zone,
    last_message_preview text,
    last_direction text,
    unread_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT whatsapp_chats_last_direction_chk CHECK (((last_direction IS NULL) OR (last_direction = ANY (ARRAY['inbound'::text, 'outbound'::text])))),
    CONSTRAINT whatsapp_chats_unread_chk CHECK ((unread_count >= 0))
);

--
-- Name: whatsapp_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.whatsapp_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    chat_id uuid NOT NULL,
    unipile_message_id text,
    direction text NOT NULL,
    origin text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    attachments jsonb DEFAULT '[]'::jsonb NOT NULL,
    sent_at timestamp with time zone NOT NULL,
    delivered_at timestamp with time zone,
    read_at timestamp with time zone,
    crm_conversation_message_id uuid,
    call_session_id uuid,
    raw jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT whatsapp_messages_direction_chk CHECK ((direction = ANY (ARRAY['inbound'::text, 'outbound'::text]))),
    CONSTRAINT whatsapp_messages_origin_chk CHECK ((origin = ANY (ARRAY['lead'::text, 'agentsdr'::text, 'phone'::text]))),
    CONSTRAINT whatsapp_messages_origin_direction_chk CHECK (((direction = 'inbound'::text) = (origin = 'lead'::text)))
);

--
-- Name: worker_heartbeats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.worker_heartbeats (
    worker text NOT NULL,
    instance text NOT NULL,
    beat_at timestamp with time zone DEFAULT now() NOT NULL,
    detail jsonb
);

--
-- Name: CampaignAccount CampaignAccount_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CampaignAccount"
    ADD CONSTRAINT "CampaignAccount_pkey" PRIMARY KEY ("campaignId", "linkedinAccountId");

--
-- Name: Campaign Campaign_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Campaign"
    ADD CONSTRAINT "Campaign_pkey" PRIMARY KEY (id);

--
-- Name: Connection Connection_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Connection"
    ADD CONSTRAINT "Connection_pkey" PRIMARY KEY (id);

--
-- Name: JobLog JobLog_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."JobLog"
    ADD CONSTRAINT "JobLog_pkey" PRIMARY KEY (id);

--
-- Name: JobRun JobRun_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."JobRun"
    ADD CONSTRAINT "JobRun_pkey" PRIMARY KEY (id);

--
-- Name: Lead Lead_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Lead"
    ADD CONSTRAINT "Lead_pkey" PRIMARY KEY (id);

--
-- Name: LinkedInAccount LinkedInAccount_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."LinkedInAccount"
    ADD CONSTRAINT "LinkedInAccount_pkey" PRIMARY KEY (id);

--
-- Name: Message Message_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Message"
    ADD CONSTRAINT "Message_pkey" PRIMARY KEY (id);

--
-- Name: SearchBatch SearchBatch_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchBatch"
    ADD CONSTRAINT "SearchBatch_pkey" PRIMARY KEY (id);

--
-- Name: SearchQuery SearchQuery_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchQuery"
    ADD CONSTRAINT "SearchQuery_pkey" PRIMARY KEY (id);

--
-- Name: SearchResult SearchResult_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchResult"
    ADD CONSTRAINT "SearchResult_pkey" PRIMARY KEY (id);

--
-- Name: WebhookEvent WebhookEvent_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WebhookEvent"
    ADD CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY (id);

--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

--
-- Name: agent_model_versions agent_model_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_model_versions
    ADD CONSTRAINT agent_model_versions_pkey PRIMARY KEY (organization_id, agent, version);

--
-- Name: agent_prompt_runs agent_prompt_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_runs
    ADD CONSTRAINT agent_prompt_runs_pkey PRIMARY KEY (id);

--
-- Name: agent_prompt_versions agent_prompt_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_versions
    ADD CONSTRAINT agent_prompt_versions_pkey PRIMARY KEY (organization_id, agent, version);

--
-- Name: agent_workflow_versions agent_workflow_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_workflow_versions
    ADD CONSTRAINT agent_workflow_versions_pkey PRIMARY KEY (organization_id, agent_id, version);

--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);

--
-- Name: api_usage_daily api_usage_daily_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_daily
    ADD CONSTRAINT api_usage_daily_pkey PRIMARY KEY (id);

--
-- Name: api_usage_events api_usage_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_events
    ADD CONSTRAINT api_usage_events_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: baserow_connections baserow_connections_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_connections
    ADD CONSTRAINT baserow_connections_org_id_uq UNIQUE (organization_id, id);

--
-- Name: baserow_connections baserow_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_connections
    ADD CONSTRAINT baserow_connections_pkey PRIMARY KEY (id);

--
-- Name: baserow_credential_versions baserow_credential_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_credential_versions
    ADD CONSTRAINT baserow_credential_versions_pkey PRIMARY KEY (id);

--
-- Name: baserow_field_backups baserow_field_backups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_field_backups
    ADD CONSTRAINT baserow_field_backups_pkey PRIMARY KEY (id);

--
-- Name: baserow_fields baserow_fields_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_fields
    ADD CONSTRAINT baserow_fields_pkey PRIMARY KEY (id);

--
-- Name: baserow_quota_groups baserow_quota_groups_org_id_origin_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_quota_groups
    ADD CONSTRAINT baserow_quota_groups_org_id_origin_uq UNIQUE (organization_id, id, origin);

--
-- Name: baserow_quota_groups baserow_quota_groups_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_quota_groups
    ADD CONSTRAINT baserow_quota_groups_org_id_uq UNIQUE (organization_id, id);

--
-- Name: baserow_quota_groups baserow_quota_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_quota_groups
    ADD CONSTRAINT baserow_quota_groups_pkey PRIMARY KEY (id);

--
-- Name: baserow_rate_slots baserow_rate_slots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_rate_slots
    ADD CONSTRAINT baserow_rate_slots_pkey PRIMARY KEY (id);

--
-- Name: baserow_reconcile_cursors baserow_reconcile_cursors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_reconcile_cursors
    ADD CONSTRAINT baserow_reconcile_cursors_pkey PRIMARY KEY (id);

--
-- Name: baserow_row_map baserow_row_map_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_row_map
    ADD CONSTRAINT baserow_row_map_pkey PRIMARY KEY (id);

--
-- Name: baserow_schema_migrations baserow_schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_schema_migrations
    ADD CONSTRAINT baserow_schema_migrations_pkey PRIMARY KEY (id);

--
-- Name: baserow_sync_conflicts baserow_sync_conflicts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_conflicts
    ADD CONSTRAINT baserow_sync_conflicts_pkey PRIMARY KEY (id);

--
-- Name: baserow_sync_outbox baserow_sync_outbox_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_outbox
    ADD CONSTRAINT baserow_sync_outbox_pkey PRIMARY KEY (id);

--
-- Name: baserow_tables baserow_tables_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_tables
    ADD CONSTRAINT baserow_tables_org_id_uq UNIQUE (organization_id, id);

--
-- Name: baserow_tables baserow_tables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_tables
    ADD CONSTRAINT baserow_tables_pkey PRIMARY KEY (id);

--
-- Name: baserow_workspaces baserow_workspaces_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_workspaces
    ADD CONSTRAINT baserow_workspaces_org_id_uq UNIQUE (organization_id, id);

--
-- Name: baserow_workspaces baserow_workspaces_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_workspaces
    ADD CONSTRAINT baserow_workspaces_pkey PRIMARY KEY (id);

--
-- Name: call_campaign_contacts call_campaign_contacts_campaign_person_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_contacts
    ADD CONSTRAINT call_campaign_contacts_campaign_person_uq UNIQUE (campaign_id, person_id);

--
-- Name: call_campaign_contacts call_campaign_contacts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_contacts
    ADD CONSTRAINT call_campaign_contacts_pkey PRIMARY KEY (id);

--
-- Name: call_campaign_stations call_campaign_stations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_stations
    ADD CONSTRAINT call_campaign_stations_pkey PRIMARY KEY (campaign_id, station_id);

--
-- Name: call_campaign_step_runs call_campaign_step_runs_contact_step_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_step_runs
    ADD CONSTRAINT call_campaign_step_runs_contact_step_uq UNIQUE (contact_id, step_key);

--
-- Name: call_campaign_step_runs call_campaign_step_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_step_runs
    ADD CONSTRAINT call_campaign_step_runs_pkey PRIMARY KEY (id);

--
-- Name: call_campaigns call_campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaigns
    ADD CONSTRAINT call_campaigns_pkey PRIMARY KEY (id);

--
-- Name: call_messages call_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_messages
    ADD CONSTRAINT call_messages_pkey PRIMARY KEY (id);

--
-- Name: call_sessions call_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_pkey PRIMARY KEY (id);

--
-- Name: calling_proxies calling_proxies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_proxies
    ADD CONSTRAINT calling_proxies_pkey PRIMARY KEY (id);

--
-- Name: calling_stations calling_stations_org_phone_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_stations
    ADD CONSTRAINT calling_stations_org_phone_uq UNIQUE (organization_id, phone);

--
-- Name: calling_stations calling_stations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_stations
    ADD CONSTRAINT calling_stations_pkey PRIMARY KEY (id);

--
-- Name: campaign_daily_metrics campaign_daily_metrics_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_daily_metrics
    ADD CONSTRAINT campaign_daily_metrics_pkey PRIMARY KEY (id);

--
-- Name: campaigns campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_pkey PRIMARY KEY (id);

--
-- Name: channel_settings channel_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_settings
    ADD CONSTRAINT channel_settings_pkey PRIMARY KEY (organization_id, channel);

--
-- Name: clean_domains clean_domains_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.clean_domains
    ADD CONSTRAINT clean_domains_pkey PRIMARY KEY (domain);

--
-- Name: companies companies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_pkey PRIMARY KEY (id);

--
-- Name: crm_board_views crm_board_views_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_board_views
    ADD CONSTRAINT crm_board_views_pkey PRIMARY KEY (id);

--
-- Name: crm_categories crm_categories_label_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_categories
    ADD CONSTRAINT crm_categories_label_uq UNIQUE (label);

--
-- Name: crm_categories crm_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_categories
    ADD CONSTRAINT crm_categories_pkey PRIMARY KEY (key);

--
-- Name: crm_categories crm_categories_sort_order_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_categories
    ADD CONSTRAINT crm_categories_sort_order_uq UNIQUE (sort_order);

--
-- Name: crm_classifications crm_classifications_message_context_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_message_context_uq UNIQUE (message_id, expected_context_version);

--
-- Name: crm_classifications crm_classifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_pkey PRIMARY KEY (id);

--
-- Name: crm_conversation_messages crm_conversation_messages_channel_account_idempotency_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversation_messages
    ADD CONSTRAINT crm_conversation_messages_channel_account_idempotency_uq UNIQUE (channel, account_ref, idempotency_key);

--
-- Name: crm_conversation_messages crm_conversation_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversation_messages
    ADD CONSTRAINT crm_conversation_messages_pkey PRIMARY KEY (id);

--
-- Name: crm_conversations crm_conversations_id_person_channel_account_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversations
    ADD CONSTRAINT crm_conversations_id_person_channel_account_uq UNIQUE (id, person_id, channel, account_ref);

--
-- Name: crm_conversations crm_conversations_id_record_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversations
    ADD CONSTRAINT crm_conversations_id_record_uq UNIQUE (id, crm_record_id);

--
-- Name: crm_conversations crm_conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversations
    ADD CONSTRAINT crm_conversations_pkey PRIMARY KEY (id);

--
-- Name: crm_draft_knowledge_citations crm_draft_knowledge_citations_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_draft_knowledge_citations
    ADD CONSTRAINT crm_draft_knowledge_citations_pk PRIMARY KEY (draft_id, document_version_id, excerpt_hash);

--
-- Name: crm_drafts crm_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_drafts
    ADD CONSTRAINT crm_drafts_pkey PRIMARY KEY (id);

--
-- Name: crm_email_drafts crm_email_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_email_drafts
    ADD CONSTRAINT crm_email_drafts_pkey PRIMARY KEY (id);

--
-- Name: crm_events crm_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_pkey PRIMARY KEY (id);

--
-- Name: crm_identity_exceptions crm_identity_exceptions_event_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_identity_exceptions
    ADD CONSTRAINT crm_identity_exceptions_event_uq UNIQUE (channel, account_ref, source_event_key);

--
-- Name: crm_identity_exceptions crm_identity_exceptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_identity_exceptions
    ADD CONSTRAINT crm_identity_exceptions_pkey PRIMARY KEY (id);

--
-- Name: crm_jobs crm_jobs_entity_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_jobs
    ADD CONSTRAINT crm_jobs_entity_uq UNIQUE (kind, entity_type, entity_id);

--
-- Name: crm_jobs crm_jobs_idempotency_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_jobs
    ADD CONSTRAINT crm_jobs_idempotency_uq UNIQUE (idempotency_key);

--
-- Name: crm_jobs crm_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_jobs
    ADD CONSTRAINT crm_jobs_pkey PRIMARY KEY (id);

--
-- Name: crm_knowledge_document_versions crm_knowledge_document_versions_document_version_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_document_versions
    ADD CONSTRAINT crm_knowledge_document_versions_document_version_uq UNIQUE (document_id, version);

--
-- Name: crm_knowledge_document_versions crm_knowledge_document_versions_id_document_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_document_versions
    ADD CONSTRAINT crm_knowledge_document_versions_id_document_uq UNIQUE (id, document_id);

--
-- Name: crm_knowledge_document_versions crm_knowledge_document_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_document_versions
    ADD CONSTRAINT crm_knowledge_document_versions_pkey PRIMARY KEY (id);

--
-- Name: crm_knowledge_documents crm_knowledge_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_documents
    ADD CONSTRAINT crm_knowledge_documents_pkey PRIMARY KEY (id);

--
-- Name: crm_lead_ccs crm_lead_ccs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_lead_ccs
    ADD CONSTRAINT crm_lead_ccs_pkey PRIMARY KEY (id);

--
-- Name: crm_leads crm_leads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_leads
    ADD CONSTRAINT crm_leads_pkey PRIMARY KEY (id);

--
-- Name: crm_meetings crm_meetings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_meetings
    ADD CONSTRAINT crm_meetings_pkey PRIMARY KEY (id);

--
-- Name: crm_messages crm_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_messages
    ADD CONSTRAINT crm_messages_pkey PRIMARY KEY (id);

--
-- Name: crm_notes crm_notes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_notes
    ADD CONSTRAINT crm_notes_pkey PRIMARY KEY (id);

--
-- Name: crm_person_contact_policies crm_person_contact_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_person_contact_policies
    ADD CONSTRAINT crm_person_contact_policies_pkey PRIMARY KEY (person_id);

--
-- Name: crm_pipelines crm_pipelines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_pipelines
    ADD CONSTRAINT crm_pipelines_pkey PRIMARY KEY (id);

--
-- Name: crm_record_sequence_overrides crm_record_sequence_overrides_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_record_sequence_overrides
    ADD CONSTRAINT crm_record_sequence_overrides_pkey PRIMARY KEY (id);

--
-- Name: crm_records crm_records_id_person_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_id_person_uq UNIQUE (id, person_id);

--
-- Name: crm_records crm_records_id_pipeline_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_id_pipeline_uq UNIQUE (id, pipeline_id);

--
-- Name: crm_records crm_records_person_pipeline_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_person_pipeline_uq UNIQUE (person_id, pipeline_id);

--
-- Name: crm_records crm_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_pkey PRIMARY KEY (id);

--
-- Name: crm_referrals crm_referrals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_pkey PRIMARY KEY (id);

--
-- Name: crm_send_attempts crm_send_attempts_idempotency_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_send_attempts
    ADD CONSTRAINT crm_send_attempts_idempotency_uq UNIQUE (idempotency_key);

--
-- Name: crm_send_attempts crm_send_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_send_attempts
    ADD CONSTRAINT crm_send_attempts_pkey PRIMARY KEY (id);

--
-- Name: crm_sequence_runs crm_sequence_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_pkey PRIMARY KEY (id);

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_id_run_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_id_run_uq UNIQUE (id, sequence_run_id);

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_pkey PRIMARY KEY (id);

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_run_step_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_run_step_uq UNIQUE (sequence_run_id, sequence_step_id);

--
-- Name: crm_sequence_steps crm_sequence_steps_id_version_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_steps
    ADD CONSTRAINT crm_sequence_steps_id_version_uq UNIQUE (id, sequence_version_id);

--
-- Name: crm_sequence_steps crm_sequence_steps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_steps
    ADD CONSTRAINT crm_sequence_steps_pkey PRIMARY KEY (id);

--
-- Name: crm_sequence_steps crm_sequence_steps_version_position_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_steps
    ADD CONSTRAINT crm_sequence_steps_version_position_uq UNIQUE (sequence_version_id, "position");

--
-- Name: crm_sequence_versions crm_sequence_versions_id_sequence_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_versions
    ADD CONSTRAINT crm_sequence_versions_id_sequence_uq UNIQUE (id, sequence_id);

--
-- Name: crm_sequence_versions crm_sequence_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_versions
    ADD CONSTRAINT crm_sequence_versions_pkey PRIMARY KEY (id);

--
-- Name: crm_sequence_versions crm_sequence_versions_sequence_version_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_versions
    ADD CONSTRAINT crm_sequence_versions_sequence_version_uq UNIQUE (sequence_id, version);

--
-- Name: crm_sequences crm_sequences_id_draft_version_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_id_draft_version_uq UNIQUE (id, draft_version_id);

--
-- Name: crm_sequences crm_sequences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_pkey PRIMARY KEY (id);

--
-- Name: crm_settings crm_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_settings
    ADD CONSTRAINT crm_settings_pkey PRIMARY KEY (pipeline_id);

--
-- Name: crm_status_config crm_status_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_status_config
    ADD CONSTRAINT crm_status_config_pkey PRIMARY KEY (status_key);

--
-- Name: crm_subcategories crm_subcategories_pipeline_key_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategories
    ADD CONSTRAINT crm_subcategories_pipeline_key_uq UNIQUE (pipeline_id, key);

--
-- Name: crm_subcategories crm_subcategories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategories
    ADD CONSTRAINT crm_subcategories_pkey PRIMARY KEY (id);

--
-- Name: crm_subcategories crm_subcategories_target_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategories
    ADD CONSTRAINT crm_subcategories_target_uq UNIQUE (id, pipeline_id, category_key);

--
-- Name: crm_subcategory_sequence_assignments crm_subcategory_sequence_assignments_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategory_sequence_assignments
    ADD CONSTRAINT crm_subcategory_sequence_assignments_pk PRIMARY KEY (subcategory_id);

--
-- Name: crm_tasks crm_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_tasks
    ADD CONSTRAINT crm_tasks_pkey PRIMARY KEY (id);

--
-- Name: crm_webhook_events crm_webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_webhook_events
    ADD CONSTRAINT crm_webhook_events_pkey PRIMARY KEY (id);

--
-- Name: database_backups database_backups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_backups
    ADD CONSTRAINT database_backups_pkey PRIMARY KEY (id);

--
-- Name: discovery_attributions discovery_attributions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_attributions
    ADD CONSTRAINT discovery_attributions_pkey PRIMARY KEY (organization_id, execution_id, source_ref);

--
-- Name: discovery_batches discovery_batches_execution_id_position_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_execution_id_position_key UNIQUE (execution_id, "position");

--
-- Name: discovery_batches discovery_batches_execution_id_source_ref_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_execution_id_source_ref_key UNIQUE (execution_id, source_ref);

--
-- Name: discovery_batches discovery_batches_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_organization_id_id_key UNIQUE (organization_id, id);

--
-- Name: discovery_batches discovery_batches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_pkey PRIMARY KEY (id);

--
-- Name: discovery_campaigns discovery_campaigns_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_campaigns
    ADD CONSTRAINT discovery_campaigns_org_id_uq UNIQUE (organization_id, id);

--
-- Name: discovery_campaigns discovery_campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_campaigns
    ADD CONSTRAINT discovery_campaigns_pkey PRIMARY KEY (id);

--
-- Name: discovery_checkpoints discovery_checkpoints_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_checkpoints
    ADD CONSTRAINT discovery_checkpoints_pkey PRIMARY KEY (id);

--
-- Name: discovery_config_versions discovery_config_versions_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_config_versions
    ADD CONSTRAINT discovery_config_versions_pk PRIMARY KEY (organization_id, campaign_id, revision);

--
-- Name: discovery_executions discovery_executions_organization_id_campaign_id_request_ke_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_executions
    ADD CONSTRAINT discovery_executions_organization_id_campaign_id_request_ke_key UNIQUE (organization_id, campaign_id, request_key);

--
-- Name: discovery_executions discovery_executions_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_executions
    ADD CONSTRAINT discovery_executions_organization_id_id_key UNIQUE (organization_id, id);

--
-- Name: discovery_executions discovery_executions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_executions
    ADD CONSTRAINT discovery_executions_pkey PRIMARY KEY (id);

--
-- Name: discovery_identities discovery_identities_organization_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identities
    ADD CONSTRAINT discovery_identities_organization_id_id_key UNIQUE (organization_id, id);

--
-- Name: discovery_identities discovery_identities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identities
    ADD CONSTRAINT discovery_identities_pkey PRIMARY KEY (id);

--
-- Name: discovery_identity_keys discovery_identity_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identity_keys
    ADD CONSTRAINT discovery_identity_keys_pkey PRIMARY KEY (organization_id, key_hash);

--
-- Name: discovery_leads discovery_leads_person_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_leads
    ADD CONSTRAINT discovery_leads_person_uq UNIQUE (organization_id, campaign_id, person_id);

--
-- Name: discovery_leads discovery_leads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_leads
    ADD CONSTRAINT discovery_leads_pkey PRIMARY KEY (id);

--
-- Name: discovery_recommendation_sets discovery_recommendation_sets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_recommendation_sets
    ADD CONSTRAINT discovery_recommendation_sets_pkey PRIMARY KEY (id);

--
-- Name: discovery_search_history discovery_search_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_history
    ADD CONSTRAINT discovery_search_history_pkey PRIMARY KEY (organization_id, fingerprint, campaign_id, revision, event_key);

--
-- Name: discovery_search_identities discovery_search_identities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_identities
    ADD CONSTRAINT discovery_search_identities_pkey PRIMARY KEY (organization_id, fingerprint);

--
-- Name: domains domains_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.domains
    ADD CONSTRAINT domains_pkey PRIMARY KEY (domain);

--
-- Name: email_engagement email_engagement_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_engagement
    ADD CONSTRAINT email_engagement_pkey PRIMARY KEY (email_id);

--
-- Name: email_events email_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT email_events_pkey PRIMARY KEY (id);

--
-- Name: entity_columns entity_columns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entity_columns
    ADD CONSTRAINT entity_columns_pkey PRIMARY KEY (id);

--
-- Name: grid_cell_runs grid_cell_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_cell_runs
    ADD CONSTRAINT grid_cell_runs_pkey PRIMARY KEY (id);

--
-- Name: grid_columns grid_columns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_columns
    ADD CONSTRAINT grid_columns_pkey PRIMARY KEY (id);

--
-- Name: grid_columns grid_columns_table_key_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_columns
    ADD CONSTRAINT grid_columns_table_key_uq UNIQUE (table_id, key);

--
-- Name: grid_folders grid_folders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_folders
    ADD CONSTRAINT grid_folders_pkey PRIMARY KEY (id);

--
-- Name: grid_jobs grid_jobs_cell_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_jobs
    ADD CONSTRAINT grid_jobs_cell_uq UNIQUE (row_id, column_key);

--
-- Name: grid_jobs grid_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_jobs
    ADD CONSTRAINT grid_jobs_pkey PRIMARY KEY (id);

--
-- Name: grid_provider_credentials grid_provider_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_provider_credentials
    ADD CONSTRAINT grid_provider_credentials_pkey PRIMARY KEY (id);

--
-- Name: grid_provider_credentials grid_provider_credentials_provider_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_provider_credentials
    ADD CONSTRAINT grid_provider_credentials_provider_id_key UNIQUE (provider_id);

--
-- Name: grid_providers grid_providers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_providers
    ADD CONSTRAINT grid_providers_pkey PRIMARY KEY (id);

--
-- Name: grid_rows grid_rows_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_rows
    ADD CONSTRAINT grid_rows_pkey PRIMARY KEY (id);

--
-- Name: grid_tables grid_tables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_tables
    ADD CONSTRAINT grid_tables_pkey PRIMARY KEY (id);

--
-- Name: grid_workbooks grid_workbooks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_workbooks
    ADD CONSTRAINT grid_workbooks_pkey PRIMARY KEY (id);

--
-- Name: import_chunks import_chunks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_chunks
    ADD CONSTRAINT import_chunks_pkey PRIMARY KEY (id);

--
-- Name: import_runs import_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_runs
    ADD CONSTRAINT import_runs_pkey PRIMARY KEY (id);

--
-- Name: imported_lead_verifications imported_lead_verifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.imported_lead_verifications
    ADD CONSTRAINT imported_lead_verifications_pkey PRIMARY KEY (organization_id, origin, table_id, row_id);

--
-- Name: initial_outreach_emails initial_outreach_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_emails
    ADD CONSTRAINT initial_outreach_emails_pkey PRIMARY KEY (id);

--
-- Name: initial_outreach_settings initial_outreach_settings_organization_id_scope_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_settings
    ADD CONSTRAINT initial_outreach_settings_organization_id_scope_pk PRIMARY KEY (organization_id, scope);

--
-- Name: initial_research_approvals initial_research_approvals_organization_id_lead_key_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_research_approvals
    ADD CONSTRAINT initial_research_approvals_organization_id_lead_key_pk PRIMARY KEY (organization_id, lead_key);

--
-- Name: invitations invitations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_pkey PRIMARY KEY (id);

--
-- Name: jwks jwks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jwks
    ADD CONSTRAINT jwks_pkey PRIMARY KEY (id);

--
-- Name: lead_discovery_searches lead_discovery_searches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_discovery_searches
    ADD CONSTRAINT lead_discovery_searches_pkey PRIMARY KEY (id);

--
-- Name: lead_duplicate_reviews lead_duplicate_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_duplicate_reviews
    ADD CONSTRAINT lead_duplicate_reviews_pkey PRIMARY KEY (id);

--
-- Name: lead_identities lead_identities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_identities
    ADD CONSTRAINT lead_identities_pkey PRIMARY KEY (id);

--
-- Name: lead_list_memberships lead_list_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_list_memberships
    ADD CONSTRAINT lead_list_memberships_pkey PRIMARY KEY (id);

--
-- Name: lead_lists lead_lists_org_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_lists
    ADD CONSTRAINT lead_lists_org_id_uq UNIQUE (organization_id, id);

--
-- Name: lead_lists lead_lists_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_lists
    ADD CONSTRAINT lead_lists_pkey PRIMARY KEY (id);

--
-- Name: lead_research lead_research_organization_id_subject_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_organization_id_subject_key_key UNIQUE (organization_id, subject_key);

--
-- Name: lead_research lead_research_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_pkey PRIMARY KEY (id);

--
-- Name: meeting_proposals meeting_proposals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_proposals
    ADD CONSTRAINT meeting_proposals_pkey PRIMARY KEY (id);

--
-- Name: members members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (id);

--
-- Name: monitoring_checks monitoring_checks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitoring_checks
    ADD CONSTRAINT monitoring_checks_pkey PRIMARY KEY (id);

--
-- Name: oauth_access_tokens oauth_access_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_pkey PRIMARY KEY (id);

--
-- Name: oauth_access_tokens oauth_access_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_token_key UNIQUE (token);

--
-- Name: oauth_client_assertions oauth_client_assertions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_assertions
    ADD CONSTRAINT oauth_client_assertions_pkey PRIMARY KEY (id);

--
-- Name: oauth_client_resources oauth_client_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_pkey PRIMARY KEY (id);

--
-- Name: oauth_clients oauth_clients_client_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_client_id_key UNIQUE (client_id);

--
-- Name: oauth_clients oauth_clients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_pkey PRIMARY KEY (id);

--
-- Name: oauth_consents oauth_consents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_pkey PRIMARY KEY (id);

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_pkey PRIMARY KEY (id);

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_token_key UNIQUE (token);

--
-- Name: oauth_resources oauth_resources_identifier_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_resources
    ADD CONSTRAINT oauth_resources_identifier_key UNIQUE (identifier);

--
-- Name: oauth_resources oauth_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_resources
    ADD CONSTRAINT oauth_resources_pkey PRIMARY KEY (id);

--
-- Name: organization_modules organization_modules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_modules
    ADD CONSTRAINT organization_modules_pkey PRIMARY KEY (organization_id);

--
-- Name: organization_profile_versions organization_profile_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_profile_versions
    ADD CONSTRAINT organization_profile_versions_pkey PRIMARY KEY (organization_id, version);

--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);

--
-- Name: organizations organizations_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_slug_key UNIQUE (slug);

--
-- Name: outreach_campaign_revisions outreach_campaign_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaign_revisions
    ADD CONSTRAINT outreach_campaign_revisions_pkey PRIMARY KEY (id);

--
-- Name: outreach_campaigns outreach_campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaigns
    ADD CONSTRAINT outreach_campaigns_pkey PRIMARY KEY (id);

--
-- Name: outreach_email_drafts outreach_email_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_email_drafts
    ADD CONSTRAINT outreach_email_drafts_pkey PRIMARY KEY (id);

--
-- Name: outreach_emailit_connections outreach_emailit_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emailit_connections
    ADD CONSTRAINT outreach_emailit_connections_pkey PRIMARY KEY (mailbox_id);

--
-- Name: outreach_emails outreach_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emails
    ADD CONSTRAINT outreach_emails_pkey PRIMARY KEY (id);

--
-- Name: outreach_generation_job_items outreach_generation_job_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_job_items
    ADD CONSTRAINT outreach_generation_job_items_pkey PRIMARY KEY (job_id, lead_id, step);

--
-- Name: outreach_generation_jobs outreach_generation_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_jobs
    ADD CONSTRAINT outreach_generation_jobs_pkey PRIMARY KEY (id);

--
-- Name: outreach_leads outreach_leads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_leads
    ADD CONSTRAINT outreach_leads_pkey PRIMARY KEY (id);

--
-- Name: outreach_mailbox_queue outreach_mailbox_queue_mailbox_id_lead_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailbox_queue
    ADD CONSTRAINT outreach_mailbox_queue_mailbox_id_lead_id_key UNIQUE (mailbox_id, lead_id);

--
-- Name: outreach_mailbox_queue outreach_mailbox_queue_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailbox_queue
    ADD CONSTRAINT outreach_mailbox_queue_pkey PRIMARY KEY (id);

--
-- Name: outreach_mailboxes outreach_mailboxes_email_address_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailboxes
    ADD CONSTRAINT outreach_mailboxes_email_address_key UNIQUE (email_address);

--
-- Name: outreach_mailboxes outreach_mailboxes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailboxes
    ADD CONSTRAINT outreach_mailboxes_pkey PRIMARY KEY (id);

--
-- Name: outreach_send_attempts outreach_send_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_send_attempts
    ADD CONSTRAINT outreach_send_attempts_pkey PRIMARY KEY (id);

--
-- Name: outreach_suppression_list outreach_suppression_list_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_suppression_list
    ADD CONSTRAINT outreach_suppression_list_pkey PRIMARY KEY (id);

--
-- Name: people people_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.people
    ADD CONSTRAINT people_pkey PRIMARY KEY (id);

--
-- Name: qualification_jobs qualification_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qualification_jobs
    ADD CONSTRAINT qualification_jobs_pkey PRIMARY KEY (id);

--
-- Name: recovery_holds recovery_holds_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recovery_holds
    ADD CONSTRAINT recovery_holds_pkey PRIMARY KEY (id);

--
-- Name: scheduled_job_runs scheduled_job_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_job_runs
    ADD CONSTRAINT scheduled_job_runs_pkey PRIMARY KEY (job, slot);

--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (name);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_token_key UNIQUE (token);

--
-- Name: social_accounts social_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_accounts
    ADD CONSTRAINT social_accounts_pkey PRIMARY KEY (id);

--
-- Name: social_analytics_snapshots social_analytics_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_analytics_snapshots
    ADD CONSTRAINT social_analytics_snapshots_pkey PRIMARY KEY (id);

--
-- Name: social_dispatches social_dispatches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_dispatches
    ADD CONSTRAINT social_dispatches_pkey PRIMARY KEY (id);

--
-- Name: social_outbox social_outbox_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_outbox
    ADD CONSTRAINT social_outbox_pkey PRIMARY KEY (id);

--
-- Name: social_reviews social_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_reviews
    ADD CONSTRAINT social_reviews_pkey PRIMARY KEY (id);

--
-- Name: social_settings social_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_settings
    ADD CONSTRAINT social_settings_pkey PRIMARY KEY (organization_id);

--
-- Name: social_webhook_events social_webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_webhook_events
    ADD CONSTRAINT social_webhook_events_pkey PRIMARY KEY (id);

--
-- Name: station_message_jobs station_message_jobs_message_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.station_message_jobs
    ADD CONSTRAINT station_message_jobs_message_uq UNIQUE (whatsapp_message_id);

--
-- Name: station_message_jobs station_message_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.station_message_jobs
    ADD CONSTRAINT station_message_jobs_pkey PRIMARY KEY (id);

--
-- Name: targeted_domains targeted_domains_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.targeted_domains
    ADD CONSTRAINT targeted_domains_pkey PRIMARY KEY (id);

--
-- Name: team_members team_members_membership_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_membership_key_key UNIQUE (membership_key);

--
-- Name: team_members team_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_pkey PRIMARY KEY (id);

--
-- Name: teams teams_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_pkey PRIMARY KEY (id);

--
-- Name: tenant_deletion_jobs tenant_deletion_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_deletion_jobs
    ADD CONSTRAINT tenant_deletion_jobs_pkey PRIMARY KEY (id);

--
-- Name: tenant_deletion_resources tenant_deletion_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_deletion_resources
    ADD CONSTRAINT tenant_deletion_resources_pkey PRIMARY KEY (id);

--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: verifications verifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.verifications
    ADD CONSTRAINT verifications_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_accounts whatsapp_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_accounts
    ADD CONSTRAINT whatsapp_accounts_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_accounts whatsapp_accounts_unipile_account_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_accounts
    ADD CONSTRAINT whatsapp_accounts_unipile_account_uq UNIQUE (unipile_account_id);

--
-- Name: whatsapp_campaign_accounts whatsapp_campaign_accounts_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_accounts
    ADD CONSTRAINT whatsapp_campaign_accounts_pk PRIMARY KEY (campaign_id, account_id);

--
-- Name: whatsapp_campaign_leads whatsapp_campaign_leads_campaign_person_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_leads
    ADD CONSTRAINT whatsapp_campaign_leads_campaign_person_uq UNIQUE (campaign_id, person_id);

--
-- Name: whatsapp_campaign_leads whatsapp_campaign_leads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_leads
    ADD CONSTRAINT whatsapp_campaign_leads_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_campaign_sends whatsapp_campaign_sends_lead_step_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_sends
    ADD CONSTRAINT whatsapp_campaign_sends_lead_step_uq UNIQUE (lead_id, step);

--
-- Name: whatsapp_campaign_sends whatsapp_campaign_sends_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_sends
    ADD CONSTRAINT whatsapp_campaign_sends_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_campaigns whatsapp_campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaigns
    ADD CONSTRAINT whatsapp_campaigns_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_chats whatsapp_chats_account_chat_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_chats
    ADD CONSTRAINT whatsapp_chats_account_chat_uq UNIQUE (account_id, unipile_chat_id);

--
-- Name: whatsapp_chats whatsapp_chats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_chats
    ADD CONSTRAINT whatsapp_chats_pkey PRIMARY KEY (id);

--
-- Name: whatsapp_messages whatsapp_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_messages
    ADD CONSTRAINT whatsapp_messages_pkey PRIMARY KEY (id);

--
-- Name: worker_heartbeats worker_heartbeats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.worker_heartbeats
    ADD CONSTRAINT worker_heartbeats_pkey PRIMARY KEY (worker, instance);

--
-- Name: Campaign_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Campaign_organization_idx" ON public."Campaign" USING btree ("organizationId");

--
-- Name: Connection_leadId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Connection_leadId_key" ON public."Connection" USING btree ("leadId");

--
-- Name: Connection_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Connection_organization_idx" ON public."Connection" USING btree ("organizationId");

--
-- Name: Connection_providerId_linkedinAccountId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Connection_providerId_linkedinAccountId_key" ON public."Connection" USING btree ("providerId", "linkedinAccountId");

--
-- Name: Lead_linkedinUrl_campaignId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Lead_linkedinUrl_campaignId_key" ON public."Lead" USING btree ("linkedinUrl", "campaignId");

--
-- Name: Lead_linkedinUrl_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_linkedinUrl_idx" ON public."Lead" USING btree ("linkedinUrl");

--
-- Name: Lead_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_organization_idx" ON public."Lead" USING btree ("organizationId");

--
-- Name: Lead_personId_campaignId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Lead_personId_campaignId_key" ON public."Lead" USING btree ("personId", "campaignId");

--
-- Name: Lead_providerId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_providerId_idx" ON public."Lead" USING btree ("providerId");

--
-- Name: Lead_sourceLinkedinIdentifier_campaignId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Lead_sourceLinkedinIdentifier_campaignId_key" ON public."Lead" USING btree ("sourceLinkedinIdentifier", COALESCE("sourceLinkedinApi", ''::text), "campaignId") WHERE ("sourceLinkedinIdentifier" IS NOT NULL);

--
-- Name: Lead_supersededByLeadId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_supersededByLeadId_idx" ON public."Lead" USING btree ("supersededByLeadId");

--
-- Name: Lead_unresolvedLinkedin_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_unresolvedLinkedin_idx" ON public."Lead" USING btree ("sourceLinkedinIdentifier", "createdAt") WHERE ("sourceLinkedinIdentifier" IS NOT NULL);

--
-- Name: Lead_unresolvedLinkedin_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Lead_unresolvedLinkedin_lookup_idx" ON public."Lead" USING btree (lower("sourceLinkedinIdentifier"), "sourceLinkedinApi") WHERE (("sourceLinkedinIdentifier" IS NOT NULL) AND ("personId" IS NOT NULL));

--
-- Name: LinkedInAccount_linkedinId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "LinkedInAccount_linkedinId_key" ON public."LinkedInAccount" USING btree ("linkedinId");

--
-- Name: LinkedInAccount_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "LinkedInAccount_organization_idx" ON public."LinkedInAccount" USING btree ("organizationId");

--
-- Name: Message_automated_lead_type_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Message_automated_lead_type_uq" ON public."Message" USING btree ("leadId", type) WHERE (("leadId" IS NOT NULL) AND ("duplicateOfMessageId" IS NULL) AND (type = ANY (ARRAY['INVITATION'::public."MessageType", 'ACCEPTANCE'::public."MessageType", 'FOLLOW_UP_1'::public."MessageType", 'FOLLOW_UP_2'::public."MessageType", 'FOLLOW_UP_3'::public."MessageType"])));

--
-- Name: Message_duplicateOfMessageId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Message_duplicateOfMessageId_idx" ON public."Message" USING btree ("duplicateOfMessageId");

--
-- Name: Message_leadId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Message_leadId_idx" ON public."Message" USING btree ("leadId") WHERE ("leadId" IS NOT NULL);

--
-- Name: Message_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Message_organization_idx" ON public."Message" USING btree ("organizationId");

--
-- Name: SearchBatch_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "SearchBatch_organization_idx" ON public."SearchBatch" USING btree ("organizationId");

--
-- Name: SearchQuery_batchId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "SearchQuery_batchId_idx" ON public."SearchQuery" USING btree ("batchId");

--
-- Name: SearchResult_searchQueryId_linkedinUrl_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "SearchResult_searchQueryId_linkedinUrl_key" ON public."SearchResult" USING btree ("searchQueryId", "linkedinUrl");

--
-- Name: WebhookEvent_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WebhookEvent_organization_idx" ON public."WebhookEvent" USING btree ("organizationId");

--
-- Name: WebhookEvent_providerEventKey_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "WebhookEvent_providerEventKey_uq" ON public."WebhookEvent" USING btree ("providerEventKey") WHERE ("providerEventKey" IS NOT NULL);

--
-- Name: WebhookEvent_retry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WebhookEvent_retry_idx" ON public."WebhookEvent" USING btree ("processingStatus", "nextAttemptAt", "createdAt");

--
-- Name: accounts_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_user_id_idx ON public.accounts USING btree (user_id);

--
-- Name: agent_prompt_runs_org_agent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_prompt_runs_org_agent_idx ON public.agent_prompt_runs USING btree (organization_id, agent, started_at);

--
-- Name: agent_prompt_versions_org_published_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_prompt_versions_org_published_idx ON public.agent_prompt_versions USING btree (organization_id, agent, published_at);

--
-- Name: agent_workflow_versions_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_workflow_versions_organization_idx ON public.agent_workflow_versions USING btree (organization_id);

--
-- Name: api_keys_key_hash_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX api_keys_key_hash_uq ON public.api_keys USING btree (key_hash);

--
-- Name: api_keys_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_keys_organization_idx ON public.api_keys USING btree (organization_id);

--
-- Name: api_usage_daily_org_day_provider_action_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX api_usage_daily_org_day_provider_action_uq ON public.api_usage_daily USING btree (organization_id, day, provider, action);

--
-- Name: api_usage_events_org_agent_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_org_agent_date_idx ON public.api_usage_events USING btree (organization_id, agent, occurred_at);

--
-- Name: api_usage_events_org_campaign_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_org_campaign_date_idx ON public.api_usage_events USING btree (organization_id, campaign_id, occurred_at);

--
-- Name: api_usage_events_org_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_org_date_idx ON public.api_usage_events USING btree (organization_id, occurred_at);

--
-- Name: api_usage_events_org_execution_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_org_execution_idx ON public.api_usage_events USING btree (organization_id, execution_id);

--
-- Name: api_usage_events_org_provider_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_org_provider_date_idx ON public.api_usage_events USING btree (organization_id, provider, occurred_at);

--
-- Name: api_usage_events_provider_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_usage_events_provider_date_idx ON public.api_usage_events USING btree (provider, occurred_at);

--
-- Name: audit_events_org_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_org_created_idx ON public.audit_events USING btree (organization_id, created_at DESC);

--
-- Name: audit_events_org_target_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_org_target_idx ON public.audit_events USING btree (organization_id, target_type, target_id);

--
-- Name: baserow_connections_org_name_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_connections_org_name_uq ON public.baserow_connections USING btree (organization_id, lower(name)) WHERE (disconnected_at IS NULL);

--
-- Name: baserow_connections_org_one_default_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_connections_org_one_default_uq ON public.baserow_connections USING btree (organization_id) WHERE is_default;

--
-- Name: baserow_connections_org_provider_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_connections_org_provider_key_uq ON public.baserow_connections USING btree (organization_id, provider_key);

--
-- Name: baserow_connections_quota_group_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_connections_quota_group_idx ON public.baserow_connections USING btree (organization_id, quota_group_id);

--
-- Name: baserow_credential_versions_org_connection_version_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_credential_versions_org_connection_version_uq ON public.baserow_credential_versions USING btree (organization_id, connection_id, version);

--
-- Name: baserow_field_backups_org_migration_row_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_field_backups_org_migration_row_uq ON public.baserow_field_backups USING btree (organization_id, migration_id, baserow_row_id);

--
-- Name: baserow_fields_org_table_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_fields_org_table_key_uq ON public.baserow_fields USING btree (organization_id, table_id, key);

--
-- Name: baserow_quota_groups_org_name_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_quota_groups_org_name_uq ON public.baserow_quota_groups USING btree (organization_id, lower(name));

--
-- Name: baserow_rate_slots_org_group_slot_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_rate_slots_org_group_slot_uq ON public.baserow_rate_slots USING btree (organization_id, quota_group_id, slot);

--
-- Name: baserow_reconcile_cursors_org_table_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_reconcile_cursors_org_table_uq ON public.baserow_reconcile_cursors USING btree (organization_id, table_id);

--
-- Name: baserow_row_map_org_table_entity_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_row_map_org_table_entity_uq ON public.baserow_row_map USING btree (organization_id, table_id, entity_id);

--
-- Name: baserow_row_map_org_table_row_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_row_map_org_table_row_uq ON public.baserow_row_map USING btree (organization_id, table_id, baserow_row_id) WHERE (baserow_row_id IS NOT NULL);

--
-- Name: baserow_schema_migrations_one_running_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_schema_migrations_one_running_uq ON public.baserow_schema_migrations USING btree (organization_id, workspace_id) WHERE (status = 'running'::text);

--
-- Name: baserow_schema_migrations_org_workspace_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_schema_migrations_org_workspace_idx ON public.baserow_schema_migrations USING btree (organization_id, workspace_id, created_at DESC);

--
-- Name: baserow_sync_conflicts_org_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_sync_conflicts_org_status_idx ON public.baserow_sync_conflicts USING btree (organization_id, status, created_at DESC);

--
-- Name: baserow_sync_outbox_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_sync_outbox_due_idx ON public.baserow_sync_outbox USING btree (next_attempt_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retry_wait'::text, 'uncertain'::text]));

--
-- Name: baserow_sync_outbox_org_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_sync_outbox_org_status_idx ON public.baserow_sync_outbox USING btree (organization_id, status);

--
-- Name: baserow_sync_outbox_org_table_entity_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_sync_outbox_org_table_entity_uq ON public.baserow_sync_outbox USING btree (organization_id, table_id, entity_id);

--
-- Name: baserow_tables_org_key_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baserow_tables_org_key_idx ON public.baserow_tables USING btree (organization_id, key);

--
-- Name: baserow_tables_org_workspace_baserow_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_tables_org_workspace_baserow_uq ON public.baserow_tables USING btree (organization_id, workspace_id, baserow_table_id) WHERE (baserow_table_id IS NOT NULL);

--
-- Name: baserow_tables_org_workspace_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_tables_org_workspace_key_uq ON public.baserow_tables USING btree (organization_id, workspace_id, key);

--
-- Name: baserow_workspaces_org_connection_ws_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_workspaces_org_connection_ws_uq ON public.baserow_workspaces USING btree (organization_id, connection_id, baserow_workspace_id) WHERE (baserow_workspace_id IS NOT NULL);

--
-- Name: baserow_workspaces_org_purpose_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX baserow_workspaces_org_purpose_uq ON public.baserow_workspaces USING btree (organization_id, purpose) WHERE (purpose <> 'custom'::text);

--
-- Name: call_campaign_contacts_ai_booking_code_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX call_campaign_contacts_ai_booking_code_uq ON public.call_campaign_contacts USING btree (ai_booking_code) WHERE (ai_booking_code IS NOT NULL);

--
-- Name: call_campaign_contacts_ai_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_contacts_ai_due_idx ON public.call_campaign_contacts USING btree (ai_status, ai_next_at) WHERE (ai_status IS NOT NULL);

--
-- Name: call_campaign_contacts_campaign_stage_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_contacts_campaign_stage_idx ON public.call_campaign_contacts USING btree (campaign_id, stage);

--
-- Name: call_campaign_stations_station_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_stations_station_idx ON public.call_campaign_stations USING btree (station_id);

--
-- Name: call_campaign_step_runs_call_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_step_runs_call_idx ON public.call_campaign_step_runs USING btree (call_session_id);

--
-- Name: call_campaign_step_runs_message_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_step_runs_message_idx ON public.call_campaign_step_runs USING btree (whatsapp_message_id);

--
-- Name: call_campaign_step_runs_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaign_step_runs_open_idx ON public.call_campaign_step_runs USING btree (status) WHERE (status = 'started'::text);

--
-- Name: call_campaigns_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_campaigns_organization_idx ON public.call_campaigns USING btree (organization_id);

--
-- Name: call_messages_campaign_contact_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_messages_campaign_contact_idx ON public.call_messages USING btree (campaign_contact_id, opened_at);

--
-- Name: call_messages_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_messages_organization_idx ON public.call_messages USING btree (organization_id);

--
-- Name: call_sessions_campaign_contact_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_sessions_campaign_contact_idx ON public.call_sessions USING btree (campaign_contact_id);

--
-- Name: call_sessions_cloud_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_sessions_cloud_open_idx ON public.call_sessions USING btree (created_at) WHERE ((mode = 'agent_cloud'::text) AND (status = ANY (ARRAY['pending'::text, 'in_progress'::text])));

--
-- Name: call_sessions_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_sessions_organization_idx ON public.call_sessions USING btree (organization_id);

--
-- Name: call_sessions_person_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX call_sessions_person_created_idx ON public.call_sessions USING btree (person_id, created_at);

--
-- Name: calling_proxies_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX calling_proxies_organization_idx ON public.calling_proxies USING btree (organization_id);

--
-- Name: calling_stations_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX calling_stations_organization_idx ON public.calling_stations USING btree (organization_id);

--
-- Name: calling_stations_proxy_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX calling_stations_proxy_uq ON public.calling_stations USING btree (proxy_id) WHERE (proxy_id IS NOT NULL);

--
-- Name: campaign_daily_metrics_org_campaign_channel_day_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX campaign_daily_metrics_org_campaign_channel_day_uq ON public.campaign_daily_metrics USING btree (organization_id, campaign_id, channel, day);

--
-- Name: campaign_daily_metrics_org_day_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_daily_metrics_org_day_idx ON public.campaign_daily_metrics USING btree (organization_id, day);

--
-- Name: campaigns_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_organization_idx ON public.campaigns USING btree (organization_id);

--
-- Name: companies_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX companies_name_idx ON public.companies USING btree (lower(name));

--
-- Name: companies_org_domain_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX companies_org_domain_uq ON public.companies USING btree (organization_id, domain);

--
-- Name: companies_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX companies_organization_idx ON public.companies USING btree (organization_id);

--
-- Name: crm_board_views_organization_position_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_board_views_organization_position_idx ON public.crm_board_views USING btree (organization_id, "position");

--
-- Name: crm_classifications_record_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_classifications_record_created_idx ON public.crm_classifications USING btree (crm_record_id, created_at);

--
-- Name: crm_conversation_messages_conversation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_conversation_messages_conversation_idx ON public.crm_conversation_messages USING btree (conversation_id, sent_at);

--
-- Name: crm_conversation_messages_provider_id_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_conversation_messages_provider_id_uq ON public.crm_conversation_messages USING btree (channel, account_ref, provider_message_id) WHERE (provider_message_id IS NOT NULL);

--
-- Name: crm_conversations_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_conversations_organization_idx ON public.crm_conversations USING btree (organization_id);

--
-- Name: crm_conversations_provider_thread_person_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_conversations_provider_thread_person_uq ON public.crm_conversations USING btree (channel, account_ref, provider_thread_id, person_id) WHERE (provider_thread_id IS NOT NULL);

--
-- Name: crm_conversations_record_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_conversations_record_idx ON public.crm_conversations USING btree (crm_record_id);

--
-- Name: crm_drafts_auto_send_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_drafts_auto_send_idx ON public.crm_drafts USING btree (auto_send_at) WHERE ((auto_send_at IS NOT NULL) AND (status = 'awaiting_review'::text));

--
-- Name: crm_drafts_record_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_drafts_record_status_idx ON public.crm_drafts USING btree (crm_record_id, status);

--
-- Name: crm_drafts_step_run_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_drafts_step_run_uq ON public.crm_drafts USING btree (sequence_step_run_id) WHERE (sequence_step_run_id IS NOT NULL);

--
-- Name: crm_events_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_events_organization_idx ON public.crm_events USING btree (organization_id);

--
-- Name: crm_events_person_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_events_person_created_idx ON public.crm_events USING btree (person_id, created_at);

--
-- Name: crm_events_record_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_events_record_created_idx ON public.crm_events USING btree (crm_record_id, created_at);

--
-- Name: crm_identity_exceptions_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_identity_exceptions_organization_idx ON public.crm_identity_exceptions USING btree (organization_id);

--
-- Name: crm_identity_exceptions_status_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_identity_exceptions_status_created_idx ON public.crm_identity_exceptions USING btree (status, created_at);

--
-- Name: crm_jobs_claim_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_jobs_claim_idx ON public.crm_jobs USING btree (status, run_after, priority);

--
-- Name: crm_jobs_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_jobs_organization_idx ON public.crm_jobs USING btree (organization_id);

--
-- Name: crm_jobs_stale_claim_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_jobs_stale_claim_idx ON public.crm_jobs USING btree (status, locked_at);

--
-- Name: crm_knowledge_documents_active_kind_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_knowledge_documents_active_kind_idx ON public.crm_knowledge_documents USING btree (active, kind);

--
-- Name: crm_knowledge_documents_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_knowledge_documents_organization_idx ON public.crm_knowledge_documents USING btree (organization_id);

--
-- Name: crm_leads_org_email_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_leads_org_email_uq ON public.crm_leads USING btree (organization_id, email);

--
-- Name: crm_leads_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_leads_organization_idx ON public.crm_leads USING btree (organization_id);

--
-- Name: crm_meetings_open_end_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_meetings_open_end_idx ON public.crm_meetings USING btree (end_at) WHERE ((status = 'booked'::text) AND (outcome IS NULL));

--
-- Name: crm_meetings_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_meetings_organization_idx ON public.crm_meetings USING btree (organization_id);

--
-- Name: crm_meetings_provider_uid_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_meetings_provider_uid_uq ON public.crm_meetings USING btree (provider, provider_booking_uid) WHERE (provider_booking_uid IS NOT NULL);

--
-- Name: crm_meetings_record_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_meetings_record_idx ON public.crm_meetings USING btree (crm_record_id);

--
-- Name: crm_messages_provider_id_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_messages_provider_id_uq ON public.crm_messages USING btree (smartlead_message_id) WHERE (smartlead_message_id IS NOT NULL);

--
-- Name: crm_notes_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_notes_organization_idx ON public.crm_notes USING btree (organization_id);

--
-- Name: crm_person_contact_policies_updated_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_person_contact_policies_updated_idx ON public.crm_person_contact_policies USING btree (updated_at);

--
-- Name: crm_pipelines_org_name_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_pipelines_org_name_uq ON public.crm_pipelines USING btree (organization_id, name);

--
-- Name: crm_pipelines_org_one_default_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_pipelines_org_one_default_uq ON public.crm_pipelines USING btree (organization_id) WHERE (is_default IS TRUE);

--
-- Name: crm_pipelines_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_pipelines_organization_idx ON public.crm_pipelines USING btree (organization_id);

--
-- Name: crm_record_sequence_overrides_active_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_record_sequence_overrides_active_uq ON public.crm_record_sequence_overrides USING btree (crm_record_id) WHERE (cleared_at IS NULL);

--
-- Name: crm_record_sequence_overrides_record_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_record_sequence_overrides_record_idx ON public.crm_record_sequence_overrides USING btree (crm_record_id);

--
-- Name: crm_records_booking_code_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_records_booking_code_uq ON public.crm_records USING btree (booking_code) WHERE (booking_code IS NOT NULL);

--
-- Name: crm_records_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_records_organization_idx ON public.crm_records USING btree (organization_id);

--
-- Name: crm_records_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_records_person_idx ON public.crm_records USING btree (person_id);

--
-- Name: crm_records_pipeline_state_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_records_pipeline_state_idx ON public.crm_records USING btree (pipeline_id, workflow_state);

--
-- Name: crm_referrals_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_referrals_organization_idx ON public.crm_referrals USING btree (organization_id);

--
-- Name: crm_referrals_record_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_referrals_record_status_idx ON public.crm_referrals USING btree (crm_record_id, status);

--
-- Name: crm_referrals_source_contact_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_referrals_source_contact_uq ON public.crm_referrals USING btree (source_message_id, COALESCE(lower(email), ''::text), COALESCE(phone, ''::text), COALESCE(lower(name), ''::text)) WHERE (source_message_id IS NOT NULL);

--
-- Name: crm_send_attempts_draft_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_send_attempts_draft_created_idx ON public.crm_send_attempts USING btree (draft_id, created_at);

--
-- Name: crm_send_attempts_one_terminal_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_send_attempts_one_terminal_uq ON public.crm_send_attempts USING btree (draft_id) WHERE (status = ANY (ARRAY['sent'::text, 'delivery_uncertain'::text, 'reconciled'::text]));

--
-- Name: crm_send_attempts_system_account_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_send_attempts_system_account_idx ON public.crm_send_attempts USING btree (account_ref, created_at) WHERE (actor_type = 'system'::text);

--
-- Name: crm_sequence_runs_one_active_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_sequence_runs_one_active_uq ON public.crm_sequence_runs USING btree (crm_record_id) WHERE (status = 'active'::text);

--
-- Name: crm_sequence_runs_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_sequence_runs_organization_idx ON public.crm_sequence_runs USING btree (organization_id);

--
-- Name: crm_sequence_runs_record_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_sequence_runs_record_created_idx ON public.crm_sequence_runs USING btree (crm_record_id, created_at);

--
-- Name: crm_sequence_step_runs_draft_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_sequence_step_runs_draft_uq ON public.crm_sequence_step_runs USING btree (draft_id) WHERE (draft_id IS NOT NULL);

--
-- Name: crm_sequence_step_runs_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_sequence_step_runs_due_idx ON public.crm_sequence_step_runs USING btree (status, due_at);

--
-- Name: crm_sequence_versions_one_draft_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_sequence_versions_one_draft_uq ON public.crm_sequence_versions USING btree (sequence_id) WHERE (status = 'draft'::text);

--
-- Name: crm_sequences_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_sequences_organization_idx ON public.crm_sequences USING btree (organization_id);

--
-- Name: crm_sequences_status_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_sequences_status_name_idx ON public.crm_sequences USING btree (status, name);

--
-- Name: crm_subcategories_pipeline_category_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_subcategories_pipeline_category_idx ON public.crm_subcategories USING btree (pipeline_id, category_key);

--
-- Name: crm_subcategory_sequence_assignments_sequence_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_subcategory_sequence_assignments_sequence_idx ON public.crm_subcategory_sequence_assignments USING btree (sequence_id);

--
-- Name: crm_tasks_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_tasks_organization_idx ON public.crm_tasks USING btree (organization_id);

--
-- Name: crm_webhook_events_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX crm_webhook_events_organization_idx ON public.crm_webhook_events USING btree (organization_id);

--
-- Name: crm_webhook_events_provider_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX crm_webhook_events_provider_key_uq ON public.crm_webhook_events USING btree (organization_id, provider_event_key);

--
-- Name: database_backups_kind_finished_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX database_backups_kind_finished_idx ON public.database_backups USING btree (kind, finished_at DESC);

--
-- Name: discovery_campaigns_org_updated_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_campaigns_org_updated_idx ON public.discovery_campaigns USING btree (organization_id, updated_at, id);

--
-- Name: discovery_checkpoint_history; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_checkpoint_history ON public.discovery_checkpoints USING btree (organization_id, execution_id, id DESC);

--
-- Name: discovery_execution_history; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_execution_history ON public.discovery_executions USING btree (organization_id, campaign_id, created_at DESC);

--
-- Name: discovery_identity_legacy; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX discovery_identity_legacy ON public.discovery_identities USING btree (organization_id, legacy_crm_id) WHERE (legacy_crm_id IS NOT NULL);

--
-- Name: discovery_identity_person; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX discovery_identity_person ON public.discovery_identities USING btree (organization_id, person_id) WHERE (person_id IS NOT NULL);

--
-- Name: discovery_leads_campaign_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_leads_campaign_idx ON public.discovery_leads USING btree (organization_id, campaign_id, created_at);

--
-- Name: discovery_leads_queue_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_leads_queue_idx ON public.discovery_leads USING btree (organization_id, campaign_id, stage, next_attempt_at, created_at) WHERE (stage <> ALL (ARRAY['done'::text, 'stopped'::text]));

--
-- Name: discovery_one_active_execution; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX discovery_one_active_execution ON public.discovery_executions USING btree (campaign_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'cancelling'::text, 'reconciling'::text, 'failed'::text]));

--
-- Name: discovery_recommendation_history; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_recommendation_history ON public.discovery_recommendation_sets USING btree (organization_id, campaign_id, created_at DESC);

--
-- Name: discovery_search_history_latest; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX discovery_search_history_latest ON public.discovery_search_history USING btree (organization_id, fingerprint, occurred_at DESC);

--
-- Name: email_engagement_org_campaign_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_engagement_org_campaign_idx ON public.email_engagement USING btree (organization_id, campaign_id);

--
-- Name: email_engagement_org_email_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX email_engagement_org_email_uq ON public.email_engagement USING btree (organization_id, email_id);

--
-- Name: email_events_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_events_email_idx ON public.email_events USING btree (email_id);

--
-- Name: email_events_org_campaign_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_events_org_campaign_occurred_idx ON public.email_events USING btree (organization_id, campaign_id, occurred_at);

--
-- Name: email_events_org_provider_event_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX email_events_org_provider_event_uq ON public.email_events USING btree (organization_id, provider, provider_event_id);

--
-- Name: entity_columns_entity_pos_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entity_columns_entity_pos_idx ON public.entity_columns USING btree (entity, "position") WHERE (archived_at IS NULL);

--
-- Name: entity_columns_org_entity_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX entity_columns_org_entity_key_uq ON public.entity_columns USING btree (organization_id, entity, key);

--
-- Name: entity_columns_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entity_columns_organization_idx ON public.entity_columns USING btree (organization_id);

--
-- Name: grid_cell_runs_cell_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_cell_runs_cell_idx ON public.grid_cell_runs USING btree (row_id, column_key);

--
-- Name: grid_cell_runs_table_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_cell_runs_table_created_idx ON public.grid_cell_runs USING btree (table_id, created_at);

--
-- Name: grid_columns_table_pos_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_columns_table_pos_idx ON public.grid_columns USING btree (table_id, "position");

--
-- Name: grid_folders_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_folders_organization_idx ON public.grid_folders USING btree (organization_id);

--
-- Name: grid_folders_parent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_folders_parent_idx ON public.grid_folders USING btree (parent_id);

--
-- Name: grid_jobs_claim_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_jobs_claim_idx ON public.grid_jobs USING btree (status, run_after);

--
-- Name: grid_jobs_table_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_jobs_table_status_idx ON public.grid_jobs USING btree (table_id, status);

--
-- Name: grid_providers_org_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX grid_providers_org_key_uq ON public.grid_providers USING btree (organization_id, key);

--
-- Name: grid_providers_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_providers_organization_idx ON public.grid_providers USING btree (organization_id);

--
-- Name: grid_rows_table_pos_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_rows_table_pos_idx ON public.grid_rows USING btree (table_id, "position");

--
-- Name: grid_rows_table_version_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_rows_table_version_idx ON public.grid_rows USING btree (table_id, version);

--
-- Name: grid_tables_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_tables_organization_idx ON public.grid_tables USING btree (organization_id);

--
-- Name: grid_tables_workbook_pos_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_tables_workbook_pos_idx ON public.grid_tables USING btree (workbook_id, "position");

--
-- Name: grid_workbooks_folder_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_workbooks_folder_idx ON public.grid_workbooks USING btree (folder_id);

--
-- Name: grid_workbooks_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX grid_workbooks_organization_idx ON public.grid_workbooks USING btree (organization_id);

--
-- Name: idx_clean_country_c1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_country_c1 ON public.clean_domains USING btree (country_code, c1) WHERE (c1 IS NOT NULL);

--
-- Name: idx_clean_country_c1_c2; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_country_c1_c2 ON public.clean_domains USING btree (country_code, c1, c2) WHERE (c2 IS NOT NULL);

--
-- Name: idx_clean_domains_apps_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_domains_apps_gin ON public.clean_domains USING gin (installed_apps_array);

--
-- Name: idx_clean_domains_categories; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_domains_categories ON public.clean_domains USING btree (categories);

--
-- Name: idx_clean_domains_country_platform; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_domains_country_platform ON public.clean_domains USING btree (country_code, platform);

--
-- Name: idx_clean_domains_country_rank; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_domains_country_rank ON public.clean_domains USING btree (country_code, rank);

--
-- Name: idx_clean_domains_country_revenue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clean_domains_country_revenue ON public.clean_domains USING btree (country_code, annual_sales DESC NULLS LAST);

ALTER TABLE public.clean_domains CLUSTER ON idx_clean_domains_country_revenue;

--
-- Name: idx_crm_email_drafts_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_email_drafts_lead ON public.crm_email_drafts USING btree (lead_id);

--
-- Name: idx_crm_lead_ccs_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_lead_ccs_email ON public.crm_lead_ccs USING btree (email);

--
-- Name: idx_crm_lead_ccs_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_lead_ccs_lead ON public.crm_lead_ccs USING btree (lead_id);

--
-- Name: idx_crm_leads_domain; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_leads_domain ON public.crm_leads USING btree (domain);

--
-- Name: idx_crm_leads_mailbox; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_leads_mailbox ON public.crm_leads USING btree (mailbox);

--
-- Name: idx_crm_leads_state_next_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_leads_state_next_action ON public.crm_leads USING btree (state, next_action_at);

--
-- Name: idx_crm_leads_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_leads_status ON public.crm_leads USING btree (current_status_key);

--
-- Name: idx_crm_messages_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_messages_lead ON public.crm_messages USING btree (lead_id);

--
-- Name: idx_crm_messages_smartlead_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_crm_messages_smartlead_id ON public.crm_messages USING btree (smartlead_message_id) WHERE (smartlead_message_id IS NOT NULL);

--
-- Name: idx_crm_notes_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_notes_lead ON public.crm_notes USING btree (lead_id);

--
-- Name: idx_crm_tasks_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_tasks_lead ON public.crm_tasks USING btree (lead_id);

--
-- Name: idx_crm_webhook_events_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_webhook_events_created_at ON public.crm_webhook_events USING btree (created_at DESC);

--
-- Name: idx_crm_webhook_events_processed_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_crm_webhook_events_processed_created ON public.crm_webhook_events USING btree (processed, created_at);

--
-- Name: idx_domains_categories; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_categories ON public.domains USING btree (categories);

--
-- Name: idx_domains_country_annual_sales; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_country_annual_sales ON public.domains USING btree (country_code, annual_sales DESC NULLS LAST);

--
-- Name: idx_domains_country_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_country_code ON public.domains USING btree (country_code);

--
-- Name: idx_domains_country_platform; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_country_platform ON public.domains USING btree (country_code, platform);

--
-- Name: idx_domains_country_rank; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_country_rank ON public.domains USING btree (country_code, rank);

--
-- Name: idx_outreach_emails_gmail_message_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_outreach_emails_gmail_message_id ON public.outreach_emails USING btree (gmail_message_id) WHERE (gmail_message_id IS NOT NULL);

--
-- Name: idx_outreach_emails_lead; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_outreach_emails_lead ON public.outreach_emails USING btree (lead_id);

--
-- Name: idx_outreach_leads_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_outreach_leads_campaign ON public.outreach_leads USING btree (campaign_id);

--
-- Name: idx_outreach_leads_next_send; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_outreach_leads_next_send ON public.outreach_leads USING btree (sequence_status, next_send_at);

--
-- Name: idx_outreach_mailbox_queue_mailbox_position; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_outreach_mailbox_queue_mailbox_position ON public.outreach_mailbox_queue USING btree (mailbox_id, "position");

--
-- Name: idx_targeted_domains_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_targeted_domains_campaign ON public.targeted_domains USING btree (campaign_id);

--
-- Name: idx_targeted_domains_parent_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_targeted_domains_parent_id ON public.targeted_domains USING btree (parent_id);

--
-- Name: idx_targeted_domains_parent_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_targeted_domains_parent_pending ON public.targeted_domains USING btree (parent_pending);

--
-- Name: idx_targeted_domains_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_targeted_domains_status ON public.targeted_domains USING btree (status);

--
-- Name: import_chunks_claim_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_chunks_claim_idx ON public.import_chunks USING btree (status, lease_until) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]));

--
-- Name: import_chunks_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_chunks_org_idx ON public.import_chunks USING btree (organization_id, run_id);

--
-- Name: import_chunks_run_number_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX import_chunks_run_number_uq ON public.import_chunks USING btree (run_id, chunk_number);

--
-- Name: import_runs_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_runs_active_idx ON public.import_runs USING btree (status) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

--
-- Name: import_runs_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_runs_created_idx ON public.import_runs USING btree (created_at DESC);

--
-- Name: import_runs_org_file_hash_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_runs_org_file_hash_idx ON public.import_runs USING btree (organization_id, file_hash) WHERE (file_hash IS NOT NULL);

--
-- Name: import_runs_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX import_runs_organization_idx ON public.import_runs USING btree (organization_id);

--
-- Name: initial_outreach_lead_send_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX initial_outreach_lead_send_uq ON public.initial_outreach_emails USING btree (organization_id, lead_key) WHERE (status = ANY (ARRAY['sending'::text, 'accepted'::text, 'delivered'::text, 'bounced'::text, 'uncertain'::text, 'failed'::text]));

--
-- Name: initial_outreach_lead_version_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX initial_outreach_lead_version_uq ON public.initial_outreach_emails USING btree (organization_id, lead_key, version);

--
-- Name: initial_outreach_provider_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX initial_outreach_provider_id_idx ON public.initial_outreach_emails USING btree (organization_id, provider_id);

--
-- Name: initial_outreach_recipient_send_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX initial_outreach_recipient_send_uq ON public.initial_outreach_emails USING btree (organization_id, recipient) WHERE (status = ANY (ARRAY['sending'::text, 'accepted'::text, 'delivered'::text, 'bounced'::text, 'uncertain'::text, 'failed'::text]));

--
-- Name: invitations_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invitations_email_idx ON public.invitations USING btree (email);

--
-- Name: invitations_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invitations_organization_id_idx ON public.invitations USING btree (organization_id);

--
-- Name: lead_discovery_searches_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_discovery_searches_organization_idx ON public.lead_discovery_searches USING btree (organization_id, kind, created_at);

--
-- Name: lead_duplicate_reviews_org_person_reason_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX lead_duplicate_reviews_org_person_reason_uq ON public.lead_duplicate_reviews USING btree (organization_id, person_id, reason);

--
-- Name: lead_duplicate_reviews_org_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_duplicate_reviews_org_status_idx ON public.lead_duplicate_reviews USING btree (organization_id, status, created_at DESC);

--
-- Name: lead_identities_org_type_value_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_identities_org_type_value_idx ON public.lead_identities USING btree (organization_id, type, value);

--
-- Name: lead_identities_org_type_value_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX lead_identities_org_type_value_uq ON public.lead_identities USING btree (organization_id, type, value) WHERE (type = ANY (ARRAY['email'::text, 'linkedin'::text]));

--
-- Name: lead_identities_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_identities_person_idx ON public.lead_identities USING btree (person_id);

--
-- Name: lead_list_memberships_org_list_person_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX lead_list_memberships_org_list_person_uq ON public.lead_list_memberships USING btree (organization_id, list_id, person_id);

--
-- Name: lead_list_memberships_org_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_list_memberships_org_person_idx ON public.lead_list_memberships USING btree (organization_id, person_id);

--
-- Name: lead_lists_org_name_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX lead_lists_org_name_uq ON public.lead_lists USING btree (organization_id, lower(btrim(name)));

--
-- Name: lead_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_person_idx ON public."Lead" USING btree ("personId");

--
-- Name: lead_research_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_research_person_idx ON public.lead_research USING btree (organization_id, person_id);

--
-- Name: lead_research_review_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX lead_research_review_idx ON public.lead_research USING btree (organization_id, verification, expires_at);

--
-- Name: meeting_proposals_pending_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX meeting_proposals_pending_uq ON public.meeting_proposals USING btree (organization_id, record_id) WHERE (status = ANY (ARRAY['proposed'::text, 'link'::text, 'submitting'::text, 'uncertain'::text, 'booked'::text]));

--
-- Name: members_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX members_organization_id_idx ON public.members USING btree (organization_id);

--
-- Name: members_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX members_user_id_idx ON public.members USING btree (user_id);

--
-- Name: monitoring_checks_key_org_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX monitoring_checks_key_org_uq ON public.monitoring_checks USING btree (check_key, COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid));

--
-- Name: monitoring_checks_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX monitoring_checks_org_idx ON public.monitoring_checks USING btree (organization_id, status);

--
-- Name: oauth_access_tokens_authorization_code_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_authorization_code_id_idx ON public.oauth_access_tokens USING btree (authorization_code_id);

--
-- Name: oauth_access_tokens_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_client_id_idx ON public.oauth_access_tokens USING btree (client_id);

--
-- Name: oauth_access_tokens_refresh_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_refresh_id_idx ON public.oauth_access_tokens USING btree (refresh_id);

--
-- Name: oauth_access_tokens_session_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_session_id_idx ON public.oauth_access_tokens USING btree (session_id);

--
-- Name: oauth_access_tokens_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_access_tokens_user_id_idx ON public.oauth_access_tokens USING btree (user_id);

--
-- Name: oauth_client_resources_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_client_resources_client_id_idx ON public.oauth_client_resources USING btree (client_id);

--
-- Name: oauth_client_resources_resource_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_client_resources_resource_id_idx ON public.oauth_client_resources USING btree (resource_id);

--
-- Name: oauth_clients_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_clients_user_id_idx ON public.oauth_clients USING btree (user_id);

--
-- Name: oauth_consents_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_consents_client_id_idx ON public.oauth_consents USING btree (client_id);

--
-- Name: oauth_consents_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_consents_user_id_idx ON public.oauth_consents USING btree (user_id);

--
-- Name: oauth_refresh_tokens_authorization_code_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_authorization_code_id_idx ON public.oauth_refresh_tokens USING btree (authorization_code_id);

--
-- Name: oauth_refresh_tokens_client_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_client_id_idx ON public.oauth_refresh_tokens USING btree (client_id);

--
-- Name: oauth_refresh_tokens_session_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_session_id_idx ON public.oauth_refresh_tokens USING btree (session_id);

--
-- Name: oauth_refresh_tokens_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_refresh_tokens_user_id_idx ON public.oauth_refresh_tokens USING btree (user_id);

--
-- Name: outreach_campaign_revisions_org_campaign_revision_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_campaign_revisions_org_campaign_revision_uq ON public.outreach_campaign_revisions USING btree (organization_id, campaign_id, revision);

--
-- Name: outreach_campaigns_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_campaigns_organization_idx ON public.outreach_campaigns USING btree (organization_id);

--
-- Name: outreach_email_drafts_campaign_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_email_drafts_campaign_idx ON public.outreach_email_drafts USING btree (organization_id, campaign_id, step, status);

--
-- Name: outreach_email_drafts_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_email_drafts_due_idx ON public.outreach_email_drafts USING btree (organization_id, status, next_attempt_at);

--
-- Name: outreach_email_drafts_generating_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_email_drafts_generating_uq ON public.outreach_email_drafts USING btree (lead_id, step) WHERE (status = 'generating'::text);

--
-- Name: outreach_email_drafts_live_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_email_drafts_live_uq ON public.outreach_email_drafts USING btree (lead_id, step) WHERE (status = ANY (ARRAY['ready'::text, 'approved'::text, 'needs_review'::text]));

--
-- Name: outreach_emails_emailit_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_emails_emailit_id_idx ON public.outreach_emails USING btree (emailit_message_id) WHERE (emailit_message_id IS NOT NULL);

--
-- Name: outreach_emails_lead_step_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_emails_lead_step_uq ON public.outreach_emails USING btree (lead_id, step_number);

--
-- Name: outreach_emails_unsettled_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_emails_unsettled_idx ON public.outreach_emails USING btree (status, created_at) WHERE (status = ANY (ARRAY['scheduled'::text, 'uncertain'::text, 'manual_review'::text]));

--
-- Name: outreach_generation_job_items_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_generation_job_items_due_idx ON public.outreach_generation_job_items USING btree (job_id, status, next_attempt_at);

--
-- Name: outreach_generation_job_items_org_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_generation_job_items_org_idx ON public.outreach_generation_job_items USING btree (organization_id, job_id);

--
-- Name: outreach_generation_jobs_active_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_generation_jobs_active_uq ON public.outreach_generation_jobs USING btree (campaign_id, kind) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text]));

--
-- Name: outreach_generation_jobs_campaign_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_generation_jobs_campaign_idx ON public.outreach_generation_jobs USING btree (organization_id, campaign_id, created_at DESC);

--
-- Name: outreach_leads_emailit_route_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_leads_emailit_route_uq ON public.outreach_leads USING btree (emailit_route);

--
-- Name: outreach_leads_person_campaign_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_leads_person_campaign_uq ON public.outreach_leads USING btree (person_id, campaign_id);

--
-- Name: outreach_leads_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_leads_person_idx ON public.outreach_leads USING btree (person_id);

--
-- Name: outreach_mailbox_queue_lead_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_mailbox_queue_lead_uq ON public.outreach_mailbox_queue USING btree (lead_id);

--
-- Name: outreach_mailboxes_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_mailboxes_organization_idx ON public.outreach_mailboxes USING btree (organization_id);

--
-- Name: outreach_send_attempts_org_email_attempt_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_send_attempts_org_email_attempt_uq ON public.outreach_send_attempts USING btree (organization_id, email_id, attempt);

--
-- Name: outreach_send_attempts_org_started_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_send_attempts_org_started_idx ON public.outreach_send_attempts USING btree (organization_id, started_at DESC);

--
-- Name: outreach_suppression_list_org_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_suppression_list_org_person_idx ON public.outreach_suppression_list USING btree (organization_id, person_id) WHERE (person_id IS NOT NULL);

--
-- Name: outreach_suppression_list_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outreach_suppression_list_organization_idx ON public.outreach_suppression_list USING btree (organization_id);

--
-- Name: outreach_suppression_org_email_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outreach_suppression_org_email_uq ON public.outreach_suppression_list USING btree (organization_id, email);

--
-- Name: people_company_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_company_idx ON public.people USING btree (company_id);

--
-- Name: people_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_created_idx ON public.people USING btree (created_at DESC);

--
-- Name: people_email_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_email_lookup_idx ON public.people USING btree (lower(email)) WHERE (email IS NOT NULL);

--
-- Name: people_linkedin_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_linkedin_lookup_idx ON public.people USING btree (linkedin_url) WHERE (linkedin_url IS NOT NULL);

--
-- Name: people_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_name_idx ON public.people USING btree (lower(full_name));

--
-- Name: people_org_email_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX people_org_email_uq ON public.people USING btree (organization_id, lower(email)) WHERE (email IS NOT NULL);

--
-- Name: people_org_linkedin_url_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX people_org_linkedin_url_uq ON public.people USING btree (organization_id, linkedin_url) WHERE (linkedin_url IS NOT NULL);

--
-- Name: people_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_organization_idx ON public.people USING btree (organization_id);

--
-- Name: people_phone_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX people_phone_lookup_idx ON public.people USING btree (phone) WHERE (phone IS NOT NULL);

--
-- Name: recovery_holds_one_open_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX recovery_holds_one_open_uq ON public.recovery_holds USING btree ((true)) WHERE (released_at IS NULL);

--
-- Name: sessions_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_user_id_idx ON public.sessions USING btree (user_id);

--
-- Name: social_accounts_org_default_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_accounts_org_default_uq ON public.social_accounts USING btree (organization_id, platform) WHERE (is_default AND (disconnected_at IS NULL));

--
-- Name: social_accounts_org_zernio_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_accounts_org_zernio_uq ON public.social_accounts USING btree (organization_id, zernio_account_id);

--
-- Name: social_analytics_org_dispatch_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX social_analytics_org_dispatch_idx ON public.social_analytics_snapshots USING btree (organization_id, dispatch_id, fetched_at);

--
-- Name: social_dispatches_account_slot_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_dispatches_account_slot_uq ON public.social_dispatches USING btree (organization_id, social_account_id, scheduled_for) WHERE (status = ANY (ARRAY['scheduled'::text, 'publishing'::text]));

--
-- Name: social_dispatches_combo_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_dispatches_combo_uq ON public.social_dispatches USING btree (organization_id, table_id, record_id, platform, social_account_id);

--
-- Name: social_dispatches_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX social_dispatches_due_idx ON public.social_dispatches USING btree (organization_id, status, scheduled_for);

--
-- Name: social_dispatches_org_post_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_dispatches_org_post_uq ON public.social_dispatches USING btree (organization_id, zernio_post_id) WHERE (zernio_post_id IS NOT NULL);

--
-- Name: social_outbox_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX social_outbox_due_idx ON public.social_outbox USING btree (organization_id, status, next_attempt_at);

--
-- Name: social_outbox_pending_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_outbox_pending_uq ON public.social_outbox USING btree (organization_id, kind, target) WHERE (status = 'pending'::text);

--
-- Name: social_reviews_org_record_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_reviews_org_record_uq ON public.social_reviews USING btree (organization_id, table_id, record_id);

--
-- Name: social_webhook_events_org_event_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX social_webhook_events_org_event_uq ON public.social_webhook_events USING btree (organization_id, provider_event_id);

--
-- Name: station_message_jobs_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX station_message_jobs_organization_idx ON public.station_message_jobs USING btree (organization_id);

--
-- Name: station_message_jobs_queue_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX station_message_jobs_queue_idx ON public.station_message_jobs USING btree (station_id, created_at) WHERE (status = ANY (ARRAY['queued'::text, 'claimed'::text]));

--
-- Name: targeted_domains_org_domain_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX targeted_domains_org_domain_uq ON public.targeted_domains USING btree (organization_id, domain);

--
-- Name: targeted_domains_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX targeted_domains_organization_idx ON public.targeted_domains USING btree (organization_id);

--
-- Name: team_members_team_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX team_members_team_id_idx ON public.team_members USING btree (team_id);

--
-- Name: team_members_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX team_members_user_id_idx ON public.team_members USING btree (user_id);

--
-- Name: teams_organization_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX teams_organization_id_idx ON public.teams USING btree (organization_id);

--
-- Name: tenant_deletion_jobs_one_open_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tenant_deletion_jobs_one_open_uq ON public.tenant_deletion_jobs USING btree (organization_id) WHERE (status = ANY (ARRAY['requested'::text, 'running'::text]));

--
-- Name: tenant_deletion_jobs_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_deletion_jobs_status_idx ON public.tenant_deletion_jobs USING btree (status, requested_at);

--
-- Name: tenant_deletion_resources_job_kind_ref_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tenant_deletion_resources_job_kind_ref_uq ON public.tenant_deletion_resources USING btree (job_id, kind, ref);

--
-- Name: verifications_identifier_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX verifications_identifier_idx ON public.verifications USING btree (identifier);

--
-- Name: whatsapp_accounts_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_accounts_organization_idx ON public.whatsapp_accounts USING btree (organization_id);

--
-- Name: whatsapp_accounts_station_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX whatsapp_accounts_station_uq ON public.whatsapp_accounts USING btree (station_id) WHERE (station_id IS NOT NULL);

--
-- Name: whatsapp_campaign_accounts_account_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_campaign_accounts_account_idx ON public.whatsapp_campaign_accounts USING btree (account_id);

--
-- Name: whatsapp_campaign_leads_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_campaign_leads_due_idx ON public.whatsapp_campaign_leads USING btree (status, next_send_at);

--
-- Name: whatsapp_campaign_leads_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_campaign_leads_person_idx ON public.whatsapp_campaign_leads USING btree (person_id);

--
-- Name: whatsapp_campaigns_organization_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_campaigns_organization_idx ON public.whatsapp_campaigns USING btree (organization_id);

--
-- Name: whatsapp_chats_account_last_message_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_chats_account_last_message_idx ON public.whatsapp_chats USING btree (account_id, last_message_at);

--
-- Name: whatsapp_chats_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_chats_person_idx ON public.whatsapp_chats USING btree (person_id);

--
-- Name: whatsapp_chats_phone_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_chats_phone_idx ON public.whatsapp_chats USING btree (phone);

--
-- Name: whatsapp_messages_chat_sent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX whatsapp_messages_chat_sent_idx ON public.whatsapp_messages USING btree (chat_id, sent_at);

--
-- Name: whatsapp_messages_unipile_message_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX whatsapp_messages_unipile_message_uq ON public.whatsapp_messages USING btree (unipile_message_id) WHERE (unipile_message_id IS NOT NULL);

--
-- Name: api_usage_daily api_usage_daily_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER api_usage_daily_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.api_usage_daily FOR EACH ROW EXECUTE FUNCTION public.api_usage_daily_baserow_enqueue();

--
-- Name: api_usage_daily api_usage_daily_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER api_usage_daily_baserow_version BEFORE UPDATE ON public.api_usage_daily FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: campaign_daily_metrics campaign_daily_metrics_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER campaign_daily_metrics_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.campaign_daily_metrics FOR EACH ROW EXECUTE FUNCTION public.campaign_daily_metrics_baserow_enqueue();

--
-- Name: campaign_daily_metrics campaign_daily_metrics_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER campaign_daily_metrics_baserow_version BEFORE UPDATE ON public.campaign_daily_metrics FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: companies companies_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER companies_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.companies FOR EACH ROW EXECUTE FUNCTION public.companies_baserow_enqueue();

--
-- Name: companies companies_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER companies_baserow_version BEFORE UPDATE ON public.companies FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: crm_categories crm_categories_protect_system_rows_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_categories_protect_system_rows_trg BEFORE DELETE OR UPDATE ON public.crm_categories FOR EACH ROW EXECUTE FUNCTION public.crm_categories_protect_system_rows();

--
-- Name: crm_classifications crm_classifications_validate_scope_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_classifications_validate_scope_trg BEFORE INSERT OR UPDATE ON public.crm_classifications FOR EACH ROW EXECUTE FUNCTION public.crm_classifications_validate_scope();

--
-- Name: crm_conversation_messages crm_conversation_messages_append_only_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_conversation_messages_append_only_trg BEFORE DELETE OR UPDATE ON public.crm_conversation_messages FOR EACH ROW EXECUTE FUNCTION public.crm_conversation_messages_append_only();

--
-- Name: crm_conversations crm_conversations_immutable_identity_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_conversations_immutable_identity_trg BEFORE UPDATE ON public.crm_conversations FOR EACH ROW EXECUTE FUNCTION public.crm_conversations_immutable_identity();

--
-- Name: crm_drafts crm_drafts_validate_scope_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_drafts_validate_scope_trg BEFORE INSERT OR UPDATE ON public.crm_drafts FOR EACH ROW EXECUTE FUNCTION public.crm_drafts_validate_scope();

--
-- Name: crm_events crm_events_append_only_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_events_append_only_trg BEFORE DELETE OR UPDATE ON public.crm_events FOR EACH ROW EXECUTE FUNCTION public.crm_events_append_only();

--
-- Name: crm_jobs crm_jobs_validate_entity_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_jobs_validate_entity_trg BEFORE INSERT OR UPDATE OF entity_type, entity_id ON public.crm_jobs FOR EACH ROW EXECUTE FUNCTION public.crm_jobs_validate_entity();

--
-- Name: crm_knowledge_documents crm_knowledge_documents_validate_latest_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_knowledge_documents_validate_latest_trg BEFORE INSERT OR UPDATE ON public.crm_knowledge_documents FOR EACH ROW EXECUTE FUNCTION public.crm_knowledge_documents_validate_latest();

--
-- Name: crm_knowledge_document_versions crm_knowledge_versions_append_only_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_knowledge_versions_append_only_trg BEFORE DELETE OR UPDATE ON public.crm_knowledge_document_versions FOR EACH ROW EXECUTE FUNCTION public.crm_knowledge_versions_append_only();

--
-- Name: crm_knowledge_document_versions crm_knowledge_versions_validate_insert_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_knowledge_versions_validate_insert_trg BEFORE INSERT ON public.crm_knowledge_document_versions FOR EACH ROW EXECUTE FUNCTION public.crm_knowledge_versions_validate_insert();

--
-- Name: crm_knowledge_document_versions crm_knowledge_versions_validate_owner_latest_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER crm_knowledge_versions_validate_owner_latest_trg AFTER INSERT OR DELETE OR UPDATE ON public.crm_knowledge_document_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.crm_knowledge_versions_validate_owner_latest();

--
-- Name: crm_person_contact_policies crm_person_contact_policies_baserow_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_person_contact_policies_baserow_touch AFTER INSERT OR DELETE OR UPDATE ON public.crm_person_contact_policies FOR EACH ROW EXECUTE FUNCTION public.crm_person_contact_policies_baserow_touch();

--
-- Name: crm_records crm_records_validate_latest_inbound_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_records_validate_latest_inbound_trg BEFORE INSERT OR UPDATE OF latest_inbound_message_id ON public.crm_records FOR EACH ROW EXECUTE FUNCTION public.crm_records_validate_latest_inbound();

--
-- Name: crm_send_attempts crm_send_attempts_protect_terminal_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_send_attempts_protect_terminal_trg BEFORE UPDATE ON public.crm_send_attempts FOR EACH ROW EXECUTE FUNCTION public.crm_send_attempts_protect_terminal();

--
-- Name: crm_send_attempts crm_send_attempts_validate_account_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_send_attempts_validate_account_trg BEFORE INSERT OR UPDATE ON public.crm_send_attempts FOR EACH ROW EXECUTE FUNCTION public.crm_send_attempts_validate_account();

--
-- Name: crm_sequence_runs crm_sequence_runs_validate_scope_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_sequence_runs_validate_scope_trg BEFORE INSERT OR UPDATE ON public.crm_sequence_runs FOR EACH ROW EXECUTE FUNCTION public.crm_sequence_runs_validate_scope();

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_validate_scope_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_sequence_step_runs_validate_scope_trg BEFORE INSERT OR UPDATE ON public.crm_sequence_step_runs FOR EACH ROW EXECUTE FUNCTION public.crm_sequence_step_runs_validate_scope();

--
-- Name: crm_sequence_steps crm_sequence_steps_require_draft_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_sequence_steps_require_draft_trg BEFORE INSERT OR DELETE OR UPDATE ON public.crm_sequence_steps FOR EACH ROW EXECUTE FUNCTION public.crm_sequence_steps_require_draft();

--
-- Name: crm_sequence_versions crm_sequence_versions_protect_published_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_sequence_versions_protect_published_trg BEFORE DELETE OR UPDATE ON public.crm_sequence_versions FOR EACH ROW EXECUTE FUNCTION public.crm_sequence_versions_protect_published();

--
-- Name: crm_sequence_versions crm_sequence_versions_validate_owner_pointers_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER crm_sequence_versions_validate_owner_pointers_trg AFTER INSERT OR DELETE OR UPDATE ON public.crm_sequence_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.crm_sequence_versions_validate_owner_pointers();

--
-- Name: crm_sequences crm_sequences_validate_version_pointers_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER crm_sequences_validate_version_pointers_trg AFTER INSERT OR UPDATE ON public.crm_sequences DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.crm_sequences_validate_version_pointers();

--
-- Name: crm_subcategories crm_subcategories_immutable_fields_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER crm_subcategories_immutable_fields_trg BEFORE UPDATE ON public.crm_subcategories FOR EACH ROW EXECUTE FUNCTION public.crm_subcategories_immutable_fields();

--
-- Name: discovery_campaigns discovery_campaigns_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_campaigns_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.discovery_campaigns FOR EACH ROW EXECUTE FUNCTION public.discovery_campaigns_baserow_enqueue();

--
-- Name: discovery_campaigns discovery_campaigns_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_campaigns_baserow_version BEFORE UPDATE ON public.discovery_campaigns FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: discovery_config_versions discovery_config_version_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_config_version_immutable BEFORE DELETE OR UPDATE ON public.discovery_config_versions FOR EACH ROW EXECUTE FUNCTION public.protect_discovery_config_version();

--
-- Name: discovery_executions discovery_executions_baserow_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_executions_baserow_touch AFTER INSERT OR UPDATE ON public.discovery_executions FOR EACH ROW EXECUTE FUNCTION public.discovery_executions_baserow_touch();

--
-- Name: discovery_leads discovery_leads_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_leads_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.discovery_leads FOR EACH ROW EXECUTE FUNCTION public.discovery_leads_baserow_enqueue();

--
-- Name: discovery_leads discovery_leads_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_leads_baserow_version BEFORE UPDATE ON public.discovery_leads FOR EACH ROW EXECUTE FUNCTION public.discovery_leads_baserow_bump();

--
-- Name: crm_leads discovery_legacy_crm_deleted; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_legacy_crm_deleted AFTER DELETE ON public.crm_leads FOR EACH ROW EXECUTE FUNCTION public.discovery_record_deleted_identity();

--
-- Name: people discovery_people_deleted; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discovery_people_deleted AFTER DELETE ON public.people FOR EACH ROW EXECUTE FUNCTION public.discovery_record_deleted_identity();

--
-- Name: import_runs import_runs_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER import_runs_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.import_runs FOR EACH ROW EXECUTE FUNCTION public.import_runs_baserow_enqueue();

--
-- Name: import_runs import_runs_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER import_runs_baserow_version BEFORE UPDATE ON public.import_runs FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: companies lead_identities_companies_update_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_identities_companies_update_trg AFTER UPDATE OF name, domain ON public.companies FOR EACH ROW WHEN (((old.name IS DISTINCT FROM new.name) OR (old.domain IS DISTINCT FROM new.domain))) EXECUTE FUNCTION public.lead_identities_companies_trg();

--
-- Name: people lead_identities_people_insert_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_identities_people_insert_trg AFTER INSERT ON public.people FOR EACH ROW EXECUTE FUNCTION public.lead_identities_people_trg();

--
-- Name: people lead_identities_people_update_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_identities_people_update_trg AFTER UPDATE OF email, linkedin_url, full_name, first_name, last_name, company_id, raw ON public.people FOR EACH ROW WHEN (((old.email IS DISTINCT FROM new.email) OR (old.linkedin_url IS DISTINCT FROM new.linkedin_url) OR (old.full_name IS DISTINCT FROM new.full_name) OR (old.first_name IS DISTINCT FROM new.first_name) OR (old.last_name IS DISTINCT FROM new.last_name) OR (old.company_id IS DISTINCT FROM new.company_id) OR ((old.raw ->> 'companyName'::text) IS DISTINCT FROM (new.raw ->> 'companyName'::text)) OR ((old.raw ->> 'company'::text) IS DISTINCT FROM (new.raw ->> 'company'::text)))) EXECUTE FUNCTION public.lead_identities_people_trg();

--
-- Name: lead_list_memberships lead_list_memberships_baserow_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_list_memberships_baserow_touch AFTER INSERT OR DELETE ON public.lead_list_memberships FOR EACH ROW EXECUTE FUNCTION public.lead_list_memberships_baserow_touch();

--
-- Name: lead_lists lead_lists_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_lists_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.lead_lists FOR EACH ROW EXECUTE FUNCTION public.lead_lists_baserow_enqueue();

--
-- Name: lead_lists lead_lists_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_lists_baserow_version BEFORE UPDATE ON public.lead_lists FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: lead_research lead_research_baserow_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lead_research_baserow_touch AFTER INSERT OR UPDATE ON public.lead_research FOR EACH ROW EXECUTE FUNCTION public.lead_research_baserow_touch();

--
-- Name: outreach_campaign_revisions outreach_campaign_revisions_append_only_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_campaign_revisions_append_only_trg BEFORE UPDATE ON public.outreach_campaign_revisions FOR EACH ROW EXECUTE FUNCTION public.outreach_campaign_revisions_append_only();

--
-- Name: outreach_campaigns outreach_campaigns_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_campaigns_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.outreach_campaigns FOR EACH ROW EXECUTE FUNCTION public.outreach_campaigns_baserow_enqueue();

--
-- Name: outreach_campaigns outreach_campaigns_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_campaigns_baserow_version BEFORE UPDATE ON public.outreach_campaigns FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: outreach_emails outreach_emails_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_emails_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.outreach_emails FOR EACH ROW EXECUTE FUNCTION public.outreach_emails_baserow_enqueue();

--
-- Name: outreach_emails outreach_emails_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_emails_baserow_version BEFORE UPDATE ON public.outreach_emails FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: outreach_leads outreach_leads_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_leads_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.outreach_leads FOR EACH ROW EXECUTE FUNCTION public.outreach_leads_baserow_enqueue();

--
-- Name: outreach_leads outreach_leads_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_leads_baserow_version BEFORE UPDATE ON public.outreach_leads FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: outreach_leads outreach_leads_stamp_revision_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_leads_stamp_revision_trg BEFORE INSERT ON public.outreach_leads FOR EACH ROW EXECUTE FUNCTION public.outreach_leads_stamp_revision();

--
-- Name: outreach_suppression_list outreach_suppression_list_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_suppression_list_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.outreach_suppression_list FOR EACH ROW EXECUTE FUNCTION public.outreach_suppression_list_baserow_enqueue();

--
-- Name: outreach_suppression_list outreach_suppression_list_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER outreach_suppression_list_baserow_version BEFORE UPDATE ON public.outreach_suppression_list FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: people people_baserow_enqueue; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER people_baserow_enqueue AFTER INSERT OR DELETE OR UPDATE ON public.people FOR EACH ROW EXECUTE FUNCTION public.people_baserow_enqueue();

--
-- Name: people people_baserow_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER people_baserow_version BEFORE UPDATE ON public.people FOR EACH ROW EXECUTE FUNCTION public.baserow_bump_version();

--
-- Name: CampaignAccount CampaignAccount_campaignId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CampaignAccount"
    ADD CONSTRAINT "CampaignAccount_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES public."Campaign"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: CampaignAccount CampaignAccount_linkedinAccountId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CampaignAccount"
    ADD CONSTRAINT "CampaignAccount_linkedinAccountId_fkey" FOREIGN KEY ("linkedinAccountId") REFERENCES public."LinkedInAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: Campaign Campaign_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Campaign"
    ADD CONSTRAINT "Campaign_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: Connection Connection_leadId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Connection"
    ADD CONSTRAINT "Connection_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES public."Lead"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Connection Connection_linkedinAccountId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Connection"
    ADD CONSTRAINT "Connection_linkedinAccountId_fkey" FOREIGN KEY ("linkedinAccountId") REFERENCES public."LinkedInAccount"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Connection Connection_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Connection"
    ADD CONSTRAINT "Connection_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: JobLog JobLog_jobRunId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."JobLog"
    ADD CONSTRAINT "JobLog_jobRunId_fkey" FOREIGN KEY ("jobRunId") REFERENCES public."JobRun"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: Lead Lead_campaignId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Lead"
    ADD CONSTRAINT "Lead_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES public."Campaign"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Lead Lead_linkedinAccountId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Lead"
    ADD CONSTRAINT "Lead_linkedinAccountId_fkey" FOREIGN KEY ("linkedinAccountId") REFERENCES public."LinkedInAccount"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Lead Lead_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Lead"
    ADD CONSTRAINT "Lead_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: Lead Lead_personId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Lead"
    ADD CONSTRAINT "Lead_personId_fkey" FOREIGN KEY ("personId") REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: LinkedInAccount LinkedInAccount_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."LinkedInAccount"
    ADD CONSTRAINT "LinkedInAccount_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: Message Message_connectionId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Message"
    ADD CONSTRAINT "Message_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES public."Connection"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Message Message_leadId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Message"
    ADD CONSTRAINT "Message_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES public."Lead"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Message Message_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Message"
    ADD CONSTRAINT "Message_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: SearchBatch SearchBatch_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchBatch"
    ADD CONSTRAINT "SearchBatch_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: SearchQuery SearchQuery_batchId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchQuery"
    ADD CONSTRAINT "SearchQuery_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES public."SearchBatch"(id) ON DELETE CASCADE;

--
-- Name: SearchQuery SearchQuery_currentAccountId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchQuery"
    ADD CONSTRAINT "SearchQuery_currentAccountId_fkey" FOREIGN KEY ("currentAccountId") REFERENCES public."LinkedInAccount"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: SearchResult SearchResult_searchQueryId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SearchResult"
    ADD CONSTRAINT "SearchResult_searchQueryId_fkey" FOREIGN KEY ("searchQueryId") REFERENCES public."SearchQuery"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: WebhookEvent WebhookEvent_connectionId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WebhookEvent"
    ADD CONSTRAINT "WebhookEvent_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES public."Connection"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: WebhookEvent WebhookEvent_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WebhookEvent"
    ADD CONSTRAINT "WebhookEvent_organization_fk" FOREIGN KEY ("organizationId") REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: accounts accounts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: agent_model_versions agent_model_versions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_model_versions
    ADD CONSTRAINT agent_model_versions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: agent_model_versions agent_model_versions_saved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_model_versions
    ADD CONSTRAINT agent_model_versions_saved_by_fkey FOREIGN KEY (saved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: agent_prompt_runs agent_prompt_runs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_runs
    ADD CONSTRAINT agent_prompt_runs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: agent_prompt_versions agent_prompt_versions_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_versions
    ADD CONSTRAINT agent_prompt_versions_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: agent_prompt_versions agent_prompt_versions_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_versions
    ADD CONSTRAINT agent_prompt_versions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: agent_prompt_versions agent_prompt_versions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_versions
    ADD CONSTRAINT agent_prompt_versions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: agent_prompt_versions agent_prompt_versions_published_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_prompt_versions
    ADD CONSTRAINT agent_prompt_versions_published_by_fkey FOREIGN KEY (published_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: agent_workflow_versions agent_workflow_versions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_workflow_versions
    ADD CONSTRAINT agent_workflow_versions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: api_keys api_keys_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: api_keys api_keys_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: api_usage_daily api_usage_daily_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_daily
    ADD CONSTRAINT api_usage_daily_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: api_usage_events api_usage_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_usage_events
    ADD CONSTRAINT api_usage_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: audit_events audit_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_connections baserow_connections_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_connections
    ADD CONSTRAINT baserow_connections_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_connections baserow_connections_quota_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_connections
    ADD CONSTRAINT baserow_connections_quota_group_fk FOREIGN KEY (organization_id, quota_group_id, origin) REFERENCES public.baserow_quota_groups(organization_id, id, origin);

--
-- Name: baserow_credential_versions baserow_credential_versions_connection_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_credential_versions
    ADD CONSTRAINT baserow_credential_versions_connection_fk FOREIGN KEY (organization_id, connection_id) REFERENCES public.baserow_connections(organization_id, id);

--
-- Name: baserow_credential_versions baserow_credential_versions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_credential_versions
    ADD CONSTRAINT baserow_credential_versions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_field_backups baserow_field_backups_migration_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_field_backups
    ADD CONSTRAINT baserow_field_backups_migration_id_fkey FOREIGN KEY (migration_id) REFERENCES public.baserow_schema_migrations(id) ON DELETE CASCADE;

--
-- Name: baserow_field_backups baserow_field_backups_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_field_backups
    ADD CONSTRAINT baserow_field_backups_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_field_backups baserow_field_backups_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_field_backups
    ADD CONSTRAINT baserow_field_backups_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_fields baserow_fields_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_fields
    ADD CONSTRAINT baserow_fields_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_fields baserow_fields_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_fields
    ADD CONSTRAINT baserow_fields_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_quota_groups baserow_quota_groups_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_quota_groups
    ADD CONSTRAINT baserow_quota_groups_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_rate_slots baserow_rate_slots_group_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_rate_slots
    ADD CONSTRAINT baserow_rate_slots_group_fk FOREIGN KEY (organization_id, quota_group_id) REFERENCES public.baserow_quota_groups(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_rate_slots baserow_rate_slots_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_rate_slots
    ADD CONSTRAINT baserow_rate_slots_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_reconcile_cursors baserow_reconcile_cursors_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_reconcile_cursors
    ADD CONSTRAINT baserow_reconcile_cursors_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_reconcile_cursors baserow_reconcile_cursors_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_reconcile_cursors
    ADD CONSTRAINT baserow_reconcile_cursors_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_row_map baserow_row_map_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_row_map
    ADD CONSTRAINT baserow_row_map_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_row_map baserow_row_map_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_row_map
    ADD CONSTRAINT baserow_row_map_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_schema_migrations baserow_schema_migrations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_schema_migrations
    ADD CONSTRAINT baserow_schema_migrations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_schema_migrations baserow_schema_migrations_workspace_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_schema_migrations
    ADD CONSTRAINT baserow_schema_migrations_workspace_fk FOREIGN KEY (organization_id, workspace_id) REFERENCES public.baserow_workspaces(organization_id, id);

--
-- Name: baserow_sync_conflicts baserow_sync_conflicts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_conflicts
    ADD CONSTRAINT baserow_sync_conflicts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_sync_conflicts baserow_sync_conflicts_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_conflicts
    ADD CONSTRAINT baserow_sync_conflicts_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_sync_outbox baserow_sync_outbox_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_outbox
    ADD CONSTRAINT baserow_sync_outbox_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_sync_outbox baserow_sync_outbox_table_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_sync_outbox
    ADD CONSTRAINT baserow_sync_outbox_table_fk FOREIGN KEY (organization_id, table_id) REFERENCES public.baserow_tables(organization_id, id) ON DELETE CASCADE;

--
-- Name: baserow_tables baserow_tables_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_tables
    ADD CONSTRAINT baserow_tables_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: baserow_tables baserow_tables_workspace_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_tables
    ADD CONSTRAINT baserow_tables_workspace_fk FOREIGN KEY (organization_id, workspace_id) REFERENCES public.baserow_workspaces(organization_id, id);

--
-- Name: baserow_workspaces baserow_workspaces_connection_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_workspaces
    ADD CONSTRAINT baserow_workspaces_connection_fk FOREIGN KEY (organization_id, connection_id) REFERENCES public.baserow_connections(organization_id, id);

--
-- Name: baserow_workspaces baserow_workspaces_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baserow_workspaces
    ADD CONSTRAINT baserow_workspaces_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: call_campaign_contacts call_campaign_contacts_ai_station_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_contacts
    ADD CONSTRAINT call_campaign_contacts_ai_station_fk FOREIGN KEY (ai_station_id) REFERENCES public.calling_stations(id) ON DELETE SET NULL;

--
-- Name: call_campaign_contacts call_campaign_contacts_campaign_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_contacts
    ADD CONSTRAINT call_campaign_contacts_campaign_fk FOREIGN KEY (campaign_id) REFERENCES public.call_campaigns(id) ON DELETE CASCADE;

--
-- Name: call_campaign_contacts call_campaign_contacts_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_contacts
    ADD CONSTRAINT call_campaign_contacts_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: call_campaign_stations call_campaign_stations_campaign_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_stations
    ADD CONSTRAINT call_campaign_stations_campaign_fk FOREIGN KEY (campaign_id) REFERENCES public.call_campaigns(id) ON DELETE CASCADE;

--
-- Name: call_campaign_stations call_campaign_stations_station_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_stations
    ADD CONSTRAINT call_campaign_stations_station_fk FOREIGN KEY (station_id) REFERENCES public.calling_stations(id) ON DELETE CASCADE;

--
-- Name: call_campaign_step_runs call_campaign_step_runs_contact_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaign_step_runs
    ADD CONSTRAINT call_campaign_step_runs_contact_fk FOREIGN KEY (contact_id) REFERENCES public.call_campaign_contacts(id) ON DELETE CASCADE;

--
-- Name: call_campaigns call_campaigns_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_campaigns
    ADD CONSTRAINT call_campaigns_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: call_messages call_messages_call_session_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_messages
    ADD CONSTRAINT call_messages_call_session_fk FOREIGN KEY (call_session_id) REFERENCES public.call_sessions(id) ON DELETE SET NULL;

--
-- Name: call_messages call_messages_campaign_contact_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_messages
    ADD CONSTRAINT call_messages_campaign_contact_fk FOREIGN KEY (campaign_contact_id) REFERENCES public.call_campaign_contacts(id) ON DELETE CASCADE;

--
-- Name: call_messages call_messages_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_messages
    ADD CONSTRAINT call_messages_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: call_messages call_messages_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_messages
    ADD CONSTRAINT call_messages_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: call_sessions call_sessions_campaign_contact_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_campaign_contact_fk FOREIGN KEY (campaign_contact_id) REFERENCES public.call_campaign_contacts(id) ON DELETE SET NULL;

--
-- Name: call_sessions call_sessions_crm_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_crm_record_fk FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE SET NULL;

--
-- Name: call_sessions call_sessions_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: call_sessions call_sessions_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: call_sessions call_sessions_station_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.call_sessions
    ADD CONSTRAINT call_sessions_station_fk FOREIGN KEY (station_id) REFERENCES public.calling_stations(id) ON DELETE SET NULL;

--
-- Name: calling_proxies calling_proxies_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_proxies
    ADD CONSTRAINT calling_proxies_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: calling_stations calling_stations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_stations
    ADD CONSTRAINT calling_stations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: calling_stations calling_stations_proxy_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.calling_stations
    ADD CONSTRAINT calling_stations_proxy_fk FOREIGN KEY (proxy_id) REFERENCES public.calling_proxies(id) ON DELETE SET NULL;

--
-- Name: campaign_daily_metrics campaign_daily_metrics_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_daily_metrics
    ADD CONSTRAINT campaign_daily_metrics_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE;

--
-- Name: campaign_daily_metrics campaign_daily_metrics_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_daily_metrics
    ADD CONSTRAINT campaign_daily_metrics_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: campaigns campaigns_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: channel_settings channel_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_settings
    ADD CONSTRAINT channel_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: companies companies_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_board_views crm_board_views_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_board_views
    ADD CONSTRAINT crm_board_views_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: crm_board_views crm_board_views_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_board_views
    ADD CONSTRAINT crm_board_views_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: crm_classifications crm_classifications_applied_category_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_applied_category_fk FOREIGN KEY (applied_category_key) REFERENCES public.crm_categories(key) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_applied_subcategory_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_applied_subcategory_fk FOREIGN KEY (applied_subcategory_id) REFERENCES public.crm_subcategories(id) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_message_fk FOREIGN KEY (message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_previous_category_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_previous_category_fk FOREIGN KEY (previous_category_key) REFERENCES public.crm_categories(key) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_previous_subcategory_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_previous_subcategory_fk FOREIGN KEY (previous_subcategory_id) REFERENCES public.crm_subcategories(id) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_proposed_category_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_proposed_category_fk FOREIGN KEY (proposed_category_key) REFERENCES public.crm_categories(key) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_proposed_subcategory_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_proposed_subcategory_fk FOREIGN KEY (proposed_subcategory_id) REFERENCES public.crm_subcategories(id) ON DELETE RESTRICT;

--
-- Name: crm_classifications crm_classifications_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_classifications
    ADD CONSTRAINT crm_classifications_record_fk FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_conversation_messages crm_conversation_messages_conversation_identity_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversation_messages
    ADD CONSTRAINT crm_conversation_messages_conversation_identity_fk FOREIGN KEY (conversation_id, person_id, channel, account_ref) REFERENCES public.crm_conversations(id, person_id, channel, account_ref) ON DELETE RESTRICT;

--
-- Name: crm_conversations crm_conversations_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversations
    ADD CONSTRAINT crm_conversations_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_conversations crm_conversations_record_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_conversations
    ADD CONSTRAINT crm_conversations_record_person_fk FOREIGN KEY (crm_record_id, person_id) REFERENCES public.crm_records(id, person_id) ON DELETE RESTRICT;

--
-- Name: crm_draft_knowledge_citations crm_draft_knowledge_citations_draft_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_draft_knowledge_citations
    ADD CONSTRAINT crm_draft_knowledge_citations_draft_fk FOREIGN KEY (draft_id) REFERENCES public.crm_drafts(id) ON DELETE RESTRICT;

--
-- Name: crm_draft_knowledge_citations crm_draft_knowledge_citations_version_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_draft_knowledge_citations
    ADD CONSTRAINT crm_draft_knowledge_citations_version_fk FOREIGN KEY (document_version_id) REFERENCES public.crm_knowledge_document_versions(id) ON DELETE RESTRICT;

--
-- Name: crm_drafts crm_drafts_conversation_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_drafts
    ADD CONSTRAINT crm_drafts_conversation_record_fk FOREIGN KEY (conversation_id, crm_record_id) REFERENCES public.crm_conversations(id, crm_record_id) ON DELETE RESTRICT;

--
-- Name: crm_drafts crm_drafts_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_drafts
    ADD CONSTRAINT crm_drafts_record_fk FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_drafts crm_drafts_reply_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_drafts
    ADD CONSTRAINT crm_drafts_reply_message_fk FOREIGN KEY (reply_for_message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE RESTRICT;

--
-- Name: crm_drafts crm_drafts_step_run_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_drafts
    ADD CONSTRAINT crm_drafts_step_run_fk FOREIGN KEY (sequence_step_run_id) REFERENCES public.crm_sequence_step_runs(id) ON DELETE RESTRICT;

--
-- Name: crm_email_drafts crm_email_drafts_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_email_drafts
    ADD CONSTRAINT crm_email_drafts_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.crm_leads(id) ON DELETE CASCADE;

--
-- Name: crm_email_drafts crm_email_drafts_reply_for_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_email_drafts
    ADD CONSTRAINT crm_email_drafts_reply_for_message_id_fkey FOREIGN KEY (reply_for_message_id) REFERENCES public.crm_messages(id) ON DELETE CASCADE;

--
-- Name: crm_events crm_events_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_events crm_events_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_events crm_events_pipeline_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_pipeline_fk FOREIGN KEY (pipeline_id) REFERENCES public.crm_pipelines(id) ON DELETE RESTRICT;

--
-- Name: crm_events crm_events_record_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_record_person_fk FOREIGN KEY (crm_record_id, person_id) REFERENCES public.crm_records(id, person_id) ON DELETE RESTRICT;

--
-- Name: crm_events crm_events_record_pipeline_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_events
    ADD CONSTRAINT crm_events_record_pipeline_fk FOREIGN KEY (crm_record_id, pipeline_id) REFERENCES public.crm_records(id, pipeline_id) ON DELETE RESTRICT;

--
-- Name: crm_identity_exceptions crm_identity_exceptions_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_identity_exceptions
    ADD CONSTRAINT crm_identity_exceptions_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_identity_exceptions crm_identity_exceptions_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_identity_exceptions
    ADD CONSTRAINT crm_identity_exceptions_person_fk FOREIGN KEY (resolved_person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_jobs crm_jobs_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_jobs
    ADD CONSTRAINT crm_jobs_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_knowledge_document_versions crm_knowledge_document_versions_document_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_document_versions
    ADD CONSTRAINT crm_knowledge_document_versions_document_fk FOREIGN KEY (document_id) REFERENCES public.crm_knowledge_documents(id) ON DELETE RESTRICT;

--
-- Name: crm_knowledge_documents crm_knowledge_documents_latest_version_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_documents
    ADD CONSTRAINT crm_knowledge_documents_latest_version_fk FOREIGN KEY (id, latest_version) REFERENCES public.crm_knowledge_document_versions(document_id, version) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

--
-- Name: crm_knowledge_documents crm_knowledge_documents_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_knowledge_documents
    ADD CONSTRAINT crm_knowledge_documents_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_lead_ccs crm_lead_ccs_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_lead_ccs
    ADD CONSTRAINT crm_lead_ccs_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.crm_leads(id) ON DELETE CASCADE;

--
-- Name: crm_leads crm_leads_current_status_key_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_leads
    ADD CONSTRAINT crm_leads_current_status_key_fkey FOREIGN KEY (current_status_key) REFERENCES public.crm_status_config(status_key);

--
-- Name: crm_leads crm_leads_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_leads
    ADD CONSTRAINT crm_leads_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_meetings crm_meetings_crm_record_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_meetings
    ADD CONSTRAINT crm_meetings_crm_record_id_fkey FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_meetings crm_meetings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_meetings
    ADD CONSTRAINT crm_meetings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: crm_meetings crm_meetings_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_meetings
    ADD CONSTRAINT crm_meetings_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_messages crm_messages_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_messages
    ADD CONSTRAINT crm_messages_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.crm_leads(id) ON DELETE CASCADE;

--
-- Name: crm_notes crm_notes_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_notes
    ADD CONSTRAINT crm_notes_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.crm_leads(id) ON DELETE CASCADE;

--
-- Name: crm_notes crm_notes_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_notes
    ADD CONSTRAINT crm_notes_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_person_contact_policies crm_person_contact_policies_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_person_contact_policies
    ADD CONSTRAINT crm_person_contact_policies_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_pipelines crm_pipelines_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_pipelines
    ADD CONSTRAINT crm_pipelines_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_record_sequence_overrides crm_record_sequence_overrides_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_record_sequence_overrides
    ADD CONSTRAINT crm_record_sequence_overrides_record_fk FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_record_sequence_overrides crm_record_sequence_overrides_sequence_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_record_sequence_overrides
    ADD CONSTRAINT crm_record_sequence_overrides_sequence_fk FOREIGN KEY (sequence_id) REFERENCES public.crm_sequences(id) ON DELETE RESTRICT;

--
-- Name: crm_records crm_records_category_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_category_fk FOREIGN KEY (category_key) REFERENCES public.crm_categories(key) ON DELETE RESTRICT;

--
-- Name: crm_records crm_records_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_records crm_records_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_records crm_records_pipeline_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_pipeline_fk FOREIGN KEY (pipeline_id) REFERENCES public.crm_pipelines(id) ON DELETE RESTRICT;

--
-- Name: crm_records crm_records_subcategory_target_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_records
    ADD CONSTRAINT crm_records_subcategory_target_fk FOREIGN KEY (subcategory_id, pipeline_id, category_key) REFERENCES public.crm_subcategories(id, pipeline_id, category_key) ON DELETE RESTRICT;

--
-- Name: crm_referrals crm_referrals_crm_record_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_crm_record_id_fkey FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_referrals crm_referrals_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: crm_referrals crm_referrals_referred_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_referred_person_id_fkey FOREIGN KEY (referred_person_id) REFERENCES public.people(id) ON DELETE SET NULL;

--
-- Name: crm_referrals crm_referrals_referrer_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_referrer_person_id_fkey FOREIGN KEY (referrer_person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: crm_referrals crm_referrals_source_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_referrals
    ADD CONSTRAINT crm_referrals_source_message_id_fkey FOREIGN KEY (source_message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE SET NULL;

--
-- Name: crm_send_attempts crm_send_attempts_draft_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_send_attempts
    ADD CONSTRAINT crm_send_attempts_draft_fk FOREIGN KEY (draft_id) REFERENCES public.crm_drafts(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_conversation_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_conversation_record_fk FOREIGN KEY (conversation_id, crm_record_id) REFERENCES public.crm_conversations(id, crm_record_id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_record_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_record_fk FOREIGN KEY (crm_record_id) REFERENCES public.crm_records(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_subcategory_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_subcategory_fk FOREIGN KEY (subcategory_id) REFERENCES public.crm_subcategories(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_trigger_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_trigger_message_fk FOREIGN KEY (trigger_message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_runs crm_sequence_runs_version_sequence_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_runs
    ADD CONSTRAINT crm_sequence_runs_version_sequence_fk FOREIGN KEY (sequence_version_id, sequence_id) REFERENCES public.crm_sequence_versions(id, sequence_id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_draft_id_crm_drafts_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_draft_id_crm_drafts_id_fk FOREIGN KEY (draft_id) REFERENCES public.crm_drafts(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_run_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_run_fk FOREIGN KEY (sequence_run_id) REFERENCES public.crm_sequence_runs(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_sent_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_sent_message_fk FOREIGN KEY (sent_message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_step_runs crm_sequence_step_runs_step_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_step_runs
    ADD CONSTRAINT crm_sequence_step_runs_step_fk FOREIGN KEY (sequence_step_id) REFERENCES public.crm_sequence_steps(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_steps crm_sequence_steps_version_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_steps
    ADD CONSTRAINT crm_sequence_steps_version_fk FOREIGN KEY (sequence_version_id) REFERENCES public.crm_sequence_versions(id) ON DELETE RESTRICT;

--
-- Name: crm_sequence_versions crm_sequence_versions_sequence_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequence_versions
    ADD CONSTRAINT crm_sequence_versions_sequence_fk FOREIGN KEY (sequence_id) REFERENCES public.crm_sequences(id) ON DELETE RESTRICT;

--
-- Name: crm_sequences crm_sequences_draft_version_id_crm_sequence_versions_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_draft_version_id_crm_sequence_versions_id_fk FOREIGN KEY (draft_version_id) REFERENCES public.crm_sequence_versions(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

--
-- Name: crm_sequences crm_sequences_latest_published_version_id_crm_sequence_versions; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_latest_published_version_id_crm_sequence_versions FOREIGN KEY (latest_published_version_id) REFERENCES public.crm_sequence_versions(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

--
-- Name: crm_sequences crm_sequences_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_sequences crm_sequences_then_sequence_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_sequences
    ADD CONSTRAINT crm_sequences_then_sequence_fk FOREIGN KEY (then_sequence_id) REFERENCES public.crm_sequences(id) ON DELETE SET NULL;

--
-- Name: crm_settings crm_settings_pipeline_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_settings
    ADD CONSTRAINT crm_settings_pipeline_fk FOREIGN KEY (pipeline_id) REFERENCES public.crm_pipelines(id) ON DELETE RESTRICT;

--
-- Name: crm_subcategories crm_subcategories_category_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategories
    ADD CONSTRAINT crm_subcategories_category_fk FOREIGN KEY (category_key) REFERENCES public.crm_categories(key) ON DELETE RESTRICT;

--
-- Name: crm_subcategories crm_subcategories_pipeline_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategories
    ADD CONSTRAINT crm_subcategories_pipeline_fk FOREIGN KEY (pipeline_id) REFERENCES public.crm_pipelines(id) ON DELETE RESTRICT;

--
-- Name: crm_subcategory_sequence_assignments crm_subcategory_sequence_assignments_sequence_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategory_sequence_assignments
    ADD CONSTRAINT crm_subcategory_sequence_assignments_sequence_fk FOREIGN KEY (sequence_id) REFERENCES public.crm_sequences(id) ON DELETE RESTRICT;

--
-- Name: crm_subcategory_sequence_assignments crm_subcategory_sequence_assignments_subcategory_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_subcategory_sequence_assignments
    ADD CONSTRAINT crm_subcategory_sequence_assignments_subcategory_fk FOREIGN KEY (subcategory_id) REFERENCES public.crm_subcategories(id) ON DELETE RESTRICT;

--
-- Name: crm_tasks crm_tasks_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_tasks
    ADD CONSTRAINT crm_tasks_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.crm_leads(id) ON DELETE CASCADE;

--
-- Name: crm_tasks crm_tasks_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_tasks
    ADD CONSTRAINT crm_tasks_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: crm_webhook_events crm_webhook_events_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.crm_webhook_events
    ADD CONSTRAINT crm_webhook_events_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: discovery_attributions discovery_attributions_organization_id_execution_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_attributions
    ADD CONSTRAINT discovery_attributions_organization_id_execution_id_fkey FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions(organization_id, id);

--
-- Name: discovery_attributions discovery_attributions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_attributions
    ADD CONSTRAINT discovery_attributions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_attributions discovery_attributions_organization_id_identity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_attributions
    ADD CONSTRAINT discovery_attributions_organization_id_identity_id_fkey FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities(organization_id, id);

--
-- Name: discovery_batches discovery_batches_organization_id_execution_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_organization_id_execution_id_fkey FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions(organization_id, id);

--
-- Name: discovery_batches discovery_batches_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_batches discovery_batches_organization_id_identity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_batches
    ADD CONSTRAINT discovery_batches_organization_id_identity_id_fkey FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities(organization_id, id);

--
-- Name: discovery_campaigns discovery_campaigns_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_campaigns
    ADD CONSTRAINT discovery_campaigns_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: discovery_campaigns discovery_campaigns_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_campaigns
    ADD CONSTRAINT discovery_campaigns_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_checkpoints discovery_checkpoints_actor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_checkpoints
    ADD CONSTRAINT discovery_checkpoints_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: discovery_checkpoints discovery_checkpoints_organization_id_batch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_checkpoints
    ADD CONSTRAINT discovery_checkpoints_organization_id_batch_id_fkey FOREIGN KEY (organization_id, batch_id) REFERENCES public.discovery_batches(organization_id, id);

--
-- Name: discovery_checkpoints discovery_checkpoints_organization_id_execution_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_checkpoints
    ADD CONSTRAINT discovery_checkpoints_organization_id_execution_id_fkey FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions(organization_id, id);

--
-- Name: discovery_checkpoints discovery_checkpoints_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_checkpoints
    ADD CONSTRAINT discovery_checkpoints_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_config_versions discovery_config_versions_campaign_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_config_versions
    ADD CONSTRAINT discovery_config_versions_campaign_fk FOREIGN KEY (organization_id, campaign_id) REFERENCES public.discovery_campaigns(organization_id, id);

--
-- Name: discovery_config_versions discovery_config_versions_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_config_versions
    ADD CONSTRAINT discovery_config_versions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: discovery_config_versions discovery_config_versions_org_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_config_versions
    ADD CONSTRAINT discovery_config_versions_org_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_executions discovery_executions_organization_id_campaign_id_revision_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_executions
    ADD CONSTRAINT discovery_executions_organization_id_campaign_id_revision_fkey FOREIGN KEY (organization_id, campaign_id, revision) REFERENCES public.discovery_config_versions(organization_id, campaign_id, revision);

--
-- Name: discovery_executions discovery_executions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_executions
    ADD CONSTRAINT discovery_executions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_identities discovery_identities_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identities
    ADD CONSTRAINT discovery_identities_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_identities discovery_identity_job_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identities
    ADD CONSTRAINT discovery_identity_job_fk FOREIGN KEY (organization_id, enrichment_job_id) REFERENCES public.discovery_batches(organization_id, id);

--
-- Name: discovery_identity_keys discovery_identity_keys_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identity_keys
    ADD CONSTRAINT discovery_identity_keys_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_identity_keys discovery_identity_keys_organization_id_identity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_identity_keys
    ADD CONSTRAINT discovery_identity_keys_organization_id_identity_id_fkey FOREIGN KEY (organization_id, identity_id) REFERENCES public.discovery_identities(organization_id, id);

--
-- Name: discovery_leads discovery_leads_campaign_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_leads
    ADD CONSTRAINT discovery_leads_campaign_fkey FOREIGN KEY (organization_id, campaign_id) REFERENCES public.discovery_campaigns(organization_id, id) ON DELETE CASCADE;

--
-- Name: discovery_leads discovery_leads_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_leads
    ADD CONSTRAINT discovery_leads_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_leads discovery_leads_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_leads
    ADD CONSTRAINT discovery_leads_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: discovery_recommendation_sets discovery_recommendation_sets_config_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_recommendation_sets
    ADD CONSTRAINT discovery_recommendation_sets_config_fk FOREIGN KEY (organization_id, campaign_id, revision) REFERENCES public.discovery_config_versions(organization_id, campaign_id, revision);

--
-- Name: discovery_recommendation_sets discovery_recommendation_sets_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_recommendation_sets
    ADD CONSTRAINT discovery_recommendation_sets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_recommendation_sets discovery_recommendation_sets_requested_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_recommendation_sets
    ADD CONSTRAINT discovery_recommendation_sets_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: discovery_search_history discovery_search_history_config_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_history
    ADD CONSTRAINT discovery_search_history_config_fk FOREIGN KEY (organization_id, campaign_id, revision) REFERENCES public.discovery_config_versions(organization_id, campaign_id, revision);

--
-- Name: discovery_search_history discovery_search_history_organization_id_execution_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_history
    ADD CONSTRAINT discovery_search_history_organization_id_execution_id_fkey FOREIGN KEY (organization_id, execution_id) REFERENCES public.discovery_executions(organization_id, id);

--
-- Name: discovery_search_history discovery_search_history_organization_id_fingerprint_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_history
    ADD CONSTRAINT discovery_search_history_organization_id_fingerprint_fkey FOREIGN KEY (organization_id, fingerprint) REFERENCES public.discovery_search_identities(organization_id, fingerprint);

--
-- Name: discovery_search_history discovery_search_history_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_history
    ADD CONSTRAINT discovery_search_history_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: discovery_search_identities discovery_search_identities_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discovery_search_identities
    ADD CONSTRAINT discovery_search_identities_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: email_engagement email_engagement_email_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_engagement
    ADD CONSTRAINT email_engagement_email_id_fkey FOREIGN KEY (email_id) REFERENCES public.outreach_emails(id) ON DELETE CASCADE;

--
-- Name: email_engagement email_engagement_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_engagement
    ADD CONSTRAINT email_engagement_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: email_events email_events_email_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT email_events_email_id_fkey FOREIGN KEY (email_id) REFERENCES public.outreach_emails(id) ON DELETE CASCADE;

--
-- Name: email_events email_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_events
    ADD CONSTRAINT email_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: entity_columns entity_columns_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entity_columns
    ADD CONSTRAINT entity_columns_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: grid_cell_runs grid_cell_runs_row_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_cell_runs
    ADD CONSTRAINT grid_cell_runs_row_id_fkey FOREIGN KEY (row_id) REFERENCES public.grid_rows(id) ON DELETE CASCADE;

--
-- Name: grid_cell_runs grid_cell_runs_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_cell_runs
    ADD CONSTRAINT grid_cell_runs_table_id_fkey FOREIGN KEY (table_id) REFERENCES public.grid_tables(id) ON DELETE CASCADE;

--
-- Name: grid_columns grid_columns_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_columns
    ADD CONSTRAINT grid_columns_table_id_fkey FOREIGN KEY (table_id) REFERENCES public.grid_tables(id) ON DELETE CASCADE;

--
-- Name: grid_folders grid_folders_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_folders
    ADD CONSTRAINT grid_folders_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: grid_folders grid_folders_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_folders
    ADD CONSTRAINT grid_folders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.grid_folders(id) ON DELETE CASCADE;

--
-- Name: grid_jobs grid_jobs_row_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_jobs
    ADD CONSTRAINT grid_jobs_row_id_fkey FOREIGN KEY (row_id) REFERENCES public.grid_rows(id) ON DELETE CASCADE;

--
-- Name: grid_jobs grid_jobs_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_jobs
    ADD CONSTRAINT grid_jobs_table_id_fkey FOREIGN KEY (table_id) REFERENCES public.grid_tables(id) ON DELETE CASCADE;

--
-- Name: grid_provider_credentials grid_provider_credentials_provider_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_provider_credentials
    ADD CONSTRAINT grid_provider_credentials_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.grid_providers(id) ON DELETE CASCADE;

--
-- Name: grid_providers grid_providers_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_providers
    ADD CONSTRAINT grid_providers_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: grid_rows grid_rows_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_rows
    ADD CONSTRAINT grid_rows_table_id_fkey FOREIGN KEY (table_id) REFERENCES public.grid_tables(id) ON DELETE CASCADE;

--
-- Name: grid_tables grid_tables_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_tables
    ADD CONSTRAINT grid_tables_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: grid_tables grid_tables_workbook_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_tables
    ADD CONSTRAINT grid_tables_workbook_fk FOREIGN KEY (workbook_id) REFERENCES public.grid_workbooks(id) ON DELETE CASCADE;

--
-- Name: grid_workbooks grid_workbooks_folder_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_workbooks
    ADD CONSTRAINT grid_workbooks_folder_fk FOREIGN KEY (folder_id) REFERENCES public.grid_folders(id) ON DELETE SET NULL;

--
-- Name: grid_workbooks grid_workbooks_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.grid_workbooks
    ADD CONSTRAINT grid_workbooks_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: import_chunks import_chunks_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_chunks
    ADD CONSTRAINT import_chunks_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: import_chunks import_chunks_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_chunks
    ADD CONSTRAINT import_chunks_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.import_runs(id) ON DELETE CASCADE;

--
-- Name: import_runs import_runs_grid_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_runs
    ADD CONSTRAINT import_runs_grid_table_id_fkey FOREIGN KEY (grid_table_id) REFERENCES public.grid_tables(id) ON DELETE SET NULL;

--
-- Name: import_runs import_runs_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_runs
    ADD CONSTRAINT import_runs_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: import_runs import_runs_target_list_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.import_runs
    ADD CONSTRAINT import_runs_target_list_id_fkey FOREIGN KEY (target_list_id) REFERENCES public.lead_lists(id) ON DELETE SET NULL;

--
-- Name: imported_lead_verifications imported_lead_verifications_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.imported_lead_verifications
    ADD CONSTRAINT imported_lead_verifications_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: initial_outreach_emails initial_outreach_emails_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_emails
    ADD CONSTRAINT initial_outreach_emails_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: initial_outreach_emails initial_outreach_emails_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_emails
    ADD CONSTRAINT initial_outreach_emails_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: initial_outreach_emails initial_outreach_emails_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_emails
    ADD CONSTRAINT initial_outreach_emails_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: initial_outreach_settings initial_outreach_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_outreach_settings
    ADD CONSTRAINT initial_outreach_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: initial_research_approvals initial_research_approvals_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_research_approvals
    ADD CONSTRAINT initial_research_approvals_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: initial_research_approvals initial_research_approvals_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.initial_research_approvals
    ADD CONSTRAINT initial_research_approvals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: invitations invitations_inviter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_inviter_id_fkey FOREIGN KEY (inviter_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: invitations invitations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: lead_discovery_searches lead_discovery_searches_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_discovery_searches
    ADD CONSTRAINT lead_discovery_searches_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: lead_duplicate_reviews lead_duplicate_reviews_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_duplicate_reviews
    ADD CONSTRAINT lead_duplicate_reviews_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: lead_duplicate_reviews lead_duplicate_reviews_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_duplicate_reviews
    ADD CONSTRAINT lead_duplicate_reviews_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: lead_identities lead_identities_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_identities
    ADD CONSTRAINT lead_identities_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: lead_identities lead_identities_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_identities
    ADD CONSTRAINT lead_identities_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: lead_list_memberships lead_list_memberships_list_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_list_memberships
    ADD CONSTRAINT lead_list_memberships_list_fk FOREIGN KEY (organization_id, list_id) REFERENCES public.lead_lists(organization_id, id) ON DELETE CASCADE;

--
-- Name: lead_list_memberships lead_list_memberships_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_list_memberships
    ADD CONSTRAINT lead_list_memberships_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: lead_list_memberships lead_list_memberships_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_list_memberships
    ADD CONSTRAINT lead_list_memberships_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: lead_lists lead_lists_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_lists
    ADD CONSTRAINT lead_lists_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: lead_research lead_research_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: lead_research lead_research_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: meeting_proposals meeting_proposals_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_proposals
    ADD CONSTRAINT meeting_proposals_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: meeting_proposals meeting_proposals_record_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meeting_proposals
    ADD CONSTRAINT meeting_proposals_record_id_fkey FOREIGN KEY (record_id) REFERENCES public.crm_records(id) ON DELETE CASCADE;

--
-- Name: members members_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: members members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: monitoring_checks monitoring_checks_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monitoring_checks
    ADD CONSTRAINT monitoring_checks_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_refresh_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_refresh_id_fkey FOREIGN KEY (refresh_id) REFERENCES public.oauth_refresh_tokens(id) ON DELETE CASCADE;

--
-- Name: oauth_access_tokens oauth_access_tokens_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;

--
-- Name: oauth_access_tokens oauth_access_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_access_tokens
    ADD CONSTRAINT oauth_access_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_client_resources oauth_client_resources_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_client_resources oauth_client_resources_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_client_resources
    ADD CONSTRAINT oauth_client_resources_resource_id_fkey FOREIGN KEY (resource_id) REFERENCES public.oauth_resources(identifier) ON DELETE CASCADE;

--
-- Name: oauth_clients oauth_clients_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_clients
    ADD CONSTRAINT oauth_clients_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_consents oauth_consents_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_consents oauth_consents_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_consents
    ADD CONSTRAINT oauth_consents_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_client_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE;

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;

--
-- Name: oauth_refresh_tokens oauth_refresh_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_refresh_tokens
    ADD CONSTRAINT oauth_refresh_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: organization_modules organization_modules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_modules
    ADD CONSTRAINT organization_modules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: organization_profile_versions organization_profile_versions_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_profile_versions
    ADD CONSTRAINT organization_profile_versions_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: organization_profile_versions organization_profile_versions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_profile_versions
    ADD CONSTRAINT organization_profile_versions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: outreach_campaign_revisions outreach_campaign_revisions_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaign_revisions
    ADD CONSTRAINT outreach_campaign_revisions_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE;

--
-- Name: outreach_campaign_revisions outreach_campaign_revisions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaign_revisions
    ADD CONSTRAINT outreach_campaign_revisions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: outreach_campaigns outreach_campaigns_emailit_mailbox_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaigns
    ADD CONSTRAINT outreach_campaigns_emailit_mailbox_id_fkey FOREIGN KEY (emailit_mailbox_id) REFERENCES public.outreach_mailboxes(id) ON DELETE RESTRICT;

--
-- Name: outreach_campaigns outreach_campaigns_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_campaigns
    ADD CONSTRAINT outreach_campaigns_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: outreach_email_drafts outreach_email_drafts_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_email_drafts
    ADD CONSTRAINT outreach_email_drafts_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE;

--
-- Name: outreach_email_drafts outreach_email_drafts_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_email_drafts
    ADD CONSTRAINT outreach_email_drafts_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.outreach_leads(id) ON DELETE CASCADE;

--
-- Name: outreach_email_drafts outreach_email_drafts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_email_drafts
    ADD CONSTRAINT outreach_email_drafts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: outreach_emailit_connections outreach_emailit_connections_mailbox_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emailit_connections
    ADD CONSTRAINT outreach_emailit_connections_mailbox_id_fkey FOREIGN KEY (mailbox_id) REFERENCES public.outreach_mailboxes(id) ON DELETE CASCADE;

--
-- Name: outreach_emails outreach_emails_draft_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emails
    ADD CONSTRAINT outreach_emails_draft_id_fkey FOREIGN KEY (draft_id) REFERENCES public.outreach_email_drafts(id) ON DELETE SET NULL;

--
-- Name: outreach_emails outreach_emails_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emails
    ADD CONSTRAINT outreach_emails_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.outreach_leads(id) ON DELETE CASCADE;

--
-- Name: outreach_emails outreach_emails_mailbox_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_emails
    ADD CONSTRAINT outreach_emails_mailbox_id_fkey FOREIGN KEY (mailbox_id) REFERENCES public.outreach_mailboxes(id);

--
-- Name: outreach_generation_job_items outreach_generation_job_items_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_job_items
    ADD CONSTRAINT outreach_generation_job_items_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.outreach_generation_jobs(id) ON DELETE CASCADE;

--
-- Name: outreach_generation_job_items outreach_generation_job_items_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_job_items
    ADD CONSTRAINT outreach_generation_job_items_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.outreach_leads(id) ON DELETE CASCADE;

--
-- Name: outreach_generation_job_items outreach_generation_job_items_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_job_items
    ADD CONSTRAINT outreach_generation_job_items_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: outreach_generation_jobs outreach_generation_jobs_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_jobs
    ADD CONSTRAINT outreach_generation_jobs_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE;

--
-- Name: outreach_generation_jobs outreach_generation_jobs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_generation_jobs
    ADD CONSTRAINT outreach_generation_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: outreach_leads outreach_leads_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_leads
    ADD CONSTRAINT outreach_leads_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.outreach_campaigns(id) ON DELETE CASCADE;

--
-- Name: outreach_leads outreach_leads_mailbox_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_leads
    ADD CONSTRAINT outreach_leads_mailbox_id_fkey FOREIGN KEY (mailbox_id) REFERENCES public.outreach_mailboxes(id);

--
-- Name: outreach_leads outreach_leads_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_leads
    ADD CONSTRAINT outreach_leads_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: outreach_mailbox_queue outreach_mailbox_queue_lead_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailbox_queue
    ADD CONSTRAINT outreach_mailbox_queue_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.outreach_leads(id) ON DELETE CASCADE;

--
-- Name: outreach_mailbox_queue outreach_mailbox_queue_mailbox_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailbox_queue
    ADD CONSTRAINT outreach_mailbox_queue_mailbox_id_fkey FOREIGN KEY (mailbox_id) REFERENCES public.outreach_mailboxes(id) ON DELETE CASCADE;

--
-- Name: outreach_mailboxes outreach_mailboxes_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_mailboxes
    ADD CONSTRAINT outreach_mailboxes_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: outreach_send_attempts outreach_send_attempts_email_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_send_attempts
    ADD CONSTRAINT outreach_send_attempts_email_id_fkey FOREIGN KEY (email_id) REFERENCES public.outreach_emails(id) ON DELETE CASCADE;

--
-- Name: outreach_send_attempts outreach_send_attempts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_send_attempts
    ADD CONSTRAINT outreach_send_attempts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: outreach_suppression_list outreach_suppression_list_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_suppression_list
    ADD CONSTRAINT outreach_suppression_list_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: outreach_suppression_list outreach_suppression_list_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outreach_suppression_list
    ADD CONSTRAINT outreach_suppression_list_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE SET NULL;

--
-- Name: people people_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.people
    ADD CONSTRAINT people_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE SET NULL;

--
-- Name: people people_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.people
    ADD CONSTRAINT people_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: qualification_jobs qualification_jobs_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.qualification_jobs
    ADD CONSTRAINT qualification_jobs_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id);

--
-- Name: sessions sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: social_accounts social_accounts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_accounts
    ADD CONSTRAINT social_accounts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_analytics_snapshots social_analytics_snapshots_dispatch_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_analytics_snapshots
    ADD CONSTRAINT social_analytics_snapshots_dispatch_id_fkey FOREIGN KEY (dispatch_id) REFERENCES public.social_dispatches(id);

--
-- Name: social_analytics_snapshots social_analytics_snapshots_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_analytics_snapshots
    ADD CONSTRAINT social_analytics_snapshots_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_analytics_snapshots social_analytics_snapshots_social_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_analytics_snapshots
    ADD CONSTRAINT social_analytics_snapshots_social_account_id_fkey FOREIGN KEY (social_account_id) REFERENCES public.social_accounts(id);

--
-- Name: social_dispatches social_dispatches_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_dispatches
    ADD CONSTRAINT social_dispatches_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_dispatches social_dispatches_social_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_dispatches
    ADD CONSTRAINT social_dispatches_social_account_id_fkey FOREIGN KEY (social_account_id) REFERENCES public.social_accounts(id);

--
-- Name: social_outbox social_outbox_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_outbox
    ADD CONSTRAINT social_outbox_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_reviews social_reviews_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_reviews
    ADD CONSTRAINT social_reviews_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_settings social_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_settings
    ADD CONSTRAINT social_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: social_webhook_events social_webhook_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.social_webhook_events
    ADD CONSTRAINT social_webhook_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: station_message_jobs station_message_jobs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.station_message_jobs
    ADD CONSTRAINT station_message_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: station_message_jobs station_message_jobs_station_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.station_message_jobs
    ADD CONSTRAINT station_message_jobs_station_fk FOREIGN KEY (station_id) REFERENCES public.calling_stations(id) ON DELETE CASCADE;

--
-- Name: targeted_domains targeted_domains_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.targeted_domains
    ADD CONSTRAINT targeted_domains_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id);

--
-- Name: targeted_domains targeted_domains_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.targeted_domains
    ADD CONSTRAINT targeted_domains_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: team_members team_members_team_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id) ON DELETE CASCADE;

--
-- Name: team_members team_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.team_members
    ADD CONSTRAINT team_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: teams teams_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;

--
-- Name: tenant_deletion_resources tenant_deletion_resources_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_deletion_resources
    ADD CONSTRAINT tenant_deletion_resources_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.tenant_deletion_jobs(id) ON DELETE CASCADE;

--
-- Name: whatsapp_accounts whatsapp_accounts_organization_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_accounts
    ADD CONSTRAINT whatsapp_accounts_organization_fk FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: whatsapp_campaign_accounts whatsapp_campaign_accounts_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_accounts
    ADD CONSTRAINT whatsapp_campaign_accounts_account_fk FOREIGN KEY (account_id) REFERENCES public.whatsapp_accounts(id) ON DELETE CASCADE;

--
-- Name: whatsapp_campaign_accounts whatsapp_campaign_accounts_campaign_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_accounts
    ADD CONSTRAINT whatsapp_campaign_accounts_campaign_fk FOREIGN KEY (campaign_id) REFERENCES public.whatsapp_campaigns(id) ON DELETE CASCADE;

--
-- Name: whatsapp_campaign_leads whatsapp_campaign_leads_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_leads
    ADD CONSTRAINT whatsapp_campaign_leads_account_fk FOREIGN KEY (account_id) REFERENCES public.whatsapp_accounts(id) ON DELETE SET NULL;

--
-- Name: whatsapp_campaign_leads whatsapp_campaign_leads_campaign_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_leads
    ADD CONSTRAINT whatsapp_campaign_leads_campaign_fk FOREIGN KEY (campaign_id) REFERENCES public.whatsapp_campaigns(id) ON DELETE CASCADE;

--
-- Name: whatsapp_campaign_leads whatsapp_campaign_leads_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_leads
    ADD CONSTRAINT whatsapp_campaign_leads_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE CASCADE;

--
-- Name: whatsapp_campaign_sends whatsapp_campaign_sends_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_sends
    ADD CONSTRAINT whatsapp_campaign_sends_account_fk FOREIGN KEY (account_id) REFERENCES public.whatsapp_accounts(id) ON DELETE SET NULL;

--
-- Name: whatsapp_campaign_sends whatsapp_campaign_sends_lead_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_sends
    ADD CONSTRAINT whatsapp_campaign_sends_lead_fk FOREIGN KEY (lead_id) REFERENCES public.whatsapp_campaign_leads(id) ON DELETE CASCADE;

--
-- Name: whatsapp_campaign_sends whatsapp_campaign_sends_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaign_sends
    ADD CONSTRAINT whatsapp_campaign_sends_message_fk FOREIGN KEY (whatsapp_message_id) REFERENCES public.whatsapp_messages(id) ON DELETE SET NULL;

--
-- Name: whatsapp_campaigns whatsapp_campaigns_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_campaigns
    ADD CONSTRAINT whatsapp_campaigns_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

--
-- Name: whatsapp_chats whatsapp_chats_account_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_chats
    ADD CONSTRAINT whatsapp_chats_account_fk FOREIGN KEY (account_id) REFERENCES public.whatsapp_accounts(id) ON DELETE CASCADE;

--
-- Name: whatsapp_chats whatsapp_chats_person_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_chats
    ADD CONSTRAINT whatsapp_chats_person_fk FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE SET NULL;

--
-- Name: whatsapp_messages whatsapp_messages_call_session_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_messages
    ADD CONSTRAINT whatsapp_messages_call_session_fk FOREIGN KEY (call_session_id) REFERENCES public.call_sessions(id) ON DELETE SET NULL;

--
-- Name: whatsapp_messages whatsapp_messages_chat_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_messages
    ADD CONSTRAINT whatsapp_messages_chat_fk FOREIGN KEY (chat_id) REFERENCES public.whatsapp_chats(id) ON DELETE CASCADE;

--
-- Name: whatsapp_messages whatsapp_messages_crm_message_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.whatsapp_messages
    ADD CONSTRAINT whatsapp_messages_crm_message_fk FOREIGN KEY (crm_conversation_message_id) REFERENCES public.crm_conversation_messages(id) ON DELETE SET NULL;

--
-- PostgreSQL database dump complete
--
