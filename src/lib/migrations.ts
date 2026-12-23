// Versioned, ordered database migrations. Each runs once, in order, inside a transaction, and is
// recorded in schema_migrations with a checksum so drift is detectable. Never edit a migration that
// has shipped: add a new one. Migration 1 is the original schema (idempotent, so it is safe on
// databases created before migrations existed).

import { createHash } from 'crypto'

export interface Migration { id: number; name: string; sql: string }

export const MIGRATIONS: Migration[] = [
  {
    id: 1, name: 'baseline',
    sql: `    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      plan TEXT NOT NULL DEFAULT 'free',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES organizations(id);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      version TEXT,
      source_type TEXT,
      file_name TEXT,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      activity_count INTEGER DEFAULT 0,
      relationship_count INTEGER DEFAULT 0,
      project_start TEXT,
      project_finish TEXT,
      data_date TEXT,
      variance_days INTEGER,
      critical_count INTEGER DEFAULT 0,
      percent_complete NUMERIC DEFAULT 0
    );
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES organizations(id);
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS calendars JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS default_calendar_id TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS warnings JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS plan_id TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS project_type TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS region TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS gross_sqft NUMERIC;
    CREATE INDEX IF NOT EXISTS schedules_org_idx ON schedules(org_id);
    CREATE TABLE IF NOT EXISTS activities (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      activity_id TEXT,
      name TEXT,
      wbs TEXT,
      duration NUMERIC DEFAULT 0,
      remaining_duration NUMERIC DEFAULT 0,
      percent_complete NUMERIC DEFAULT 0,
      early_start TEXT, early_finish TEXT,
      late_start TEXT, late_finish TEXT,
      actual_start TEXT, actual_finish TEXT,
      baseline_start TEXT, baseline_finish TEXT,
      total_float NUMERIC DEFAULT 0,
      free_float NUMERIC DEFAULT 0,
      is_critical BOOLEAN DEFAULT false,
      status TEXT DEFAULT 'not_started',
      activity_type TEXT DEFAULT 'task'
    );
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS calendar_id TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint_type TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint_date TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS category TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS source_id TEXT;
    CREATE INDEX IF NOT EXISTS activities_schedule_idx ON activities(schedule_id);
    CREATE TABLE IF NOT EXISTS relationships (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      predecessor_id TEXT, successor_id TEXT,
      type TEXT DEFAULT 'FS',
      lag NUMERIC DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS relationships_schedule_idx ON relationships(schedule_id);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      answers JSONB NOT NULL DEFAULT '{}',
      generated JSONB,
      reviews JSONB NOT NULL DEFAULT '[]',
      audit JSONB NOT NULL DEFAULT '[]',
      schedule_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS extra_questions JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS decisions JSONB NOT NULL DEFAULT '{}';
    CREATE INDEX IF NOT EXISTS plans_org_idx ON plans(org_id);
    CREATE TABLE IF NOT EXISTS data_question_responses (
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL,
      response TEXT NOT NULL,
      note TEXT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (schedule_id, question_id)
    );
  
    INSERT INTO organizations (id, name)
      SELECT 'org_' || u.id, u.name FROM users u WHERE u.org_id IS NULL
      ON CONFLICT (id) DO NOTHING;
    UPDATE users SET org_id = 'org_' || id WHERE org_id IS NULL;
    UPDATE schedules s SET org_id = u.org_id FROM users u WHERE s.user_id = u.id AND s.org_id IS NULL;
  `,
  },
  {
    id: 2, name: 'security_and_governance',
    sql: `
    -- Roles and account security
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT;
    UPDATE users SET role = 'owner' WHERE role IS NULL;
    ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer';
    ALTER TABLE users ALTER COLUMN role SET NOT NULL;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_logins INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery JSONB NOT NULL DEFAULT '[]';
    CREATE INDEX IF NOT EXISTS users_org_idx ON users(org_id);
    ALTER TABLE organizations ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}';

    -- Server-side sessions: short idle timeout, revocable, visible to the user
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      ip TEXT,
      user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

    -- Fixed-window counters for rate limits and quotas
    CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY,
      window_start TIMESTAMPTZ NOT NULL,
      count INTEGER NOT NULL
    );

    -- Invitations into an organization
    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      invited_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      accepted_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS invitations_org_idx ON invitations(org_id);

    -- Tamper-evident, append-only audit log (hash-chained per organization).
    -- No foreign key to organizations: records outlive the objects they describe.
    CREATE TABLE IF NOT EXISTS audit_events (
      seq BIGSERIAL PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      org_id TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL,
      actor_id TEXT,
      actor_email TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      detail JSONB NOT NULL DEFAULT '{}',
      ip TEXT,
      user_agent TEXT,
      request_id TEXT,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_events_org_idx ON audit_events(org_id, seq);
    CREATE INDEX IF NOT EXISTS audit_events_target_idx ON audit_events(org_id, target_type, target_id);
    CREATE OR REPLACE FUNCTION planora_audit_immutable() RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP = 'DELETE' AND current_setting('planora.audit_purge', true) = 'on' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'audit_events is append-only (% blocked)', TG_OP;
    END;
    $fn$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS audit_events_immutable ON audit_events;
    CREATE TRIGGER audit_events_immutable BEFORE UPDATE OR DELETE ON audit_events
      FOR EACH ROW EXECUTE FUNCTION planora_audit_immutable();
    DROP TRIGGER IF EXISTS audit_events_no_truncate ON audit_events;
    CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
      FOR EACH STATEMENT EXECUTE FUNCTION planora_audit_immutable();

    -- Optimistic locking for plans
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

    -- Housekeeping bookkeeping (retention purges run at most hourly)
    CREATE TABLE IF NOT EXISTS maintenance_runs (
      name TEXT PRIMARY KEY,
      last_run_at TIMESTAMPTZ NOT NULL
    );
    `,
  },
  {
    id: 3, name: 'plans_entitlements_and_sso',
    sql: `
    -- Subscription plan per organization (entitlements are enforced in src/lib/server/entitlements.ts).
    -- Organizations that existed before plans were enforced keep full (pro) access.
    ALTER TABLE organizations ADD COLUMN IF NOT EXISTS plan TEXT;
    UPDATE organizations SET plan = 'pro' WHERE plan IS NULL;
    ALTER TABLE organizations ALTER COLUMN plan SET DEFAULT 'free';
    ALTER TABLE organizations ALTER COLUMN plan SET NOT NULL;
    -- Single sign-on (OpenID Connect) configuration; the client secret is stored encrypted.
    ALTER TABLE organizations ADD COLUMN IF NOT EXISTS sso JSONB NOT NULL DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS sso_domains (
      domain TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE
    );
    -- How a session was established (password, password+totp, sso, ...)
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS method TEXT;
    `,
  },
  {
    id: 4, name: 'api_keys_webhooks_email_verification',
    sql: `
    -- Organization API keys for integrations (read-only or scheduler); only a SHA-256 of the key is stored.
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS api_keys_org_idx ON api_keys(org_id);

    -- Outbound webhooks; the signing secret is stored encrypted.
    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      events JSONB NOT NULL DEFAULT '[]',
      secret_enc TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      disabled_at TIMESTAMPTZ,
      last_delivery_at TIMESTAMPTZ,
      last_status TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS webhooks_org_idx ON webhooks(org_id);

    -- Email verification for self sign-up (single-use, hashed, expiring tokens).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS email_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS email_tokens_user_idx ON email_tokens(user_id);
    `,
  },
  {
    id: 5, name: 'schedule_analysis_versions_source_files',
    sql: `
    -- RunF9's own analysis of an uploaded schedule (forecast vs reported finish, finish-milestone
    -- variance, status, recalculation differences) so lists and alerts don't depend on file headers.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS analysis JSONB;
    -- Uploads of the same project (P6 project short name / MS Project title) form one update series.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS project_key TEXT;
    CREATE INDEX IF NOT EXISTS schedules_project_key_idx ON schedules(org_id, project_key);
    -- Whether this schedule's actuals may calibrate the firm's history (as-built projects only by default).
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS in_history BOOLEAN NOT NULL DEFAULT TRUE;
    -- The original uploaded file and its SHA-256, kept for chain of custody.
    CREATE TABLE IF NOT EXISTS schedule_files (
      schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS schedule_files_org_idx ON schedule_files(org_id);
    `,
  },
  {
    id: 6, name: 'finish_milestone_designation',
    sql: `
    -- The contract/finish milestone a scheduler designated for an uploaded schedule (activity id or
    -- activity code); NULL = RunF9 picks it. Additive: older code ignores the column.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS finish_milestone_id TEXT;
    -- P6 milestone type (TT_FinMile = 'finish', TT_Mile = 'start') so the finish milestone can be
    -- told apart from start milestones; NULL for sources without the distinction.
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS milestone_kind TEXT;
    `,
  },
  {
    id: 7, name: 'uploaded_schedule_edits_and_risk_inputs',
    sql: `
    -- Edits a scheduler makes to an uploaded schedule in RunF9 (remaining duration, relationship,
    -- constraint), each with a reason. An override layer: the imported activities and relationships
    -- are never changed; edits are applied in order on read. Reverting sets reverted_at (kept for the
    -- record). Additive: older code ignores the table.
    CREATE TABLE IF NOT EXISTS schedule_edits (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      change JSONB NOT NULL,
      reason TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      option_id TEXT,
      user_id TEXT,
      user_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reverted_at TIMESTAMPTZ,
      reverted_by TEXT,
      revert_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS schedule_edits_schedule_idx ON schedule_edits(org_id, schedule_id, created_at);
    -- Schedule risk analysis inputs for an uploaded schedule: the scheduler's per-activity three-point
    -- ranges (work days) and discrete risk events (probability, impact days, affected activity).
    CREATE TABLE IF NOT EXISTS schedule_risk_inputs (
      schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      ranges JSONB NOT NULL DEFAULT '[]',
      events JSONB NOT NULL DEFAULT '[]',
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS schedule_risk_inputs_org_idx ON schedule_risk_inputs(org_id);
    `,
  },
  {
    id: 8, name: 'upload_history_series_cui',
    sql: `
    -- Security classification of an uploaded schedule (same values as plans: unclassified, cui,
    -- classified); NULL = not set. CUI/classified uploads never reach a cloud model and their exports
    -- carry CUI markings.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS classification TEXT;
    -- Firm history: whose schedule it is ('own' / 'third_party', NULL = not stated), an explicit
    -- override to include a schedule that is not as-built, and whether the file is a re-imported
    -- RunF9 export (never used to calibrate history). Additive: older code ignores the columns.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS upload_origin TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS history_override BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS planora_export BOOLEAN NOT NULL DEFAULT FALSE;
    `,
  },
  {
    id: 9, name: 'submission_review_dispositions',
    sql: `
    -- Reviewer workflow for uploaded submissions. Additive: older code ignores both tables.
    -- One disposition per DCMA finding ('dcma:<n>') or data question (its id) of an upload:
    -- accepted / exception (with justification) / needs_revision.
    CREATE TABLE IF NOT EXISTS review_dispositions (
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('accepted', 'exception', 'needs_revision')),
      justification TEXT,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (schedule_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS review_dispositions_org_idx ON review_dispositions(org_id);
    -- The overall disposition of the submission: approved / approved as noted / revise and resubmit.
    CREATE TABLE IF NOT EXISTS submission_reviews (
      schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      disposition TEXT NOT NULL CHECK (disposition IN ('approved', 'approved_as_noted', 'revise_and_resubmit')),
      comments TEXT,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS submission_reviews_org_idx ON submission_reviews(org_id);
    `,
  },
  {
    id: 10, name: 'workspaces_ethical_walls',
    sql: `
    -- Matter / engagement workspaces inside an organization, for project-level access control
    -- (ethical walls). Enforcement lives in src/lib/server/workspaces.ts and the scoped reads in
    -- src/lib/db.ts. Additive: older code ignores the new tables and columns, and every existing
    -- schedule and plan stays organization-wide (workspace_id NULL) until an admin assigns it.
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      -- Walled: only the workspace's members (and owners/admins) can see its schedules and plans.
      walled BOOLEAN NOT NULL DEFAULT FALSE,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS workspaces_org_idx ON workspaces(org_id);
    CREATE UNIQUE INDEX IF NOT EXISTS workspaces_org_name_idx ON workspaces(org_id, LOWER(name));
    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      added_by TEXT,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (workspace_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON workspace_members(org_id, user_id);
    -- A restricted member sees only the schedules and plans of the workspaces they belong to.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS workspace_restricted BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS workspace_id TEXT;
    ALTER TABLE plans ADD COLUMN IF NOT EXISTS workspace_id TEXT;
    CREATE INDEX IF NOT EXISTS schedules_workspace_idx ON schedules(org_id, workspace_id);
    CREATE INDEX IF NOT EXISTS plans_workspace_idx ON plans(org_id, workspace_id);
    `,
  },
  {
    id: 11, name: 'baseline_resolver',
    sql: `
    -- One baseline for every surface (src/lib/analysis/baseline.ts). Additive: older code ignores both
    -- columns. baseline_schedule_id = the earlier upload of the series the scheduler designated as this
    -- upload's baseline (NULL = the upload labelled Baseline); baseline_meta = the P6 project baseline
    -- embedded in the uploaded XER and whether the file's own target dates may serve as a baseline.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS baseline_schedule_id TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS baseline_meta JSONB;
    `,
  },
  {
    id: 12, name: 'risk_inputs_committed_delivery_dates',
    sql: `
    -- Committed delivery dates on an uploaded schedule's risk inputs: a supplier's committed delivery
    -- (finish) date per activity, held near-deterministic in the Monte Carlo and flagged when the
    -- forecast is later. Additive: older code ignores the column.
    ALTER TABLE schedule_risk_inputs ADD COLUMN IF NOT EXISTS commitments JSONB NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: 13, name: 'standards_runs',
    sql: `
    -- Persisted standards-engine runs (src/lib/standards): the full result of running one or more
    -- frameworks (GAO / DCMA 14-point / RunF9 Composite) against an uploaded schedule or a generated
    -- plan, with the rules version hash and thresholds used, so a past assessment can be reproduced
    -- exactly. Rows are written once and never updated. Additive: older code ignores the table.
    CREATE TABLE IF NOT EXISTS standards_runs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('schedule', 'plan')),
      -- Exactly one subject; deleting the schedule or plan (user, retention, organization deletion) deletes its runs.
      schedule_id TEXT REFERENCES schedules(id) ON DELETE CASCADE,
      plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
      subject_version TEXT,
      frameworks TEXT[] NOT NULL,
      framework_versions JSONB NOT NULL DEFAULT '{}',
      engine_version TEXT NOT NULL,
      rules_version TEXT NOT NULL,
      thresholds JSONB NOT NULL DEFAULT '{}',
      basis TEXT,
      results JSONB NOT NULL,
      summary JSONB NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((schedule_id IS NULL) <> (plan_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS standards_runs_schedule_idx ON standards_runs(org_id, schedule_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS standards_runs_plan_idx ON standards_runs(org_id, plan_id, created_at DESC);
    `,
  },
  {
    id: 14, name: 'time_impact_analysis',
    sql: `
    -- Time Impact Analysis (src/lib/analysis/tia.ts). A delay event is modelled as a fragnet (new
    -- activities and their ties to existing activity codes, stored as JSON) and inserted into an
    -- accepted update (schedule_id) as of its data date. Responsibility is a label the user enters;
    -- RunF9 makes no entitlement determination. Additive: older code ignores both tables.
    CREATE TABLE IF NOT EXISTS delay_events (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT,
      responsibility TEXT NOT NULL DEFAULT 'unassigned'
        CHECK (responsibility IN ('owner', 'contractor', 'third_party', 'force_majeure', 'unassigned')),
      event_start TEXT,
      event_end TEXT,
      notified_on TEXT,
      evidence JSONB NOT NULL DEFAULT '[]',
      fragnet JSONB NOT NULL DEFAULT '{"activities":[],"relationships":[]}',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'analyzed', 'accepted', 'rejected')),
      status_note TEXT,
      created_by TEXT,
      updated_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS delay_events_schedule_idx ON delay_events(org_id, schedule_id, created_at);
    -- One row per calculation. Immutable: a trigger rejects UPDATE (rows go only with their schedule
    -- or organization). inputs_hash = SHA-256 of the canonical calculation inputs (network, fragnet,
    -- event dates, previous update), so the same inputs give the same hash and the same results.
    CREATE TABLE IF NOT EXISTS tia_runs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      delay_event_id TEXT NOT NULL REFERENCES delay_events(id) ON DELETE CASCADE,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      inputs_hash TEXT NOT NULL,
      result_hash TEXT NOT NULL,
      engine TEXT NOT NULL,
      inputs JSONB NOT NULL,
      before_result JSONB NOT NULL,
      after_result JSONB NOT NULL,
      result JSONB NOT NULL,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS tia_runs_event_idx ON tia_runs(org_id, delay_event_id, created_at);
    CREATE OR REPLACE FUNCTION planora_tia_run_immutable() RETURNS trigger AS $fn$
    BEGIN
      RAISE EXCEPTION 'tia_runs rows are immutable';
    END;
    $fn$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS tia_runs_immutable ON tia_runs;
    CREATE TRIGGER tia_runs_immutable BEFORE UPDATE ON tia_runs
      FOR EACH ROW EXECUTE FUNCTION planora_tia_run_immutable();
    `,
  },
  {
    id: 15, name: 'import_exception_reports',
    sql: `
    -- The structured import exception report of an upload (src/lib/parsers/exceptions.ts): every table,
    -- field or element the parser saw but did not map, and every value it converted or defaulted.
    -- Additive: older code ignores the column; older uploads have none (NULL).
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS import_exceptions JSONB;
    `,
  },
  {
    id: 16, name: 'saml_sso_and_scim_provisioning',
    sql: `
    -- SAML 2.0 single sign-on and SCIM 2.0 provisioning (src/lib/server/saml.ts, src/lib/server/scim.ts).
    -- Additive: older code ignores the new column and tables.
    -- SAML configuration per organization (IdP entity ID, SSO URL, signing certificates, mappings).
    ALTER TABLE organizations ADD COLUMN IF NOT EXISTS saml JSONB NOT NULL DEFAULT '{}';
    CREATE INDEX IF NOT EXISTS organizations_saml_connection_idx ON organizations ((saml->>'connectionId'));
    -- Email domains routed to an organization's SAML connection (unique across organizations, like sso_domains).
    CREATE TABLE IF NOT EXISTS saml_domains (
      domain TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE
    );
    -- AuthnRequest IDs we issued: a response must answer one of them, once, within ten minutes.
    CREATE TABLE IF NOT EXISTS saml_requests (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      consumed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS saml_requests_created_idx ON saml_requests(created_at);
    -- Assertion IDs already accepted (replay protection) until the assertion itself expires.
    CREATE TABLE IF NOT EXISTS saml_assertions (
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      assertion_id TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (org_id, assertion_id)
    );
    CREATE INDEX IF NOT EXISTS saml_assertions_expires_idx ON saml_assertions(expires_at);
    -- SCIM bearer tokens: only a SHA-256 of the token is stored; shown once at creation.
    CREATE TABLE IF NOT EXISTS scim_tokens (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS scim_tokens_org_idx ON scim_tokens(org_id);
    -- SCIM bookkeeping on members: the identity provider's externalId, when SCIM last changed the
    -- member, and SCIM DELETE (the account stays disabled; the firm keeps its project data).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS scim_external_id TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS scim_modified_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS scim_deleted_at TIMESTAMPTZ;
    `,
  },
  {
    id: 17, name: 'project_documents_retrieval',
    sql: `
    -- Retrieval-augmented grounding over customer project documents (contracts, scheduling
    -- specifications, owner requirements). Only the EXTRACTED TEXT is stored, never the original file
    -- bytes (sha256 + size are kept for chain of custody). Additive: older code ignores all four tables.
    -- See src/lib/rag/* and docs/privacy/DATA-MAP.md (lifecycle).
    CREATE TABLE IF NOT EXISTS project_documents (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      -- 'project': attached to an uploaded schedule and shared with every upload of its series
      -- (same project_key); 'org': an organization standard / template (schedule_id NULL).
      scope TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('project', 'org')),
      schedule_id TEXT REFERENCES schedules(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      file_name TEXT NOT NULL,
      format TEXT NOT NULL,
      doc_type TEXT NOT NULL CHECK (doc_type IN ('contract', 'scheduling_spec', 'owner_requirement', 'specification', 'other')),
      trust TEXT NOT NULL DEFAULT 'unreviewed' CHECK (trust IN ('approved', 'unreviewed')),
      -- Inherited from the project at upload; the live project classification is also checked on use.
      classification TEXT,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      page_count INTEGER,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      flagged_count INTEGER NOT NULL DEFAULT 0,
      uploaded_by TEXT,
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      -- Deletion tombstone: chunks and derived rows are hard-deleted at once; the row keeps only
      -- id, sha256, size and dates (title and file name are blanked).
      deleted_at TIMESTAMPTZ,
      CONSTRAINT project_documents_scope_anchor CHECK ((scope = 'project' AND (schedule_id IS NOT NULL OR deleted_at IS NOT NULL)) OR (scope = 'org' AND schedule_id IS NULL)),
      UNIQUE (id, org_id)
    );
    CREATE INDEX IF NOT EXISTS project_documents_org_idx ON project_documents(org_id, schedule_id) WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS project_documents_dedupe_idx ON project_documents(org_id, COALESCE(schedule_id, ''), sha256) WHERE deleted_at IS NULL;

    -- Chunks carry org_id and a composite foreign key, so a chunk can never belong to a document of
    -- another organization; deleting the document deletes its chunks.
    CREATE TABLE IF NOT EXISTS document_chunks (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      page INTEGER,
      page_end INTEGER,
      section TEXT,
      heading TEXT,
      text TEXT NOT NULL,
      flagged BOOLEAN NOT NULL DEFAULT FALSE,
      flag_reasons JSONB NOT NULL DEFAULT '[]',
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, COALESCE(heading, '') || ' ' || COALESCE(section, '') || ' ' || text)) STORED,
      FOREIGN KEY (document_id, org_id) REFERENCES project_documents(id, org_id) ON DELETE CASCADE,
      UNIQUE (document_id, ordinal)
    );
    CREATE INDEX IF NOT EXISTS document_chunks_tsv_idx ON document_chunks USING GIN (tsv);
    CREATE INDEX IF NOT EXISTS document_chunks_org_doc_idx ON document_chunks(org_id, document_id);

    -- A person's decision on a candidate scheduling requirement found in a document (never applied
    -- automatically). Only the key is stored; the requirement text stays in the chunk.
    CREATE TABLE IF NOT EXISTS document_requirement_reviews (
      org_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      requirement_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('confirmed', 'dismissed')),
      user_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (document_id, requirement_key),
      FOREIGN KEY (document_id, org_id) REFERENCES project_documents(id, org_id) ON DELETE CASCADE
    );

    -- What each retrieval returned: ids and a hash of the query only (never query or passage text).
    CREATE TABLE IF NOT EXISTS retrieval_log (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      user_id TEXT,
      schedule_id TEXT,
      purpose TEXT NOT NULL,
      backend TEXT NOT NULL,
      query_sha256 TEXT NOT NULL,
      include_unreviewed BOOLEAN NOT NULL DEFAULT FALSE,
      delivery TEXT NOT NULL,
      document_ids TEXT[] NOT NULL DEFAULT '{}',
      chunk_ids TEXT[] NOT NULL DEFAULT '{}',
      flagged_chunk_ids TEXT[] NOT NULL DEFAULT '{}',
      invalid_citations INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS retrieval_log_org_idx ON retrieval_log(org_id, created_at);
    -- Ask AI answers that quoted project documents remember which ones, so deleting a document also
    -- redacts the answers that quoted it.
    ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS document_ids TEXT[];
    `,
  },
  {
    id: 18, name: 'private_beta_access',
    sql: `
    -- Private beta (src/lib/server/signup-policy.ts, src/lib/server/beta.ts). Additive: older code
    -- ignores the new columns and table.
    -- Sign-in needs beta access while the instance is invite-only; revoking it signs the person out.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_access_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_revoked_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_access_via TEXT;
    -- Grandfather every account that exists when this ships, so nobody already using RunF9 is locked out.
    UPDATE users SET beta_access_at = NOW(), beta_access_via = 'grandfathered' WHERE beta_access_at IS NULL;

    -- Beta invitations for NEW firms, created by platform operators (PLANORA_PLATFORM_ADMINS).
    -- Operator data, not firm data: accepting one creates a new organization. Single-use, expiring,
    -- and only the SHA-256 of the token is stored.
    CREATE TABLE IF NOT EXISTS beta_invites (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      company TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT,
      created_by_email TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      accepted_at TIMESTAMPTZ,
      accepted_user_id TEXT,
      accepted_org_id TEXT,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS beta_invites_email_idx ON beta_invites(LOWER(email));
    `,
  },
  {
    id: 19, name: 'document_chunk_embeddings',
    sql: `
    -- Meaning-based document search (src/lib/rag/embeddings.ts). Vectors come only from an embedding
    -- model inside the customer's network and are compared inside Postgres (REAL[], no extension).
    -- Each vector is deleted with its passage. Additive: older code ignores the table.
    CREATE TABLE IF NOT EXISTS chunk_embeddings (
      chunk_id TEXT PRIMARY KEY REFERENCES document_chunks(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      embedding REAL[] NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS chunk_embeddings_org_model_idx ON chunk_embeddings(org_id, model);
    `,
  },
  {
    id: 20, name: 'cloud_storage_connections',
    sql: `
    -- Cloud storage a firm connects (Amazon S3, Azure Blob, Google Cloud Storage, S3-compatible):
    -- schedules and documents can be imported from it, and original files kept in it instead of
    -- RunF9's database (src/lib/storage/*). The secret is encrypted (src/lib/server/crypto.ts).
    -- Additive: older code ignores the table and the new columns. A file kept in the firm's storage
    -- has an empty content column plus the connection and object key.
    CREATE TABLE IF NOT EXISTS storage_connections (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('aws', 'azure', 'gcp', 's3')),
      name TEXT NOT NULL,
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      secret TEXT NOT NULL,
      can_read BOOLEAN NOT NULL DEFAULT FALSE,
      can_write BOOLEAN NOT NULL DEFAULT FALSE,
      status_detail TEXT,
      checked_at TIMESTAMPTZ,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      -- Removed connections keep their row (without the secret) so stored files still say where they are.
      deleted_at TIMESTAMPTZ,
      UNIQUE (id, org_id)
    );
    CREATE INDEX IF NOT EXISTS storage_connections_org_idx ON storage_connections(org_id) WHERE deleted_at IS NULL;
    ALTER TABLE schedule_files ADD COLUMN IF NOT EXISTS storage_connection_id TEXT;
    ALTER TABLE schedule_files ADD COLUMN IF NOT EXISTS object_key TEXT;
    ALTER TABLE schedule_files ADD COLUMN IF NOT EXISTS source_connection_id TEXT;
    ALTER TABLE schedule_files ADD COLUMN IF NOT EXISTS source_key TEXT;
    ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS storage_connection_id TEXT;
    ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS object_key TEXT;
    ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS source_connection_id TEXT;
    ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS source_key TEXT;
    `,
  },
  {
    id: 21, name: 'document_types_change_rfi_drawing',
    sql: `
    -- Project documents can also be change orders, RFIs and drawings (TIA fragnet drafts from change
    -- documents; schedule building from drawing sets). Widening the allowed values only: every existing
    -- row stays valid, and older code ignores the new types (they show as "Other").
    ALTER TABLE project_documents DROP CONSTRAINT IF EXISTS project_documents_doc_type_check;
    ALTER TABLE project_documents ADD CONSTRAINT project_documents_doc_type_check
      CHECK (doc_type IN ('contract', 'scheduling_spec', 'owner_requirement', 'specification', 'other', 'change_order', 'rfi', 'drawing'));
    `,
  },
  {
    id: 22, name: 'document_read_by',
    sql: `
    -- How a document's text was obtained: the file's own text layer, or read by AI from page images
    -- (scanned pages, drawing sheets; src/lib/rag/vision.ts). Additive: older code ignores the column.
    ALTER TABLE project_documents ADD COLUMN IF NOT EXISTS read_by TEXT NOT NULL DEFAULT 'text';
    `,
  },
  {
    id: 23, name: 'project_register_and_correspondence',
    sql: `
    -- Project correspondence kept with the project documents: emails, meeting minutes / transcripts
    -- and daily field reports (the Daily Brief reads them for schedule signals). Widening the allowed
    -- values only: every existing row stays valid, and older code shows the new types as "Other".
    ALTER TABLE project_documents DROP CONSTRAINT IF EXISTS project_documents_doc_type_check;
    ALTER TABLE project_documents ADD CONSTRAINT project_documents_doc_type_check
      CHECK (doc_type IN ('contract', 'scheduling_spec', 'owner_requirement', 'specification', 'other', 'change_order', 'rfi', 'drawing', 'email', 'meeting', 'daily_report'));
    -- The project register: risks, issues, PCOs, change requests, change orders and contract
    -- amendments, each optionally tied to activities and to the document it came from. Keyed by the
    -- project (update series) so it carries across updates. Additive: older code ignores the table.
    CREATE TABLE IF NOT EXISTS project_items (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      schedule_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('risk', 'issue', 'pco', 'change_request', 'change_order', 'amendment')),
      title TEXT NOT NULL,
      detail TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      owner TEXT,
      due_date TEXT,
      impact_days INTEGER,
      activity_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
      source_document_id TEXT,
      source_quote TEXT,
      created_by TEXT,
      created_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS project_items_project_idx ON project_items(org_id, project_key, status, created_at);
    `,
  },
  {
    id: 24, name: 'daily_brief_subscriptions',
    sql: `
    -- Members who asked for a project's Daily Brief by email every working morning. One row per member
    -- and project (the update series). last_sent_on makes each day's send happen once.
    CREATE TABLE IF NOT EXISTS brief_subscriptions (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      audience TEXT NOT NULL DEFAULT 'pm' CHECK (audience IN ('pm','field','client')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_sent_on DATE,
      UNIQUE (org_id, user_id, project_key)
    );
    `,
  },
  {
    id: 25, name: 'project_inboxes',
    sql: `
    -- A project's inbox: an address that mail rules and meeting tools post emails, transcripts and
    -- daily reports to. Only a SHA-256 of its token is stored (shown once at creation). The inbox
    -- follows the project (its update series) and acts as the member who created it.
    CREATE TABLE IF NOT EXISTS project_inboxes (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      received_count INTEGER NOT NULL DEFAULT 0,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS project_inboxes_project_idx ON project_inboxes(org_id, project_key);
    `,
  },  {
    id: 26, name: 'project_mailboxes',
    sql: `
    -- A Microsoft 365 mail folder connected to a project: RunF9 copies that folder's new messages into
    -- the project's documents. The refresh token is stored encrypted (secret) and erased on disconnect.
    -- The mailbox follows the project (its update series) and acts as the admin who connected it.
    CREATE TABLE IF NOT EXISTS project_mailboxes (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'microsoft',
      address TEXT NOT NULL,
      folder_id TEXT NOT NULL,
      folder_name TEXT NOT NULL,
      secret TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sync_cursor TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_sync_at TIMESTAMPTZ,
      last_status TEXT,
      received_count INTEGER NOT NULL DEFAULT 0,
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS project_mailboxes_project_idx ON project_mailboxes(org_id, project_key);
    `,
  },
  {
    id: 27, name: 'site_captures',
    sql: `
    -- Site captures: what someone saw on site. A photo, a spoken note and a few words, stamped with who,
    -- when and where (the phone's position with its own accuracy, a level, a room) and tied to schedule
    -- activities by their IDs. Filed under the project (its update series inside its workspace, like the
    -- register), so a capture carries across uploads. Additive: older code ignores both tables.
    CREATE TABLE IF NOT EXISTS site_captures (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      schedule_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('progress', 'complete', 'not_started', 'issue')),
      note TEXT NOT NULL DEFAULT '',
      activity_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
      level TEXT,
      room TEXT,
      place_source TEXT NOT NULL DEFAULT 'none' CHECK (place_source IN ('none', 'picked', 'code', 'position')),
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      accuracy_m REAL,
      altitude_m REAL,
      heading_deg REAL,
      taken_at TIMESTAMPTZ NOT NULL,
      classification TEXT,
      created_by TEXT,
      created_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at TIMESTAMPTZ,
      -- The id the phone gave the capture before sending it: a retry of the same capture is recognised by it.
      client_id TEXT,
      UNIQUE (id, org_id)
    );
    CREATE INDEX IF NOT EXISTS site_captures_project_idx ON site_captures(org_id, project_key, taken_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS site_captures_client_idx ON site_captures(org_id, project_key, client_id) WHERE client_id IS NOT NULL;
    -- The photos and the voice note of a capture, kept as bytes (a photo is resized on the phone before
    -- it is sent). They belong to their capture: deleting it deletes them.
    CREATE TABLE IF NOT EXISTS site_capture_media (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      capture_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('photo', 'audio')),
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      seconds REAL,
      content BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      FOREIGN KEY (capture_id, org_id) REFERENCES site_captures(id, org_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS site_capture_media_capture_idx ON site_capture_media(org_id, capture_id);
    `,
  },
  {
    id: 28, name: 'site_plans',
    sql: `
    -- Site plans: a drawing of each level of a project, the rooms marked on it, and two or three points that
    -- place the drawing on the ground. Filed under the project like its captures. A capture can carry a pin
    -- on a drawing (where the person tapped). Additive: older code ignores the table and the three columns.
    CREATE TABLE IF NOT EXISTS site_plans (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      level TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      content BYTEA NOT NULL,
      controls JSONB NOT NULL DEFAULT '[]'::jsonb,
      rooms JSONB NOT NULL DEFAULT '[]'::jsonb,
      sort INTEGER NOT NULL DEFAULT 0,
      classification TEXT,
      created_by TEXT,
      created_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS site_plans_project_idx ON site_plans(org_id, project_key, sort, created_at);
    ALTER TABLE site_captures ADD COLUMN IF NOT EXISTS plan_id TEXT;
    ALTER TABLE site_captures ADD COLUMN IF NOT EXISTS plan_x REAL;
    ALTER TABLE site_captures ADD COLUMN IF NOT EXISTS plan_y REAL;
    `,
  },
  {
    id: 29, name: 'project_schedule_roles',
    sql: `
    -- The two uploads a project keeps to compare against: its baseline and its comparison schedule (for
    -- example last month's update). Kept for the project (its update series inside its workspace), so a new
    -- upload is measured against the same baseline. Additive: older code ignores the table.
    CREATE TABLE IF NOT EXISTS project_schedule_roles (
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      baseline_schedule_id TEXT,
      comparison_schedule_id TEXT,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (org_id, project_key)
    );
    `,
  },
  {
    id: 30, name: 'programs',
    sql: `
    -- Program master schedules. A program groups several projects; its dictionary (milestones) is the short list
    -- of standard milestones every project is read against. A program project maps each dictionary milestone to
    -- one activity ID of the contractor's schedule (mapping), so the master reads its dates from the project's
    -- newest upload and never stores a contractor date. What the owner believes instead is kept beside it
    -- (owner_forecasts). Program items are what other parties owe: funding, permits, utilities, move-in.
    -- Projects are named by their register key (the update series inside its workspace), like the register.
    -- Additive: older code ignores the three tables.
    CREATE TABLE IF NOT EXISTS programs (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      milestones JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by TEXT,
      created_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS programs_org_idx ON programs(org_id, created_at);
    CREATE TABLE IF NOT EXISTS program_projects (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      sector TEXT,
      location TEXT,
      contractor TEXT,
      mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
      owner_forecasts JSONB NOT NULL DEFAULT '{}'::jsonb,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (org_id, program_id, project_key)
    );
    CREATE INDEX IF NOT EXISTS program_projects_program_idx ON program_projects(org_id, program_id, sort, created_at);
    CREATE TABLE IF NOT EXISTS program_items (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
      program_project_id TEXT,
      party TEXT NOT NULL,
      title TEXT NOT NULL,
      need_date TEXT,
      forecast_date TEXT,
      actual_date TEXT,
      note TEXT,
      milestone_key TEXT,
      created_by TEXT,
      created_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS program_items_program_idx ON program_items(org_id, program_id, created_at);
    `,
  },
  {
    id: 31, name: 'precise_schedule_data',
    sql: `
    -- What a schedule file says beyond whole days, so RunF9 can calculate it to the minute: durations and
    -- lags in working minutes, times of day on dates, a second constraint, suspend / resume and external
    -- dates, and how the file wants to be calculated (schedule_options: time unit, lag calendar, critical
    -- definition, exact data date). Every column is nullable: a schedule stored before this has none of it
    -- and keeps its whole-day calculation. The WBS tree has its own table so schedule lists do not load it.
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS duration_minutes INTEGER;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS remaining_minutes INTEGER;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS actual_start_at TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS actual_finish_at TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint_at TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint2_type TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint2_date TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS constraint2_at TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS suspend_date TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS resume_date TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS external_early_start TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS external_late_finish TEXT;
    ALTER TABLE activities ADD COLUMN IF NOT EXISTS wbs_id TEXT;
    ALTER TABLE relationships ADD COLUMN IF NOT EXISTS lag_minutes INTEGER;
    ALTER TABLE relationships ADD COLUMN IF NOT EXISTS lag_calendar TEXT;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS schedule_options JSONB;
    CREATE TABLE IF NOT EXISTS schedule_wbs (
      schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      nodes JSONB NOT NULL DEFAULT '[]'::jsonb
    );
    `,
  },
  {
    id: 32, name: 'upload_choices',
    sql: `
    -- What a person stated about an upload, as opposed to what RunF9 worked out.
    -- version_typed: the version label was typed (a typed Baseline ranks above a P6 baseline embedded in the file; one
    -- RunF9 chose does not); NULL for uploads made before this was recorded.
    -- data_date_entered: the data date was entered in RunF9 because the file has none, so it may be changed.
    -- The index finds an upload by its file's fingerprint (after a lost connection, and for a file sent twice).
    -- Additive: older code ignores the columns.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS version_typed BOOLEAN;
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS data_date_entered BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS schedule_files_org_sha_idx ON schedule_files(org_id, sha256);
    `,
  },
  {
    id: 33, name: 'schedule_required_finish',
    sql: `
    -- The date the contract milestone must meet, entered in RunF9 (YYYY-MM-DD) when the file carries none or the
    -- wrong one. It wins over the file's own date everywhere and is carried to later updates of the project.
    -- Additive: older code ignores the column.
    ALTER TABLE schedules ADD COLUMN IF NOT EXISTS required_finish TEXT;
    `,
  },
  {
    id: 34, name: 'feedback_and_help_state',
    sql: `
    -- What members tell the RunF9 team from "Help and feedback". Belongs to the member's organization (exported
    -- and deleted with it) and is read by platform operators. restricted: left on a project marked CUI or
    -- classified, or its text carries a marking; its text and project name are then never emailed.
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id TEXT,
      user_name TEXT,
      user_email TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('problem', 'idea', 'question')),
      message TEXT NOT NULL,
      page TEXT,
      schedule_id TEXT,
      schedule_name TEXT,
      restricted BOOLEAN NOT NULL DEFAULT FALSE,
      emailed BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      closed_by TEXT,
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS feedback_org_idx ON feedback(org_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS feedback_status_idx ON feedback(status, created_at DESC);
    -- Small things a member has seen or put away (the newest update read, the first-steps card). No project data.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS help_state JSONB NOT NULL DEFAULT '{}'::jsonb;
    `,
  },
  {
    id: 35, name: 'typed_labels_from_audit_log',
    sql: `
    -- Uploads from before migration 32 do not say who wrote their version label (version_typed is NULL), but relabelling
    -- was always audited: where the last label a person typed is still the label, it was typed. A Baseline chosen that
    -- way keeps ranking above a P6 baseline embedded in a later file. The other labels stay unknown, and the Overview asks.
    UPDATE schedules s SET version_typed = TRUE
    FROM (SELECT DISTINCT ON (org_id, target_id) org_id, target_id, detail->>'after' AS label FROM audit_events
          WHERE action = 'schedule.relabel' AND target_id IS NOT NULL ORDER BY org_id, target_id, seq DESC) typed
    WHERE s.id = typed.target_id AND s.org_id = typed.org_id AND s.version = typed.label AND s.version_typed IS NULL;
    `,
  },
]

export function checksum(m: Migration): string {
  return createHash('sha256').update(m.sql.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)
}

export const LATEST_MIGRATION = MIGRATIONS[MIGRATIONS.length - 1].id
