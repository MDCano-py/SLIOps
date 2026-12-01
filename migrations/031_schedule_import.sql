-- 031_schedule_import.sql
-- Schedule import provenance, aliases, shift templates, assignment source tracking.
-- Additive. Transaction wrappers stripped by migrate.js runner.

-- Provenance columns on existing schedule assignments (nullable; historical rows stay valid).
ALTER TABLE cr_schedule_assignments
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS import_batch_id UUID,
  ADD COLUMN IF NOT EXISTS natural_key TEXT,
  ADD COLUMN IF NOT EXISTS shift_label TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_hours NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'published',
  ADD COLUMN IF NOT EXISTS superseded_by UUID,
  ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_cr_schedule_natural_key
  ON cr_schedule_assignments (natural_key) WHERE natural_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cr_schedule_import_batch
  ON cr_schedule_assignments (import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cr_schedule_status
  ON cr_schedule_assignments (status, work_date);

COMMENT ON COLUMN cr_schedule_assignments.source IS
  'manual | excel_import | csv_import | shift_swap | supervisor_correction | historical_import';
COMMENT ON COLUMN cr_schedule_assignments.status IS
  'published | historical | cancelled | superseded';

CREATE TABLE IF NOT EXISTS cr_schedule_import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  original_filename TEXT NOT NULL,
  content_type TEXT,
  byte_size INT,
  sha256 TEXT NOT NULL,
  object_key TEXT,
  worksheet_name TEXT,
  header_row INT NOT NULL DEFAULT 1,
  schedule_format TEXT NOT NULL DEFAULT 'row',
  mapping_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  timezone TEXT NOT NULL DEFAULT 'America/Chicago',
  mode TEXT NOT NULL DEFAULT 'append',
  scope_station_id UUID REFERENCES cr_stations(id),
  scope_date_from DATE,
  scope_date_to DATE,
  status TEXT NOT NULL DEFAULT 'uploaded',
  validation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  preview_json JSONB,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_by TEXT NOT NULL,
  published_by TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Same active file cannot be published twice without explicit cancel/supersede.
CREATE UNIQUE INDEX IF NOT EXISTS idx_cr_schedule_import_sha_active
  ON cr_schedule_import_batches (sha256)
  WHERE status IN ('uploaded','configured','validated','previewed','publishing','published');

CREATE TABLE IF NOT EXISTS cr_schedule_import_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES cr_schedule_import_batches(id) ON DELETE CASCADE,
  source_sheet TEXT,
  source_row INT,
  source_col TEXT,
  raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  normalized_json JSONB,
  match_status TEXT NOT NULL DEFAULT 'pending',
  validation_status TEXT NOT NULL DEFAULT 'pending',
  error_code TEXT,
  error_message TEXT,
  warning_message TEXT,
  resulting_assignment_id UUID REFERENCES cr_schedule_assignments(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cr_schedule_import_rows_batch
  ON cr_schedule_import_rows (batch_id);

CREATE TABLE IF NOT EXISTS cr_schedule_import_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  schedule_format TEXT NOT NULL DEFAULT 'row',
  mapping_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  timezone TEXT NOT NULL DEFAULT 'America/Chicago',
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS cr_employee_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alias_normalized TEXT NOT NULL,
  alias_display TEXT NOT NULL,
  employee_email TEXT NOT NULL,
  employee_user_id TEXT,
  approved_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (alias_normalized)
);

CREATE TABLE IF NOT EXISTS cr_station_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alias_normalized TEXT NOT NULL,
  alias_display TEXT NOT NULL,
  station_id UUID NOT NULL REFERENCES cr_stations(id) ON DELETE CASCADE,
  approved_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (alias_normalized)
);

CREATE TABLE IF NOT EXISTS cr_shift_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role_context TEXT,
  local_start TIME,
  local_end TIME,
  overnight BOOLEAN NOT NULL DEFAULT false,
  unpaid_break_minutes INT NOT NULL DEFAULT 0,
  applicable_days INT[] NOT NULL DEFAULT ARRAY[1,2,3,4,5,6,7],
  station_id UUID REFERENCES cr_stations(id),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO cr_shift_templates (key, name, role_context, local_start, local_end, overnight, created_by)
VALUES
  ('day', 'Day', 'operator', '06:00', '18:00', false, 'system'),
  ('night', 'Night', 'operator', '18:00', '06:00', true, 'system'),
  ('driver', 'Driver', 'driver', '06:00', '18:00', false, 'system'),
  ('training', 'Training', 'operator', '08:00', '17:00', false, 'system'),
  ('coverage', 'Coverage', 'operator', NULL, NULL, false, 'system')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS cr_schedule_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id UUID NOT NULL REFERENCES cr_schedule_assignments(id) ON DELETE CASCADE,
  revision_no INT NOT NULL,
  previous_json JSONB,
  new_json JSONB NOT NULL,
  changed_by TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  reason TEXT,
  import_batch_id UUID REFERENCES cr_schedule_import_batches(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (assignment_id, revision_no)
);

-- Link assignment provenance to batches when present.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cr_schedule_assignments_import_batch_fkey'
  ) THEN
    ALTER TABLE cr_schedule_assignments
      ADD CONSTRAINT cr_schedule_assignments_import_batch_fkey
      FOREIGN KEY (import_batch_id) REFERENCES cr_schedule_import_batches(id)
      ON DELETE SET NULL;
  END IF;
EXCEPTION WHEN others THEN
  RAISE NOTICE 'import_batch FK skipped: %', SQLERRM;
END $$;
