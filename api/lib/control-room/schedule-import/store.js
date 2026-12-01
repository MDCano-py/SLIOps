'use strict';

const crypto = require('crypto');
const { Pool } = require('pg');
const { resolvePgSsl } = require('../../hub/db/pg-ssl');

let pool;
function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) {
      const err = new Error('DATABASE_URL required for schedule import');
      err.status = 503;
      err.code = 'DB_UNAVAILABLE';
      throw err;
    }
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: resolvePgSsl(process.env.DATABASE_URL),
      max: 4,
    });
  }
  return pool;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function withClient(fn) {
  const p = getPool();
  const c = await p.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

async function createBatch(fields) {
  return withClient(async (c) => {
    const r = await c.query(
      `INSERT INTO cr_schedule_import_batches (
         original_filename, content_type, byte_size, sha256, object_key,
         worksheet_name, header_row, schedule_format, mapping_json, timezone,
         mode, scope_station_id, scope_date_from, scope_date_to, status, imported_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,'uploaded',$15)
       RETURNING *`,
      [
        fields.original_filename,
        fields.content_type || null,
        fields.byte_size || null,
        fields.sha256,
        fields.object_key || null,
        fields.worksheet_name || null,
        fields.header_row || 1,
        fields.schedule_format || 'row',
        JSON.stringify(fields.mapping_json || {}),
        fields.timezone || 'America/Chicago',
        fields.mode || 'append',
        fields.scope_station_id || null,
        fields.scope_date_from || null,
        fields.scope_date_to || null,
        fields.imported_by,
      ]
    );
    return r.rows[0];
  });
}

async function findActiveBatchBySha(sha) {
  const r = await getPool().query(
    `SELECT * FROM cr_schedule_import_batches
     WHERE sha256=$1 AND status IN ('uploaded','configured','validated','previewed','publishing','published')
     ORDER BY created_at DESC LIMIT 1`,
    [sha]
  );
  return r.rows[0] || null;
}

async function getBatch(id) {
  const r = await getPool().query(`SELECT * FROM cr_schedule_import_batches WHERE id=$1`, [id]);
  return r.rows[0] || null;
}

async function updateBatch(id, patch) {
  const r = await getPool().query(
    `UPDATE cr_schedule_import_batches SET
       worksheet_name=COALESCE($2, worksheet_name),
       header_row=COALESCE($3, header_row),
       schedule_format=COALESCE($4, schedule_format),
       mapping_json=COALESCE($5::jsonb, mapping_json),
       timezone=COALESCE($6, timezone),
       mode=COALESCE($7, mode),
       scope_station_id=COALESCE($8, scope_station_id),
       scope_date_from=COALESCE($9, scope_date_from),
       scope_date_to=COALESCE($10, scope_date_to),
       status=COALESCE($11, status),
       validation_json=COALESCE($12::jsonb, validation_json),
       preview_json=COALESCE($13::jsonb, preview_json),
       summary_json=COALESCE($14::jsonb, summary_json),
       published_by=COALESCE($15, published_by),
       published_at=COALESCE($16::timestamptz, published_at),
       object_key=COALESCE($17, object_key),
       updated_at=now()
     WHERE id=$1 RETURNING *`,
    [
      id,
      patch.worksheet_name ?? null,
      patch.header_row ?? null,
      patch.schedule_format ?? null,
      patch.mapping_json != null ? JSON.stringify(patch.mapping_json) : null,
      patch.timezone ?? null,
      patch.mode ?? null,
      patch.scope_station_id ?? null,
      patch.scope_date_from ?? null,
      patch.scope_date_to ?? null,
      patch.status ?? null,
      patch.validation_json != null ? JSON.stringify(patch.validation_json) : null,
      patch.preview_json != null ? JSON.stringify(patch.preview_json) : null,
      patch.summary_json != null ? JSON.stringify(patch.summary_json) : null,
      patch.published_by ?? null,
      patch.published_at ?? null,
      patch.object_key ?? null,
    ]
  );
  return r.rows[0] || null;
}

async function replaceBatchRows(batchId, rows) {
  return withClient(async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(`DELETE FROM cr_schedule_import_rows WHERE batch_id=$1`, [batchId]);
      for (const row of rows) {
        await c.query(
          `INSERT INTO cr_schedule_import_rows (
             batch_id, source_sheet, source_row, source_col, raw_json, normalized_json,
             match_status, validation_status, error_code, error_message, warning_message
           ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11)`,
          [
            batchId,
            row.source_sheet || null,
            row.source_row || null,
            row.source_col || null,
            JSON.stringify(row.raw || {}),
            row.normalized ? JSON.stringify(row.normalized) : null,
            row.match_status || 'pending',
            row.validation_status || 'pending',
            row.errors?.[0]?.code || null,
            row.errors?.map((e) => e.message).join('; ') || null,
            row.warnings?.join('; ') || null,
          ]
        );
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
  });
}

async function listBatches({ limit = 50 } = {}) {
  const r = await getPool().query(
    `SELECT id, original_filename, sha256, status, mode, scope_date_from, scope_date_to,
            imported_by, published_by, published_at, created_at, summary_json, byte_size
     FROM cr_schedule_import_batches
     ORDER BY created_at DESC LIMIT $1`,
    [Math.min(Number(limit) || 50, 200)]
  );
  return r.rows;
}

async function saveImportTemplate({ name, schedule_format, mapping_json, timezone, created_by }) {
  const r = await getPool().query(
    `INSERT INTO cr_schedule_import_templates (name, schedule_format, mapping_json, timezone, created_by)
     VALUES ($1,$2,$3::jsonb,$4,$5)
     ON CONFLICT (name) DO UPDATE SET
       schedule_format=EXCLUDED.schedule_format,
       mapping_json=EXCLUDED.mapping_json,
       timezone=EXCLUDED.timezone,
       updated_at=now(),
       active=true
     RETURNING *`,
    [name, schedule_format || 'row', JSON.stringify(mapping_json || {}), timezone || 'America/Chicago', created_by]
  );
  return r.rows[0];
}

async function listImportTemplates() {
  const r = await getPool().query(
    `SELECT * FROM cr_schedule_import_templates WHERE active=true ORDER BY name`
  );
  return r.rows;
}

async function saveEmployeeAlias({ alias_display, employee_email, employee_user_id, approved_by }) {
  const alias_normalized = String(alias_display || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const r = await getPool().query(
    `INSERT INTO cr_employee_aliases (alias_normalized, alias_display, employee_email, employee_user_id, approved_by)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (alias_normalized) DO UPDATE SET
       employee_email=EXCLUDED.employee_email,
       employee_user_id=EXCLUDED.employee_user_id,
       approved_by=EXCLUDED.approved_by
     RETURNING *`,
    [alias_normalized, alias_display, String(employee_email).toLowerCase(), employee_user_id || null, approved_by]
  );
  return r.rows[0];
}

async function saveStationAlias({ alias_display, station_id, approved_by }) {
  const alias_normalized = String(alias_display || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const r = await getPool().query(
    `INSERT INTO cr_station_aliases (alias_normalized, alias_display, station_id, approved_by)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (alias_normalized) DO UPDATE SET
       station_id=EXCLUDED.station_id,
       approved_by=EXCLUDED.approved_by
     RETURNING *`,
    [alias_normalized, alias_display, station_id, approved_by]
  );
  return r.rows[0];
}

async function listShiftTemplates() {
  const r = await getPool().query(`SELECT * FROM cr_shift_templates ORDER BY name`);
  return r.rows;
}

async function upsertShiftTemplate(input) {
  const r = await getPool().query(
    `INSERT INTO cr_shift_templates (
       key, name, role_context, local_start, local_end, overnight, unpaid_break_minutes,
       applicable_days, station_id, active, created_by
     ) VALUES ($1,$2,$3,$4::time,$5::time,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (key) DO UPDATE SET
       name=EXCLUDED.name,
       role_context=EXCLUDED.role_context,
       local_start=EXCLUDED.local_start,
       local_end=EXCLUDED.local_end,
       overnight=EXCLUDED.overnight,
       unpaid_break_minutes=EXCLUDED.unpaid_break_minutes,
       applicable_days=EXCLUDED.applicable_days,
       station_id=EXCLUDED.station_id,
       active=EXCLUDED.active,
       updated_at=now()
     RETURNING *`,
    [
      input.key,
      input.name,
      input.role_context || null,
      input.local_start || null,
      input.local_end || null,
      !!input.overnight,
      Number(input.unpaid_break_minutes || 0),
      input.applicable_days || [1, 2, 3, 4, 5, 6, 7],
      input.station_id || null,
      input.active !== false,
      input.created_by,
    ]
  );
  return r.rows[0];
}

module.exports = {
  getPool,
  sha256,
  withClient,
  createBatch,
  findActiveBatchBySha,
  getBatch,
  updateBatch,
  replaceBatchRows,
  listBatches,
  saveImportTemplate,
  listImportTemplates,
  saveEmployeeAlias,
  saveStationAlias,
  listShiftTemplates,
  upsertShiftTemplate,
};
