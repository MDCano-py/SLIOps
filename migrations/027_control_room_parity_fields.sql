-- 027_control_room_parity_fields.sql
-- Remaining shift-log reference fields (additive).

BEGIN;

ALTER TABLE cr_shift_logs
  ADD COLUMN IF NOT EXISTS requires_ack BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS shift_period TEXT
    CHECK (shift_period IS NULL OR shift_period IN ('Day', 'Night')),
  ADD COLUMN IF NOT EXISTS start_time TIME,
  ADD COLUMN IF NOT EXISTS end_time TIME;

CREATE INDEX IF NOT EXISTS idx_cr_shift_logs_requires_ack
  ON cr_shift_logs (station_id, requires_ack)
  WHERE requires_ack = true;

ALTER TABLE cr_board_items
  ADD COLUMN IF NOT EXISTS item_type TEXT
    CHECK (item_type IS NULL OR item_type IN ('deviation', 'instruction', 'general')),
  ADD COLUMN IF NOT EXISTS affected_units JSONB NOT NULL DEFAULT '[]'::jsonb;

-- SOP category catalog (entry categories already use cr_log_categories)
CREATE TABLE IF NOT EXISTS cr_sop_categories (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 100,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO cr_sop_categories (key, label, sort_order) VALUES
  ('operations', 'Operations', 10),
  ('safety', 'Safety', 20),
  ('maintenance', 'Maintenance', 30),
  ('process', 'Process', 40),
  ('other', 'Other', 90)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE cr_sop_documents
  ADD COLUMN IF NOT EXISTS external_link TEXT;

COMMIT;
