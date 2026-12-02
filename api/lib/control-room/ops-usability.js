'use strict';

/**
 * Operations usability helpers (033): mandatory note ack, handover drafts,
 * multi-assignees, expanded shift-log filters.
 */
const hubPg = require('../hub/db/postgres');
const { pool, tx, nowIso, generateId } = hubPg;

function normEmail(v) {
  return String(v || '')
    .trim()
    .toLowerCase();
}

function uniqEmails(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    const e = normEmail(raw);
    if (!e || !e.includes('@') || seen.has(e)) continue;
    seen.add(e);
    out.push(e);
  }
  return out;
}

async function setAssignees(table, idColumn, id, emails, assignedBy) {
  const clean = uniqEmails(emails);
  await tx(async (c) => {
    await c.query(`DELETE FROM ${table} WHERE ${idColumn}=$1`, [id]);
    for (const email of clean) {
      await c.query(
        `INSERT INTO ${table} (${idColumn}, employee_email, assigned_by)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, email, assignedBy || null]
      );
    }
  });
  return clean;
}

async function listAssignees(table, idColumn, id) {
  try {
    const r = await pool.query(
      `SELECT employee_email, assigned_at, assigned_by FROM ${table} WHERE ${idColumn}=$1 ORDER BY employee_email`,
      [id]
    );
    return r.rows;
  } catch {
    return [];
  }
}

async function setBoardAssignees(boardId, emails, assignedBy) {
  return setAssignees('cr_board_assignees', 'board_id', boardId, emails, assignedBy);
}
async function listBoardAssignees(boardId) {
  return listAssignees('cr_board_assignees', 'board_id', boardId);
}
async function setNoteAssignees(noteId, emails, assignedBy) {
  return setAssignees('cr_note_assignees', 'note_id', noteId, emails, assignedBy);
}
async function listNoteAssignees(noteId) {
  return listAssignees('cr_note_assignees', 'note_id', noteId);
}
async function setActAssignees(actId, emails, assignedBy) {
  return setAssignees('cr_act_assignees', 'act_id', actId, emails, assignedBy);
}
async function listActAssignees(actId) {
  return listAssignees('cr_act_assignees', 'act_id', actId);
}

function validateEventWindow({ event_started_at, event_ended_at, ongoing }) {
  if (!event_started_at) {
    const err = new Error('Event start is required');
    err.status = 400;
    err.code = 'EVENT_START_REQUIRED';
    throw err;
  }
  const start = new Date(event_started_at);
  if (Number.isNaN(start.getTime())) {
    const err = new Error('Invalid event start');
    err.status = 400;
    err.code = 'INVALID_EVENT_START';
    throw err;
  }
  if (event_ended_at) {
    const end = new Date(event_ended_at);
    if (Number.isNaN(end.getTime())) {
      const err = new Error('Invalid event end');
      err.status = 400;
      err.code = 'INVALID_EVENT_END';
      throw err;
    }
    if (end.getTime() < start.getTime()) {
      const err = new Error('Event end cannot precede event start');
      err.status = 400;
      err.code = 'EVENT_END_BEFORE_START';
      throw err;
    }
  } else if (!ongoing) {
    // Allow empty end only when marked ongoing
    const err = new Error('Event end is required unless the event is ongoing');
    err.status = 400;
    err.code = 'EVENT_END_REQUIRED';
    throw err;
  }
  return { startIso: start.toISOString(), endIso: event_ended_at ? new Date(event_ended_at).toISOString() : null };
}

async function listOutstandingMandatoryNotes({ userEmail, stationId = null } = {}) {
  const email = normEmail(userEmail);
  if (!email) return [];
  try {
    const params = [email];
    let stationClause = '';
    if (stationId) {
      params.push(stationId);
      stationClause = `AND (n.audience_scope = 'control_room' OR n.station_id = $${params.length})`;
    }
    const r = await pool.query(
      `SELECT n.*
       FROM cr_station_notes n
       WHERE n.requires_ack = true
         AND n.status IN ('Open','Monitoring')
         ${stationClause}
         AND NOT EXISTS (
           SELECT 1 FROM cr_note_acknowledgements a
           WHERE a.note_id = n.id
             AND a.note_version = n.note_version
             AND lower(a.user_email) = $1
         )
       ORDER BY n.urgency DESC, n.created_at ASC`,
      params
    );
    return r.rows;
  } catch (err) {
    if (String(err && err.code) === '42P01' || /cr_note_acknowledgements|requires_ack/i.test(String(err && err.message))) {
      return [];
    }
    throw err;
  }
}

async function acknowledgeNote({ noteId, userEmail, stationId = null }) {
  const email = normEmail(userEmail);
  return tx(async (c) => {
    const note = (await c.query(`SELECT * FROM cr_station_notes WHERE id=$1`, [noteId])).rows[0];
    if (!note) {
      const err = new Error('Note not found');
      err.status = 404;
      err.code = 'NOTE_NOT_FOUND';
      throw err;
    }
    if (!note.requires_ack) {
      const err = new Error('Note does not require acknowledgement');
      err.status = 400;
      err.code = 'ACK_NOT_REQUIRED';
      throw err;
    }
    const r = await c.query(
      `INSERT INTO cr_note_acknowledgements (note_id, note_version, user_email, station_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (note_id, note_version, user_email) DO NOTHING
       RETURNING *`,
      [note.id, note.note_version || 1, email, stationId || note.station_id || null]
    );
    if (r.rows[0]) return { acknowledgement: r.rows[0], duplicate: false, note };
    const existing = (
      await c.query(
        `SELECT * FROM cr_note_acknowledgements WHERE note_id=$1 AND note_version=$2 AND lower(user_email)=$3`,
        [note.id, note.note_version || 1, email]
      )
    ).rows[0];
    return { acknowledgement: existing, duplicate: true, note };
  });
}

async function noteAckReport({ noteId = null, stationId = null, limit = 100 } = {}) {
  const params = [];
  const where = [`n.requires_ack = true`];
  if (noteId) {
    params.push(noteId);
    where.push(`n.id = $${params.length}`);
  }
  if (stationId) {
    params.push(stationId);
    where.push(`(n.audience_scope = 'control_room' OR n.station_id = $${params.length})`);
  }
  params.push(Math.min(Number(limit) || 100, 500));
  const notes = (
    await pool.query(
      `SELECT n.* FROM cr_station_notes n WHERE ${where.join(' AND ')}
       ORDER BY n.created_at DESC LIMIT $${params.length}`,
      params
    )
  ).rows;
  const out = [];
  for (const n of notes) {
    const acks = (
      await pool.query(
        `SELECT * FROM cr_note_acknowledgements WHERE note_id=$1 AND note_version=$2 ORDER BY acknowledged_at`,
        [n.id, n.note_version || 1]
      )
    ).rows;
    out.push({
      note: n,
      acknowledged: acks,
      acknowledged_count: acks.length,
      note_version: n.note_version || 1,
    });
  }
  return out;
}

async function getOrCreateHandoverDraft({
  stationId,
  ownerEmail,
  outgoingShiftId = null,
  shiftLabel = null,
  departingOperatorEmail = null,
  incomingOperatorEmail = null,
}) {
  const email = normEmail(ownerEmail);
  const existing = (
    await pool.query(
      `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='draft' AND lower(draft_owner_email)=$2
       ORDER BY draft_updated_at DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [stationId, email]
    )
  ).rows[0];
  if (existing) return existing;
  let shiftId = outgoingShiftId || null;
  if (!shiftId) {
    shiftId = (
      await pool.query(
        `SELECT id FROM cr_shifts WHERE station_id=$1 AND status='active' ORDER BY starts_at DESC LIMIT 1`,
        [stationId]
      )
    ).rows[0]?.id;
  }
  if (!shiftId) {
    const err = new Error('Active shift required to start a handover draft');
    err.status = 409;
    err.code = 'CR_NO_ACTIVE_SHIFT';
    throw err;
  }
  const id = generateId();
  const r = await pool.query(
    `INSERT INTO cr_handovers (
       id, outgoing_shift_id, station_id, outgoing_note, outgoing_by, payload,
       departing_operator_email, incoming_operator_email, shift_label,
       status, draft_revision, draft_owner_email, draft_updated_at
     ) VALUES (
       $1, $2, $3, '', $4, '{}'::jsonb, $5, $6, $7,
       'draft', 1, $4, now()
     ) RETURNING *`,
    [
      id,
      shiftId,
      stationId,
      email,
      departingOperatorEmail || null,
      incomingOperatorEmail || null,
      shiftLabel || null,
    ]
  );
  return r.rows[0];
}

async function saveHandoverDraft({
  draftId,
  ownerEmail,
  expectedRevision,
  patch,
  sections = null,
  workOrders = null,
  unitConditions = null,
}) {
  const email = normEmail(ownerEmail);
  return tx(async (c) => {
    const cur = (await c.query(`SELECT * FROM cr_handovers WHERE id=$1 FOR UPDATE`, [draftId])).rows[0];
    if (!cur) {
      const err = new Error('Draft not found');
      err.status = 404;
      err.code = 'DRAFT_NOT_FOUND';
      throw err;
    }
    if (cur.status !== 'draft') {
      const err = new Error('Handover already submitted');
      err.status = 409;
      err.code = 'DRAFT_ALREADY_SUBMITTED';
      throw err;
    }
    if (normEmail(cur.draft_owner_email) !== email) {
      const err = new Error('Not authorized for this draft');
      err.status = 403;
      err.code = 'DRAFT_FORBIDDEN';
      throw err;
    }
    if (expectedRevision != null && Number(cur.draft_revision) !== Number(expectedRevision)) {
      const err = new Error('Draft was updated elsewhere');
      err.status = 409;
      err.code = 'DRAFT_REVISION_CONFLICT';
      err.current = cur;
      throw err;
    }
    const nextRev = Number(cur.draft_revision || 1) + 1;
    const r = await c.query(
      `UPDATE cr_handovers SET
         outgoing_note = COALESCE($2, outgoing_note),
         departing_operator_email = COALESCE($3, departing_operator_email),
         incoming_operator_email = COALESCE($4, incoming_operator_email),
         shift_label = COALESCE($5, shift_label),
         outgoing_shift_id = COALESCE($6, outgoing_shift_id),
         payload = COALESCE($7::jsonb, payload),
         draft_revision = $8,
         draft_updated_at = now()
       WHERE id=$1 RETURNING *`,
      [
        draftId,
        patch.outgoing_note ?? null,
        patch.departing_operator_email ?? null,
        patch.incoming_operator_email ?? null,
        patch.shift_label ?? null,
        patch.outgoing_shift_id ?? null,
        patch.payload ? JSON.stringify(patch.payload) : null,
        nextRev,
      ]
    );
    const row = r.rows[0];
    const parity = require('./parity');
    if (sections && typeof sections === 'object') {
      await parity.saveHandoverSections(row.id, row.station_id, sections);
    }
    if (Array.isArray(workOrders)) {
      await parity.saveHandoverWorkOrders(row.id, row.station_id, workOrders);
    }
    if (Array.isArray(unitConditions)) {
      await parity.saveHandoverUnitConditions(row.id, row.station_id, unitConditions);
    }
    return row;
  });
}

async function discardHandoverDraft({ draftId, ownerEmail }) {
  const email = normEmail(ownerEmail);
  const r = await pool.query(
    `DELETE FROM cr_handovers
     WHERE id=$1 AND status='draft' AND lower(draft_owner_email)=$2
     RETURNING id`,
    [draftId, email]
  );
  return !!r.rows[0];
}

async function submitHandoverDraft({ draftId, ownerEmail, expectedRevision, completeOutgoingShift = false }) {
  const email = normEmail(ownerEmail);
  return tx(async (c) => {
    const cur = (await c.query(`SELECT * FROM cr_handovers WHERE id=$1 FOR UPDATE`, [draftId])).rows[0];
    if (!cur) {
      const err = new Error('Draft not found');
      err.status = 404;
      err.code = 'DRAFT_NOT_FOUND';
      throw err;
    }
    if (cur.status !== 'draft') {
      const err = new Error('Handover already submitted');
      err.status = 409;
      err.code = 'DRAFT_ALREADY_SUBMITTED';
      throw err;
    }
    if (normEmail(cur.draft_owner_email) !== email) {
      const err = new Error('Not authorized for this draft');
      err.status = 403;
      err.code = 'DRAFT_FORBIDDEN';
      throw err;
    }
    if (expectedRevision != null && Number(cur.draft_revision) !== Number(expectedRevision)) {
      const err = new Error('Draft was updated elsewhere');
      err.status = 409;
      err.code = 'DRAFT_REVISION_CONFLICT';
      err.current = cur;
      throw err;
    }
    if (!cur.outgoing_shift_id) {
      const err = new Error('Outgoing shift required to submit handover');
      err.status = 400;
      err.code = 'SHIFT_REQUIRED';
      throw err;
    }
    const r = await c.query(
      `UPDATE cr_handovers SET
         status='submitted',
         submitted_at=now(),
         submitted_by=$2,
         outgoing_by=$2,
         outgoing_at=now(),
         draft_revision = draft_revision + 1,
         draft_updated_at=now()
       WHERE id=$1 RETURNING *`,
      [draftId, email]
    );
    const row = r.rows[0];
    if (completeOutgoingShift && row.outgoing_shift_id) {
      await c.query(
        `UPDATE cr_shifts SET status='completed', ends_at=COALESCE(ends_at, now()), updated_at=now()
         WHERE id=$1 AND status='active'`,
        [row.outgoing_shift_id]
      );
    }
    return row;
  });
}

async function listSubmittedHandovers({
  stationId,
  shiftLabel = null,
  from = null,
  to = null,
  departing = null,
  incoming = null,
  submittedBy = null,
  ack = null,
  limit = 50,
  offset = 0,
} = {}) {
  const params = [];
  const where = [`status = 'submitted'`];
  if (stationId) {
    params.push(stationId);
    where.push(`station_id=$${params.length}`);
  }
  if (shiftLabel) {
    params.push(shiftLabel);
    where.push(`shift_label=$${params.length}`);
  }
  if (from) {
    params.push(from);
    where.push(`COALESCE(submitted_at, outgoing_at) >= $${params.length}::timestamptz`);
  }
  if (to) {
    params.push(to);
    where.push(`COALESCE(submitted_at, outgoing_at) <= $${params.length}::timestamptz`);
  }
  if (departing) {
    params.push(normEmail(departing));
    where.push(`lower(COALESCE(departing_operator_email,''))=$${params.length}`);
  }
  if (incoming) {
    params.push(normEmail(incoming));
    where.push(`lower(COALESCE(incoming_operator_email,''))=$${params.length}`);
  }
  if (submittedBy) {
    params.push(normEmail(submittedBy));
    where.push(`lower(COALESCE(submitted_by, outgoing_by,''))=$${params.length}`);
  }
  if (ack === 'acked') where.push(`incoming_ack_at IS NOT NULL`);
  if (ack === 'unacked') where.push(`incoming_ack_at IS NULL`);
  params.push(Math.min(Number(limit) || 50, 200));
  params.push(Math.max(Number(offset) || 0, 0));
  const r = await pool.query(
    `SELECT * FROM cr_handovers
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(submitted_at, outgoing_at) DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows;
}

async function latestHandoverSummaries(stationId) {
  const latest = (
    await pool.query(
      `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='submitted'
       ORDER BY COALESCE(submitted_at, outgoing_at) DESC LIMIT 1`,
      [stationId]
    )
  ).rows[0] || null;
  const day = (
    await pool.query(
      `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='submitted' AND lower(COALESCE(shift_label,'')) IN ('day','days')
       ORDER BY COALESCE(submitted_at, outgoing_at) DESC LIMIT 1`,
      [stationId]
    )
  ).rows[0] || null;
  const night = (
    await pool.query(
      `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='submitted' AND lower(COALESCE(shift_label,'')) IN ('night','nights')
       ORDER BY COALESCE(submitted_at, outgoing_at) DESC LIMIT 1`,
      [stationId]
    )
  ).rows[0] || null;
  return { latest, day, night };
}

async function getActiveDraft(stationId, ownerEmail) {
  const email = normEmail(ownerEmail);
  return (
    await pool.query(
      `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='draft' AND lower(draft_owner_email)=$2
       ORDER BY draft_updated_at DESC NULLS LAST LIMIT 1`,
      [stationId, email]
    )
  ).rows[0] || null;
}

/** Paths allowed while mandatory note acknowledgements are outstanding. */
function isAckGateExemptPath(path, method) {
  const p = String(path || '');
  const m = String(method || 'GET').toUpperCase();
  if (p === '/hub/control-room/meta' && m === 'GET') return true;
  if (p === '/hub/control-room/directory' && m === 'GET') return true;
  if (p === '/hub/control-room/notes/mandatory' && m === 'GET') return true;
  if (/^\/hub\/control-room\/notes\/[^/]+\/ack$/.test(p) && m === 'POST') return true;
  if (/^\/hub\/control-room\/notes\/[^/]+$/.test(p) && m === 'GET') return true;
  if (p === '/hub/control-room/equipment' && m === 'GET') return true;
  if (p === '/hub/control-room/current' && m === 'GET') return true;
  return false;
}

module.exports = {
  uniqEmails,
  normEmail,
  validateEventWindow,
  setBoardAssignees,
  listBoardAssignees,
  setNoteAssignees,
  listNoteAssignees,
  setActAssignees,
  listActAssignees,
  listOutstandingMandatoryNotes,
  acknowledgeNote,
  noteAckReport,
  getOrCreateHandoverDraft,
  saveHandoverDraft,
  discardHandoverDraft,
  submitHandoverDraft,
  listSubmittedHandovers,
  latestHandoverSummaries,
  getActiveDraft,
  isAckGateExemptPath,
  nowIso,
  generateId,
};
