-- 025_maintainx_inventory.sql
-- MaintainX inventory mirror + WOS operational mapping (additive).
-- Does not replace cr_stations / cr_units UUIDs. Does not delete operational history.

-- Transaction boundaries are owned by scripts/db/migrate.js (DDL + ledger atomic).

CREATE TABLE IF NOT EXISTS mx_sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  resource_type TEXT NOT NULL CHECK (resource_type IN ('locations', 'assets', 'full')),
  mode TEXT NOT NULL DEFAULT 'full' CHECK (mode IN ('full', 'incremental', 'discovery')),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'cancelled')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  pages_fetched INT NOT NULL DEFAULT 0,
  records_seen INT NOT NULL DEFAULT 0,
  records_upserted INT NOT NULL DEFAULT 0,
  records_unchanged INT NOT NULL DEFAULT 0,
  duplicates_skipped INT NOT NULL DEFAULT 0,
  missing_parents INT NOT NULL DEFAULT 0,
  hierarchy_cycles INT NOT NULL DEFAULT 0,
  error_summary TEXT,
  diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
  triggered_by TEXT,
  CONSTRAINT mx_sync_runs_pages_nonneg CHECK (pages_fetched >= 0),
  CONSTRAINT mx_sync_runs_seen_nonneg CHECK (records_seen >= 0)
);

CREATE INDEX IF NOT EXISTS idx_mx_sync_runs_org_started
  ON mx_sync_runs (org_scope, started_at DESC);

CREATE TABLE IF NOT EXISTS mx_sync_checkpoints (
  org_scope TEXT NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('locations', 'assets')),
  last_attempted_at TIMESTAMPTZ,
  last_succeeded_at TIMESTAMPTZ,
  last_cursor TEXT,
  last_full_sync_at TIMESTAMPTZ,
  last_incremental_at TIMESTAMPTZ,
  last_run_id UUID REFERENCES mx_sync_runs(id) ON DELETE SET NULL,
  stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  stale BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_scope, resource_type)
);

CREATE TABLE IF NOT EXISTS mx_locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  mx_location_id TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT,
  description TEXT,
  parent_mx_location_id TEXT,
  external_id TEXT,
  mx_created_at TIMESTAMPTZ,
  mx_updated_at TIMESTAMPTZ,
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  missing_from_upstream BOOLEAN NOT NULL DEFAULT false,
  missing_detected_at TIMESTAMPTZ,
  UNIQUE (org_scope, mx_location_id)
);

CREATE INDEX IF NOT EXISTS idx_mx_locations_parent
  ON mx_locations (org_scope, parent_mx_location_id);
CREATE INDEX IF NOT EXISTS idx_mx_locations_name
  ON mx_locations (org_scope, lower(name));
CREATE INDEX IF NOT EXISTS idx_mx_locations_missing
  ON mx_locations (org_scope, missing_from_upstream)
  WHERE missing_from_upstream = true;

CREATE TABLE IF NOT EXISTS mx_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  mx_asset_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  parent_mx_asset_id TEXT,
  mx_location_id TEXT,
  criticality_id TEXT,
  serial_number TEXT,
  external_id TEXT,
  creator_id TEXT,
  mx_created_at TIMESTAMPTZ,
  mx_updated_at TIMESTAMPTZ,
  status_label TEXT,
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  missing_from_upstream BOOLEAN NOT NULL DEFAULT false,
  missing_detected_at TIMESTAMPTZ,
  UNIQUE (org_scope, mx_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_mx_assets_location
  ON mx_assets (org_scope, mx_location_id);
CREATE INDEX IF NOT EXISTS idx_mx_assets_parent
  ON mx_assets (org_scope, parent_mx_asset_id);
CREATE INDEX IF NOT EXISTS idx_mx_assets_name
  ON mx_assets (org_scope, lower(name));
CREATE INDEX IF NOT EXISTS idx_mx_assets_missing
  ON mx_assets (org_scope, missing_from_upstream)
  WHERE missing_from_upstream = true;

-- Suggested / approved WOS station mappings from MaintainX locations.
CREATE TABLE IF NOT EXISTS mx_station_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  mx_location_id TEXT NOT NULL,
  mapping_role TEXT NOT NULL DEFAULT 'operating_location'
    CHECK (mapping_role IN ('customer', 'operating_location', 'nested_location', 'other')),
  classification_source TEXT NOT NULL DEFAULT 'manual'
    CHECK (classification_source IN ('manual', 'suggested', 'bulk')),
  classification_reason TEXT,
  status TEXT NOT NULL DEFAULT 'approved'
    CHECK (status IN ('suggested', 'approved', 'excluded', 'conflict')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  excluded_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_scope, mx_location_id, station_id)
);

CREATE INDEX IF NOT EXISTS idx_mx_station_mappings_station
  ON mx_station_mappings (station_id, status);
CREATE INDEX IF NOT EXISTS idx_mx_station_mappings_location
  ON mx_station_mappings (org_scope, mx_location_id);

-- Suggested / approved WOS unit mappings from MaintainX assets.
CREATE TABLE IF NOT EXISTS mx_unit_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  unit_id UUID NOT NULL REFERENCES cr_units(id),
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  mx_asset_id TEXT NOT NULL,
  mapping_role TEXT NOT NULL DEFAULT 'production_unit'
    CHECK (mapping_role IN ('production_unit', 'equipment_component', 'other')),
  classification_source TEXT NOT NULL DEFAULT 'manual'
    CHECK (classification_source IN ('manual', 'suggested', 'bulk')),
  classification_reason TEXT,
  status TEXT NOT NULL DEFAULT 'approved'
    CHECK (status IN ('suggested', 'approved', 'excluded', 'conflict')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  excluded_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_scope, mx_asset_id, unit_id)
);

CREATE INDEX IF NOT EXISTS idx_mx_unit_mappings_unit
  ON mx_unit_mappings (unit_id, status);
CREATE INDEX IF NOT EXISTS idx_mx_unit_mappings_asset
  ON mx_unit_mappings (org_scope, mx_asset_id);
CREATE INDEX IF NOT EXISTS idx_mx_unit_mappings_station
  ON mx_unit_mappings (station_id, status);

CREATE TABLE IF NOT EXISTS mx_inventory_exclusions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  resource_type TEXT NOT NULL CHECK (resource_type IN ('location', 'asset')),
  mx_resource_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_scope, resource_type, mx_resource_id)
);

CREATE TABLE IF NOT EXISTS mx_mapping_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_scope TEXT NOT NULL DEFAULT 'default',
  action TEXT NOT NULL,
  mapping_type TEXT NOT NULL CHECK (mapping_type IN ('station', 'unit', 'exclusion', 'sync')),
  mapping_id UUID,
  station_id UUID,
  unit_id UUID,
  mx_location_id TEXT,
  mx_asset_id TEXT,
  actor_email TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mx_mapping_audit_created
  ON mx_mapping_audit (created_at DESC);

-- Extend existing site identity links without competing authority.
ALTER TABLE ops_site_identity_links
  ADD COLUMN IF NOT EXISTS mx_location_id TEXT,
  ADD COLUMN IF NOT EXISTS org_scope TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_ops_site_identity_mx_location
  ON ops_site_identity_links (org_scope, mx_location_id)
  WHERE mx_location_id IS NOT NULL;

-- Control-room readiness helper view (read-only convenience).
CREATE OR REPLACE VIEW mx_control_room_readiness AS
SELECT
  s.id AS station_id,
  s.key AS station_key,
  s.name AS station_name,
  s.active AS station_active,
  COUNT(DISTINCT CASE WHEN m.status = 'approved' THEN m.mx_location_id END) AS approved_location_count,
  COUNT(DISTINCT CASE WHEN u.status = 'approved' THEN u.mx_asset_id END) AS approved_asset_count,
  COUNT(DISTINCT un.id) FILTER (WHERE un.active) AS active_unit_count
FROM cr_stations s
LEFT JOIN mx_station_mappings m ON m.station_id = s.id
LEFT JOIN cr_units un ON un.station_id = s.id
LEFT JOIN mx_unit_mappings u ON u.station_id = s.id
GROUP BY s.id, s.key, s.name, s.active;
