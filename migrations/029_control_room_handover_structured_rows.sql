-- 029_control_room_handover_structured_rows.sql
-- Structured handover work-order rows and per-unit condition rows.
-- Snapshot columns preserve historical labels when mappings/names change.
-- Additive. Wrapped in a single transaction.

BEGIN;

CREATE TABLE IF NOT EXISTS cr_handover_work_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handover_id UUID NOT NULL REFERENCES cr_handovers(id) ON DELETE CASCADE,
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  sort_order INT NOT NULL DEFAULT 0,
  wo_number TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  maintainx_wo_id TEXT,
  maintainx_wo_label_snapshot TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cr_handover_work_orders_handover
  ON cr_handover_work_orders (handover_id, sort_order);

CREATE TABLE IF NOT EXISTS cr_handover_unit_conditions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handover_id UUID NOT NULL REFERENCES cr_handovers(id) ON DELETE CASCADE,
  station_id UUID NOT NULL REFERENCES cr_stations(id),
  sort_order INT NOT NULL DEFAULT 0,
  unit_id UUID REFERENCES cr_units(id) ON DELETE SET NULL,
  unit_name_snapshot TEXT NOT NULL DEFAULT '',
  maintainx_asset_id TEXT,
  maintainx_asset_label_snapshot TEXT,
  fluffed TEXT NOT NULL DEFAULT '',
  oberlin TEXT NOT NULL DEFAULT '',
  bypasses TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cr_handover_unit_conditions_handover
  ON cr_handover_unit_conditions (handover_id, sort_order);

COMMIT;
