'use strict';

/**
 * Control Room feature-parity helpers (handover sections, notes, ACT, coverage, roster, print).
 */
const hubPg = require('../hub/db/postgres');
const { isTaskOverdue } = require('./logic');

const { pool, tx, nowIso, generateId } = hubPg;

const HANDOVER_SECTION_CATALOG = [
  { key: 'general_notes', label: 'General notes', sort: 10 },
  { key: 'departing_incoming', label: 'Departing / incoming operators', sort: 20 },
  // New handovers use consolidated OOS; historical mechanical_oos / buckets_oos remain readable.
  { key: 'oos_equipment_devices', label: 'OOS Equipment and Devices', sort: 30 },
  { key: 'sub_valves_bypasses', label: 'Sub valves / bypasses', sort: 40 },
  { key: 'flash_vessel', label: 'Flash vessel', sort: 60 },
  { key: 'safety_spills', label: 'Safety / spills', sort: 70 },
  { key: 'important_information', label: 'Important information', sort: 90 },
  { key: 'upcoming_activities', label: 'Upcoming activities', sort: 100 },
  { key: 'mocs', label: 'MOCs', sort: 110 },
  { key: 'long_term_act', label: 'Long-term ACT', sort: 120 },
  { key: 'short_term_act', label: 'Short-term ACT', sort: 130 },
  { key: 'active_non_routine', label: 'Active non-routine items', sort: 140 },
];
// Legacy section keys retained for historical handovers (not shown on new forms).
const HANDOVER_LEGACY_SECTION_KEYS = [
  { key: 'mechanical_oos', label: 'Mechanical / OOS', sort: 31 },
  { key: 'buckets_oos', label: 'Buckets OOS', sort: 51 },
];
// work_orders + unit_conditions are structured row tables (migration 029), not free-text sections.

function catalogSections({ includeLegacy = false } = {}) {
  if (!includeLegacy) return HANDOVER_SECTION_CATALOG.slice();
  return HANDOVER_SECTION_CATALOG.concat(HANDOVER_LEGACY_SECTION_KEYS).sort((a, b) => a.sort - b.sort);
}

function consolidateOosSections(sections = {}) {
  const out = { ...sections };
  if (out.oos_equipment_devices == null || String(out.oos_equipment_devices).trim() === '') {
    const parts = [];
    if (out.mechanical_oos) parts.push(String(out.mechanical_oos).trim());
    if (out.buckets_oos) parts.push(String(out.buckets_oos).trim());
    if (parts.length) out.oos_equipment_devices = parts.join('\n\n');
  }
  return out;
}

async function listNotes({ stationId, noteKind = null, openOnly = true } = {}) {
  const params = [stationId];
  const where = ['station_id = $1'];
  if (noteKind) {
    params.push(noteKind);
    where.push(`note_kind = $${params.length}`);
  }
  if (openOnly) where.push(`status IN ('Open','Monitoring')`);
  const r = await pool.query(
    `SELECT * FROM cr_station_notes WHERE ${where.join(' AND ')}
     ORDER BY pinned DESC, urgency DESC, updated_at DESC NULLS LAST, created_at DESC`,
    params
  );
  return r.rows;
}

async function createNote(input) {
  const requiresAck = !!input.requires_ack;
  const audienceScope = input.audience_scope === 'control_room' ? 'control_room' : 'station';
  const assignees = Array.isArray(input.assignees) ? input.assignees : [];
  return tx(async (c) => {
    let r;
    try {
      r = await c.query(
        `INSERT INTO cr_station_notes (
           station_id, unit_id, note_kind, title, body_text, urgency, status, pinned,
           maintainx_wo_id, maintainx_asset_id, created_by, requires_ack, note_version, audience_scope
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13) RETURNING *`,
        [
          input.station_id,
          input.unit_id || null,
          input.note_kind,
          input.title,
          input.body_text || '',
          input.urgency || 'Normal',
          input.status || 'Open',
          !!input.pinned,
          input.maintainx_wo_id || null,
          input.maintainx_asset_id || null,
          input.created_by,
          requiresAck,
          audienceScope,
        ]
      );
    } catch (err) {
      if (!/requires_ack|audience_scope|note_version/i.test(String(err && err.message))) throw err;
      r = await c.query(
        `INSERT INTO cr_station_notes (
           station_id, unit_id, note_kind, title, body_text, urgency, status, pinned,
           maintainx_wo_id, maintainx_asset_id, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [
          input.station_id,
          input.unit_id || null,
          input.note_kind,
          input.title,
          input.body_text || '',
          input.urgency || 'Normal',
          input.status || 'Open',
          !!input.pinned,
          input.maintainx_wo_id || null,
          input.maintainx_asset_id || null,
          input.created_by,
        ]
      );
    }
    const note = r.rows[0];
    if (assignees.length) {
      const ops = require('./ops-usability');
      await ops.setNoteAssignees(note.id, assignees, input.created_by, c);
      note.assignees = await ops.listNoteAssignees(note.id, c);
    }
    return note;
  });
}

async function updateNote(id, patch, actorEmail) {
  const material =
    patch.title != null || patch.body_text != null || patch.requires_ack != null || patch.note_kind != null;
  let r;
  try {
    r = await pool.query(
      `UPDATE cr_station_notes SET
         title = COALESCE($2, title),
         body_text = COALESCE($3, body_text),
         urgency = COALESCE($4, urgency),
         status = COALESCE($5, status),
         pinned = COALESCE($6, pinned),
         requires_ack = COALESCE($8, requires_ack),
         audience_scope = COALESCE($9, audience_scope),
         note_version = CASE WHEN $10 THEN note_version + 1 ELSE note_version END,
         updated_by = $7,
         updated_at = now(),
         closed_by = CASE WHEN $5 IN ('Closed','Archived') THEN $7 ELSE closed_by END,
         closed_at = CASE WHEN $5 IN ('Closed','Archived') THEN now() ELSE closed_at END
       WHERE id = $1 RETURNING *`,
      [
        id,
        patch.title ?? null,
        patch.body_text ?? null,
        patch.urgency ?? null,
        patch.status ?? null,
        typeof patch.pinned === 'boolean' ? patch.pinned : null,
        actorEmail,
        typeof patch.requires_ack === 'boolean' ? patch.requires_ack : null,
        patch.audience_scope === 'control_room' || patch.audience_scope === 'station' ? patch.audience_scope : null,
        !!material,
      ]
    );
  } catch (err) {
    if (!/requires_ack|note_version|audience_scope/i.test(String(err && err.message))) throw err;
    r = await pool.query(
      `UPDATE cr_station_notes SET
         title = COALESCE($2, title),
         body_text = COALESCE($3, body_text),
         urgency = COALESCE($4, urgency),
         status = COALESCE($5, status),
         pinned = COALESCE($6, pinned),
         updated_by = $7,
         updated_at = now(),
         closed_by = CASE WHEN $5 IN ('Closed','Archived') THEN $7 ELSE closed_by END,
         closed_at = CASE WHEN $5 IN ('Closed','Archived') THEN now() ELSE closed_at END
       WHERE id = $1 RETURNING *`,
      [
        id,
        patch.title ?? null,
        patch.body_text ?? null,
        patch.urgency ?? null,
        patch.status ?? null,
        typeof patch.pinned === 'boolean' ? patch.pinned : null,
        actorEmail,
      ]
    );
  }
  const note = r.rows[0] || null;
  if (note && Array.isArray(patch.assignees)) {
    const ops = require('./ops-usability');
    await ops.setNoteAssignees(note.id, patch.assignees, actorEmail);
    note.assignees = await ops.listNoteAssignees(note.id);
  }
  return note;
}

async function listActItems({ stationId, horizon = null, openOnly = true } = {}) {
  const params = [stationId];
  const where = ['station_id = $1'];
  if (horizon) {
    params.push(horizon);
    where.push(`horizon = $${params.length}`);
  }
  if (openOnly) where.push(`status IN ('Open','In Progress')`);
  const r = await pool.query(
    `SELECT * FROM cr_act_items WHERE ${where.join(' AND ')}
     ORDER BY CASE urgency WHEN 'Urgent' THEN 0 WHEN 'Attention' THEN 1 ELSE 2 END,
              due_at NULLS LAST, created_at DESC`,
    params
  );
  return r.rows.map((row) => ({ ...row, overdue: isTaskOverdue({ ...row, due_at: row.due_at, status: row.status }) }));
}

async function createActItem(input) {
  const assignees = Array.isArray(input.assignees) ? input.assignees : input.owner_email ? [input.owner_email] : [];
  const primary = assignees[0] || input.owner_email || null;
  return tx(async (c) => {
    const r = await c.query(
      `INSERT INTO cr_act_items (
         station_id, unit_id, horizon, title, details, urgency, status, owner_email, due_at,
         linked_board_id, linked_task_id, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        input.station_id,
        input.unit_id || null,
        input.horizon,
        input.title,
        input.details || null,
        input.urgency || 'Normal',
        input.status || 'Open',
        primary,
        input.due_at || null,
        input.linked_board_id || null,
        input.linked_task_id || null,
        input.created_by,
      ]
    );
    const item = r.rows[0];
    if (assignees.length) {
      const ops = require('./ops-usability');
      await ops.setActAssignees(item.id, assignees, input.created_by, c);
      item.assignees = await ops.listActAssignees(item.id, c);
    }
    return item;
  });
}

async function updateActItem(id, patch, actorEmail) {
  const r = await pool.query(
    `UPDATE cr_act_items SET
       title = COALESCE($2, title),
       details = COALESCE($3, details),
       urgency = COALESCE($4, urgency),
       status = COALESCE($5, status),
       owner_email = COALESCE($6, owner_email),
       due_at = COALESCE($7, due_at),
       updated_at = now(),
       completed_by = CASE WHEN $5 = 'Completed' THEN $8 ELSE completed_by END,
       completed_at = CASE WHEN $5 = 'Completed' THEN now() ELSE completed_at END
     WHERE id = $1 RETURNING *`,
    [
      id,
      patch.title ?? null,
      patch.details ?? null,
      patch.urgency ?? null,
      patch.status ?? null,
      patch.owner_email ?? null,
      patch.due_at ?? null,
      actorEmail,
    ]
  );
  return r.rows[0] || null;
}

async function saveHandoverSections(handoverId, stationId, sections = {}, client = null) {
  const q = client || pool;
  const rows = [];
  const catalog = catalogSections({ includeLegacy: true });
  for (const meta of catalog) {
    if (!Object.prototype.hasOwnProperty.call(sections, meta.key)) continue;
    const body = sections[meta.key];
    const text = body == null ? '' : String(body);
    if (text.trim() === '') {
      await q.query(`DELETE FROM cr_handover_sections WHERE handover_id=$1 AND section_key=$2`, [
        handoverId,
        meta.key,
      ]);
      continue;
    }
    const r = await q.query(
      `INSERT INTO cr_handover_sections (
         handover_id, station_id, section_key, section_label, body_text, sort_order
       ) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (handover_id, section_key) DO UPDATE SET
         body_text = EXCLUDED.body_text,
         section_label = EXCLUDED.section_label,
         sort_order = EXCLUDED.sort_order
       RETURNING *`,
      [handoverId, stationId, meta.key, meta.label, text, meta.sort]
    );
    rows.push(r.rows[0]);
  }
  return rows;
}

async function getHandoverSections(handoverId) {
  const r = await pool.query(
    `SELECT * FROM cr_handover_sections WHERE handover_id=$1 ORDER BY sort_order, section_key`,
    [handoverId]
  );
  return r.rows;
}

async function saveHandoverWorkOrders(handoverId, stationId, rows = [], client = null) {
  const q = client || pool;
  await q.query(`DELETE FROM cr_handover_work_orders WHERE handover_id=$1`, [handoverId]);
  const out = [];
  let order = 0;
  for (const row of rows || []) {
    const woNumber = String(row.wo_number || row.woNumber || '').trim();
    const description = String(row.description || '').trim();
    if (!woNumber && !description) continue;
    const r = await q.query(
      `INSERT INTO cr_handover_work_orders (
         handover_id, station_id, sort_order, wo_number, description,
         maintainx_wo_id, maintainx_wo_label_snapshot
       ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        handoverId,
        stationId,
        order++,
        woNumber,
        description,
        row.maintainx_wo_id || row.maintainxWoId || null,
        row.maintainx_wo_label_snapshot || row.maintainxWoLabel || null,
      ]
    );
    out.push(r.rows[0]);
  }
  return out;
}

async function saveHandoverUnitConditions(handoverId, stationId, rows = [], client = null) {
  const q = client || pool;
  await q.query(`DELETE FROM cr_handover_unit_conditions WHERE handover_id=$1`, [handoverId]);
  const out = [];
  let order = 0;
  for (const row of rows || []) {
    const unitId = row.unit_id || row.unitId || null;
    const nameSnap = String(row.unit_name_snapshot || row.unitName || '').trim();
    const fluffed = String(row.fluffed || '').trim();
    const oberlin = String(row.oberlin || '').trim();
    const bypasses = String(row.bypasses || '').trim();
    const notes = String(row.notes || '').trim();
    if (!unitId && !nameSnap && !fluffed && !oberlin && !bypasses && !notes) continue;
    if (unitId) {
      const chk = await q.query(`SELECT id, name FROM cr_units WHERE id=$1 AND station_id=$2`, [
        unitId,
        stationId,
      ]);
      if (!chk.rowCount) {
        const err = new Error('Unit does not belong to this station');
        err.code = 'CR_UNIT_STATION_MISMATCH';
        err.status = 400;
        throw err;
      }
      if (!nameSnap) row.unit_name_snapshot = chk.rows[0].name;
    }
    const r = await q.query(
      `INSERT INTO cr_handover_unit_conditions (
         handover_id, station_id, sort_order, unit_id, unit_name_snapshot,
         maintainx_asset_id, maintainx_asset_label_snapshot,
         fluffed, oberlin, bypasses, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        handoverId,
        stationId,
        order++,
        unitId,
        nameSnap || row.unit_name_snapshot || '',
        row.maintainx_asset_id || row.maintainxAssetId || null,
        row.maintainx_asset_label_snapshot || row.maintainxAssetLabel || null,
        fluffed,
        oberlin,
        bypasses,
        notes,
      ]
    );
    out.push(r.rows[0]);
  }
  return out;
}

async function getHandoverWorkOrders(handoverId) {
  const r = await pool.query(
    `SELECT * FROM cr_handover_work_orders WHERE handover_id=$1 ORDER BY sort_order, created_at`,
    [handoverId]
  );
  return r.rows;
}

async function getHandoverUnitConditions(handoverId) {
  const r = await pool.query(
    `SELECT * FROM cr_handover_unit_conditions WHERE handover_id=$1 ORDER BY sort_order, created_at`,
    [handoverId]
  );
  return r.rows;
}

async function buildPrintableHandover(handoverId) {
  const h = await pool.query(`SELECT * FROM cr_handovers WHERE id=$1`, [handoverId]);
  if (!h.rowCount) return null;
  if (h.rows[0].status === 'draft') {
    const err = new Error('Draft handovers are not printable');
    err.status = 409;
    err.code = 'DRAFT_NOT_PRINTABLE';
    throw err;
  }
  const sections = await getHandoverSections(handoverId);
  let workOrders = [];
  let unitConditions = [];
  try {
    workOrders = await getHandoverWorkOrders(handoverId);
    unitConditions = await getHandoverUnitConditions(handoverId);
  } catch {
    workOrders = [];
    unitConditions = [];
  }
  const station = await pool.query(`SELECT id, key, name FROM cr_stations WHERE id=$1`, [h.rows[0].station_id]);
  return {
    handover: h.rows[0],
    station: station.rows[0] || null,
    sections,
    work_orders: workOrders,
    unit_conditions: unitConditions,
    section_catalog: catalogSections(),
    generated_at: nowIso(),
  };
}

async function listImportantDates({ stationId = null, from = null, to = null } = {}) {
  const params = [];
  const where = [];
  if (stationId) {
    params.push(stationId);
    where.push(`(station_id = $${params.length} OR station_id IS NULL)`);
  }
  if (from) {
    params.push(from);
    where.push(`event_date >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    where.push(`event_date <= $${params.length}::date`);
  }
  const r = await pool.query(
    `SELECT * FROM cr_important_dates
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY event_date ASC`,
    params
  );
  return r.rows;
}

async function createImportantDate(input) {
  const r = await pool.query(
    `INSERT INTO cr_important_dates (station_id, title, event_date, ends_on, category, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      input.station_id || null,
      input.title,
      input.event_date,
      input.ends_on || null,
      input.category || 'operations',
      input.notes || null,
      input.created_by,
    ]
  );
  return r.rows[0];
}

async function listCoverageRequests({ stationId, status = null } = {}) {
  const params = [stationId];
  const where = ['station_id = $1'];
  if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  const r = await pool.query(
    `SELECT * FROM cr_coverage_requests WHERE ${where.join(' AND ')} ORDER BY work_date DESC, created_at DESC`,
    params
  );
  return r.rows;
}

async function createCoverageRequest(input) {
  const r = await pool.query(
    `INSERT INTO cr_coverage_requests (
       station_id, work_date, shift_window, starts_at, ends_at, requested_by, reason
     ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      input.station_id,
      input.work_date,
      input.shift_window || 'day',
      input.starts_at || null,
      input.ends_at || null,
      input.requested_by,
      input.reason,
    ]
  );
  return r.rows[0];
}

async function reviewCoverageRequest(id, { status, covered_by_email = null, review_note = null, reviewed_by }) {
  const r = await pool.query(
    `UPDATE cr_coverage_requests SET
       status = $2,
       covered_by_email = COALESCE($3, covered_by_email),
       review_note = COALESCE($4, review_note),
       reviewed_by = $5,
       reviewed_at = now(),
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, status, covered_by_email, review_note, reviewed_by]
  );
  return r.rows[0] || null;
}

async function listRoster(stationId) {
  const r = await pool.query(
    `SELECT * FROM cr_station_roster WHERE station_id=$1 AND active=true ORDER BY roster_role, employee_email`,
    [stationId]
  );
  return r.rows;
}

async function upsertRosterEntry(input) {
  const r = await pool.query(
    `INSERT INTO cr_station_roster (station_id, employee_email, roster_role, active, created_by)
     VALUES ($1,$2,$3,true,$4)
     ON CONFLICT (station_id, employee_email, roster_role) DO UPDATE SET
       active = true,
       updated_at = now()
     RETURNING *`,
    [
      input.station_id,
      String(input.employee_email).trim().toLowerCase(),
      input.roster_role,
      input.created_by,
    ]
  );
  return r.rows[0];
}

async function setTaskAssignees(taskId, emails, assignedBy) {
  return tx(async (c) => {
    await c.query(`UPDATE cr_task_assignees SET active=false WHERE task_id=$1`, [taskId]);
    const out = [];
    for (const raw of emails || []) {
      const email = String(raw || '').trim().toLowerCase();
      if (!email) continue;
      const r = await c.query(
        `INSERT INTO cr_task_assignees (task_id, assignee_email, assigned_by, active)
         VALUES ($1,$2,$3,true)
         ON CONFLICT (task_id, assignee_email) DO UPDATE SET active=true, assigned_by=EXCLUDED.assigned_by, assigned_at=now()
         RETURNING *`,
        [taskId, email, assignedBy]
      );
      out.push(r.rows[0]);
    }
    if (out[0]) {
      await c.query(`UPDATE cr_tasks SET assignee_email=$2, updated_at=now() WHERE id=$1`, [taskId, out[0].assignee_email]);
    }
    return out;
  });
}

async function updateTaskProgress(taskId, { progress_pct, eta_at, status }, actorEmail) {
  const pct = progress_pct == null ? null : Math.max(0, Math.min(100, Number(progress_pct)));
  const r = await pool.query(
    `UPDATE cr_tasks SET
       progress_pct = COALESCE($2, progress_pct),
       eta_at = COALESCE($3, eta_at),
       status = COALESCE($4, status),
       updated_at = now(),
       completed_by = CASE WHEN $4 = 'Completed' THEN $5 ELSE completed_by END,
       completed_at = CASE WHEN $4 = 'Completed' THEN now() ELSE completed_at END
     WHERE id = $1 RETURNING *`,
    [taskId, pct, eta_at || null, status || null, actorEmail]
  );
  return r.rows[0] || null;
}

async function outstandingAcknowledgements({ stationId = null, limit = 200 } = {}) {
  const params = [];
  const where = [`l.priority IN ('Attention','Urgent')`];
  if (stationId) {
    params.push(stationId);
    where.push(`l.station_id = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
  const r = await pool.query(
    `SELECT l.id, l.station_id, l.shift_id, l.summary, l.priority, l.category, l.event_at, l.created_by,
            l.customer_name, l.location_label
     FROM cr_shift_logs l
     WHERE ${where.join(' AND ')}
       AND NOT EXISTS (
         SELECT 1 FROM cr_acknowledgements a
         WHERE a.target_type='shift_log' AND a.target_id=l.id
       )
     ORDER BY l.event_at DESC
     LIMIT $${params.length}`,
    params
  );
  return r.rows;
}

async function shiftLogPrintPayload({ stationId, shiftId = null, from = null, to = null }) {
  const params = [stationId];
  const where = ['station_id = $1'];
  if (shiftId) {
    params.push(shiftId);
    where.push(`shift_id = $${params.length}`);
  }
  if (from) {
    params.push(from);
    where.push(`event_at >= $${params.length}::timestamptz`);
  }
  if (to) {
    params.push(to);
    where.push(`event_at <= $${params.length}::timestamptz`);
  }
  const logs = await pool.query(
    `SELECT id, event_at, event_started_at, event_ended_at, ongoing, category, priority, summary, details,
            customer_name, location_label, unit_id, created_by, created_at, updated_by, updated_at,
            maintainx_asset_label, maintainx_wo_label, follow_up, carryover, requires_ack
     FROM cr_shift_logs WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(event_started_at, event_at) ASC, created_at ASC`,
    params
  );
  const station = await pool.query(`SELECT id, key, name FROM cr_stations WHERE id=$1`, [stationId]);
  return {
    station: station.rows[0] || null,
    shift_id: shiftId,
    generated_at: nowIso(),
    logs: logs.rows,
  };
}

async function createLogsBatch(rows, { createLog }) {
  const created = [];
  for (const row of rows || []) {
    if (!row?.summary || !row?.station_id || !row?.shift_id) continue;
    created.push(await createLog(row));
  }
  return created;
}

module.exports = {
  HANDOVER_SECTION_CATALOG,
  HANDOVER_LEGACY_SECTION_KEYS,
  catalogSections,
  consolidateOosSections,
  listNotes,
  createNote,
  updateNote,
  listActItems,
  createActItem,
  updateActItem,
  saveHandoverSections,
  getHandoverSections,
  saveHandoverWorkOrders,
  saveHandoverUnitConditions,
  getHandoverWorkOrders,
  getHandoverUnitConditions,
  buildPrintableHandover,
  listImportantDates,
  createImportantDate,
  listCoverageRequests,
  createCoverageRequest,
  reviewCoverageRequest,
  listRoster,
  upsertRosterEntry,
  setTaskAssignees,
  updateTaskProgress,
  outstandingAcknowledgements,
  shiftLogPrintPayload,
  createLogsBatch,
  generateId,
  nowIso,
};
