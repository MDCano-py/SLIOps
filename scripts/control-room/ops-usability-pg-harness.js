#!/usr/bin/env node
'use strict';

/**
 * Disposable PostgreSQL regression harness for Operations release corrections.
 *
 *   SLIOPS_TEST_DATABASE_URL=postgresql://…@127.0.0.1:5432/wos_integrity_test \
 *     node scripts/control-room/ops-usability-pg-harness.js
 *
 * Refuses non-disposable DB names. Applies additive 033 SQL when needed.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const {
  loadDbEnv,
  getPgClientConfig,
  assertDestructiveTestDbAllowed,
} = require('../db/env');

loadDbEnv();

async function main() {
  let url;
  try {
    ({ url } = assertDestructiveTestDbAllowed({ label: 'ops-usability-pg-harness' }));
  } catch (err) {
    console.error('NOT RUN:', err.message);
    process.exit(2);
  }

  process.env.DATABASE_URL = url;
  // Ensure hub pool binds to the disposable URL.
  const postgresPath = require.resolve('../../api/lib/hub/db/postgres');
  delete require.cache[postgresPath];
  const opsPath = require.resolve('../../api/lib/control-room/ops-usability');
  delete require.cache[opsPath];
  const parityPath = require.resolve('../../api/lib/control-room/parity');
  delete require.cache[parityPath];
  const dirPath = require.resolve('../../api/lib/user-directory');
  delete require.cache[dirPath];

  const { setEmployeeDirectoryForTests } = require('../../api/lib/user-directory');
  const ops = require('../../api/lib/control-room/ops-usability');
  const parity = require('../../api/lib/control-room/parity');
  const { pool } = require('../../api/lib/hub/db/postgres');

  const client = new Client(getPgClientConfig(url));
  await client.connect();
  const results = [];
  const pass = (n, d) => results.push({ n, ok: true, d });
  const fail = (n, d) => results.push({ n, ok: false, d });

  const tag = `ops-usab-${Date.now()}`;
  const ownerA = 'ops.owner.a@example.test';
  const ownerB = 'ops.owner.b@example.test';
  const empA = 'ops.emp.a@example.test';
  const empB = 'ops.emp.b@example.test';

  setEmployeeDirectoryForTests(() => [
    { id: 'oa', email: ownerA, name: 'Owner A' },
    { id: 'ob', email: ownerB, name: 'Owner B' },
    { id: 'ea', email: empA, name: 'Emp A' },
    { id: 'eb', email: empB, name: 'Emp B' },
  ]);

  try {
    const mig033 = fs.readFileSync(
      path.join(__dirname, '..', '..', 'migrations', '033_control_room_ops_usability.sql'),
      'utf8'
    );
    await client.query(mig033);
    pass('apply_033', 'ok');

    const station = (
      await client.query(
        `INSERT INTO cr_stations (key, name, active) VALUES ($1,$2,true)
         ON CONFLICT (key) DO UPDATE SET name=EXCLUDED.name, active=true RETURNING *`,
        [`${tag}-st`, 'Ops Usability Harness']
      )
    ).rows[0];
    const otherStation = (
      await client.query(
        `INSERT INTO cr_stations (key, name, active) VALUES ($1,$2,true)
         ON CONFLICT (key) DO UPDATE SET name=EXCLUDED.name, active=true RETURNING *`,
        [`${tag}-st2`, 'Ops Usability Other']
      )
    ).rows[0];

    const shift = (
      await client.query(
        `INSERT INTO cr_shifts (station_id, status, starts_at, ends_at, created_by)
         VALUES ($1,'active', now() - interval '1 hour', now() + interval '11 hours', $2) RETURNING *`,
        [station.id, ownerA]
      )
    ).rows[0];

    // ---- Draft create ----
    const draft = await ops.getOrCreateHandoverDraft({
      stationId: station.id,
      ownerEmail: ownerA,
      outgoingShiftId: shift.id,
      shiftLabel: 'Day',
      departingOperatorEmail: ownerA,
      incomingOperatorEmail: empA,
    });
    if (draft && draft.status === 'draft') pass('draft_create', draft.id);
    else fail('draft_create', JSON.stringify(draft));

    // ---- Repeated autosave must not duplicate WO / unit rows ----
    const wo = [{ wo_number: 'WO-1', description: 'Pump seal' }];
    const units = [{ unit_name_snapshot: 'Unit-1', fluffed: 'yes', notes: 'ok' }];
    let rev = draft.draft_revision;
    let saved = await ops.saveHandoverDraft({
      draftId: draft.id,
      ownerEmail: ownerA,
      expectedRevision: rev,
      patch: { outgoing_note: 'first' },
      sections: { general_notes: 'Alpha' },
      workOrders: wo,
      unitConditions: units,
    });
    rev = saved.draft_revision;
    saved = await ops.saveHandoverDraft({
      draftId: draft.id,
      ownerEmail: ownerA,
      expectedRevision: rev,
      patch: { outgoing_note: 'second' },
      sections: { general_notes: 'Beta' },
      workOrders: wo,
      unitConditions: units,
    });
    rev = saved.draft_revision;
    const woCount = (
      await client.query(`SELECT count(*)::int AS n FROM cr_handover_work_orders WHERE handover_id=$1`, [
        draft.id,
      ])
    ).rows[0].n;
    const unitCount = (
      await client.query(`SELECT count(*)::int AS n FROM cr_handover_unit_conditions WHERE handover_id=$1`, [
        draft.id,
      ])
    ).rows[0].n;
    if (woCount === 1 && unitCount === 1) pass('autosave_no_duplicate', `wo=${woCount} units=${unitCount}`);
    else fail('autosave_no_duplicate', `wo=${woCount} units=${unitCount}`);

    // ---- Clearing a field persists ----
    saved = await ops.saveHandoverDraft({
      draftId: draft.id,
      ownerEmail: ownerA,
      expectedRevision: rev,
      patch: {},
      sections: { general_notes: '' },
    });
    rev = saved.draft_revision;
    const cleared = await client.query(
      `SELECT body_text FROM cr_handover_sections WHERE handover_id=$1 AND section_key='general_notes'`,
      [draft.id]
    );
    if (cleared.rowCount === 0) pass('clear_field_persists', 'section deleted');
    else fail('clear_field_persists', cleared.rows[0]?.body_text);

    // ---- Structured-row failure rolls back entire draft update ----
    const beforeRev = rev;
    const beforeNote = (
      await client.query(`SELECT outgoing_note FROM cr_handovers WHERE id=$1`, [draft.id])
    ).rows[0].outgoing_note;
    let rolled = false;
    try {
      await ops.saveHandoverDraft({
        draftId: draft.id,
        ownerEmail: ownerA,
        expectedRevision: rev,
        patch: { outgoing_note: 'SHOULD_NOT_PERSIST' },
        unitConditions: [{ unit_id: '00000000-0000-4000-8000-000000000099', fluffed: 'x' }],
      });
    } catch (err) {
      rolled = err.code === 'CR_UNIT_STATION_MISMATCH' || /Unit does not belong/i.test(err.message);
    }
    const after = (
      await client.query(`SELECT outgoing_note, draft_revision FROM cr_handovers WHERE id=$1`, [draft.id])
    ).rows[0];
    if (rolled && after.outgoing_note === beforeNote && Number(after.draft_revision) === Number(beforeRev)) {
      pass('structured_rollback', `rev=${after.draft_revision}`);
    } else {
      fail(
        'structured_rollback',
        `rolled=${rolled} note=${after.outgoing_note} rev=${after.draft_revision} vs ${beforeRev}`
      );
    }

    // ---- Concurrent editors cannot silently overwrite ----
    const d1 = (
      await client.query(`SELECT * FROM cr_handovers WHERE id=$1`, [draft.id])
    ).rows[0];
    const conflictDraft = await ops.getOrCreateHandoverDraft({
      stationId: station.id,
      ownerEmail: ownerB,
      outgoingShiftId: shift.id,
      shiftLabel: 'Day',
    });
    // Same-owner conflict: two saves with same revision
    const rA = await ops.saveHandoverDraft({
      draftId: d1.id,
      ownerEmail: ownerA,
      expectedRevision: d1.draft_revision,
      patch: { outgoing_note: 'editor-A' },
      sections: { general_notes: 'A' },
    });
    let conflicted = false;
    try {
      await ops.saveHandoverDraft({
        draftId: d1.id,
        ownerEmail: ownerA,
        expectedRevision: d1.draft_revision, // stale
        patch: { outgoing_note: 'editor-B-stale' },
        sections: { general_notes: 'B' },
      });
    } catch (err) {
      conflicted = err.code === 'DRAFT_REVISION_CONFLICT';
    }
    const midNote = (
      await client.query(`SELECT outgoing_note FROM cr_handovers WHERE id=$1`, [d1.id])
    ).rows[0].outgoing_note;
    if (conflicted && midNote === 'editor-A') pass('revision_conflict', midNote);
    else fail('revision_conflict', `conflicted=${conflicted} note=${midNote}`);

    // ---- Drafts excluded from submitted history / print ----
    const submittedList = await ops.listSubmittedHandovers({ stationId: station.id });
    const draftInList = submittedList.some((h) => h.id === d1.id || h.id === conflictDraft.id);
    let printBlocked = false;
    try {
      await parity.buildPrintableHandover(d1.id);
    } catch (err) {
      printBlocked = err.code === 'DRAFT_NOT_PRINTABLE' || err.status === 409;
    }
    if (!draftInList && printBlocked) pass('drafts_excluded', 'history+print');
    else fail('drafts_excluded', `inList=${draftInList} printBlocked=${printBlocked}`);

    // Submit once, then idempotent re-submit
    const submitted = await ops.submitHandoverDraft({
      draftId: rA.id,
      ownerEmail: ownerA,
      expectedRevision: rA.draft_revision,
    });
    const again = await ops.submitHandoverDraft({
      draftId: rA.id,
      ownerEmail: ownerA,
      expectedRevision: rA.draft_revision,
    });
    if (submitted.status === 'submitted' && again.status === 'submitted' && again.id === submitted.id) {
      pass('submit_idempotent', again.id);
    } else fail('submit_idempotent', JSON.stringify({ submitted, again }));

    // ---- Mandatory ack: two users independent; stale revision rejected; station bypass blocked ----
    const note = await parity.createNote({
      station_id: station.id,
      note_kind: 'moc',
      title: `${tag} mandatory`,
      body_text: 'Read me',
      requires_ack: true,
      audience_scope: 'station',
      created_by: ownerA,
      assignees: [empA, empB],
    });

    const outA = await ops.listOutstandingMandatoryNotes({
      userEmail: empA,
      allowedStationIds: [station.id],
    });
    const outB = await ops.listOutstandingMandatoryNotes({
      userEmail: empB,
      allowedStationIds: [station.id],
    });
    if (outA.some((n) => n.id === note.id) && outB.some((n) => n.id === note.id)) {
      pass('two_users_outstanding', 'both');
    } else fail('two_users_outstanding', `A=${outA.length} B=${outB.length}`);

    await ops.acknowledgeNote({
      noteId: note.id,
      userEmail: empA,
      expectedNoteVersion: note.note_version || 1,
      allowedStationIds: [station.id],
    });
    const outA2 = await ops.listOutstandingMandatoryNotes({
      userEmail: empA,
      allowedStationIds: [station.id],
    });
    const outB2 = await ops.listOutstandingMandatoryNotes({
      userEmail: empB,
      allowedStationIds: [station.id],
    });
    if (!outA2.some((n) => n.id === note.id) && outB2.some((n) => n.id === note.id)) {
      pass('two_users_independent_ack', 'A cleared, B outstanding');
    } else fail('two_users_independent_ack', `A=${outA2.length} B=${outB2.length}`);

    const report = await ops.noteAckReport({ noteId: note.id });
    const row = report[0];
    if (row && Array.isArray(row.pending) && row.pending.includes(empB) && !row.pending.includes(empA)) {
      pass('supervisor_pending_audience', `pending=${row.pending.join(',')}`);
    } else {
      fail(
        'supervisor_pending_audience',
        JSON.stringify(row && { pending: row.pending, acked: row.acknowledged_count })
      );
    }

    // Station parameter manipulation cannot clear outstanding notes for authorized audience
    const bypassAttempt = await ops.listOutstandingMandatoryNotes({
      userEmail: empB,
      allowedStationIds: [otherStation.id], // wrong station only
    });
    const stillThere = await ops.listOutstandingMandatoryNotes({
      userEmail: empB,
      allowedStationIds: [station.id, otherStation.id],
    });
    if (
      !bypassAttempt.some((n) => n.id === note.id) &&
      stillThere.some((n) => n.id === note.id)
    ) {
      pass('station_param_no_bypass', 'authorized audience retains note');
    } else {
      fail(
        'station_param_no_bypass',
        `bypassHas=${bypassAttempt.some((n) => n.id === note.id)} authHas=${stillThere.some((n) => n.id === note.id)}`
      );
    }

    // Gate-style: null allowedStationIds (supervisor) still sees the note
    const allAudience = await ops.listOutstandingMandatoryNotes({
      userEmail: empB,
      allowedStationIds: null,
    });
    if (allAudience.some((n) => n.id === note.id)) pass('supervisor_sees_all', 'ok');
    else fail('supervisor_sees_all', 'missing');

    // Bump note version then reject stale ack
    await client.query(
      `UPDATE cr_station_notes SET note_version = note_version + 1, body_text='updated' WHERE id=$1`,
      [note.id]
    );
    let staleRejected = false;
    try {
      await ops.acknowledgeNote({
        noteId: note.id,
        userEmail: empB,
        expectedNoteVersion: note.note_version || 1,
        allowedStationIds: [station.id],
      });
    } catch (err) {
      staleRejected = err.code === 'NOTE_REVISION_STALE';
    }
    if (staleRejected) pass('stale_note_revision', 'rejected');
    else fail('stale_note_revision', 'accepted stale');
  } catch (err) {
    fail('harness', err.stack || err.message);
  } finally {
    setEmployeeDirectoryForTests(null);
    await client.end();
    try {
      await pool.end();
    } catch {
      /* ignore */
    }
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.n} — ${r.d}`);
  const failed = results.filter((r) => !r.ok);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
