'use strict';

const path = require('path');
const {
  parseCsv,
  parseXlsxBuffer,
  rowsToObjects,
  parseMatrixRecords,
  detectDateRange,
  parseFlexibleDate,
} = require('./parse');
const { matchRecords } = require('./match');
const { validateMatchedRows } = require('./validate');
const {
  sha256,
  createBatch,
  findActiveBatchBySha,
  getBatch,
  updateBatch,
  replaceBatchRows,
  getPool,
} = require('./store');
const { publishBatch, cryptoFingerprint } = require('./publish');

const MAX_BYTES = 15 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
]);

function extOf(name) {
  return path.extname(String(name || '')).toLowerCase();
}

async function storeOriginalFile({ buffer, filename, sha, actorEmail, batchId }) {
  try {
    const storage = require('../../storage');
    const key = `archive/schedule-imports/${new Date().toISOString().slice(0, 10)}/${batchId}_${sha.slice(0, 12)}_${path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    await storage.putObject({
      key,
      body: buffer,
      contentType: extOf(filename) === '.csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      metadata: { imported_by: actorEmail, sha256: sha },
    });
    return key;
  } catch (err) {
    // Storage may be unavailable in local offline tests — retain checksum only.
    return null;
  }
}

async function uploadWorkbook({ buffer, filename, contentType, actorEmail }) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    const err = new Error('File buffer required');
    err.status = 400;
    throw err;
  }
  if (buffer.length === 0) {
    const err = new Error('Empty file');
    err.code = 'EMPTY_FILE';
    err.status = 400;
    throw err;
  }
  if (buffer.length > MAX_BYTES) {
    const err = new Error('File exceeds 15 MB limit');
    err.status = 400;
    err.code = 'FILE_TOO_LARGE';
    throw err;
  }
  const ext = extOf(filename);
  if (!['.csv', '.xlsx', '.xls'].includes(ext)) {
    const err = new Error('Only CSV or XLSX files are supported');
    err.status = 400;
    err.code = 'UNSUPPORTED_FILE';
    throw err;
  }
  if (ext === '.xls') {
    const err = new Error('Legacy .xls is not supported. Save as .xlsx or CSV.');
    err.status = 400;
    err.code = 'UNSUPPORTED_FILE';
    throw err;
  }
  if (contentType && !ALLOWED_MIME.has(String(contentType).split(';')[0].trim())) {
    // Soft check — browsers often send octet-stream
  }

  const digest = sha256(buffer);
  const existing = await findActiveBatchBySha(digest).catch(() => null);
  if (existing) {
    return {
      duplicate: true,
      batch: existing,
      message: 'This file was already uploaded. Review the previous import or cancel it before publishing again.',
    };
  }

  let parsed;
  if (ext === '.csv') {
    const rows = parseCsv(buffer.toString('utf8'));
    parsed = {
      kind: 'csv',
      worksheets: [{ name: 'Sheet1', rows, row_count: rows.length }],
      worksheet_names: ['Sheet1'],
    };
  } else {
    parsed = await parseXlsxBuffer(buffer);
  }

  const batch = await createBatch({
    original_filename: filename,
    content_type: contentType || null,
    byte_size: buffer.length,
    sha256: digest,
    imported_by: actorEmail,
    worksheet_name: parsed.worksheet_names[0],
  });

  const objectKey = await storeOriginalFile({
    buffer,
    filename,
    sha: digest,
    actorEmail,
    batchId: batch.id,
  });
  if (objectKey) await updateBatch(batch.id, { object_key: objectKey });

  // Stash parsed grid in preview_json temporarily (bounded).
  const previewWorksheets = parsed.worksheets.map((w) => ({
    name: w.name,
    row_count: w.row_count,
    sample: (w.rows || []).slice(0, 8),
  }));
  await updateBatch(batch.id, {
    status: 'uploaded',
    preview_json: {
      kind: parsed.kind,
      worksheets: previewWorksheets,
      // Full grids kept server-side in process cache keyed by batch — also embed for small files.
      _grids: parsed.worksheets.map((w) => ({ name: w.name, rows: w.rows })),
    },
  });

  const dateHints = [];
  for (const w of parsed.worksheets) {
    const flat = (w.rows || []).flat().slice(0, 200);
    for (const cell of flat) {
      const d = parseFlexibleDate(cell);
      if (d) dateHints.push(d);
    }
  }
  dateHints.sort();

  return {
    duplicate: false,
    batch: await getBatch(batch.id),
    upload: {
      filename,
      byte_size: buffer.length,
      sha256: digest,
      worksheets: parsed.worksheet_names,
      selected_worksheet: parsed.worksheet_names[0],
      detected_row_count: parsed.worksheets[0]?.row_count || 0,
      detected_date_range: dateHints.length ? { from: dateHints[0], to: dateHints[dateHints.length - 1] } : null,
    },
  };
}

function selectWorksheetGrid(batch, worksheetName) {
  const grids = batch.preview_json?._grids || [];
  const name = worksheetName || batch.worksheet_name || grids[0]?.name;
  const found = grids.find((g) => g.name === name) || grids[0];
  if (!found) {
    const err = new Error('Worksheet data unavailable; re-upload the file');
    err.status = 409;
    err.code = 'GRID_MISSING';
    throw err;
  }
  return found;
}

async function configureBatch(batchId, config, actorEmail) {
  const batch = await getBatch(batchId);
  if (!batch) {
    const err = new Error('Import batch not found');
    err.status = 404;
    throw err;
  }
  if (!['uploaded', 'configured', 'validated', 'previewed'].includes(batch.status)) {
    const err = new Error(`Batch status ${batch.status} cannot be reconfigured`);
    err.status = 409;
    throw err;
  }
  const mapping = {
    ...(batch.mapping_json || {}),
    ...(config.mapping || config.mapping_json || {}),
  };
  const updated = await updateBatch(batchId, {
    worksheet_name: config.worksheet_name || batch.worksheet_name,
    header_row: config.header_row || batch.header_row,
    schedule_format: config.schedule_format || batch.schedule_format || 'row',
    mapping_json: mapping,
    timezone: config.timezone || batch.timezone,
    mode: config.mode || batch.mode,
    scope_station_id: config.scope_station_id || mapping.default_station_id || null,
    status: 'configured',
  });

  const grid = selectWorksheetGrid(batch, updated.worksheet_name);
  let records;
  let headers = [];
  if ((updated.schedule_format || 'row') === 'matrix') {
    const matrix = parseMatrixRecords(grid.rows, {
      header_row: updated.header_row,
      employee_column_index: mapping.employee_column_index || 0,
      date_formats: mapping.date_formats || [],
      shift_code_map: mapping.shift_code_map || {},
    });
    records = matrix.records;
  } else {
    const obj = rowsToObjects(grid.rows, updated.header_row);
    headers = obj.headers;
    records = obj.records;
  }

  const range = detectDateRange(records);
  if (range) {
    await updateBatch(batchId, { scope_date_from: range.from, scope_date_to: range.to });
  }

  const sample = records.slice(0, 25);
  return {
    batch: await getBatch(batchId),
    headers,
    record_count: records.length,
    sample_records: sample,
    detected_date_range: range,
    configured_by: actorEmail,
  };
}

async function getRecordsForBatch(batch) {
  const grid = selectWorksheetGrid(batch, batch.worksheet_name);
  const mapping = batch.mapping_json || {};
  if ((batch.schedule_format || 'row') === 'matrix') {
    return parseMatrixRecords(grid.rows, {
      header_row: batch.header_row,
      employee_column_index: mapping.employee_column_index || 0,
      date_formats: mapping.date_formats || [],
      shift_code_map: mapping.shift_code_map || {},
    }).records;
  }
  return rowsToObjects(grid.rows, batch.header_row).records;
}

async function validateBatch(batchId) {
  const batch = await getBatch(batchId);
  if (!batch) {
    const err = new Error('Import batch not found');
    err.status = 404;
    throw err;
  }
  const records = await getRecordsForBatch(batch);
  const matched = await matchRecords({
    pool: getPool(),
    records,
    mapping: batch.mapping_json || {},
    timezone: batch.timezone,
    defaultStationId: batch.scope_station_id,
  });

  // Existing assignments in detected range
  let existing = [];
  try {
    const params = [];
    const clauses = [`COALESCE(status,'published') NOT IN ('cancelled','superseded')`];
    if (batch.scope_station_id) {
      params.push(batch.scope_station_id);
      clauses.push(`station_id=$${params.length}`);
    }
    if (batch.scope_date_from) {
      params.push(batch.scope_date_from);
      clauses.push(`work_date>=$${params.length}`);
    }
    if (batch.scope_date_to) {
      params.push(batch.scope_date_to);
      clauses.push(`work_date<=$${params.length}`);
    }
    if (params.length) {
      existing = (await getPool().query(`SELECT * FROM cr_schedule_assignments WHERE ${clauses.join(' AND ')}`, params))
        .rows;
    }
  } catch {
    existing = [];
  }

  const validation = validateMatchedRows(matched.rows, { existingAssignments: existing, mode: batch.mode });
  await replaceBatchRows(
    batchId,
    matched.rows.map((r) => ({
      ...r,
      warnings: r.warnings || validation.warnings.filter((w) => w.source_row === r.source_row).map((w) => w.message),
    }))
  );

  const fingerprint = cryptoFingerprint(existing);
  const preview = {
    fingerprint,
    assignments: validation.ready_rows.map((r) => r.normalized),
    rejected: matched.rows.filter((r) => r.validation_status === 'error').map((r) => ({
      source_row: r.source_row,
      errors: r.errors,
    })),
    skipped: matched.rows.filter((r) => r.validation_status === 'skipped').length,
  };

  await updateBatch(batchId, {
    status: validation.ok ? 'validated' : 'configured',
    validation_json: {
      ok: validation.ok,
      blocking_errors: validation.blocking_errors,
      warnings: validation.warnings,
      ready_count: validation.ready_count,
      error_count: validation.error_count,
      skipped_count: validation.skipped_count,
      fingerprint,
    },
    preview_json: {
      ...(batch.preview_json || {}),
      calendar_preview: preview,
    },
    summary_json: {
      ready: validation.ready_count,
      errors: validation.error_count,
      skipped: validation.skipped_count,
    },
  });

  return {
    batch: await getBatch(batchId),
    validation: { ...validation, fingerprint },
    preview,
  };
}

async function publish(batchId, actorEmail, { confirm = false } = {}) {
  if (!confirm) {
    const err = new Error('Explicit confirm=true required to publish imported schedule');
    err.status = 400;
    err.code = 'CONFIRM_REQUIRED';
    throw err;
  }
  const batch = await getBatch(batchId);
  if (!batch) {
    const err = new Error('Import batch not found');
    err.status = 404;
    throw err;
  }
  if (batch.status === 'published') {
    const err = new Error('Batch already published');
    err.status = 409;
    err.code = 'ALREADY_PUBLISHED';
    throw err;
  }
  if (!['validated', 'previewed'].includes(batch.status)) {
    const err = new Error('Validate the import before publishing');
    err.status = 409;
    err.code = 'NOT_VALIDATED';
    throw err;
  }

  await updateBatch(batchId, { status: 'publishing' });
  const result = await validateBatch(batchId);
  if (!result.validation.ok) {
    const err = new Error('Validation failed; publication blocked');
    err.status = 409;
    err.code = 'VALIDATION_FAILED';
    err.details = result.validation.blocking_errors;
    throw err;
  }

  const published = await publishBatch({
    batch: await getBatch(batchId),
    readyRows: result.validation.ready_rows,
    actorEmail,
    expectedExistingFingerprint: result.validation?.fingerprint || result.preview?.fingerprint || null,
  });
  return published;
}

module.exports = {
  uploadWorkbook,
  configureBatch,
  validateBatch,
  publish,
  MAX_BYTES,
};
