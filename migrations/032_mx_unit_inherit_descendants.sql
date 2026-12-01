-- Additive: production-unit mappings may inherit descendant MaintainX assets
-- into station equipment selectors without creating per-component cr_units.

ALTER TABLE mx_unit_mappings
  ADD COLUMN IF NOT EXISTS inherit_descendants BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN mx_unit_mappings.inherit_descendants IS
  'When true and mapping_role=production_unit, valid MX descendant assets are selectable for the unit without individual mx_unit_mappings rows.';
