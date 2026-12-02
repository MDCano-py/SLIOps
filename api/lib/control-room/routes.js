/**
 * /hub/control-room/* routes
 */
const authErrors = require('../auth-errors');
const { recordSecurityAudit } = require('../security-audit');
const { getControlRoomStore } = require('./store');
const {
  CONTROL_ROOM_PERMS,
  hasCrPerm,
  hasElevated,
  canViewControlRoom,
  canAccessCrResource,
} = require('./permissions');

function slugifyKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function canManageStations(permissions) {
  return hasElevated(permissions) || hasCrPerm(permissions, CONTROL_ROOM_PERMS.supervisor);
}

function json(res, status, body) {
  res.status(status).json(body);
  return true;
}

function parseBody(req) {
  if (!req.body) return null;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return typeof req.body === 'object' ? req.body : null;
}

function queryOf(req) {
  return req.query || {};
}

const DEFAULT_LOG_CATEGORIES = [
  { key: 'operations', label: 'Operations', active: true },
  { key: 'maintenance', label: 'Maintenance', active: true },
  { key: 'safety', label: 'Safety', active: true },
  { key: 'process', label: 'Process', active: true },
  { key: 'communication', label: 'Communication', active: true },
  { key: 'other', label: 'Other', active: true },
  { key: 'ops-preventable', label: 'Ops Preventable', active: true },
  { key: 'hq-preventable', label: 'HQ-Preventable', active: true },
  { key: 'non-prev-sd', label: 'Non-Prev SD', active: true },
  { key: 'field-note', label: 'Field Note', active: true },
  { key: 'customer-note', label: 'Customer Note', active: true },
  { key: 'work-order', label: 'Work Order', active: true },
  { key: 'shift-change', label: 'Shift Change', active: true },
];

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || '')
  );
}

/** A05: resolve a provisioned WOS directory identity; never trust caller-supplied IDs alone. */
async function requireDirectoryEmployee(emailRaw) {
  const email = String(emailRaw || '')
    .trim()
    .toLowerCase();
  if (!email || !email.includes('@')) {
    const err = new Error('Valid employee email required');
    err.status = 400;
    err.code = 'INVALID_EMAIL';
    throw err;
  }
  const { listEmployees } = require('../user-directory');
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
    (e) => String(e.email || e.userPrincipalName || '').trim().toLowerCase() === email
  );
  if (!known) {
    const err = new Error('Employee email is not a provisioned WOS directory identity');
    err.status = 422;
    err.code = 'UNKNOWN_ASSIGNEE';
    throw err;
  }
  return {
    email,
    user_id: known.id || known.external_id || email,
    name: known.name || known.displayName || email,
  };
}

/** Defense-in-depth: strip embedded ?query from proxied path values. */
function normalizeHubPath(path, req) {
  if (typeof path !== 'string' || !path.includes('?')) return path;
  const qi = path.indexOf('?');
  const embedded = new URLSearchParams(path.slice(qi + 1));
  if (!req.query || typeof req.query !== 'object') req.query = {};
  for (const [k, v] of embedded.entries()) {
    if (k === 'path') continue;
    if (req.query[k] == null) req.query[k] = v;
  }
  return path.slice(0, qi);
}

async function handleControlRoomRoutes(rawPath, req, res, ctx) {
  const path = normalizeHubPath(rawPath, req);
  if (!path.startsWith('/hub/control-room')) return false;

  // Schedule import / export / hours / shift templates (additive module).
  try {
    const { handleScheduleImportRoutes } = require('./schedule-import/routes');
    const importHandled = await handleScheduleImportRoutes(path, req, res, ctx);
    if (importHandled) return true;
  } catch (err) {
    if (path.includes('schedule-import') || path.includes('schedule-export') || path.includes('schedule-hours') || path.includes('shift-templates')) {
      return json(res, err.status || 500, {
        error: err.message,
        code: err.code || 'SCHEDULE_IMPORT_ERROR',
        ...(err.details ? { details: err.details } : {}),
      });
    }
  }

  const { actorEmail, permissions } = ctx;
  const method = req.method;
  const store = getControlRoomStore();
  const q = queryOf(req);

  function requireActor() {
    if (!actorEmail) {
      json(res, 401, authErrors.wosAuthRequiredBody());
      return false;
    }
    return true;
  }

  function requirePerm(permId, scope = {}) {
    if (!requireActor()) return false;
    // Shared-capability default: capability required; created_by is never an access gate.
    // Optional stationId/allowedStationIds reserved for future CONTROL_ROOM_STATION_SCOPE=on.
    if (!canAccessCrResource(permissions, permId, scope)) {
      json(res, 403, authErrors.wosForbiddenBody());
      return false;
    }
    return true;
  }

  if (!canViewControlRoom(permissions) && method === 'GET') {
    if (!requireActor()) return true;
    return json(res, 403, authErrors.wosForbiddenBody());
  }

  // P0: server-side mandatory note acknowledgement gate (exempt list only).
  // Audience is derived from authorized stations — never from a client station_id alone.
  const opsUsability = require('./ops-usability');
  async function authorizedStationIdsForActor() {
    if (hasElevated(permissions) || hasCrPerm(permissions, CONTROL_ROOM_PERMS.supervisor)) {
      return null; // all stations + control_room notes
    }
    try {
      const stations = await store.listStations();
      return (stations || []).map((s) => s.id);
    } catch {
      return [];
    }
  }
  if (actorEmail && canViewControlRoom(permissions) && !opsUsability.isAckGateExemptPath(path, method)) {
    try {
      const allowedStationIds = await authorizedStationIdsForActor();
      const outstanding = await opsUsability.listOutstandingMandatoryNotes({
        userEmail: actorEmail,
        allowedStationIds,
      });
      if (outstanding.length) {
        return json(res, 423, {
          error: 'Mandatory note acknowledgement required',
          code: 'CR_MANDATORY_ACK_REQUIRED',
          outstanding_count: outstanding.length,
          notes: outstanding.map((n) => ({
            id: n.id,
            title: n.title,
            body_text: n.body_text,
            note_kind: n.note_kind,
            urgency: n.urgency,
            station_id: n.station_id,
            audience_scope: n.audience_scope,
            note_version: n.note_version,
            created_by: n.created_by,
            created_at: n.created_at,
          })),
        });
      }
    } catch (err) {
      if (err && (err.code === 'CR_ACK_SCHEMA_MISSING' || opsUsability.schemaMissingError(err))) {
        // Migration 033 not applied — do not block Control Room.
      } else {
        return json(res, 503, {
          error: 'Unable to verify mandatory acknowledgements',
          code: 'CR_ACK_GATE_UNAVAILABLE',
          detail: err && err.message,
        });
      }
    }
  }

  // GET /hub/control-room/meta
  if (path === '/hub/control-room/meta' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const stations = await store.listStations();
    const units = await store.listUnits(q.station_id || stations[0]?.id);
    let categories = DEFAULT_LOG_CATEGORIES;
    if (typeof store.listCategories === 'function') {
      try {
        const listed = await store.listCategories();
        if (Array.isArray(listed) && listed.length) categories = listed;
      } catch {
        categories = DEFAULT_LOG_CATEGORIES;
      }
    }
    const body = { stations, units, categories };
    // Store kind is a diagnostic — only for hub/admin
    if (hasElevated(permissions)) body.store = store.kind;
    // Attach mapped MaintainX equipment when inventory tables/mappings exist.
    if (q.station_id) {
      try {
        const { getStationEquipment } = require('../maintainx-inventory/mapping');
        body.equipment = await getStationEquipment(q.station_id);
      } catch {
        body.equipment = { locations: [], assets: [], unavailable: true };
      }
    }
    return json(res, 200, body);
  }

  // GET /hub/control-room/equipment — mapped MaintainX inventory for a station
  if (path === '/hub/control-room/equipment' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) {
      return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    }
    try {
      const { getStationEquipment } = require('../maintainx-inventory/mapping');
      return json(res, 200, await getStationEquipment(q.station_id));
    } catch (err) {
      return json(res, err.status || 503, {
        error: err.message || 'Equipment mapping unavailable',
        code: err.code || 'MX_EQUIPMENT_UNAVAILABLE',
      });
    }
  }

  // POST /hub/control-room/stations — authorized bootstrap (no fake defaults)
  if (path === '/hub/control-room/stations' && method === 'POST') {
    if (!requireActor()) return true;
    if (!canManageStations(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (typeof store.createStation !== 'function') {
      return json(res, 501, { error: 'Station create not supported by this store', code: 'CR_STORE_UNSUPPORTED' });
    }
    const body = parseBody(req) || {};
    const name = String(body.name || '').trim();
    const key = slugifyKey(body.key || name);
    if (!name || !key) {
      return json(res, 400, { error: 'Station name is required', code: 'CR_STATION_INVALID' });
    }
    try {
      const station = await store.createStation({ key, name });
      recordSecurityAudit('control_room.station_create', {
        actor: actorEmail,
        station_id: station.id,
        key: station.key,
      });
      return json(res, 201, { station });
    } catch (err) {
      return json(res, 400, { error: err.message || 'Could not create station', code: 'CR_STATION_CREATE_FAILED' });
    }
  }

  // POST /hub/control-room/units — authorized bootstrap
  if (path === '/hub/control-room/units' && method === 'POST') {
    if (!requireActor()) return true;
    if (!canManageStations(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (typeof store.createUnit !== 'function') {
      return json(res, 501, { error: 'Unit create not supported by this store', code: 'CR_STORE_UNSUPPORTED' });
    }
    const body = parseBody(req) || {};
    const name = String(body.name || '').trim();
    const stationId = body.station_id || q.station_id;
    const key = slugifyKey(body.key || name);
    if (!stationId || !name || !key) {
      return json(res, 400, {
        error: 'station_id and unit name are required',
        code: 'CR_UNIT_INVALID',
      });
    }
    try {
      const unit = await store.createUnit({ station_id: stationId, key, name });
      recordSecurityAudit('control_room.unit_create', {
        actor: actorEmail,
        station_id: stationId,
        unit_id: unit.id,
        key: unit.key,
      });
      return json(res, 201, { unit });
    } catch (err) {
      return json(res, 400, { error: err.message || 'Could not create unit', code: 'CR_UNIT_CREATE_FAILED' });
    }
  }

  // POST /hub/control-room/shifts/ensure — explicit authorized ensure (never used by GET)
  if (path === '/hub/control-room/shifts/ensure' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const body = parseBody(req) || {};
    const stationId = body.station_id || q.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    }
    try {
      let assignEmail = body.assign_operator_email || null;
      if (assignEmail) {
        const emp = await requireDirectoryEmployee(assignEmail);
        assignEmail = emp.email;
      }
      const ctxShift = await store.createActiveShift({
        stationId,
        actorEmail,
        startsAt: body.starts_at,
        endsAt: body.ends_at,
        name: body.name,
        assignOperatorEmail: assignEmail,
      });
      if (ctxShift.needs_bootstrap) {
        return json(res, 409, {
          error: 'Control Room stations not bootstrapped',
          code: 'CR_NEEDS_BOOTSTRAP',
          message: ctxShift.bootstrap_message,
        });
      }
      recordSecurityAudit('control_room.shift_ensure', {
        actor: actorEmail,
        shift_id: ctxShift.shift?.id,
        station_id: ctxShift.station?.id,
      });
      return json(res, 200, ctxShift);
    } catch (err) {
      return json(res, err.status || 400, {
        error: err.message,
        code: err.code || 'CR_SHIFT_ENSURE_FAILED',
        overlaps: err.overlaps,
      });
    }
  }

  // POST /hub/control-room/shifts/start — supervisor/scheduler starts a real shift
  if (path === '/hub/control-room/shifts/start' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const body = parseBody(req) || {};
    const stationId = body.station_id || q.station_id;
    if (stationId && !isUuid(stationId)) {
      return json(res, 400, { error: 'Invalid station_id', code: 'INVALID_ID' });
    }
    if (!stationId) {
      return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    }
    try {
      let assignEmail = body.assign_operator_email || body.operator_email || null;
      if (assignEmail) {
        const emp = await requireDirectoryEmployee(assignEmail);
        assignEmail = emp.email;
      }
      const ctxShift = await store.createActiveShift({
        stationId,
        actorEmail,
        startsAt: body.starts_at,
        endsAt: body.ends_at,
        name: body.name,
        // Explicit assignment only — never silently assign the supervisor/viewer.
        assignOperatorEmail: assignEmail,
        assignRoleContext: body.role_context || 'operator',
      });
      if (ctxShift.needs_bootstrap) {
        return json(res, 409, {
          error: 'Control Room stations not bootstrapped',
          code: 'CR_NEEDS_BOOTSTRAP',
          message: ctxShift.bootstrap_message,
        });
      }
      recordSecurityAudit('control_room.shift_start', {
        actor: actorEmail,
        shift_id: ctxShift.shift?.id,
        station_id: ctxShift.station?.id,
      });
      return json(res, 201, { shift: ctxShift.shift, station: ctxShift.station, assignments: ctxShift.assignments });
    } catch (err) {
      return json(res, err.status || 400, {
        error: err.message,
        code: err.code || 'CR_SHIFT_START_FAILED',
        overlaps: err.overlaps,
      });
    }
  }

  // GET /hub/control-room/current — read-only; never creates shifts or assignments
  if (path === '/hub/control-room/current' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const ctxShift = await store.getCurrentShiftContext(q.station_id, actorEmail);
    return json(res, 200, ctxShift);
  }

  // Logs
  if (path === '/hub/control-room/logs' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const page = await store.listLogs({
      shift_id: q.shift_id,
      station_id: q.station_id,
      unit_id: q.unit_id,
      category: q.category,
      priority: q.priority,
      customer: q.customer,
      location: q.location,
      ack: q.ack,
      maintainx_asset_id: q.maintainx_asset_id || q.equipment_id,
      created_by: q.created_by || q.submitted_by,
      from: q.from || q.event_from,
      to: q.to || q.event_to,
      sort: q.sort,
      limit: q.limit,
      offset: q.offset,
    });
    if (Array.isArray(page)) return json(res, 200, { logs: page, total: page.length });
    return json(res, 200, page);
  }

  if (path === '/hub/control-room/logs/batch' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.log)) return true;
    const body = parseBody(req) || {};
    const stationId = body.station_id;
    const shiftId = body.shift_id;
    if (!stationId || !isUuid(stationId) || !shiftId || !isUuid(shiftId)) {
      return json(res, 400, { error: 'station_id and shift_id required', code: 'INVALID_ID' });
    }
    const parity = require('./parity');
    const rows = (Array.isArray(body.entries) ? body.entries : []).map((e) => ({
      ...e,
      station_id: stationId,
      shift_id: shiftId,
      created_by: actorEmail,
    }));
    const logs = await parity.createLogsBatch(rows, { createLog: store.createLog.bind(store) });
    recordSecurityAudit('control_room.logs_batch_create', { actor: actorEmail, count: logs.length, station_id: stationId });
    return json(res, 201, { logs, count: logs.length });
  }

  if (path === '/hub/control-room/logs' && method === 'POST') {
    const body = parseBody(req);
    if (!requirePerm(CONTROL_ROOM_PERMS.log, { stationId: body?.station_id })) return true;
    if (!body || !body.summary) return json(res, 400, { error: 'summary required' });
    let shiftId = body.shift_id;
    let stationId = body.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    }
    if (!shiftId) {
      const cur = await store.getCurrentShiftContext(stationId, actorEmail);
      if (cur.needs_bootstrap) {
        return json(res, 409, {
          error: 'Control Room stations not bootstrapped',
          code: 'CR_NEEDS_BOOTSTRAP',
          message: cur.bootstrap_message,
        });
      }
      if (!cur.shift) {
        return json(res, 409, {
          error: 'No active shift. Start a shift before recording logs.',
          code: 'CR_NO_ACTIVE_SHIFT',
          readiness: cur.readiness,
        });
      }
      shiftId = cur.shift.id;
    }
    if (!stationId || !shiftId) {
      return json(res, 409, {
        error: 'Active shift required for shift logs',
        code: 'CR_NO_ACTIVE_SHIFT',
      });
    }
    const log = await store.createLog({
      ...body,
      shift_id: shiftId,
      station_id: stationId,
      created_by: actorEmail,
    });
    recordSecurityAudit('control_room.log_create', {
      actor: actorEmail,
      log_id: log.id,
      shift_id: log.shift_id,
      priority: log.priority,
    });
    return json(res, 201, { log });
  }

  const logAckMatch = path.match(/^\/hub\/control-room\/logs\/([^/]+)\/ack$/);
  if (logAckMatch && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.acknowledge)) return true;
    const logId = decodeURIComponent(logAckMatch[1]);
    const result = await store.acknowledge({
      target_type: 'shift_log',
      target_id: logId,
      user_email: actorEmail,
      shift_id: (parseBody(req) || {}).shift_id || null,
    });
    recordSecurityAudit('control_room.acknowledge', {
      actor: actorEmail,
      target_type: 'shift_log',
      target_id: logId,
      duplicate: result.duplicate,
    });
    return json(res, result.duplicate ? 200 : 201, {
      acknowledged: true,
      already_recorded: !!result.duplicate,
      ...result,
    });
  }

  const logMatch = path.match(/^\/hub\/control-room\/logs\/([^/]+)(?:\/(revisions))?$/);
  if (logMatch) {
    const logId = decodeURIComponent(logMatch[1]);
    const sub = logMatch[2];
    if (sub === 'revisions' && method === 'GET') {
      if (!requireActor()) return true;
      if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const revisions = await store.listLogRevisions(logId);
      return json(res, 200, { revisions });
    }
    if (method === 'PATCH') {
      if (!requirePerm(CONTROL_ROOM_PERMS.log)) return true;
      const body = parseBody(req) || {};
      const log = await store.updateLog(logId, body, actorEmail);
      if (!log) return json(res, 404, { error: 'Log not found' });
      recordSecurityAudit('control_room.log_update', { actor: actorEmail, log_id: logId });
      return json(res, 200, { log });
    }
  }

  // Acknowledgements
  if (path === '/hub/control-room/acknowledgements' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.acknowledge)) return true;
    const body = parseBody(req);
    if (!body?.target_type || !body?.target_id) {
      return json(res, 400, { error: 'target_type and target_id required' });
    }
    const result = await store.acknowledge({
      target_type: body.target_type,
      target_id: body.target_id,
      user_email: actorEmail,
      shift_id: body.shift_id || null,
    });
    recordSecurityAudit('control_room.acknowledge', {
      actor: actorEmail,
      target_type: body.target_type,
      target_id: body.target_id,
      duplicate: result.duplicate,
    });
    return json(res, result.duplicate ? 200 : 201, result);
  }

  // Board
  if (path === '/hub/control-room/board' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const items = await store.listBoard({
      station_id: q.station_id,
      status: q.status,
      open_only: q.open_only === 'true',
      board_kind: q.board_kind || null,
      pinned: q.pinned === 'true',
    });
    return json(res, 200, { items });
  }

  if (path === '/hub/control-room/board' && method === 'POST') {
    const body = parseBody(req);
    if (!requirePerm(CONTROL_ROOM_PERMS.boardManage, { stationId: body?.station_id })) return true;
    if (!body?.title) return json(res, 400, { error: 'title required' });
    let stationId = body.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, {
        error: 'station_id required',
        code: 'INVALID_ID',
        message: 'Working Board items require an explicit station. Viewing Control Room never creates stations or shifts.',
      });
    }
    const assignees = Array.isArray(body.assignees)
      ? body.assignees
      : body.owner_email
        ? [body.owner_email]
        : [];
    for (const email of assignees) {
      try {
        await requireDirectoryEmployee(email);
      } catch (err) {
        return json(res, err.status || 400, { error: err.message, code: err.code || 'INVALID_ASSIGNEE' });
      }
    }
    const item = await store.createBoard({
      ...body,
      station_id: stationId,
      owner_email: assignees[0] || body.owner_email || null,
      created_by: actorEmail,
    });
    if (assignees.length) {
      try {
        await opsUsability.setBoardAssignees(item.id, assignees, actorEmail);
        item.assignees = await opsUsability.listBoardAssignees(item.id);
      } catch (err) {
        try {
          await require('../hub/db/postgres').pool.query(`DELETE FROM cr_board_items WHERE id=$1`, [item.id]);
        } catch {
          /* best-effort rollback */
        }
        return json(res, err.status || 500, {
          error: err.message,
          code: err.code || 'ASSIGNEE_PERSIST_FAILED',
        });
      }
    }
    recordSecurityAudit('control_room.board_create', { actor: actorEmail, board_id: item.id, assignees });
    return json(res, 201, { item });
  }

  const boardMatch = path.match(/^\/hub\/control-room\/board\/([^/]+)(?:\/(resolve))?$/);
  if (boardMatch) {
    const boardId = decodeURIComponent(boardMatch[1]);
    const action = boardMatch[2];
    if (action === 'resolve' && method === 'POST') {
      if (!requirePerm(CONTROL_ROOM_PERMS.boardManage)) return true;
      const body = parseBody(req) || {};
      const item = await store.resolveBoard(boardId, actorEmail, body.resolution_note);
      if (!item) return json(res, 404, { error: 'Board item not found' });
      recordSecurityAudit('control_room.board_resolve', { actor: actorEmail, board_id: boardId });
      return json(res, 200, { item });
    }
    if (method === 'PATCH') {
      if (!requirePerm(CONTROL_ROOM_PERMS.boardManage)) return true;
      const body = parseBody(req) || {};
      const item = await store.updateBoard(boardId, body, actorEmail);
      if (!item) return json(res, 404, { error: 'Board item not found' });
      recordSecurityAudit('control_room.board_update', { actor: actorEmail, board_id: boardId });
      return json(res, 200, { item });
    }
  }

  // Tasks
  if (path === '/hub/control-room/tasks' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const tasks = await store.listTasks({
      station_id: q.station_id,
      assignee_email: q.assignee_email,
      status: q.status,
      open_only: q.open_only === 'true',
    });
    return json(res, 200, { tasks });
  }

  if (path === '/hub/control-room/tasks' && method === 'POST') {
    const body = parseBody(req);
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage, { stationId: body?.station_id })) return true;
    if (!body?.title) return json(res, 400, { error: 'title required' });
    let stationId = body.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, {
        error: 'station_id required',
        code: 'INVALID_ID',
        message: 'Tasks require an explicit station. No shift is created automatically.',
      });
    }
    const task = await store.createTask({ ...body, station_id: stationId, created_by: actorEmail });
    recordSecurityAudit('control_room.task_create', { actor: actorEmail, task_id: task.id });
    return json(res, 201, { task });
  }

  const taskMatch = path.match(/^\/hub\/control-room\/tasks\/([^/]+)$/);
  if (taskMatch && method === 'PATCH') {
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage)) return true;
    const taskId = decodeURIComponent(taskMatch[1]);
    const body = parseBody(req) || {};
    const task = await store.updateTask(taskId, body, actorEmail);
    if (!task) return json(res, 404, { error: 'Task not found' });
    recordSecurityAudit('control_room.task_update', {
      actor: actorEmail,
      task_id: taskId,
      status: task.status,
    });
    return json(res, 200, { task });
  }

  // Handover
  if (path === '/hub/control-room/handovers' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      if (q.latest === 'true' && q.station_id) {
        const summary = await opsUsability.latestHandoverSummaries(q.station_id);
        const draft = await opsUsability.getActiveDraft(q.station_id, actorEmail);
        return json(res, 200, { ...summary, draft });
      }
      if (q.submitted_only === 'true' || q.from || q.to || q.shift_label) {
        const handovers = await opsUsability.listSubmittedHandovers({
          stationId: q.station_id,
          shiftLabel: q.shift_label || null,
          from: q.from || null,
          to: q.to || null,
          departing: q.departing || null,
          incoming: q.incoming || null,
          submittedBy: q.submitted_by || null,
          ack: q.ack || null,
          limit: q.limit,
          offset: q.offset,
        });
        return json(res, 200, { handovers });
      }
    } catch {
      /* fall through to legacy list when 033 absent */
    }
    const handovers = await store.listHandovers(q.station_id);
    const submitted = (handovers || []).filter((h) => !h.status || h.status === 'submitted');
    return json(res, 200, { handovers: submitted.length ? submitted : handovers });
  }

  if (path === '/hub/control-room/handovers/draft' && method === 'GET') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required' });
    try {
      const draft = await opsUsability.getActiveDraft(q.station_id, actorEmail);
      return json(res, 200, { draft });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_DRAFT_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/handovers/draft' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const body = parseBody(req) || {};
    if (!body.station_id || !isUuid(body.station_id)) return json(res, 400, { error: 'station_id required' });
    try {
      const draft = await opsUsability.getOrCreateHandoverDraft({
        stationId: body.station_id,
        ownerEmail: actorEmail,
        outgoingShiftId: body.outgoing_shift_id || null,
        shiftLabel: body.shift_label || null,
        departingOperatorEmail: body.departing_operator_email || null,
        incomingOperatorEmail: body.incoming_operator_email || null,
      });
      return json(res, 200, { draft });
    } catch (err) {
      return json(res, err.status || 400, { error: err.message, code: err.code || 'CR_DRAFT_FAILED' });
    }
  }

  const draftSave = path.match(/^\/hub\/control-room\/handovers\/draft\/([^/]+)$/);
  if (draftSave && method === 'PUT') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const body = parseBody(req) || {};
    const parity = require('./parity');
    const sections = parity.consolidateOosSections(body.sections || {});
    try {
      const draft = await opsUsability.saveHandoverDraft({
        draftId: decodeURIComponent(draftSave[1]),
        ownerEmail: actorEmail,
        expectedRevision: body.draft_revision != null ? body.draft_revision : body.expected_revision,
        patch: {
          outgoing_note: body.outgoing_note,
          departing_operator_email: body.departing_operator_email,
          incoming_operator_email: body.incoming_operator_email,
          shift_label: body.shift_label,
          outgoing_shift_id: body.outgoing_shift_id,
          payload: body.payload || null,
        },
        sections,
        workOrders: Array.isArray(body.work_orders) ? body.work_orders : null,
        unitConditions: Array.isArray(body.unit_conditions) ? body.unit_conditions : null,
      });
      return json(res, 200, { draft, saved_at: draft.draft_updated_at });
    } catch (err) {
      return json(res, err.status || 400, {
        error: err.message,
        code: err.code || 'CR_DRAFT_SAVE_FAILED',
        current: err.current || undefined,
      });
    }
  }

  if (draftSave && method === 'DELETE') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const ok = await opsUsability.discardHandoverDraft({
      draftId: decodeURIComponent(draftSave[1]),
      ownerEmail: actorEmail,
    });
    if (!ok) return json(res, 404, { error: 'Draft not found' });
    return json(res, 200, { discarded: true });
  }

  const draftSubmit = path.match(/^\/hub\/control-room\/handovers\/draft\/([^/]+)\/submit$/);
  if (draftSubmit && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const body = parseBody(req) || {};
    try {
      const handover = await opsUsability.submitHandoverDraft({
        draftId: decodeURIComponent(draftSubmit[1]),
        ownerEmail: actorEmail,
        expectedRevision: body.draft_revision != null ? body.draft_revision : body.expected_revision,
        completeOutgoingShift: !!body.complete_outgoing_shift,
      });
      recordSecurityAudit('control_room.handover_submit', {
        actor: actorEmail,
        handover_id: handover.id,
        outgoing_shift_id: handover.outgoing_shift_id,
        from_draft: true,
      });
      return json(res, 200, { handover });
    } catch (err) {
      return json(res, err.status || 400, { error: err.message, code: err.code || 'CR_DRAFT_SUBMIT_FAILED' });
    }
  }

  if (path === '/hub/control-room/handovers' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const body = parseBody(req) || {};
    const stationId = body.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    }
    const cur = await store.getCurrentShiftContext(stationId, actorEmail);
    if (!cur.shift && !body.outgoing_shift_id) {
      return json(res, 409, {
        error: 'No active shift to hand over',
        code: 'CR_NO_ACTIVE_SHIFT',
        readiness: cur.readiness,
      });
    }
    const parityMod = require('./parity');
    const sections = parityMod.consolidateOosSections(body.sections || {});
    let handover;
    try {
      handover = await store.createHandover({
        outgoing_shift_id: body.outgoing_shift_id || cur.shift.id,
        incoming_shift_id: body.incoming_shift_id || null,
        station_id: stationId,
        outgoing_note: body.outgoing_note,
        outgoing_by: actorEmail,
        departing_operator_email: body.departing_operator_email || null,
        incoming_operator_email: body.incoming_operator_email || null,
        shift_label: body.shift_label || null,
        sections,
        work_orders: Array.isArray(body.work_orders) ? body.work_orders : null,
        unit_conditions: Array.isArray(body.unit_conditions) ? body.unit_conditions : null,
      });
    } catch (err) {
      return json(res, err.status || 400, { error: err.message, code: err.code || 'CR_HANDOVER_FAILED' });
    }
    if (body.complete_outgoing_shift) {
      await store.completeShift(handover.outgoing_shift_id);
    }
    recordSecurityAudit('control_room.handover_submit', {
      actor: actorEmail,
      handover_id: handover.id,
      outgoing_shift_id: handover.outgoing_shift_id,
    });
    return json(res, 201, { handover });
  }

  const hoMatch = path.match(/^\/hub\/control-room\/handovers\/([^/]+)\/ack$/);
  if (hoMatch && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.handover)) return true;
    const id = decodeURIComponent(hoMatch[1]);
    const handover = await store.ackHandover(id, actorEmail);
    if (!handover) return json(res, 404, { error: 'Handover not found' });
    recordSecurityAudit('control_room.handover_ack', { actor: actorEmail, handover_id: id });
    return json(res, 200, { handover });
  }

  // Schedule
  if (path === '/hub/control-room/schedule' && method === 'GET') {
    if (!requireActor()) return true;
    if (
      !hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleView) &&
      !hasCrPerm(permissions, CONTROL_ROOM_PERMS.supervisor) &&
      !canViewControlRoom(permissions)
    ) {
      return json(res, 403, authErrors.wosForbiddenBody());
    }
    const result = await store.listSchedule({
      station_id: q.station_id,
      work_date: q.work_date,
      work_date_from: q.work_date_from,
      work_date_to: q.work_date_to,
      operator_email: q.operator_email,
    });
    return json(res, 200, result);
  }

  if (path === '/hub/control-room/schedule' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const body = parseBody(req);
    if (!body?.operator_email || !body?.work_date || !body?.starts_at || !body?.ends_at) {
      return json(res, 400, { error: 'operator_email, work_date, starts_at, ends_at required' });
    }
    let stationId = body.station_id;
    if (!stationId || !isUuid(stationId)) {
      return json(res, 400, {
        error: 'station_id required',
        code: 'INVALID_ID',
        message: 'Schedule assignments require an explicit station and never create shifts.',
      });
    }
    let operatorEmail;
    let operatorUserId;
    try {
      const emp = await requireDirectoryEmployee(body.operator_email);
      operatorEmail = emp.email;
      // Immutable directory id — ignore spoofed caller-supplied user IDs.
      operatorUserId = emp.user_id;
    } catch (err) {
      return json(res, err.status || 422, {
        error: err.message,
        code: err.code || 'UNKNOWN_ASSIGNEE',
        detail: err.detail,
      });
    }
    const existingStation = await store.listSchedule({
      station_id: stationId,
      work_date: body.work_date,
    });
    // Cross-station employee conflicts: load the operator's assignments for the day window.
    const existingOperator = await store.listSchedule({
      operator_email: operatorEmail,
      work_date_from: String(body.starts_at).slice(0, 10),
      work_date_to: String(body.ends_at).slice(0, 10),
    });
    const candidate = {
      id: 'pending',
      station_id: stationId,
      operator_email: operatorEmail,
      starts_at: body.starts_at,
      ends_at: body.ends_at,
    };
    const { detectScheduleOverlaps } = require('./logic');
    const overlaps = detectScheduleOverlaps([
      ...(existingStation.assignments || []),
      ...(existingOperator.assignments || []).filter((a) => a.station_id !== stationId),
      candidate,
    ]);
    if (overlaps.length) {
      return json(res, 409, {
        error: 'Schedule assignment overlaps an existing assignment for this station or operator.',
        code: 'CR_SCHEDULE_OVERLAP',
        overlaps,
      });
    }
    const assignment = await store.createSchedule({
      ...body,
      station_id: stationId,
      operator_email: operatorEmail,
      created_by: actorEmail,
    });
    recordSecurityAudit('control_room.schedule_create', {
      actor: actorEmail,
      schedule_id: assignment.id,
      operator_email: assignment.operator_email,
      operator_user_id: operatorUserId,
    });
    return json(res, 201, {
      assignment: { ...assignment, operator_user_id: operatorUserId },
    });
  }

  const scheduleIdMatch = path.match(/^\/hub\/control-room\/schedule\/([^/]+)$/);
  if (scheduleIdMatch && method === 'PATCH') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const scheduleId = decodeURIComponent(scheduleIdMatch[1]);
    const body = parseBody(req) || {};
    const existingRow = await store.getScheduleById(scheduleId);
    if (!existingRow) return json(res, 404, { error: 'Schedule assignment not found' });
    const next = {
      operator_email:
        body.operator_email != null
          ? String(body.operator_email).trim().toLowerCase()
          : existingRow.operator_email,
      work_date: body.work_date != null ? body.work_date : existingRow.work_date,
      starts_at: body.starts_at != null ? body.starts_at : existingRow.starts_at,
      ends_at: body.ends_at != null ? body.ends_at : existingRow.ends_at,
      role_context: body.role_context !== undefined ? body.role_context : existingRow.role_context,
    };
    if (new Date(next.ends_at) <= new Date(next.starts_at)) {
      return json(res, 400, { error: 'ends_at must be after starts_at' });
    }
    const dayList = await store.listSchedule({
      station_id: existingRow.station_id,
      work_date: next.work_date,
    });
    const candidate = {
      id: scheduleId,
      station_id: existingRow.station_id,
      operator_email: next.operator_email,
      starts_at: next.starts_at,
      ends_at: next.ends_at,
    };
    const { detectScheduleOverlaps } = require('./logic');
    const peers = (dayList.assignments || []).filter((a) => a.id !== scheduleId);
    const overlaps = detectScheduleOverlaps([...peers, candidate]);
    if (overlaps.length) {
      return json(res, 409, {
        error: 'Schedule assignment overlaps an existing assignment for this station or operator.',
        code: 'CR_SCHEDULE_OVERLAP',
        overlaps,
      });
    }
    const assignment = await store.updateSchedule(scheduleId, {
      ...next,
      updated_by: actorEmail,
    });
    recordSecurityAudit('control_room.schedule_update', {
      actor: actorEmail,
      schedule_id: scheduleId,
      operator_email: assignment.operator_email,
    });
    return json(res, 200, { assignment });
  }

  if (scheduleIdMatch && method === 'DELETE') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const scheduleId = decodeURIComponent(scheduleIdMatch[1]);
    const existingRow = await store.getScheduleById(scheduleId);
    if (!existingRow) return json(res, 404, { error: 'Schedule assignment not found' });
    await store.deleteSchedule(scheduleId);
    recordSecurityAudit('control_room.schedule_delete', {
      actor: actorEmail,
      schedule_id: scheduleId,
      operator_email: existingRow.operator_email,
    });
    return json(res, 200, { deleted: true, id: scheduleId });
  }

  // Employee directory for schedule assignment (authenticated CR viewers/managers)
  if (path === '/hub/control-room/directory' && method === 'GET') {
    if (!requireActor()) return true;
    if (
      !hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleManage) &&
      !hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleView) &&
      !canViewControlRoom(permissions)
    ) {
      return json(res, 403, authErrors.wosForbiddenBody());
    }
    const { listEmployees } = require('../user-directory');
    const employees = await listEmployees({ q: q.q || q.search || '' });
    return json(res, 200, {
      employees,
      source: 'local_directory',
      note: 'Uses SLIOps provisioned users. Microsoft Graph is not required.',
    });
  }

  // History
  if (path === '/hub/control-room/history' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const items = await store.listHistory({
      station_id: q.station_id,
      unit_id: q.unit_id,
      shift_id: q.shift_id,
      operator: q.operator,
      category: q.category,
      priority: q.priority,
      record_type: q.record_type,
      status: q.status,
      date_from: q.date_from,
      date_to: q.date_to,
    });
    return json(res, 200, { items });
  }

  // Supervisor
  if (path === '/hub/control-room/supervisor' && method === 'GET') {
    if (!requirePerm(CONTROL_ROOM_PERMS.supervisor)) return true;
    const overview = await store.getSupervisorOverview(q.station_id);
    const parity = require('./parity');
    let outstandingAcks = [];
    try {
      outstandingAcks = await parity.outstandingAcknowledgements({ stationId: q.station_id, limit: 50 });
    } catch {
      outstandingAcks = [];
    }
    const summary = {
      active_operators: (overview.active_operators || []).length,
      open_board_items: (overview.open_board_items || []).length,
      overdue_tasks: (overview.overdue_tasks || []).length,
      unacknowledged_attention_urgent: (overview.unacknowledged_attention_urgent || []).length,
      coverage_gaps: (overview.coverage_gaps || []).length,
      pending_handover: overview.pending_handover ? 1 : 0,
      outstanding_acknowledgements: outstandingAcks.length,
    };
    return json(res, 200, {
      ...overview,
      outstanding_acknowledgements: outstandingAcks,
      summary,
      data_origin: 'Control Room audited WOS records',
      observed_at: new Date().toISOString(),
    });
  }

  // ---- Feature parity extensions (migration 026) ----
  const parity = require('./parity');

  if (path === '/hub/control-room/handover-sections/catalog' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    return json(res, 200, { sections: parity.catalogSections() });
  }

  const hoPrint = path.match(/^\/hub\/control-room\/handovers\/([^/]+)\/print$/);
  if (hoPrint && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      const doc = await parity.buildPrintableHandover(decodeURIComponent(hoPrint[1]));
      if (!doc) return json(res, 404, { error: 'Handover not found' });
      return json(res, 200, doc);
    } catch (err) {
      if (err && (err.code === 'DRAFT_NOT_PRINTABLE' || err.status === 409)) {
        return json(res, 409, { error: err.message, code: err.code || 'DRAFT_NOT_PRINTABLE' });
      }
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/notes/mandatory' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      const allowedStationIds = await authorizedStationIdsForActor();
      const notes = await opsUsability.listOutstandingMandatoryNotes({
        userEmail: actorEmail,
        allowedStationIds,
      });
      return json(res, 200, { notes, count: notes.length });
    } catch (err) {
      if (err && (err.code === 'CR_ACK_SCHEMA_MISSING' || opsUsability.schemaMissingError(err))) {
        return json(res, 200, { notes: [], count: 0, schema_pending: true });
      }
      return json(res, 503, {
        error: 'Unable to load mandatory notes',
        code: 'CR_ACK_GATE_UNAVAILABLE',
        detail: err && err.message,
      });
    }
  }

  const noteAckMatch = path.match(/^\/hub\/control-room\/notes\/([^/]+)\/ack$/);
  if (noteAckMatch && method === 'POST') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      const body = parseBody(req) || {};
      const allowedStationIds = await authorizedStationIdsForActor();
      const result = await opsUsability.acknowledgeNote({
        noteId: decodeURIComponent(noteAckMatch[1]),
        userEmail: actorEmail,
        expectedNoteVersion: body.note_version != null ? body.note_version : body.expected_note_version,
        allowedStationIds,
        stationId: body.station_id || null,
      });
      recordSecurityAudit('control_room.note_ack', {
        actor: actorEmail,
        note_id: result.note.id,
        note_version: result.note.note_version,
        duplicate: result.duplicate,
      });
      return json(res, result.duplicate ? 200 : 201, result);
    } catch (err) {
      return json(res, err.status || 400, {
        error: err.message,
        code: err.code || 'CR_NOTE_ACK_FAILED',
        current: err.current || undefined,
      });
    }
  }

  if (path === '/hub/control-room/notes' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    try {
      const notes = await parity.listNotes({
        stationId: q.station_id,
        noteKind: q.note_kind || null,
        openOnly: q.open_only !== 'false',
      });
      return json(res, 200, { notes });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/notes' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.boardManage)) return true;
    const body = parseBody(req) || {};
    if (!body.station_id || !body.note_kind || !body.title) {
      return json(res, 400, { error: 'station_id, note_kind, title required' });
    }
    try {
      if (Array.isArray(body.assignees)) {
        for (const email of body.assignees) await requireDirectoryEmployee(email);
      }
      const note = await parity.createNote({ ...body, created_by: actorEmail });
      recordSecurityAudit('control_room.note_create', {
        actor: actorEmail,
        note_id: note.id,
        note_kind: note.note_kind,
        requires_ack: !!note.requires_ack,
      });
      return json(res, 201, { note });
    } catch (err) {
      return json(res, err.status || 400, { error: err.message, code: err.code || 'CR_NOTE_FAILED' });
    }
  }

  const notePatch = path.match(/^\/hub\/control-room\/notes\/([^/]+)$/);
  if (notePatch && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      const noteId = decodeURIComponent(notePatch[1]);
      let note = null;
      try {
        const notes = await parity.listNotes({ stationId: q.station_id || null, openOnly: false });
        note = (notes || []).find((n) => n.id === noteId) || null;
      } catch {
        note = null;
      }
      if (!note) {
        const r = await require('../hub/db/postgres').pool.query(`SELECT * FROM cr_station_notes WHERE id=$1`, [
          noteId,
        ]);
        if (!r.rows[0]) return json(res, 404, { error: 'Note not found' });
        note = r.rows[0];
      }
      const allowedStationIds = await authorizedStationIdsForActor();
      if (!opsUsability.noteInAudience(note, allowedStationIds)) {
        return json(res, 403, { error: 'Note is outside authorized audience', code: 'NOTE_AUDIENCE_FORBIDDEN' });
      }
      return json(res, 200, { note });
    } catch (err) {
      return json(res, 404, { error: err.message });
    }
  }
  if (notePatch && method === 'PATCH') {
    if (!requirePerm(CONTROL_ROOM_PERMS.boardManage)) return true;
    const body = parseBody(req) || {};
    try {
      const note = await parity.updateNote(decodeURIComponent(notePatch[1]), body, actorEmail);
      if (!note) return json(res, 404, { error: 'Note not found' });
      return json(res, 200, { note });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (path === '/hub/control-room/reports/note-acknowledgements' && method === 'GET') {
    if (!requirePerm(CONTROL_ROOM_PERMS.supervisor)) return true;
    try {
      const report = await opsUsability.noteAckReport({
        noteId: q.note_id || null,
        stationId: q.station_id || null,
        limit: q.limit,
      });
      return json(res, 200, { report });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_NOTE_ACK_REPORT_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/act-items' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    try {
      const items = await parity.listActItems({
        stationId: q.station_id,
        horizon: q.horizon || null,
        openOnly: q.open_only !== 'false',
      });
      return json(res, 200, { items });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/act-items' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage)) return true;
    const body = parseBody(req) || {};
    if (!body.station_id || !body.horizon || !body.title) {
      return json(res, 400, { error: 'station_id, horizon, title required' });
    }
    try {
      const actAssignees = Array.isArray(body.assignees)
        ? body.assignees
        : body.owner_email
          ? [body.owner_email]
          : [];
      for (const email of actAssignees) await requireDirectoryEmployee(email);
      const item = await parity.createActItem({ ...body, assignees: actAssignees, created_by: actorEmail });
      recordSecurityAudit('control_room.act_create', { actor: actorEmail, act_id: item.id, horizon: item.horizon });
      return json(res, 201, { item });
    } catch (err) {
      return json(res, err.status || 400, { error: err.message, code: err.code || 'CR_ACT_FAILED' });
    }
  }

  const actPatch = path.match(/^\/hub\/control-room\/act-items\/([^/]+)$/);
  if (actPatch && method === 'PATCH') {
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage)) return true;
    try {
      const item = await parity.updateActItem(decodeURIComponent(actPatch[1]), parseBody(req) || {}, actorEmail);
      if (!item) return json(res, 404, { error: 'ACT item not found' });
      return json(res, 200, { item });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (path === '/hub/control-room/important-dates' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    try {
      const dates = await parity.listImportantDates({
        stationId: q.station_id || null,
        from: q.from || null,
        to: q.to || null,
      });
      return json(res, 200, { dates });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/important-dates' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const body = parseBody(req) || {};
    if (!body.title || !body.event_date) return json(res, 400, { error: 'title and event_date required' });
    try {
      const date = await parity.createImportantDate({ ...body, created_by: actorEmail });
      return json(res, 201, { date });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (path === '/hub/control-room/coverage-requests' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    try {
      const requests = await parity.listCoverageRequests({ stationId: q.station_id, status: q.status || null });
      return json(res, 200, { requests });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/coverage-requests' && method === 'POST') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    const body = parseBody(req) || {};
    if (!body.station_id || !body.work_date || !body.reason) {
      return json(res, 400, { error: 'station_id, work_date, reason required' });
    }
    try {
      const request = await parity.createCoverageRequest({ ...body, requested_by: actorEmail });
      recordSecurityAudit('control_room.coverage_request', { actor: actorEmail, id: request.id });
      return json(res, 201, { request });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  const covReview = path.match(/^\/hub\/control-room\/coverage-requests\/([^/]+)\/(approve|decline|cancel|fill)$/);
  if (covReview && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.scheduleManage)) return true;
    const body = parseBody(req) || {};
    const statusMap = { approve: 'approved', decline: 'declined', cancel: 'cancelled', fill: 'filled' };
    try {
      const request = await parity.reviewCoverageRequest(decodeURIComponent(covReview[1]), {
        status: statusMap[covReview[2]],
        covered_by_email: body.covered_by_email || null,
        review_note: body.note || null,
        reviewed_by: actorEmail,
      });
      if (!request) return json(res, 404, { error: 'Coverage request not found' });
      return json(res, 200, { request });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (path === '/hub/control-room/roster' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    try {
      return json(res, 200, { roster: await parity.listRoster(q.station_id) });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/roster' && method === 'POST') {
    if (!requirePerm(CONTROL_ROOM_PERMS.supervisor) && !hasElevated(permissions)) {
      return json(res, 403, authErrors.wosForbiddenBody());
    }
    const body = parseBody(req) || {};
    if (!body.station_id || !body.employee_email || !body.roster_role) {
      return json(res, 400, { error: 'station_id, employee_email, roster_role required' });
    }
    try {
      const entry = await parity.upsertRosterEntry({ ...body, created_by: actorEmail });
      recordSecurityAudit('control_room.roster_upsert', {
        actor: actorEmail,
        station_id: entry.station_id,
        employee_email: entry.employee_email,
        roster_role: entry.roster_role,
      });
      return json(res, 201, { entry });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  const taskAssignees = path.match(/^\/hub\/control-room\/tasks\/([^/]+)\/assignees$/);
  if (taskAssignees && method === 'PUT') {
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage)) return true;
    const body = parseBody(req) || {};
    const emails = Array.isArray(body.emails)
      ? body.emails
      : Array.isArray(body.assignees)
        ? body.assignees
        : String(body.assignee_emails || '')
            .split(/[,;\s]+/)
            .filter(Boolean);
    try {
      const assignees = await parity.setTaskAssignees(decodeURIComponent(taskAssignees[1]), emails, actorEmail);
      return json(res, 200, { assignees });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  const taskProgress = path.match(/^\/hub\/control-room\/tasks\/([^/]+)\/progress$/);
  if (taskProgress && method === 'PATCH') {
    if (!requirePerm(CONTROL_ROOM_PERMS.taskManage)) return true;
    try {
      const task = await parity.updateTaskProgress(decodeURIComponent(taskProgress[1]), parseBody(req) || {}, actorEmail);
      if (!task) return json(res, 404, { error: 'Task not found' });
      return json(res, 200, { task });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (path === '/hub/control-room/reports/outstanding-acks' && method === 'GET') {
    if (!requirePerm(CONTROL_ROOM_PERMS.supervisor)) return true;
    try {
      const rows = await parity.outstandingAcknowledgements({
        stationId: q.station_id || null,
        limit: q.limit,
      });
      return json(res, 200, { rows, generated_at: new Date().toISOString() });
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  if (path === '/hub/control-room/reports/shift-log-print' && method === 'GET') {
    if (!requireActor()) return true;
    if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
    if (!q.station_id || !isUuid(q.station_id)) return json(res, 400, { error: 'station_id required', code: 'INVALID_ID' });
    try {
      const doc = await parity.shiftLogPrintPayload({
        stationId: q.station_id,
        shiftId: q.shift_id || null,
        from: q.from || null,
        to: q.to || null,
      });
      return json(res, 200, doc);
    } catch (err) {
      return json(res, 503, { error: err.message, code: 'CR_PARITY_UNAVAILABLE' });
    }
  }

  return json(res, 404, { error: 'Control Room route not found', path });
}

module.exports = { handleControlRoomRoutes };
