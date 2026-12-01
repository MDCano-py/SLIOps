-- 030_integrity_hardening.sql
-- P0 integrity: shift currentness helpers, station location links,
-- integration dispatch eligibility, sync lease support.
-- Additive. Transaction wrappers stripped by migrate.js runner.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Prevent overlapping active shifts per station (GiST exclusion).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cr_shifts_no_overlap_active'
  ) THEN
    ALTER TABLE cr_shifts
      ADD CONSTRAINT cr_shifts_no_overlap_active
      EXCLUDE USING gist (
        station_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
      )
      WHERE (status = 'active');
  END IF;
EXCEPTION
  WHEN undefined_object THEN
    -- btree_gist unavailable: skip constraint; application advisory locks remain.
    NULL;
  WHEN others THEN
    RAISE NOTICE 'cr_shifts_no_overlap_active skipped: %', SQLERRM;
END $$;

-- Multiple MaintainX locations may map to one operational station / logistics site.
CREATE TABLE IF NOT EXISTS ops_station_location_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id UUID NOT NULL REFERENCES cr_stations(id) ON DELETE CASCADE,
  site_key TEXT,
  mx_location_id TEXT,
  mx_location_name_snapshot TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (station_id, mx_location_id)
);
CREATE INDEX IF NOT EXISTS idx_ops_station_location_links_station
  ON ops_station_location_links (station_id) WHERE active;

-- Persistent integration dispatch eligibility (fail-closed for historical backlog).
CREATE TABLE IF NOT EXISTS integration_dispatch_policy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  destination TEXT NOT NULL DEFAULT 'n8n',
  cutover_at TIMESTAMPTZ NOT NULL,
  allow_new_events BOOLEAN NOT NULL DEFAULT true,
  allow_historical BOOLEAN NOT NULL DEFAULT false,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (destination)
);

CREATE TABLE IF NOT EXISTS integration_event_eligibility (
  event_id UUID PRIMARY KEY REFERENCES integration_events(id) ON DELETE CASCADE,
  eligible BOOLEAN NOT NULL DEFAULT false,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO integration_dispatch_policy (destination, cutover_at, allow_new_events, allow_historical, updated_by)
VALUES ('n8n', '2026-11-24T00:00:00Z', true, false, 'system')
ON CONFLICT (destination) DO NOTHING;

-- Sync lease / stale run recovery helper columns already exist on mx_sync_runs.
ALTER TABLE mx_sync_runs
  ADD COLUMN IF NOT EXISTS lease_holder TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
