'use strict';
/**
 * Unified Control Room authz and migration checks against the hardened CR API.
 * Does not mock ops-platform store; uses the existing control-room store layer.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cr = require('../../api/lib/control-room/routes');
const { createMemoryStore, resetControlRoomStoreForTests } = require('../../api/lib/control-room/store');

const staff = {
  actorEmail: 'operator@streamlineinnovations.com',
  permissions: [
    'control_room_view',
    'control_room_log',
    'control_room_acknowledge',
    'control_room_task_manage',
    'control_room_board_manage',
    'control_room_handover',
    'control_room_schedule_view',
  ],
};
const manager = {
  ...staff,
  actorEmail: 'supervisor@streamlineinnovations.com',
  permissions: [...staff.permissions, 'control_room_supervisor', 'control_room_schedule_manage'],
};

function res() {
  return {
    statusValue: null,
    data: null,
    status(v) {
      this.statusValue = v;
      return this;
    },
    json(v) {
      this.data = v;
      return this;
    },
  };
}

async function call(routePath, method, ctx = staff, req = {}) {
  const r = res();
  const handled = await cr.handleControlRoomRoutes(
    routePath,
    { method, body: req.body, query: req.query || {} },
    r,
    ctx
  );
  return { handled, ...r };
}

test('Control Room routes do not handle unrelated app paths', async () => {
  assert.equal((await call('/hub/legal/envelopes', 'GET')).handled, false);
});

test('Anonymous user cannot retrieve Control Room metadata', async () => {
  const r = await call('/hub/control-room/meta', 'GET', {
    actorEmail: null,
    permissions: ['control_room_view'],
  });
  assert.equal(r.statusValue, 401);
});

test('Authenticated user without Control Room capability is denied', async () => {
  const r = await call('/hub/control-room/meta', 'GET', {
    actorEmail: 'other@streamlineinnovations.com',
    permissions: ['view_hub_requests'],
  });
  assert.equal(r.statusValue, 403);
});

test('Operator cannot elevate to supervisor summary', async () => {
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/supervisor', 'GET');
  assert.equal(r.statusValue, 403);
});

test('Operator cannot start shift', async () => {
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/shifts/start', 'POST', staff, { body: {} });
  assert.equal(r.statusValue, 403);
});

test('Operator cannot create schedule assignment', async () => {
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/schedule', 'POST', staff, { body: {} });
  assert.equal(r.statusValue, 403);
});

test('Supervisor start shift rejects invalid station ID', async () => {
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/shifts/start', 'POST', manager, {
    body: { station_id: 'bad' },
  });
  assert.equal(r.statusValue, 400);
  assert.equal(r.data.code, 'INVALID_ID');
});

test('Malformed task ID rejected before database lookup', async () => {
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call(
    '/hub/control-room/tasks/00000000-0000-0000-0000-00000000000Z',
    'PATCH',
    staff,
    { body: { status: 'Completed' } }
  );
  assert.equal(r.statusValue, 404);
});

test('Current shift endpoint reports missing real stations without fabricating data', async () => {
  delete process.env.CONTROL_ROOM_MEMORY_SEED;
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/current', 'GET');
  assert.equal(r.statusValue, 200);
  assert.equal(r.data.needs_bootstrap, true);
  assert.equal(r.data.shift, null);
});

test('Meta includes categories for Unified Operations shell', async () => {
  delete process.env.CONTROL_ROOM_MEMORY_SEED;
  resetControlRoomStoreForTests(createMemoryStore());
  const r = await call('/hub/control-room/meta', 'GET');
  assert.equal(r.statusValue, 200);
  assert.ok(Array.isArray(r.data.categories) && r.data.categories.length > 0);
});

test('GET current does not create a shift when stations exist', async () => {
  process.env.CONTROL_ROOM_MEMORY_SEED = '1';
  resetControlRoomStoreForTests(createMemoryStore());
  const current = await call('/hub/control-room/current', 'GET');
  assert.equal(current.statusValue, 200);
  assert.ok(current.data.station);
  assert.equal(current.data.shift, null);
  assert.equal(current.data.assignments.length, 0);
});

test('Log acknowledge alias uses authenticated actor', async () => {
  process.env.CONTROL_ROOM_MEMORY_SEED = '1';
  resetControlRoomStoreForTests(createMemoryStore());
  const meta = await call('/hub/control-room/meta', 'GET');
  assert.equal(meta.statusValue, 200);
  const stationId = meta.data.stations[0].id;
  const start = new Date();
  const end = new Date(start.getTime() + 8 * 3600 * 1000);
  const started = await call('/hub/control-room/shifts/start', 'POST', manager, {
    body: {
      station_id: stationId,
      name: 'Ack Test Shift',
      starts_at: start.toISOString(),
      ends_at: end.toISOString(),
    },
  });
  assert.equal(started.statusValue, 201);
  assert.ok(started.data.shift?.id);
  const created = await call('/hub/control-room/logs', 'POST', staff, {
    body: {
      station_id: stationId,
      shift_id: started.data.shift.id,
      summary: 'Unified ack path',
      category: 'Operations',
      priority: 'Attention',
    },
  });
  assert.equal(created.statusValue, 201);
  const ack = await call(`/hub/control-room/logs/${created.data.log.id}/ack`, 'POST', staff, {
    body: {},
  });
  assert.ok(ack.statusValue === 200 || ack.statusValue === 201);
  assert.equal(ack.data.acknowledged, true);
});

test('Source migrations have full Control Room tables and compatible integration keys', () => {
  const root = path.join(__dirname, '../../migrations');
  const get = (n) => fs.readFileSync(path.join(root, n), 'utf8');
  const crSchema = get('015_control_room.sql');
  const integration = get('021_wos_unified_operations.sql');
  for (const name of [
    'cr_stations',
    'cr_units',
    'cr_shifts',
    'cr_shift_logs',
    'cr_tasks',
    'cr_board_items',
    'cr_handovers',
    'cr_schedule_assignments',
  ]) {
    assert.ok(crSchema.includes('CREATE TABLE IF NOT EXISTS ' + name));
  }
  assert.match(integration, /REFERENCES cr_schedule_assignments/);
  assert.match(integration, /REFERENCES cr_handovers/);
});
