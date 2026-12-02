/**
 * Postgres Control Room store — uses hub pool/tx.
 */
const hubPg = require('../hub/db/postgres');
const { isTaskOverdue, detectScheduleOverlaps, detectCoverageGaps, buildHandoverPayload, buildGapsByDate } = require('./logic');

const { pool, tx, nowIso, generateId } = hubPg;

function createPostgresStore() {
  async function listStations() {
    const r = await pool.query('SELECT * FROM cr_stations WHERE active = true ORDER BY name');
    return r.rows;
  }
  async function listUnits(stationId) {
    const r = stationId
      ? await pool.query('SELECT * FROM cr_units WHERE active = true AND station_id=$1 ORDER BY name', [stationId])
      : await pool.query('SELECT * FROM cr_units WHERE active = true ORDER BY name');
    return r.rows;
  }

  async function createStation({ key, name }) {
    const r = await pool.query(
      `INSERT INTO cr_stations (key, name, active)
       VALUES ($1, $2, true)
       ON CONFLICT (key) DO UPDATE
         SET name = EXCLUDED.name, active = true, updated_at = now()
       RETURNING *`,
      [key, name]
    );
    return r.rows[0];
  }

  async function createUnit({ station_id, key, name }) {
    const r = await pool.query(
      `INSERT INTO cr_units (station_id, key, name, active)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (station_id, key) DO UPDATE
         SET name = EXCLUDED.name, active = true, updated_at = now()
       RETURNING *`,
      [station_id, key, name]
    );
    return r.rows[0];
  }

  function emptyBootstrap(actorEmail) {
    return {
      station: null,
      shift: null,
      assignments: [],
      current_time: nowIso(),
      unacknowledged_count: 0,
      open_board_count: 0,
      open_task_count: 0,
      recent_important: [],
      actor_email: actorEmail || null,
      needs_bootstrap: true,
      bootstrap_message:
        'No Control Room stations configured. Add production stations/units before starting a shift.',
    };
  }

  function isShiftCurrent(shift, now = new Date()) {
    if (!shift || shift.status !== 'active') return false;
    const starts = shift.starts_at ? new Date(shift.starts_at) : null;
    const ends = shift.ends_at ? new Date(shift.ends_at) : null;
    if (starts && !Number.isNaN(+starts) && starts.getTime() > now.getTime()) return false;
    if (ends && !Number.isNaN(+ends) && ends.getTime() <= now.getTime()) return false;
    return true;
  }

  async function resolveStationId(cOrPool, stationId) {
    if (stationId) return stationId;
    const s = await cOrPool.query(
      `SELECT id FROM cr_stations WHERE active = true ORDER BY name ASC LIMIT 1`
    );
    return s.rows[0]?.id || null;
  }

  async function assertUnitBelongsToStation(unitId, stationId) {
    if (!unitId) return;
    const r = await pool.query(`SELECT id FROM cr_units WHERE id=$1 AND station_id=$2`, [unitId, stationId]);
    if (!r.rowCount) {
      const err = new Error('Unit does not belong to this station');
      err.code = 'CR_UNIT_STATION_MISMATCH';
      err.status = 400;
      throw err;
    }
  }

  async function assertShiftBelongsToStation(shiftId, stationId, { requireActive = true } = {}) {
    if (!shiftId || !stationId) {
      const err = new Error('shift_id and station_id required');
      err.code = 'INVALID_ID';
      err.status = 400;
      throw err;
    }
    const r = await pool.query(`SELECT * FROM cr_shifts WHERE id=$1`, [shiftId]);
    if (!r.rowCount) {
      const err = new Error('Shift not found');
      err.code = 'CR_SHIFT_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    const shift = r.rows[0];
    if (String(shift.station_id) !== String(stationId)) {
      const err = new Error('Shift does not belong to this station');
      err.code = 'CR_SHIFT_STATION_MISMATCH';
      err.status = 400;
      throw err;
    }
    if (requireActive && shift.status !== 'active') {
      const err = new Error('Shift is not active');
      err.code = 'CR_SHIFT_NOT_ACTIVE';
      err.status = 409;
      throw err;
    }
    return shift;
  }

  async function getCurrentShiftContext(stationId, actorEmail, client = null) {
    const db = client || pool;
    const now = new Date();
    let st = await resolveStationId(db, stationId);
    if (!st) return emptyBootstrap(actorEmail);
    const station = (await db.query('SELECT * FROM cr_stations WHERE id=$1', [st])).rows[0];
    if (!station) return emptyBootstrap(actorEmail);

    // Read-only: never UPDATE/INSERT on GET /current. Expired "active" rows are
    // filtered out here; completion is performed only by explicit lifecycle paths.
    const shiftRow = (
      await db.query(
        `SELECT * FROM cr_shifts
         WHERE station_id=$1 AND status='active'
           AND starts_at <= $2::timestamptz
           AND (ends_at IS NULL OR ends_at > $2::timestamptz)
         ORDER BY starts_at DESC LIMIT 1`,
        [st, now.toISOString()]
      )
    ).rows[0];
    const shift = shiftRow && isShiftCurrent(shiftRow, now) ? shiftRow : null;

    const assignments = shift
      ? (await db.query(`SELECT * FROM cr_shift_assignments WHERE shift_id=$1 AND active=true`, [shift.id])).rows
      : [];
    const unacked = shift
      ? (
          await db.query(
            `SELECT COUNT(*)::int AS n FROM cr_shift_logs l
             WHERE l.shift_id=$1 AND l.priority IN ('Attention','Urgent')
               AND NOT EXISTS (
                 SELECT 1 FROM cr_acknowledgements a
                 WHERE a.target_type='shift_log' AND a.target_id=l.id
               )`,
            [shift.id]
          )
        ).rows[0].n
      : 0;
    const openBoard = (
      await db.query(`SELECT COUNT(*)::int AS n FROM cr_board_items WHERE station_id=$1 AND status<>'Resolved'`, [st])
    ).rows[0].n;
    const openTasks = (
      await db.query(
        `SELECT COUNT(*)::int AS n FROM cr_tasks WHERE station_id=$1 AND status IN ('Open','In Progress')`,
        [st]
      )
    ).rows[0].n;
    const recent = shift
      ? (
          await db.query(
            `SELECT * FROM cr_shift_logs WHERE shift_id=$1 ORDER BY event_at DESC LIMIT 10`,
            [shift.id]
          )
        ).rows
      : [];

    const readiness = {
      has_active_shift: Boolean(shift),
      has_assignments: assignments.length > 0,
      actionable: station.active
        ? (shift
          ? null
          : 'No current shift. A scheduler or supervisor must start one explicitly.')
        : 'Station is inactive.',
    };

    return {
      station,
      shift: shift || null,
      assignments,
      current_time: nowIso(),
      unacknowledged_count: unacked,
      open_board_count: openBoard,
      open_task_count: openTasks,
      recent_important: recent.filter((l) => l.priority !== 'Normal' || l.follow_up),
      actor_email: actorEmail || null,
      needs_bootstrap: false,
      readiness,
    };
  }

  /**
   * Explicit shift creation. Does not auto-assign the viewer unless assignOperatorEmail is provided.
   */
  async function createActiveShift({
    stationId,
    actorEmail,
    startsAt,
    endsAt,
    name,
    assignOperatorEmail = null,
    assignRoleContext = 'operator',
  }) {
    if (!stationId) {
      return emptyBootstrap(actorEmail);
    }
    const start = startsAt ? new Date(startsAt) : new Date();
    const end = endsAt ? new Date(endsAt) : new Date(start.getTime() + 12 * 3600 * 1000);
    if (Number.isNaN(+start) || Number.isNaN(+end) || end.getTime() <= start.getTime()) {
      const err = new Error('Shift start/end times are invalid');
      err.code = 'CR_INVALID_SHIFT_WINDOW';
      err.status = 400;
      throw err;
    }

    return tx(async (c) => {
      const station = (await c.query('SELECT * FROM cr_stations WHERE id=$1 AND active=true', [stationId])).rows[0];
      if (!station) return emptyBootstrap(actorEmail);

      // Station-scoped advisory lock serializes concurrent creators even when no rows exist.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [`cr_shift:${stationId}`]);

      // Complete any expired active shifts first.
      await c.query(
        `UPDATE cr_shifts
         SET status='completed', updated_at=now()
         WHERE station_id=$1 AND status='active'
           AND ends_at IS NOT NULL AND ends_at <= now()`,
        [stationId]
      );

      const overlapping = await c.query(
        `SELECT id, name, starts_at, ends_at FROM cr_shifts
         WHERE station_id=$1 AND status='active'
           AND starts_at < $3::timestamptz
           AND ends_at > $2::timestamptz
         FOR UPDATE`,
        [stationId, start.toISOString(), end.toISOString()]
      );
      if (overlapping.rowCount) {
        const err = new Error('An active shift already overlaps this window for the station');
        err.code = 'CR_SHIFT_OVERLAP';
        err.status = 409;
        err.overlaps = overlapping.rows;
        throw err;
      }

      const ins = await c.query(
        `INSERT INTO cr_shifts (station_id, name, starts_at, ends_at, status, created_by)
         VALUES ($1,$2,$3,$4,'active',$5) RETURNING *`,
        [stationId, name || 'Shift', start.toISOString(), end.toISOString(), actorEmail || null]
      );
      const shift = ins.rows[0];

      if (assignOperatorEmail) {
        await c.query(
          `INSERT INTO cr_shift_assignments (shift_id, operator_email, role_context, active)
           VALUES ($1,$2,$3,true)
           ON CONFLICT (shift_id, operator_email) DO UPDATE SET active=true, role_context=EXCLUDED.role_context`,
          [shift.id, String(assignOperatorEmail).trim().toLowerCase(), assignRoleContext || 'operator']
        );
      }

      return getCurrentShiftContext(stationId, actorEmail, c);
    });
  }

  /**
   * @deprecated Prefer createActiveShift for explicit creation.
   * Retained for compatibility with POST /shifts/ensure which now requires scheduleManage.
   * Still creates a shift when none is current — callers must be authorized.
   */
  async function ensureActiveShift(opts) {
    const ctx = await getCurrentShiftContext(opts.stationId, opts.actorEmail);
    if (ctx.needs_bootstrap) return ctx;
    if (ctx.shift) return ctx;
    return createActiveShift({
      stationId: opts.stationId || ctx.station?.id,
      actorEmail: opts.actorEmail,
      startsAt: opts.startsAt,
      endsAt: opts.endsAt,
      name: opts.name,
      // Do not silently self-assign the viewer.
      assignOperatorEmail: opts.assignOperatorEmail || null,
    });
  }

  async function resolveStationOrBootstrap(stationId, actorEmail) {
    const st = await resolveStationId(pool, stationId);
    if (!st) return emptyBootstrap(actorEmail);
    const station = (await pool.query('SELECT * FROM cr_stations WHERE id=$1', [st])).rows[0];
    if (!station) return emptyBootstrap(actorEmail);
    return { station, needs_bootstrap: false };
  }

  async function listCategories() {
    try {
      const r = await pool.query(
        `SELECT key, label, active FROM cr_log_categories WHERE active = true ORDER BY label ASC`
      );
      return r.rows;
    } catch {
      return [];
    }
  }

  async function createLog(input) {
    await assertShiftBelongsToStation(input.shift_id, input.station_id, { requireActive: true });
    if (input.unit_id) {
      await assertUnitBelongsToStation(input.unit_id, input.station_id);
    }
    const ops = require('./ops-usability');
    const hasExplicitEnd = input.event_ended_at != null || input.event_end != null;
    const ongoing = input.ongoing === true;
    const startedRaw = input.event_started_at || input.event_start || input.event_at || nowIso();
    // Backward-compatible posts without an end → instantaneous event unless marked ongoing.
    const endedRaw = hasExplicitEnd
      ? input.event_ended_at || input.event_end
      : ongoing
        ? null
        : startedRaw;
    const window = ops.validateEventWindow({
      event_started_at: startedRaw,
      event_ended_at: endedRaw,
      ongoing,
    });
    return tx(async (c) => {
      const id = generateId();
      const eventAt = window.startIso;
      const baseParams = [
        id,
        input.shift_id,
        input.station_id,
        input.unit_id || null,
        input.category || 'Operations',
        input.priority || 'Normal',
        input.summary,
        input.details || null,
        eventAt,
        !!input.follow_up,
        !!input.carryover,
        input.maintainx_asset_id || null,
        input.maintainx_asset_label || null,
        input.maintainx_wo_id || null,
        input.maintainx_wo_label || null,
        input.created_by,
      ];
      const customerName = input.customer_name ? String(input.customer_name).slice(0, 180) : null;
      const locationLabel = input.location_label ? String(input.location_label).slice(0, 180) : null;
      const requiresAck = !!(input.requires_ack || input.follow_up);
      const shiftPeriod = input.shift_period === 'Day' || input.shift_period === 'Night' ? input.shift_period : null;
      let r;
      try {
        r = await c.query(
          `INSERT INTO cr_shift_logs (
            id, shift_id, station_id, unit_id, category, priority, summary, details, event_at,
            follow_up, carryover, maintainx_asset_id, maintainx_asset_label, maintainx_wo_id, maintainx_wo_label, created_by,
            customer_name, location_label, requires_ack, shift_period, start_time, end_time,
            event_started_at, event_ended_at, ongoing
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING *`,
          [
            ...baseParams,
            customerName,
            locationLabel,
            requiresAck,
            shiftPeriod,
            input.start_time || null,
            input.end_time || null,
            window.startIso,
            window.endIso,
            !!(ongoing || input.ongoing) && !window.endIso,
          ]
        );
      } catch (err) {
        // Older schemas may lack parity columns; degrade gracefully.
        if (!String(err && err.code).includes('42703') && !/requires_ack|customer_name|shift_period|start_time|event_started/i.test(String(err && err.message))) {
          throw err;
        }
        try {
          r = await c.query(
            `INSERT INTO cr_shift_logs (
              id, shift_id, station_id, unit_id, category, priority, summary, details, event_at,
              follow_up, carryover, maintainx_asset_id, maintainx_asset_label, maintainx_wo_id, maintainx_wo_label, created_by,
              customer_name, location_label, requires_ack, shift_period, start_time, end_time
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
            [
              ...baseParams,
              customerName,
              locationLabel,
              requiresAck,
              shiftPeriod,
              input.start_time || null,
              input.end_time || null,
            ]
          );
        } catch (err2) {
          if (!String(err2 && err2.code).includes('42703') && !String(err2 && err2.message).includes('customer_name')) {
            throw err2;
          }
          r = await c.query(
            `INSERT INTO cr_shift_logs (
              id, shift_id, station_id, unit_id, category, priority, summary, details, event_at,
              follow_up, carryover, maintainx_asset_id, maintainx_asset_label, maintainx_wo_id, maintainx_wo_label, created_by
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
            baseParams
          );
        }
      }
      const row = r.rows[0];
      await c.query(
        `INSERT INTO cr_shift_log_revisions (log_id, revision_no, snapshot, changed_by)
         VALUES ($1,1,$2::jsonb,$3)`,
        [row.id, JSON.stringify(row), input.created_by]
      );
      return row;
    });
  }

  async function updateLog(id, patch, actor) {
    return tx(async (c) => {
      const cur = (await c.query('SELECT * FROM cr_shift_logs WHERE id=$1', [id])).rows[0];
      if (!cur) return null;
      const ops = require('./ops-usability');
      let eventStarted = patch.event_started_at || patch.event_start || patch.event_at || null;
      let eventEnded = patch.event_ended_at != null ? patch.event_ended_at : patch.event_end;
      if (eventStarted || eventEnded != null || patch.ongoing != null) {
        const start = eventStarted || cur.event_started_at || cur.event_at;
        const end =
          eventEnded !== undefined
            ? eventEnded || null
            : cur.event_ended_at || null;
        const ongoing = patch.ongoing != null ? !!patch.ongoing : !!cur.ongoing && !end;
        const window = ops.validateEventWindow({
          event_started_at: start,
          event_ended_at: end,
          ongoing,
        });
        eventStarted = window.startIso;
        eventEnded = window.endIso;
        patch._ongoing = ongoing && !window.endIso;
      }
      let r;
      try {
        r = await c.query(
          `UPDATE cr_shift_logs SET
            summary=COALESCE($2,summary), details=COALESCE($3,details), category=COALESCE($4,category),
            priority=COALESCE($5,priority), follow_up=COALESCE($6,follow_up), carryover=COALESCE($7,carryover),
            unit_id=COALESCE($8,unit_id), event_at=COALESCE($9,event_at),
            maintainx_asset_id=COALESCE($10,maintainx_asset_id), maintainx_asset_label=COALESCE($11,maintainx_asset_label),
            maintainx_wo_id=COALESCE($12,maintainx_wo_id), maintainx_wo_label=COALESCE($13,maintainx_wo_label),
            event_started_at=COALESCE($15,event_started_at), event_ended_at=COALESCE($16,event_ended_at),
            ongoing=COALESCE($17,ongoing), correction_reason=COALESCE($18,correction_reason),
            customer_name=COALESCE($19,customer_name), location_label=COALESCE($20,location_label),
            requires_ack=COALESCE($21,requires_ack),
            updated_by=$14, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            id,
            patch.summary ?? null,
            patch.details ?? null,
            patch.category ?? null,
            patch.priority ?? null,
            patch.follow_up != null ? !!patch.follow_up : null,
            patch.carryover != null ? !!patch.carryover : null,
            patch.unit_id ?? null,
            eventStarted || patch.event_at || null,
            patch.maintainx_asset_id ?? null,
            patch.maintainx_asset_label ?? null,
            patch.maintainx_wo_id ?? null,
            patch.maintainx_wo_label ?? null,
            actor,
            eventStarted || null,
            eventEnded !== undefined ? eventEnded : null,
            patch._ongoing != null ? !!patch._ongoing : null,
            patch.correction_reason ?? null,
            patch.customer_name ?? null,
            patch.location_label ?? null,
            patch.requires_ack != null ? !!patch.requires_ack : null,
          ]
        );
      } catch (err) {
        if (!/event_started|correction_reason|requires_ack/i.test(String(err && err.message))) throw err;
        r = await c.query(
          `UPDATE cr_shift_logs SET
            summary=COALESCE($2,summary), details=COALESCE($3,details), category=COALESCE($4,category),
            priority=COALESCE($5,priority), follow_up=COALESCE($6,follow_up), carryover=COALESCE($7,carryover),
            unit_id=COALESCE($8,unit_id), event_at=COALESCE($9,event_at),
            maintainx_asset_id=COALESCE($10,maintainx_asset_id), maintainx_asset_label=COALESCE($11,maintainx_asset_label),
            maintainx_wo_id=COALESCE($12,maintainx_wo_id), maintainx_wo_label=COALESCE($13,maintainx_wo_label),
            updated_by=$14, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            id,
            patch.summary ?? null,
            patch.details ?? null,
            patch.category ?? null,
            patch.priority ?? null,
            patch.follow_up != null ? !!patch.follow_up : null,
            patch.carryover != null ? !!patch.carryover : null,
            patch.unit_id ?? null,
            eventStarted || patch.event_at || null,
            patch.maintainx_asset_id ?? null,
            patch.maintainx_asset_label ?? null,
            patch.maintainx_wo_id ?? null,
            patch.maintainx_wo_label ?? null,
            actor,
          ]
        );
      }
      const row = r.rows[0];
      const rev = (
        await c.query(`SELECT COALESCE(MAX(revision_no),0)+1 AS n FROM cr_shift_log_revisions WHERE log_id=$1`, [id])
      ).rows[0].n;
      try {
        await c.query(
          `INSERT INTO cr_shift_log_revisions (log_id, revision_no, snapshot, changed_by, change_reason)
           VALUES ($1,$2,$3::jsonb,$4,$5)`,
          [id, rev, JSON.stringify({ previous: cur, next: row }), actor, patch.correction_reason || null]
        );
      } catch {
        await c.query(
          `INSERT INTO cr_shift_log_revisions (log_id, revision_no, snapshot, changed_by) VALUES ($1,$2,$3::jsonb,$4)`,
          [id, rev, JSON.stringify(row), actor]
        );
      }
      return row;
    });
  }

  async function listLogs(filters = {}) {
    const clauses = [];
    const params = [];
    function add(sql, v) {
      params.push(v);
      clauses.push(`${sql}$${params.length}`);
    }
    if (filters.shift_id) add('shift_id=', filters.shift_id);
    if (filters.station_id) add('station_id=', filters.station_id);
    if (filters.unit_id) add('unit_id=', filters.unit_id);
    if (filters.category) add('category=', filters.category);
    if (filters.priority) add('priority=', filters.priority);
    if (filters.maintainx_asset_id) add('maintainx_asset_id=', String(filters.maintainx_asset_id));
    if (filters.created_by) {
      params.push(String(filters.created_by).toLowerCase());
      clauses.push(`lower(created_by)=$${params.length}`);
    }
    if (filters.from || filters.event_from) {
      params.push(filters.from || filters.event_from);
      clauses.push(`COALESCE(event_started_at, event_at) >= $${params.length}::timestamptz`);
    }
    if (filters.to || filters.event_to) {
      params.push(filters.to || filters.event_to);
      clauses.push(`COALESCE(event_started_at, event_at) <= $${params.length}::timestamptz`);
    }
    if (filters.customer) {
      params.push(`%${String(filters.customer).toLowerCase()}%`);
      clauses.push(`lower(COALESCE(customer_name,'')) LIKE $${params.length}`);
    }
    if (filters.location) {
      params.push(`%${String(filters.location).toLowerCase()}%`);
      clauses.push(`lower(COALESCE(location_label,'')) LIKE $${params.length}`);
    }
    let where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    if (filters.ack === 'unacked') {
      where += (where ? ' AND ' : 'WHERE ') +
        `NOT EXISTS (SELECT 1 FROM cr_acknowledgements a WHERE a.target_type='shift_log' AND a.target_id=cr_shift_logs.id)`;
    }
    if (filters.ack === 'acked') {
      where += (where ? ' AND ' : 'WHERE ') +
        `EXISTS (SELECT 1 FROM cr_acknowledgements a WHERE a.target_type='shift_log' AND a.target_id=cr_shift_logs.id)`;
    }
    const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    params.push(limit);
    params.push(offset);
    const order =
      filters.sort === 'chronological' || filters.sort === 'asc'
        ? 'COALESCE(event_started_at, event_at) ASC, created_at ASC, id ASC'
        : 'COALESCE(event_started_at, event_at) DESC, created_at DESC, id DESC';
    const countParams = params.slice(0, -2);
    const countSql = `SELECT COUNT(*)::int AS n FROM cr_shift_logs ${where}`;
    const total = (await pool.query(countSql, countParams)).rows[0]?.n || 0;
    const rows = (
      await pool.query(
        `SELECT * FROM cr_shift_logs ${where} ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      )
    ).rows;
    const ids = rows.map((r) => r.id);
    let acks = [];
    if (ids.length) {
      acks = (await pool.query(
        `SELECT * FROM cr_acknowledgements WHERE target_type='shift_log' AND target_id = ANY($1::uuid[])`,
        [ids]
      )).rows;
    }
    return {
      logs: rows.map((l) => ({
        ...l,
        acknowledgements: acks.filter((a) => a.target_id === l.id),
      })),
      total,
      limit,
      offset,
    };
  }

  async function listLogRevisions(logId) {
    const r = await pool.query(
      `SELECT * FROM cr_shift_log_revisions WHERE log_id=$1 ORDER BY revision_no`,
      [logId]
    );
    return r.rows;
  }

  async function acknowledge({ target_type, target_id, user_email, shift_id }) {
    try {
      const r = await pool.query(
        `INSERT INTO cr_acknowledgements (target_type, target_id, user_email, shift_id)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [target_type, target_id, user_email, shift_id || null]
      );
      return { acknowledgement: r.rows[0], duplicate: false };
    } catch (err) {
      if (err && err.code === '23505') {
        const existing = (
          await pool.query(
            `SELECT * FROM cr_acknowledgements WHERE target_type=$1 AND target_id=$2 AND user_email=$3`,
            [target_type, target_id, user_email]
          )
        ).rows[0];
        return { acknowledgement: existing, duplicate: true };
      }
      throw err;
    }
  }

  async function createBoard(input) {
    if (input.unit_id) {
      await assertUnitBelongsToStation(input.unit_id, input.station_id);
    }
    const affected = Array.isArray(input.affected_units)
      ? input.affected_units
      : String(input.affected_units || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    const params = [
      input.station_id,
      input.unit_id || null,
      input.title,
      input.description || null,
      input.category || 'Operations',
      input.priority || 'Normal',
      input.status || 'Open',
      input.owner_email || null,
      input.target_date || null,
      input.linked_log_id || null,
      input.maintainx_asset_id || null,
      input.maintainx_asset_label || null,
      input.maintainx_wo_id || null,
      input.maintainx_wo_label || null,
      input.created_by,
      input.board_kind || 'operating_issue',
      !!input.pinned,
    ];
    try {
      const r = await pool.query(
        `INSERT INTO cr_board_items (
          station_id, unit_id, title, description, category, priority, status, owner_email, target_date,
          linked_log_id, maintainx_asset_id, maintainx_asset_label, maintainx_wo_id, maintainx_wo_label,
          created_by, board_kind, pinned, item_type, affected_units
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb) RETURNING *`,
        [...params, input.item_type || 'general', JSON.stringify(affected)]
      );
      return r.rows[0];
    } catch (err) {
      if (!String(err && err.code).includes('42703') && !/item_type|affected_units|board_kind|pinned/i.test(String(err && err.message))) {
        throw err;
      }
      const r = await pool.query(
        `INSERT INTO cr_board_items (
          station_id, unit_id, title, description, category, priority, status, owner_email, target_date,
          linked_log_id, maintainx_asset_id, maintainx_asset_label, maintainx_wo_id, maintainx_wo_label,
          created_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        params.slice(0, 15)
      );
      return r.rows[0];
    }
  }

  async function updateBoard(id, patch, actor) {
    const r = await pool.query(
      `UPDATE cr_board_items SET
        title=COALESCE($2,title), description=COALESCE($3,description), category=COALESCE($4,category),
        priority=COALESCE($5,priority), status=COALESCE($6,status), owner_email=COALESCE($7,owner_email),
        target_date=COALESCE($8,target_date), unit_id=COALESCE($9,unit_id),
        updated_by=$10, updated_at=now(),
        resolved_by=CASE WHEN $6='Resolved' THEN $10 ELSE resolved_by END,
        resolved_at=CASE WHEN $6='Resolved' THEN COALESCE(resolved_at, now()) ELSE resolved_at END,
        resolution_note=CASE WHEN $6='Resolved' THEN COALESCE($11, resolution_note) ELSE resolution_note END
       WHERE id=$1 RETURNING *`,
      [
        id,
        patch.title ?? null,
        patch.description ?? null,
        patch.category ?? null,
        patch.priority ?? null,
        patch.status ?? null,
        patch.owner_email ?? null,
        patch.target_date ?? null,
        patch.unit_id ?? null,
        actor,
        patch.resolution_note ?? null,
      ]
    );
    return r.rows[0] || null;
  }

  async function resolveBoard(id, actor, note) {
    return updateBoard(id, { status: 'Resolved', resolution_note: note || null }, actor);
  }

  async function listBoard(filters = {}) {
    const params = [];
    const clauses = [];
    if (filters.station_id) {
      params.push(filters.station_id);
      clauses.push(`station_id=$${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status=$${params.length}`);
    }
    if (filters.open_only) clauses.push(`status<>'Resolved'`);
    if (filters.board_kind) {
      params.push(filters.board_kind);
      clauses.push(`board_kind=$${params.length}`);
    }
    if (filters.pinned === true || filters.pinned === 'true') clauses.push(`pinned=true`);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return (await pool.query(
      `SELECT * FROM cr_board_items ${where} ORDER BY pinned DESC, created_at DESC LIMIT 500`,
      params
    )).rows;
  }

  async function createTask(input) {
    const r = await pool.query(
      `INSERT INTO cr_tasks (
        station_id, unit_id, title, description, assignee_email, due_at, priority, source, status,
        linked_log_id, linked_board_id, created_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        input.station_id,
        input.unit_id || null,
        input.title,
        input.description || null,
        input.assignee_email || null,
        input.due_at || null,
        input.priority || 'Normal',
        input.source || 'manual',
        input.status || 'Open',
        input.linked_log_id || null,
        input.linked_board_id || null,
        input.created_by,
      ]
    );
    const row = r.rows[0];
    return { ...row, overdue: isTaskOverdue(row) };
  }

  async function updateTask(id, patch, actor) {
    const r = await pool.query(
      `UPDATE cr_tasks SET
        title=COALESCE($2,title), description=COALESCE($3,description),
        assignee_email=COALESCE($4,assignee_email), due_at=COALESCE($5,due_at),
        priority=COALESCE($6,priority), status=COALESCE($7,status), updated_at=now(),
        completed_by=CASE WHEN $7='Completed' THEN $8 ELSE completed_by END,
        completed_at=CASE WHEN $7='Completed' THEN COALESCE(completed_at, now()) ELSE completed_at END,
        completion_note=CASE WHEN $7='Completed' THEN COALESCE($9, completion_note) ELSE completion_note END
       WHERE id=$1 RETURNING *`,
      [
        id,
        patch.title ?? null,
        patch.description ?? null,
        patch.assignee_email ?? null,
        patch.due_at ?? null,
        patch.priority ?? null,
        patch.status ?? null,
        actor,
        patch.completion_note ?? null,
      ]
    );
    const row = r.rows[0];
    return row ? { ...row, overdue: isTaskOverdue(row) } : null;
  }

  async function listTasks(filters = {}) {
    const params = [];
    const clauses = [];
    if (filters.station_id) {
      params.push(filters.station_id);
      clauses.push(`station_id=$${params.length}`);
    }
    if (filters.assignee_email) {
      params.push(filters.assignee_email);
      clauses.push(`assignee_email=$${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status=$${params.length}`);
    }
    if (filters.open_only) clauses.push(`status IN ('Open','In Progress')`);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = (await pool.query(`SELECT * FROM cr_tasks ${where} ORDER BY due_at NULLS LAST LIMIT 500`, params)).rows;
    return rows.map((t) => ({ ...t, overdue: isTaskOverdue(t) }));
  }

  async function completeShift(shiftId) {
    const r = await pool.query(
      `UPDATE cr_shifts SET status='completed', updated_at=now() WHERE id=$1 RETURNING *`,
      [shiftId]
    );
    return r.rows[0] || null;
  }

  async function createHandover({
    outgoing_shift_id,
    incoming_shift_id,
    station_id,
    outgoing_note,
    outgoing_by,
    departing_operator_email = null,
    incoming_operator_email = null,
    shift_label = null,
    sections = null,
    work_orders = null,
    unit_conditions = null,
  }) {
    // A04: joint validation — outgoing shift must belong to the stated station.
    await assertShiftBelongsToStation(outgoing_shift_id, station_id, { requireActive: false });
    if (incoming_shift_id) {
      await assertShiftBelongsToStation(incoming_shift_id, station_id, { requireActive: false });
    }
    const logs = (await pool.query(`SELECT * FROM cr_shift_logs WHERE shift_id=$1`, [outgoing_shift_id])).rows;
    const board = (await pool.query(`SELECT * FROM cr_board_items WHERE station_id=$1`, [station_id])).rows;
    const tasks = (await pool.query(`SELECT * FROM cr_tasks WHERE station_id=$1`, [station_id])).rows;
    let actItems = [];
    let notes = [];
    try {
      actItems = (
        await pool.query(
          `SELECT * FROM cr_act_items WHERE station_id=$1 AND status IN ('Open','In Progress')`,
          [station_id]
        )
      ).rows;
      notes = (
        await pool.query(
          `SELECT * FROM cr_station_notes WHERE station_id=$1 AND status IN ('Open','Monitoring')`,
          [station_id]
        )
      ).rows;
    } catch {
      actItems = [];
      notes = [];
    }
    const payload = buildHandoverPayload({ logs, board, tasks, actItems, notes });
    const r = await pool.query(
      `INSERT INTO cr_handovers (
         outgoing_shift_id, incoming_shift_id, station_id, outgoing_note, outgoing_by, payload,
         departing_operator_email, incoming_operator_email, shift_label
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9) RETURNING *`,
      [
        outgoing_shift_id,
        incoming_shift_id || null,
        station_id,
        outgoing_note || null,
        outgoing_by,
        JSON.stringify(payload),
        departing_operator_email || null,
        incoming_operator_email || null,
        shift_label || null,
      ]
    );
    const handover = r.rows[0];
    const parity = require('./parity');
    if (sections && typeof sections === 'object') {
      try {
        await parity.saveHandoverSections(handover.id, station_id, sections);
      } catch {
        // Sections table may not exist until migration 026 is applied.
      }
    }
    if (Array.isArray(work_orders) && work_orders.length) {
      await parity.saveHandoverWorkOrders(handover.id, station_id, work_orders);
    }
    if (Array.isArray(unit_conditions) && unit_conditions.length) {
      await parity.saveHandoverUnitConditions(handover.id, station_id, unit_conditions);
    }
    return handover;
  }

  async function ackHandover(id, userEmail) {
    return tx(async (c) => {
      const existing = (await c.query(`SELECT * FROM cr_handovers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!existing) return null;
      if (existing.status === 'draft') {
        const err = new Error('Draft handovers cannot be acknowledged');
        err.status = 409;
        err.code = 'DRAFT_NOT_ACKABLE';
        throw err;
      }
      const r = await c.query(
        `UPDATE cr_handovers SET incoming_ack_by=$2, incoming_ack_at=now()
         WHERE id=$1 AND (status IS NULL OR status='submitted') RETURNING *`,
        [id, userEmail]
      );
      const row = r.rows[0];
      if (!row) return null;
      await c.query(
        `INSERT INTO cr_acknowledgements (target_type, target_id, user_email, shift_id)
         VALUES ('handover',$1,$2,$3)
         ON CONFLICT (target_type, target_id, user_email) DO NOTHING`,
        [id, userEmail, row.incoming_shift_id]
      );
      return row;
    });
  }

  async function listHandovers(stationId) {
    const r = stationId
      ? await pool.query(
          `SELECT * FROM cr_handovers
           WHERE station_id=$1 AND (status IS NULL OR status='submitted')
           ORDER BY outgoing_at DESC LIMIT 100`,
          [stationId]
        )
      : await pool.query(
          `SELECT * FROM cr_handovers
           WHERE status IS NULL OR status='submitted'
           ORDER BY outgoing_at DESC LIMIT 100`
        );
    return r.rows;
  }

  async function createSchedule(input) {
    if (!input?.station_id) {
      const err = new Error('Control Room stations not bootstrapped');
      err.code = 'CR_NEEDS_BOOTSTRAP';
      throw err;
    }
    const r = await pool.query(
      `INSERT INTO cr_schedule_assignments
        (station_id, operator_email, work_date, starts_at, ends_at, role_context, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        input.station_id,
        input.operator_email,
        input.work_date,
        input.starts_at,
        input.ends_at,
        input.role_context || null,
        input.created_by,
      ]
    );
    return r.rows[0];
  }

  async function listSchedule(filters = {}) {
    const params = [];
    const clauses = [];
    if (filters.station_id) {
      params.push(filters.station_id);
      clauses.push(`station_id=$${params.length}`);
    }
    if (filters.work_date) {
      params.push(filters.work_date);
      clauses.push(`work_date=$${params.length}`);
    } else {
      if (filters.work_date_from) {
        params.push(filters.work_date_from);
        clauses.push(`work_date>=$${params.length}`);
      }
      if (filters.work_date_to) {
        params.push(filters.work_date_to);
        clauses.push(`work_date<=$${params.length}`);
      }
    }
    if (filters.operator_email) {
      params.push(filters.operator_email);
      clauses.push(`operator_email=$${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const assignments = (
      await pool.query(`SELECT * FROM cr_schedule_assignments ${where} ORDER BY starts_at`, params)
    ).rows;
    const overlaps = detectScheduleOverlaps(assignments);
    let gaps = [];
    let gaps_by_date = undefined;
    if (filters.station_id && filters.work_date) {
      gaps = detectCoverageGaps(
        assignments,
        `${filters.work_date}T00:00:00.000Z`,
        `${filters.work_date}T23:59:59.999Z`,
        filters.station_id
      );
    } else if (filters.station_id && filters.work_date_from && filters.work_date_to) {
      gaps_by_date = buildGapsByDate(
        assignments,
        filters.station_id,
        filters.work_date_from,
        filters.work_date_to
      );
      gaps = Object.values(gaps_by_date).flat();
    }
    const result = { assignments, overlaps, gaps };
    if (gaps_by_date) result.gaps_by_date = gaps_by_date;
    return result;
  }

  async function getScheduleById(id) {
    const r = await pool.query(`SELECT * FROM cr_schedule_assignments WHERE id=$1`, [id]);
    return r.rows[0] || null;
  }

  async function updateSchedule(id, patch) {
    const cur = await getScheduleById(id);
    if (!cur) return null;
    const operator_email = patch.operator_email != null ? patch.operator_email : cur.operator_email;
    const work_date = patch.work_date != null ? patch.work_date : cur.work_date;
    const starts_at = patch.starts_at != null ? patch.starts_at : cur.starts_at;
    const ends_at = patch.ends_at != null ? patch.ends_at : cur.ends_at;
    const role_context = patch.role_context !== undefined ? patch.role_context : cur.role_context;
    const r = await pool.query(
      `UPDATE cr_schedule_assignments
       SET operator_email=$2, work_date=$3, starts_at=$4, ends_at=$5, role_context=$6,
           updated_by=$7, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [id, operator_email, work_date, starts_at, ends_at, role_context, patch.updated_by || null]
    );
    return r.rows[0] || null;
  }

  async function deleteSchedule(id) {
    const r = await pool.query(`DELETE FROM cr_schedule_assignments WHERE id=$1 RETURNING id`, [id]);
    return r.rowCount > 0;
  }

  async function getSupervisorOverview(stationId) {
    const ctx = await getCurrentShiftContext(stationId);
    if (ctx.needs_bootstrap || !ctx.station?.id) {
      return {
        needs_bootstrap: true,
        bootstrap_message: ctx.bootstrap_message || 'Control Room stations not bootstrapped',
        active_operators: [],
        coverage_gaps: [],
        overlaps: [],
        unacknowledged_attention_urgent: [],
        open_board_items: [],
        overdue_tasks: [],
        pending_handover: null,
        units_with_issues: [],
        recent_important: [],
        current: ctx,
      };
    }
    const sid = ctx.station.id;
    const logPage = await listLogs({ station_id: sid, limit: 200 });
    const logs = Array.isArray(logPage) ? logPage : logPage.logs || [];
    const unackedImportant = logs.filter(
      (l) => (l.priority === 'Attention' || l.priority === 'Urgent') && !(l.acknowledgements || []).length
    );
    const openBoard = await listBoard({ station_id: sid, open_only: true });
    const tasks = await listTasks({ station_id: sid, open_only: true });
    const overdue = tasks.filter((t) => t.overdue);
    const handovers = await listHandovers(sid);
    const pendingHandover = handovers.find((h) => !h.incoming_ack_at) || null;
    const today = nowIso().slice(0, 10);
    const schedule = await listSchedule({ station_id: sid, work_date: today });
    return {
      needs_bootstrap: false,
      active_operators: (ctx.assignments || []).map((a) => a.operator_email),
      coverage_gaps: schedule.gaps,
      overlaps: schedule.overlaps,
      unacknowledged_attention_urgent: unackedImportant,
      open_board_items: openBoard,
      overdue_tasks: overdue,
      pending_handover: pendingHandover,
      units_with_issues: [
        ...new Set([
          ...openBoard.map((b) => b.unit_id).filter(Boolean),
          ...unackedImportant.map((l) => l.unit_id).filter(Boolean),
        ]),
      ],
      recent_important: ctx.recent_important,
      current: ctx,
    };
  }

  async function listHistory(filters = {}) {
    // Delegate filter assembly similar to memory store via SQL unions would be large;
    // compose from list helpers for consistency.
    const logPage = await listLogs(filters);
    const memLike = {
      logs: Array.isArray(logPage) ? logPage : logPage.logs || [],
      board: await listBoard(filters),
      tasks: await listTasks(filters),
      handovers: await listHandovers(filters.station_id),
    };
    const items = [];
    for (const l of memLike.logs) {
      items.push({
        record_type: 'shift_log',
        id: l.id,
        at: l.event_at,
        station_id: l.station_id,
        unit_id: l.unit_id,
        operator: l.created_by,
        category: l.category,
        priority: l.priority,
        status: null,
        summary: l.summary,
        shift_id: l.shift_id,
      });
    }
    for (const b of memLike.board) {
      items.push({
        record_type: 'board',
        id: b.id,
        at: b.created_at,
        station_id: b.station_id,
        unit_id: b.unit_id,
        operator: b.created_by,
        category: b.category,
        priority: b.priority,
        status: b.status,
        summary: b.title,
        shift_id: null,
      });
    }
    for (const t of memLike.tasks) {
      items.push({
        record_type: 'task',
        id: t.id,
        at: t.created_at,
        station_id: t.station_id,
        unit_id: t.unit_id,
        operator: t.created_by,
        category: null,
        priority: t.priority,
        status: t.status,
        summary: t.title,
        shift_id: null,
      });
    }
    for (const h of memLike.handovers) {
      items.push({
        record_type: 'handover',
        id: h.id,
        at: h.outgoing_at,
        station_id: h.station_id,
        unit_id: null,
        operator: h.outgoing_by,
        category: null,
        priority: null,
        status: h.incoming_ack_at ? 'acknowledged' : 'pending',
        summary: h.outgoing_note || 'Handover',
        shift_id: h.outgoing_shift_id,
      });
    }
    let out = items;
    if (filters.record_type) out = out.filter((i) => i.record_type === filters.record_type);
    if (filters.priority) out = out.filter((i) => i.priority === filters.priority);
    if (filters.operator) out = out.filter((i) => i.operator === filters.operator);
    if (filters.status) out = out.filter((i) => i.status === filters.status);
    if (filters.shift_id) out = out.filter((i) => i.shift_id === filters.shift_id);
    return out.sort((a, b) => new Date(b.at) - new Date(a.at));
  }

  return {
    kind: 'postgres',
    listStations,
    listUnits,
    createStation,
    createUnit,
    ensureActiveShift,
    createActiveShift,
    getCurrentShiftContext,
    resolveStationOrBootstrap,
    isShiftCurrent,
    listCategories,
    createLog,
    updateLog,
    listLogs,
    listLogRevisions,
    acknowledge,
    createBoard,
    updateBoard,
    resolveBoard,
    listBoard,
    createTask,
    updateTask,
    listTasks,
    completeShift,
    createHandover,
    ackHandover,
    listHandovers,
    createSchedule,
    listSchedule,
    getScheduleById,
    updateSchedule,
    deleteSchedule,
    getSupervisorOverview,
    listHistory,
  };
}

module.exports = { createPostgresStore };
