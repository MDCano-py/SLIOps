-- 026_control_room_feature_parity.sql
-- Additive Control Room parity with shift-log reference capabilities.
-- Does not delete operational history. Does not seed demo stations/employees.

BEGIN;

-- Board kinds: pressing points, non-routine, generic operating issues
ALTER TABLE cr_board_items
  ADD COLUMN IF NOT EXISTS board_kind TEXT NOT NULL DEFAULT 'operating_issue'
    CHECK (board_kind IN ('operating_issue', 'non_routine', 'pressing_point', 'work_order'));

CREATE INDEX IF NOT EXISTS idx_cr_board_kind_open
  ON cr_board_items (station_id, board_kind, status)
  WHERE status <> 'Resolved';

-- Task progress, ETA, multi-assignee support
ALTER TABLE cr_tasks
  ADD COLUMN IF NOT EXISTS progress_pct INT NOT NULL DEFAULT 0
    CHECK (progress_pct >= 0 AND progress_pct <= 100),
  ADD COLUMN IF NOT EXISTS eta_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS cr_task_assignees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES cr_tasks(id) ON DELETE CASCADE,
  assignee_email TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (task_id, assignee_email)
);
CREATE INDEX IF NOT EXISTS idx_cr_task_assignees_email
  ON cr_task_assignees (assignee_email) WHERE active;

-- Structured handover sections (Mechanical/OOS, valves, buckets, flash vessel, etc.)
CREATE TABLE IF NOT EXISTS cr_handover_sections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handover_id UUID NOT NULL REFERENCES cr_handovers(id) ON DELETE CASCADE,
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  section_key TEXT NOT NULL,
  section_label TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (handover_id, section_key)
);
CREATE INDEX IF NOT EXISTS idx_cr_handover_sections_handover
  ON cr_handover_sections (handover_id, sort_order);

ALTER TABLE cr_handovers
  ADD COLUMN IF NOT EXISTS departing_operator_email TEXT,
  ADD COLUMN IF NOT EXISTS incoming_operator_email TEXT,
  ADD COLUMN IF NOT EXISTS shift_label TEXT;

-- Persistent station notes: lessons learned, known issues, MOC, pressing points
CREATE TABLE IF NOT EXISTS cr_station_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  unit_id UUID REFERENCES cr_units(id),
  note_kind TEXT NOT NULL
    CHECK (note_kind IN ('pressing_point', 'lessons_learned', 'known_issue', 'moc', 'important_info')),
  title TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',
  urgency TEXT NOT NULL DEFAULT 'Normal'
    CHECK (urgency IN ('Normal', 'Attention', 'Urgent')),
  status TEXT NOT NULL DEFAULT 'Open'
    CHECK (status IN ('Open', 'Monitoring', 'Closed', 'Archived')),
  pinned BOOLEAN NOT NULL DEFAULT false,
  maintainx_wo_id TEXT,
  maintainx_asset_id TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_by TEXT,
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cr_station_notes_open
  ON cr_station_notes (station_id, note_kind, status)
  WHERE status IN ('Open', 'Monitoring');

-- ACT items (long-term / short-term)
CREATE TABLE IF NOT EXISTS cr_act_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  unit_id UUID REFERENCES cr_units(id),
  horizon TEXT NOT NULL CHECK (horizon IN ('short', 'long')),
  title TEXT NOT NULL,
  details TEXT,
  urgency TEXT NOT NULL DEFAULT 'Normal'
    CHECK (urgency IN ('Normal', 'Attention', 'Urgent')),
  status TEXT NOT NULL DEFAULT 'Open'
    CHECK (status IN ('Open', 'In Progress', 'Completed', 'Cancelled')),
  owner_email TEXT,
  due_at TIMESTAMPTZ,
  linked_board_id UUID REFERENCES cr_board_items(id),
  linked_task_id UUID REFERENCES cr_tasks(id),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_by TEXT,
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cr_act_open
  ON cr_act_items (station_id, horizon, status)
  WHERE status IN ('Open', 'In Progress');

-- Important calendar dates
CREATE TABLE IF NOT EXISTS cr_important_dates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID REFERENCES cr_stations(id),
  title TEXT NOT NULL,
  event_date DATE NOT NULL,
  ends_on DATE,
  category TEXT NOT NULL DEFAULT 'operations',
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cr_important_dates_range
  ON cr_important_dates (event_date, ends_on);

-- Coverage requests (distinct from shift swaps)
CREATE TABLE IF NOT EXISTS cr_coverage_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  work_date DATE NOT NULL,
  shift_window TEXT NOT NULL DEFAULT 'day'
    CHECK (shift_window IN ('day', 'night', 'custom')),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  requested_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'declined', 'cancelled', 'filled')),
  covered_by_email TEXT,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cr_coverage_station_date
  ON cr_coverage_requests (station_id, work_date, status);

-- Station roster / supervisor configuration (provisioned identities only)
CREATE TABLE IF NOT EXISTS cr_station_roster (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL REFERENCES cr_stations(id) ON DELETE CASCADE,
  employee_email TEXT NOT NULL,
  roster_role TEXT NOT NULL
    CHECK (roster_role IN ('operator', 'supervisor', 'relief', 'observer')),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (station_id, employee_email, roster_role)
);
CREATE INDEX IF NOT EXISTS idx_cr_station_roster_email
  ON cr_station_roster (employee_email) WHERE active;

-- Log filter helper indexes
CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_customer
  ON cr_shift_logs (station_id, lower(COALESCE(customer_name, '')));
CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_location
  ON cr_shift_logs (station_id, lower(COALESCE(location_label, '')));
CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_category_label
  ON cr_shift_logs (station_id, category);

COMMIT;
