-- Additive, domain-driven fields for the integrated Control Room and operator-selected categories.
-- Operators choose from approved active categories; supervisors can add categories through Operations setup.
ALTER TABLE cr_shift_logs ADD COLUMN IF NOT EXISTS customer_name TEXT;
ALTER TABLE cr_shift_logs ADD COLUMN IF NOT EXISTS location_label TEXT;
ALTER TABLE cr_board_items ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false;
-- Existing category values in 015 and 021 are present in cr_log_categories.
-- Avoid fixed hard-coded CHECK constraints that prevent approved custom categories.
ALTER TABLE cr_shift_logs DROP CONSTRAINT IF EXISTS cr_shift_logs_category_check;
ALTER TABLE cr_board_items DROP CONSTRAINT IF EXISTS cr_board_items_category_check;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='cr_shift_logs_category_fkey') THEN
   ALTER TABLE cr_shift_logs ADD CONSTRAINT cr_shift_logs_category_fkey FOREIGN KEY(category)
     REFERENCES cr_log_categories(label);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='cr_board_items_category_fkey') THEN
   ALTER TABLE cr_board_items ADD CONSTRAINT cr_board_items_category_fkey FOREIGN KEY(category)
     REFERENCES cr_log_categories(label);
 END IF;
END $$;
