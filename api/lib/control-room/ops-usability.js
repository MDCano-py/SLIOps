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

function schemaMissingError(err) {
  return String(err && err.code) === '42P01' || /does not exist/i.test(String(err && err.message || ''));
}

async function validateDirectoryEmails(emails) {
  const clean = uniqEmails(emails);
  if (!clean.length) return clean;
  const { listEmployees } = require('../user-directory');
  for (const email of clean) {
    let matches;
    try {
      matches = await listEmployees({ q: email });
    } catch (err) {
      const e = new Error('Unable to verify employee directory identity');
      e.status = 503;
      e.code = 'DIRECTORY_UNAVAILABLE';
      e.detail = err.message;
      throw e;
    }
    const known = (matches || []).find(
      (row) => String(row.email || row.userPrincipalName || '').trim().toLowerCase() === email
    );
    if (!known) {
      const e = new Error('Employee email is not a provisioned WOS directory identity');
      e.status = 422;
      e.code = 'UNKNOWN_ASSIGNEE';
      throw e;
    }
  }
  return clean;
}

async function recordAssigneeHistory(c, entityType, entityId, email, action, actorEmail) {
  try {
    await c.query(
      `INSERT INTO cr_assignee_history (entity_type, entity_id, employee_email, action, actor_email)
       VALUES ($1,$2,$3,$4,$5)`,
      [entityType, entityId, email, action, actorEmail || null]
    );
  } catch (err) {
    if (schemaMissingError(err)) return;
    throw err;
  }
}

async function setAssignees(table, idColumn, id, emails, assignedBy, entityType, client = null) {
  const clean = await validateDirectoryEmails(emails);
  const run = async (c) => {
    let existing = [];
    try {
      existing = (
        await c.query(`SELECT employee_email FROM ${table} WHERE ${idColumn}=$1`, [id])
      ).rows.map((r) => normEmail(r.employee_email));
    } catch (err) {
      if (schemaMissingError(err)) {
        const e = new Error('Assignee persistence unavailable (migration 033 required)');
        e.status = 503;
        e.code = 'ASSIGNEE_SCHEMA_MISSING';
        throw e;
      }
      throw err;
    }
    const next = new Set(clean);
    const prev = new Set(existing);
    await c.query(`DELETE FROM ${table} WHERE ${idColumn}=$1`, [id]);
    for (const email of clean) {
      await c.query(
        `INSERT INTO ${table} (${idColumn}, employee_email, assigned_by)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, email, assignedBy || null]
      );
      if (!prev.has(email)) {
        await recordAssigneeHistory(c, entityType, id, email, 'assigned', assignedBy);
      }
    }
    for (const email of existing) {
      if (!next.has(email)) {
        await recordAssigneeHistory(c, entityType, id, email, 'unassigned', assignedBy);
      }
    }
    return clean;
  };
  if (client) return run(client);
  return tx(run);
}

async function listAssignees(table, idColumn, id, client = null) {
  const q = client || pool;
  try {
    const r = await q.query(
      `SELECT employee_email, assigned_at, assigned_by FROM ${table} WHERE ${idColumn}=$1 ORDER BY employee_email`,
      [id]
    );
    return r.rows;
  } catch (err) {
    if (schemaMissingError(err)) return [];
    throw err;
  }
}

async function setBoardAssignees(boardId, emails, assignedBy, client = null) {
  return setAssignees('cr_board_assignees', 'board_id', boardId, emails, assignedBy, 'board', client);
}
async function listBoardAssignees(boardId, client = null) {
  return listAssignees('cr_board_assignees', 'board_id', boardId, client);
}
async function setNoteAssignees(noteId, emails, assignedBy, client = null) {
  return setAssignees('cr_note_assignees', 'note_id', noteId, emails, assignedBy, 'note', client);
}
async function listNoteAssignees(noteId, client = null) {
  return listAssignees('cr_note_assignees', 'note_id', noteId, client);
}
async function setActAssignees(actId, emails, assignedBy, client = null) {
  return setAssignees('cr_act_assignees', 'act_id', actId, emails, assignedBy, 'act', client);
}
async function listActAssignees(actId, client = null) {
  return listAssignees('cr_act_assignees', 'act_id', actId, client);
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
    const err = new Error('Event end is required unless the event is ongoing');
    err.status = 400;
    err.code = 'EVENT_END_REQUIRED';
    throw err;
  }
  return { startIso: start.toISOString(), endIso: event_ended_at ? new Date(event_ended_at).toISOString() : null };
}

/**
 * List outstanding mandatory notes for the authenticated user's authorized audience.
 * @param {{ userEmail: string, allowedStationIds?: string[]|null }} opts
 *   allowedStationIds: null = all stations (elevated / unscoped); array = station-scoped filter.
 *   Never use a client-supplied single station_id to narrow the gate.
 */
async function listOutstandingMandatoryNotes({ userEmail, allowedStationIds = null } = {}) {
  const email = normEmail(userEmail);
  if (!email) return [];
  const params = [email];
  let stationClause = '';
  if (Array.isArray(allowedStationIds)) {
    if (allowedStationIds.length === 0) {
      stationClause = `AND n.audience_scope = 'control_room'`;
    } else {
      params.push(allowedStationIds);
      stationClause = `AND (n.audience_scope = 'control_room' OR n.station_id = ANY($${params.length}::uuid[]))`;
    }
  }
  try {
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
    if (schemaMissingError(err) || /requires_ack|cr_note_acknowledgements/i.test(String(err && err.message))) {
      const e = new Error('Mandatory acknowledgement schema unavailable');
      e.status = 503;
      e.code = 'CR_ACK_SCHEMA_MISSING';
      e.cause = err;
      throw e;
    }
    throw err;
  }
}

function noteInAudience(note, allowedStationIds) {
  if (!note) return false;
  if (note.audience_scope === 'control_room') return true;
  if (!Array.isArray(allowedStationIds)) return true;
  return allowedStationIds.includes(String(note.station_id));
}

async function acknowledgeNote({
  noteId,
  userEmail,
  expectedNoteVersion = null,
  allowedStationIds = null,
  stationId = null,
}) {
  const email = normEmail(userEmail);
  if (expectedNoteVersion == null || expectedNoteVersion === '') {
    const err = new Error('note_version is required');
    err.status = 400;
    err.code = 'NOTE_VERSION_REQUIRED';
    throw err;
  }
  return tx(async (c) => {
    const note = (await c.query(`SELECT * FROM cr_station_notes WHERE id=$1 FOR UPDATE`, [noteId])).rows[0];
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
    if (!noteInAudience(note, allowedStationIds)) {
      const err = new Error('Note is outside authorized audience');
      err.status = 403;
      err.code = 'NOTE_AUDIENCE_FORBIDDEN';
      throw err;
    }
    const currentVersion = Number(note.note_version || 1);
    if (Number(expectedNoteVersion) !== currentVersion) {
      const err = new Error('Note revision mismatch — re-read the note and acknowledge again');
      err.status = 409;
      err.code = 'NOTE_REVISION_STALE';
      err.current = note;
      throw err;
    }
    const r = await c.query(
      `INSERT INTO cr_note_acknowledgements (note_id, note_version, user_email, station_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (note_id, note_version, user_email) DO NOTHING
       RETURNING *`,
      [note.id, currentVersion, email, stationId || note.station_id || null]
    );
    if (r.rows[0]) return { acknowledgement: r.rows[0], duplicate: false, note };
    const existing = (
      await c.query(
        `SELECT * FROM cr_note_acknowledgements WHERE note_id=$1 AND note_version=$2 AND lower(user_email)=$3`,
        [note.id, currentVersion, email]
      )
    ).rows[0];
    return { acknowledgement: existing, duplicate: true, note };
  });
}

async function resolveNoteAudienceEmails(note) {
  const emails = new Set();
  const params = [];
  let stationFilter = '';
  if (note.audience_scope === 'station' && note.station_id) {
    params.push(note.station_id);
    stationFilter = `AND station_id = $1`;
  }
  try {
    const shiftOps = await pool.query(
      `SELECT DISTINCT lower(a.operator_email) AS email
       FROM cr_shift_assignments a
       JOIN cr_shifts s ON s.id = a.shift_id
       WHERE s.starts_at > now() - interval '14 days'
         ${note.audience_scope === 'station' && note.station_id ? 'AND s.station_id = $1' : ''}`,
      note.audience_scope === 'station' && note.station_id ? [note.station_id] : []
    );
    for (const row of shiftOps.rows) if (row.email) emails.add(row.email);

    const sched = await pool.query(
      `SELECT DISTINCT lower(operator_email) AS email
       FROM cr_schedule_assignments
       WHERE work_date >= (CURRENT_DATE - 14)
         ${stationFilter}`,
      params
    );
    for (const row of sched.rows) if (row.email) emails.add(row.email);
  } catch {
    /* tables may vary */
  }
  try {
    const assignees = await listNoteAssignees(note.id);
    for (const a of assignees) emails.add(normEmail(a.employee_email));
  } catch {
    /* ignore */
  }
  if (note.created_by) emails.add(normEmail(note.created_by));
  return [...emails].filter(Boolean);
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
    const ackedEmails = new Set(acks.map((a) => normEmail(a.user_email)));
    const audience = await resolveNoteAudienceEmails(n);
    const pending = audience.filter((e) => !ackedEmails.has(e));
    out.push({
      note: n,
      acknowledged: acks,
      acknowledged_count: acks.length,
      pending,
      pending_count: pending.length,
      audience,
      note_version: n.note_version || 1,
    });
  }
  return out;
}

async function assertHandoverRelationships(
  { stationId, outgoingShiftId, departingEmail, incomingEmail, unitIds = [] },
  client = null
) {
  const q = client || pool;
  const st = await q.query(`SELECT id FROM cr_stations WHERE id=$1`, [stationId]);
  if (!st.rowCount) {
    const err = new Error('Station not found');
    err.status = 400;
    err.code = 'STATION_NOT_FOUND';
    throw err;
  }
  if (outgoingShiftId) {
    const sh = await q.query(`SELECT id, station_id FROM cr_shifts WHERE id=$1`, [outgoingShiftId]);
    if (!sh.rowCount) {
      const err = new Error('Outgoing shift not found');
      err.status = 400;
      err.code = 'SHIFT_NOT_FOUND';
      throw err;
    }
    if (String(sh.rows[0].station_id) !== String(stationId)) {
      const err = new Error('Outgoing shift does not belong to this station');
      err.status = 400;
      err.code = 'SHIFT_STATION_MISMATCH';
      throw err;
    }
  }
  const emails = [departingEmail, incomingEmail].filter(Boolean);
  if (emails.length) await validateDirectoryEmails(emails);
  for (const unitId of unitIds || []) {
    if (!unitId) continue;
    const u = await q.query(`SELECT id FROM cr_units WHERE id=$1 AND station_id=$2`, [unitId, stationId]);
    if (!u.rowCount) {
      const err = new Error('Unit does not belong to this station');
      err.status = 400;
      err.code = 'CR_UNIT_STATION_MISMATCH';
      throw err;
    }
  }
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
  await assertHandoverRelationships({
    stationId,
    outgoingShiftId: shiftId,
    departingEmail: departingOperatorEmail,
    incomingEmail: incomingOperatorEmail,
  });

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

function requireDraftRevision(expectedRevision) {
  if (expectedRevision == null || expectedRevision === '') {
    const err = new Error('draft_revision is required');
    err.status = 400;
    err.code = 'DRAFT_REVISION_REQUIRED';
    throw err;
  }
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
  requireDraftRevision(expectedRevision);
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
    if (Number(cur.draft_revision) !== Number(expectedRevision)) {
      const err = new Error('Draft was updated elsewhere');
      err.status = 409;
      err.code = 'DRAFT_REVISION_CONFLICT';
      err.current = cur;
      throw err;
    }

    const nextShiftId = patch.outgoing_shift_id ?? cur.outgoing_shift_id;
    const unitIds = Array.isArray(unitConditions)
      ? unitConditions.map((r) => r.unit_id || r.unitId).filter(Boolean)
      : [];
    await assertHandoverRelationships(
      {
        stationId: cur.station_id,
        outgoingShiftId: nextShiftId,
        departingEmail: patch.departing_operator_email,
        incomingEmail: patch.incoming_operator_email,
        unitIds,
      },
      c
    );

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
      await parity.saveHandoverSections(row.id, row.station_id, sections, c);
    }
    if (Array.isArray(workOrders)) {
      await parity.saveHandoverWorkOrders(row.id, row.station_id, workOrders, c);
    }
    if (Array.isArray(unitConditions)) {
      await parity.saveHandoverUnitConditions(row.id, row.station_id, unitConditions, c);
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
    if (cur.status === 'submitted') {
      const owner = normEmail(cur.draft_owner_email || cur.submitted_by || cur.outgoing_by);
      if (owner === email) {
        return { ...cur, _idempotent: true };
      }
      const err = new Error('Handover already submitted');
      err.status = 409;
      err.code = 'DRAFT_ALREADY_SUBMITTED';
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
    requireDraftRevision(expectedRevision);
    if (Number(cur.draft_revision) !== Number(expectedRevision)) {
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
    await assertHandoverRelationships(
      {
        stationId: cur.station_id,
        outgoingShiftId: cur.outgoing_shift_id,
        departingEmail: cur.departing_operator_email,
        incomingEmail: cur.incoming_operator_email,
      },
      c
    );
    const r = await c.query(
      `UPDATE cr_handovers SET
         status='submitted',
         submitted_at=now(),
         submitted_by=$2,
         outgoing_by=$2,
         outgoing_at=now(),
         draft_revision = draft_revision + 1,
         draft_updated_at=now()
       WHERE id=$1 AND status='draft' RETURNING *`,
      [draftId, email]
    );
    const row = r.rows[0];
    if (!row) {
      const again = (await c.query(`SELECT * FROM cr_handovers WHERE id=$1`, [draftId])).rows[0];
      if (again && again.status === 'submitted' && normEmail(again.submitted_by || again.outgoing_by) === email) {
        return { ...again, _idempotent: true };
      }
      const err = new Error('Handover already submitted');
      err.status = 409;
      err.code = 'DRAFT_ALREADY_SUBMITTED';
      throw err;
    }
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
  const latest =
    (
      await pool.query(
        `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='submitted'
       ORDER BY COALESCE(submitted_at, outgoing_at) DESC LIMIT 1`,
        [stationId]
      )
    ).rows[0] || null;
  const day =
    (
      await pool.query(
        `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='submitted' AND lower(COALESCE(shift_label,'')) IN ('day','days')
       ORDER BY COALESCE(submitted_at, outgoing_at) DESC LIMIT 1`,
        [stationId]
      )
    ).rows[0] || null;
  const night =
    (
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
    (
      await pool.query(
        `SELECT * FROM cr_handovers
       WHERE station_id=$1 AND status='draft' AND lower(draft_owner_email)=$2
       ORDER BY draft_updated_at DESC NULLS LAST LIMIT 1`,
        [stationId, email]
      )
    ).rows[0] || null
  );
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
  validateDirectoryEmails,
  setBoardAssignees,
  listBoardAssignees,
  setNoteAssignees,
  listNoteAssignees,
  setActAssignees,
  listActAssignees,
  listOutstandingMandatoryNotes,
  acknowledgeNote,
  noteAckReport,
  noteInAudience,
  assertHandoverRelationships,
  getOrCreateHandoverDraft,
  saveHandoverDraft,
  discardHandoverDraft,
  submitHandoverDraft,
  listSubmittedHandovers,
  latestHandoverSummaries,
  getActiveDraft,
  isAckGateExemptPath,
  schemaMissingError,
  nowIso,
  generateId,
};
