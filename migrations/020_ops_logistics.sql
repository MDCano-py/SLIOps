-- Additive operational logistics tables; NO seeded sites, users, drivers, or test data.
-- Numbered 020 to avoid collision with Control Room 015 and later migrations.
CREATE TABLE IF NOT EXISTS ops_log_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sha256 TEXT NOT NULL UNIQUE,
  source_name TEXT NOT NULL,
  imported_by TEXT NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  row_count INTEGER NOT NULL CHECK(row_count BETWEEN 1 AND 10000),
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE IF NOT EXISTS ops_log_site_readings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id UUID NOT NULL REFERENCES ops_log_imports(id),
  site_key TEXT NOT NULL,
  site TEXT NOT NULL,
  customer TEXT,
  state TEXT,
  chemical TEXT NOT NULL CHECK (chemical IN ('N100','S200','S300','PC','MEDIA')),
  capacity_gal NUMERIC(14,2) NOT NULL CHECK(capacity_gal>0),
  current_gal NUMERIC(14,2) NOT NULL CHECK(current_gal>=0 AND current_gal<=capacity_gal),
  avg_daily_gal NUMERIC(14,3) CHECK(avg_daily_gal>=0),
  measured_at TIMESTAMPTZ,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  UNIQUE(import_id,site_key,chemical)
);
CREATE INDEX IF NOT EXISTS ops_log_readings_lookup ON ops_log_site_readings(site_key, chemical,import_id);
CREATE TABLE IF NOT EXISTS ops_log_assignments (
  service_date DATE NOT NULL,
  assignment_kind TEXT NOT NULL CHECK (assignment_kind IN ('driver','operator')),
  user_email TEXT NOT NULL,
  display_name TEXT,
  assigned_by TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(service_date,assignment_kind,user_email)
);
CREATE TABLE IF NOT EXISTS ops_log_plans (
  week_start DATE PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  version INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  published_by TEXT,
  publication_manifest JSONB
);
CREATE TABLE IF NOT EXISTS ops_log_stops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start DATE NOT NULL REFERENCES ops_log_plans(week_start) ON DELETE CASCADE,
  service_date DATE NOT NULL,
  site_key TEXT NOT NULL,
  site TEXT NOT NULL,
  customer TEXT,
  chemical TEXT NOT NULL CHECK(chemical IN ('N100','S200','S300','PC','MEDIA')),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  uom TEXT NOT NULL CHECK (uom IN ('tote','pallet','gallon')),
  note TEXT
);
CREATE INDEX IF NOT EXISTS ops_log_stops_date ON ops_log_stops(service_date);
CREATE TABLE IF NOT EXISTS ops_log_audit (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  week_start DATE,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  happened_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
