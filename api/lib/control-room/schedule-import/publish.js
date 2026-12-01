'use strict';

const { detectScheduleOverlaps } = require('../logic');
const { withClient, updateBatch } = require('./store');

/**
 * Transactional publication into cr_schedule_assignments.
 * Modes: append | update | replace_scope | historical
 */
async function publishBatch({ batch, readyRows, actorEmail, expectedExistingFingerprint = null }) {
  if (!batch?.id) {
    const err = new Error('Import batch required');
    err.status = 400;
    throw err;
  }
  if (!readyRows?.length) {
    const err = new Error('No valid assignments to publish');
    err.status = 400;
    err.code = 'NOTHING_TO_PUBLISH';
    throw err;
  }

  const mode = batch.mode || 'append';
  const historical = mode === 'historical';
  const status = historical ? 'historical' : 'published';
  const source = historical
    ? 'historical_import'
    : String(batch.original_filename || '').toLowerCase().endsWith('.csv')
      ? 'csv_import'
      : 'excel_import';

  return withClient(async (c) => {
    await c.query('BEGIN');
    try {
      // Serialize publishes for overlapping station/date scope.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [
        `schedule_import:${batch.scope_station_id || 'all'}:${batch.scope_date_from || ''}:${batch.scope_date_to || ''}`,
      ]);

      // Load current assignments in scope for final conflict check.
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
      const existing = (
        await c.query(
          `SELECT * FROM cr_schedule_assignments WHERE ${clauses.join(' AND ')} ORDER BY starts_at`,
          params
        )
      ).rows;

      if (expectedExistingFingerprint) {
        const fp = cryptoFingerprint(existing);
        if (fp !== expectedExistingFingerprint) {
          const err = new Error('Schedule changed since preview. Refresh validation and retry.');
          err.status = 409;
          err.code = 'SCHEDULE_CHANGED';
          throw err;
        }
      }

      let created = 0;
      let updated = 0;
      let unchanged = 0;
      let superseded = 0;
      const createdIds = [];

      if (mode === 'replace_scope') {
        if (!batch.scope_date_from || !batch.scope_date_to) {
          const err = new Error('Replace mode requires scope_date_from and scope_date_to');
          err.status = 400;
          err.code = 'SCOPE_REQUIRED';
          throw err;
        }
        // Supersede in-scope rows not present in incoming natural keys (never hard-delete).
        const incomingKeys = new Set(readyRows.map((r) => r.normalized.natural_key));
        for (const row of existing) {
          const key =
            row.natural_key ||
            `${row.station_id}|${String(row.operator_email).toLowerCase()}|${String(row.work_date).slice(0, 10)}|${new Date(row.starts_at).toISOString()}|${row.role_context || 'operator'}`;
          if (!incomingKeys.has(key)) {
            await c.query(
              `UPDATE cr_schedule_assignments
               SET status='superseded', updated_by=$2, updated_at=now(), revision=revision+1
               WHERE id=$1 AND COALESCE(status,'published') NOT IN ('cancelled','superseded')`,
              [row.id, actorEmail]
            );
            await writeRevision(c, row, { ...row, status: 'superseded' }, actorEmail, source, batch.id, 'scoped replace');
            superseded += 1;
          }
        }
      }

      for (const row of readyRows) {
        const n = row.normalized;
        const existingMatch = existing.find(
          (a) =>
            (a.natural_key && a.natural_key === n.natural_key) ||
            (String(a.station_id) === String(n.station_id) &&
              String(a.operator_email).toLowerCase() === n.operator_email &&
              String(a.work_date).slice(0, 10) === n.work_date &&
              new Date(a.starts_at).toISOString() === new Date(n.starts_at).toISOString() &&
              String(a.role_context || 'operator') === n.role_context)
        );

        // Final overlap check against remaining active rows + already inserted.
        const live = (
          await c.query(
            `SELECT * FROM cr_schedule_assignments
             WHERE COALESCE(status,'published') NOT IN ('cancelled','superseded')
               AND operator_email=$1`,
            [n.operator_email]
          )
        ).rows;
        const probe = {
          id: 'pending',
          station_id: n.station_id,
          operator_email: n.operator_email,
          starts_at: n.starts_at,
          ends_at: n.ends_at,
        };
        const overlaps = detectScheduleOverlaps([
          ...live.filter((a) => !existingMatch || a.id !== existingMatch.id),
          probe,
        ]);
        if (overlaps.length && mode === 'append') {
          const err = new Error(`Conflict publishing row ${row.source_row}`);
          err.status = 409;
          err.code = 'CR_SCHEDULE_OVERLAP';
          err.overlaps = overlaps;
          throw err;
        }

        if (existingMatch && mode === 'append') {
          unchanged += 1;
          continue;
        }

        if (existingMatch && (mode === 'update' || mode === 'replace_scope')) {
          const same =
            new Date(existingMatch.ends_at).toISOString() === new Date(n.ends_at).toISOString() &&
            String(existingMatch.role_context || '') === n.role_context &&
            String(existingMatch.shift_label || '') === String(n.shift_label || '');
          if (same) {
            unchanged += 1;
            continue;
          }
          const updatedRow = await c.query(
            `UPDATE cr_schedule_assignments SET
               ends_at=$2, role_context=$3, shift_label=$4, notes=$5, scheduled_hours=$6,
               source=$7, import_batch_id=$8, natural_key=$9, status=$10,
               updated_by=$11, updated_at=now(), revision=COALESCE(revision,1)+1
             WHERE id=$1 RETURNING *`,
            [
              existingMatch.id,
              n.ends_at,
              n.role_context,
              n.shift_label,
              n.notes,
              n.scheduled_hours,
              source,
              batch.id,
              n.natural_key,
              status,
              actorEmail,
            ]
          );
          await writeRevision(c, existingMatch, updatedRow.rows[0], actorEmail, source, batch.id, 'import update');
          updated += 1;
          continue;
        }

        // Insert new
        let inserted;
        try {
          inserted = await c.query(
            `INSERT INTO cr_schedule_assignments (
               station_id, operator_email, work_date, starts_at, ends_at, role_context, created_by,
               source, import_batch_id, natural_key, shift_label, notes, scheduled_hours, status, revision
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,1)
             RETURNING *`,
            [
              n.station_id,
              n.operator_email,
              n.work_date,
              n.starts_at,
              n.ends_at,
              n.role_context,
              actorEmail,
              source,
              batch.id,
              n.natural_key,
              n.shift_label,
              n.notes,
              n.scheduled_hours,
              status,
            ]
          );
        } catch (err) {
          // Pre-031 schema without new columns — fall back.
          if (String(err.code) === '42703' || /column .* does not exist/i.test(err.message || '')) {
            inserted = await c.query(
              `INSERT INTO cr_schedule_assignments (
                 station_id, operator_email, work_date, starts_at, ends_at, role_context, created_by
               ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
              [n.station_id, n.operator_email, n.work_date, n.starts_at, n.ends_at, n.role_context, actorEmail]
            );
          } else throw err;
        }
        await writeRevision(c, null, inserted.rows[0], actorEmail, source, batch.id, 'import create');
        created += 1;
        createdIds.push(inserted.rows[0].id);
      }

      const summary = {
        new_assignments: created,
        updated_assignments: updated,
        unchanged_assignments: unchanged,
        superseded_assignments: superseded,
        conflicts: 0,
        mode,
        status,
      };

      await c.query(
        `UPDATE cr_schedule_import_batches SET
           status='published', summary_json=$2::jsonb, published_by=$3, published_at=now(), updated_at=now()
         WHERE id=$1`,
        [batch.id, JSON.stringify(summary), actorEmail]
      );

      await c.query('COMMIT');
      return { ok: true, summary, created_ids: createdIds };
    } catch (err) {
      await c.query('ROLLBACK');
      await updateBatch(batch.id, { status: 'failed', summary_json: { error: err.message, code: err.code } }).catch(
        () => null
      );
      throw err;
    }
  });
}

function cryptoFingerprint(rows) {
  const crypto = require('crypto');
  const payload = rows
    .map((r) => `${r.id}:${r.updated_at || r.created_at}:${r.operator_email}:${r.starts_at}:${r.ends_at}`)
    .join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

async function writeRevision(c, previous, next, actor, source, batchId, reason) {
  try {
    await c.query(
      `INSERT INTO cr_schedule_revisions (
         assignment_id, revision_no, previous_json, new_json, changed_by, source, reason, import_batch_id
       ) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8)`,
      [
        next.id,
        next.revision || 1,
        previous ? JSON.stringify(previous) : null,
        JSON.stringify(next),
        actor,
        source,
        reason || null,
        batchId || null,
      ]
    );
  } catch {
    // Table may not exist until migration 031.
  }
}

module.exports = { publishBatch, cryptoFingerprint };
