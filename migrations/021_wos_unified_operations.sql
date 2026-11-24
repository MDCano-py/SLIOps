-- WOS 021: additive integration on top of 015 Control Room and 020 logistics.
-- No fake users/stations, no industrial device writes, no replacement task tables.
-- Apply only after verifying actual live migration lineage and backup.
CREATE TABLE IF NOT EXISTS ops_platform_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_platform_events_resource ON ops_platform_events(resource_type,resource_id,occurred_at DESC);

CREATE TABLE IF NOT EXISTS cr_log_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- These are user-approved category names, not demo content or user accounts.
INSERT INTO cr_log_categories(key,label) VALUES
 ('operations','Operations'),('maintenance','Maintenance'),('safety','Safety'),
 ('process','Process'),('communication','Communication'),('other','Other'),
 ('ops-preventable','Ops Preventable'),('non-prev-sd','Non-Prev SD'),
 ('field-note','Field Note'),('customer-note','Customer Note'),
 ('work-order','Work Order'),('shift-change','Shift Change')
ON CONFLICT(key) DO NOTHING;
-- Keep existing records valid while supporting operator-selected new values.
DO $$ BEGIN
 IF to_regclass('public.cr_shift_logs') IS NOT NULL THEN
   ALTER TABLE cr_shift_logs DROP CONSTRAINT IF EXISTS cr_shift_logs_category_check;
   ALTER TABLE cr_shift_logs ADD CONSTRAINT cr_shift_logs_category_check
     CHECK (category IN ('Operations','Maintenance','Safety','Process','Communication','Other',
       'Ops Preventable','Non-Prev SD','Field Note','Customer Note','Work Order','Shift Change'));
 END IF;
 IF to_regclass('public.cr_board_items') IS NOT NULL THEN
   ALTER TABLE cr_board_items DROP CONSTRAINT IF EXISTS cr_board_items_category_check;
   ALTER TABLE cr_board_items ADD CONSTRAINT cr_board_items_category_check
     CHECK (category IN ('Operations','Maintenance','Safety','Process','Communication','Other',
       'Ops Preventable','Non-Prev SD','Field Note','Customer Note','Work Order','Shift Change'));
 END IF;
END $$;

CREATE TABLE IF NOT EXISTS cr_shift_swap_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id UUID NOT NULL REFERENCES cr_schedule_assignments(id),
  requested_by TEXT NOT NULL,
  proposed_operator_email TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'requested'
    CHECK (state IN ('requested','accepted','declined','approved','rejected','cancelled')),
  version INTEGER NOT NULL DEFAULT 0,
  accepted_by TEXT,
  accepted_at TIMESTAMPTZ,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cr_swap_active_assignment
 ON cr_shift_swap_requests(assignment_id) WHERE state IN ('requested','accepted');
CREATE INDEX IF NOT EXISTS idx_cr_swap_state ON cr_shift_swap_requests(state,created_at DESC);

CREATE TABLE IF NOT EXISTS cr_sop_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID REFERENCES cr_stations(id),
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Operations',
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','retired')),
  current_version INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cr_sop_versions (
  sop_id UUID NOT NULL REFERENCES cr_sop_documents(id),
  version INTEGER NOT NULL CHECK(version>0),
  body_text TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  published_by TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(sop_id,version)
);
CREATE TABLE IF NOT EXISTS cr_sop_acknowledgements (
  sop_id UUID NOT NULL REFERENCES cr_sop_documents(id),
  version INTEGER NOT NULL,
  user_email TEXT NOT NULL,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(sop_id,version,user_email),
  FOREIGN KEY(sop_id,version) REFERENCES cr_sop_versions(sop_id,version)
);

CREATE TABLE IF NOT EXISTS cr_handover_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handover_id UUID NOT NULL REFERENCES cr_handovers(id),
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes>0 AND size_bytes<=5242880),
  sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL DEFAULT 'pending' CHECK(scan_status IN ('pending','clean','blocked')),
  uploaded_by TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops_site_identity_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_key TEXT NOT NULL UNIQUE,
  station_id UUID REFERENCES cr_stations(id),
  maintainx_asset_id TEXT,
  ignition_source_id TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/Chicago',
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops_platform_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_type TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT,
  engine TEXT NOT NULL,
  ruleset_version TEXT NOT NULL,
  inputs_hash TEXT NOT NULL,
  conclusion JSONB NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  evaluated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ops_decisions_source ON ops_platform_decisions(source_type,source_id,created_at DESC);
