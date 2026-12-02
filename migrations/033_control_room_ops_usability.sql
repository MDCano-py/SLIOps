-- 033: Operations meeting Control Room usability (additive).
-- Shift Log occurrence timestamps, HQ-Preventable, note mandatory ack,
-- multi-assignees, handover drafts. Does not rewrite 001–032.

-- Shift Log: occurrence window (distinct from created_at / updated_at)
ALTER TABLE cr_shift_logs
  ADD COLUMN IF NOT EXISTS event_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS event_ended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ongoing BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS correction_reason TEXT;

UPDATE cr_shift_logs
   SET event_started_at = COALESCE(event_started_at, event_at)
 WHERE event_started_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_started
  ON cr_shift_logs (station_id, event_started_at DESC NULLS LAST, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_submitted
  ON cr_shift_logs (station_id, created_at DESC);

-- HQ-Preventable category (idempotent)
INSERT INTO cr_log_categories(key, label)
VALUES ('hq-preventable', 'HQ-Preventable')
ON CONFLICT (key) DO NOTHING;

-- Notes: mandatory acknowledgement + version + audience
ALTER TABLE cr_station_notes
  ADD COLUMN IF NOT EXISTS requires_ack BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS note_version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS audience_scope TEXT NOT NULL DEFAULT 'station';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cr_station_notes_audience_scope_check'
  ) THEN
    ALTER TABLE cr_station_notes
      ADD CONSTRAINT cr_station_notes_audience_scope_check
      CHECK (audience_scope IN ('station', 'control_room'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cr_station_notes_requires_ack
  ON cr_station_notes (requires_ack, audience_scope, status)
  WHERE requires_ack = true AND status IN ('Open', 'Monitoring');

CREATE TABLE IF NOT EXISTS cr_note_acknowledgements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id UUID NOT NULL REFERENCES cr_station_notes(id) ON DELETE CASCADE,
  note_version INT NOT NULL,
  user_email TEXT NOT NULL,
  station_id UUID REFERENCES cr_stations(id),
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (note_id, note_version, user_email)
);

CREATE INDEX IF NOT EXISTS idx_cr_note_ack_user
  ON cr_note_acknowledgements (lower(user_email), acknowledged_at DESC);

-- Multi-assignee relationships (preserve legacy owner_email / assignee_email)
CREATE TABLE IF NOT EXISTS cr_board_assignees (
  board_id UUID NOT NULL REFERENCES cr_board_items(id) ON DELETE CASCADE,
  employee_email TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_by TEXT,
  PRIMARY KEY (board_id, employee_email)
);

CREATE TABLE IF NOT EXISTS cr_note_assignees (
  note_id UUID NOT NULL REFERENCES cr_station_notes(id) ON DELETE CASCADE,
  employee_email TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_by TEXT,
  PRIMARY KEY (note_id, employee_email)
);

CREATE TABLE IF NOT EXISTS cr_act_assignees (
  act_id UUID NOT NULL REFERENCES cr_act_items(id) ON DELETE CASCADE,
  employee_email TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_by TEXT,
  PRIMARY KEY (act_id, employee_email)
);

-- Append-only assignment history (retain assign/unassign events)
CREATE TABLE IF NOT EXISTS cr_assignee_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('board', 'note', 'act')),
  entity_id UUID NOT NULL,
  employee_email TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('assigned', 'unassigned')),
  actor_email TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cr_assignee_history_entity
  ON cr_assignee_history (entity_type, entity_id, occurred_at DESC);

-- Handover drafts (existing rows remain submitted)
ALTER TABLE cr_handovers
  ADD COLUMN IF NOT EXISTS status TEXT,
  ADD COLUMN IF NOT EXISTS draft_revision INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS draft_owner_email TEXT,
  ADD COLUMN IF NOT EXISTS draft_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_by TEXT;

UPDATE cr_handovers
   SET status = COALESCE(status, 'submitted'),
       submitted_at = COALESCE(submitted_at, outgoing_at, created_at),
       submitted_by = COALESCE(submitted_by, outgoing_by)
 WHERE status IS NULL OR submitted_at IS NULL;

ALTER TABLE cr_handovers
  ALTER COLUMN status SET DEFAULT 'submitted';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cr_handovers_status_check'
  ) THEN
    ALTER TABLE cr_handovers
      ADD CONSTRAINT cr_handovers_status_check
      CHECK (status IN ('draft', 'submitted'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cr_handover_active_draft
  ON cr_handovers (station_id, lower(draft_owner_email))
  WHERE status = 'draft' AND draft_owner_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cr_handovers_submitted
  ON cr_handovers (station_id, submitted_at DESC NULLS LAST)
  WHERE status = 'submitted';

CREATE INDEX IF NOT EXISTS idx_cr_handovers_shift_label
  ON cr_handovers (station_id, shift_label, submitted_at DESC NULLS LAST)
  WHERE status = 'submitted';

-- Optional revision reason on shift log revisions
ALTER TABLE cr_shift_log_revisions
  ADD COLUMN IF NOT EXISTS change_reason TEXT;
