'use strict';

const { detectScheduleOverlaps } = require('../logic');

const ALLOWED_ROLES = new Set(['operator', 'driver', 'supervisor', 'relief', 'observer', 'training', 'coverage']);

function validateMatchedRows(matchedRows, { existingAssignments = [], mode = 'append' } = {}) {
  const blocking = [];
  const warnings = [];
  const ready = [];

  const seenKeys = new Map();

  for (const row of matchedRows) {
    if (row.validation_status === 'skipped' || row.match_status === 'skipped') continue;

    const errs = [...(row.errors || [])];
    if (!row.normalized) {
      if (!errs.length) errs.push({ code: 'NOT_NORMALIZED', message: 'Row could not be normalized' });
    } else {
      const n = row.normalized;
      if (!ALLOWED_ROLES.has(String(n.role_context || '').toLowerCase()) && n.role_context) {
        // Allow unknown categories as warning if free-form; block empty.
        warnings.push({
          source_row: row.source_row,
          code: 'UNUSUAL_CATEGORY',
          message: `Assignment category "${n.role_context}" is unusual`,
        });
      }
      const start = new Date(n.starts_at).getTime();
      const end = new Date(n.ends_at).getTime();
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        errs.push({ code: 'INVALID_SHIFT_DURATION', message: 'Shift end must be after start' });
      } else {
        const hours = (end - start) / 3600000;
        if (hours > 24) {
          errs.push({ code: 'INVALID_SHIFT_DURATION', message: 'Shift duration exceeds 24 hours' });
        }
        if (hours < 0.25) {
          errs.push({ code: 'INVALID_SHIFT_DURATION', message: 'Shift duration under 15 minutes' });
        }
        // Overnight detection (informational)
        if (n.work_date && String(n.ends_at).slice(0, 10) !== n.work_date) {
          warnings.push({
            source_row: row.source_row,
            code: 'OVERNIGHT_SHIFT',
            message: 'Overnight assignment crosses midnight',
          });
        }
      }

      if (seenKeys.has(n.natural_key)) {
        errs.push({
          code: 'DUPLICATE_ASSIGNMENT',
          message: `Duplicate of source row ${seenKeys.get(n.natural_key)}`,
        });
      } else {
        seenKeys.set(n.natural_key, row.source_row);
      }

      // Existing published conflicts
      const candidates = existingAssignments.filter(
        (a) =>
          a.status !== 'cancelled' &&
          a.status !== 'superseded' &&
          String(a.operator_email).toLowerCase() === n.operator_email
      );
      const probe = {
        id: `import:${row.source_row}`,
        station_id: n.station_id,
        operator_email: n.operator_email,
        starts_at: n.starts_at,
        ends_at: n.ends_at,
      };
      const overlaps = detectScheduleOverlaps([...candidates, probe]).filter((o) =>
        (o.ids || []).includes(probe.id)
      );
      if (overlaps.length) {
        if (mode === 'append') {
          errs.push({
            code: 'EXISTING_PUBLISHED_CONFLICT',
            message: 'Conflicts with an existing published assignment',
            overlaps,
          });
        } else {
          warnings.push({
            source_row: row.source_row,
            code: 'WILL_UPDATE_OR_REPLACE',
            message: 'Overlaps existing assignment; publish mode may update/supersede',
            overlaps,
          });
          n._existing_overlap_ids = overlaps.flatMap((o) => (o.ids || []).filter((id) => id !== probe.id));
        }
      }
    }

    if (errs.length) {
      row.validation_status = 'error';
      row.errors = errs;
      blocking.push({
        source_row: row.source_row,
        source_col: row.source_col,
        errors: errs,
      });
    } else {
      row.validation_status = 'ok';
      ready.push(row);
    }
  }

  // Cross-row conflicts among ready set
  const probes = ready.map((r, i) => ({
    id: `ready:${i}`,
    station_id: r.normalized.station_id,
    operator_email: r.normalized.operator_email,
    starts_at: r.normalized.starts_at,
    ends_at: r.normalized.ends_at,
    _row: r,
  }));
  const internal = detectScheduleOverlaps(probes);
  for (const o of internal) {
    blocking.push({
      source_row: null,
      code: 'IMPORT_INTERNAL_OVERLAP',
      message: 'Imported assignments overlap each other',
      overlaps: o,
    });
    for (const id of o.ids || []) {
      const p = probes.find((x) => x.id === id);
      if (p) {
        p._row.validation_status = 'error';
        p._row.errors.push({ code: 'IMPORT_INTERNAL_OVERLAP', message: 'Overlaps another imported assignment' });
      }
    }
  }

  const readyFinal = ready.filter((r) => r.validation_status === 'ok');
  return {
    ok: blocking.length === 0,
    blocking_errors: blocking,
    warnings,
    ready_count: readyFinal.length,
    error_count: matchedRows.filter((r) => r.validation_status === 'error').length,
    skipped_count: matchedRows.filter((r) => r.validation_status === 'skipped').length,
    ready_rows: readyFinal,
  };
}

module.exports = { validateMatchedRows, ALLOWED_ROLES };
