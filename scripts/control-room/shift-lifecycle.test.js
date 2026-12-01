'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');

process.env.HUB_STORE_MODE = 'memory';
process.env.CONTROL_ROOM_STORE = 'memory';

const { createMemoryStore } = require('../../api/lib/control-room/store-memory');

describe('Control Room shift lifecycle', () => {
  let store;
  let station;

  before(async () => {
    store = createMemoryStore();
    station = await store.createStation({ key: 'test-station', name: 'Test Station' });
  });

  it('GET-equivalent context does not create a shift', async () => {
    const before = (await store.getCurrentShiftContext(station.id, 'viewer@example.com'));
    assert.equal(before.shift, null);
    const again = await store.getCurrentShiftContext(station.id, 'viewer@example.com');
    assert.equal(again.shift, null);
    assert.equal(again.assignments.length, 0);
    assert.match(again.readiness.actionable || '', /must start one/i);
  });

  it('explicit create does not auto-assign the viewer', async () => {
    const start = new Date();
    const end = new Date(start.getTime() + 8 * 3600 * 1000);
    const ctx = await store.createActiveShift({
      stationId: station.id,
      actorEmail: 'supervisor@example.com',
      startsAt: start.toISOString(),
      endsAt: end.toISOString(),
      name: 'Day',
    });
    assert.ok(ctx.shift);
    assert.equal(ctx.assignments.length, 0);
  });

  it('rejects overlapping active shifts', async () => {
    const start = new Date();
    const end = new Date(start.getTime() + 4 * 3600 * 1000);
    await assert.rejects(
      () => store.createActiveShift({
        stationId: station.id,
        actorEmail: 'supervisor@example.com',
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        name: 'Overlap',
      }),
      (err) => err.code === 'CR_SHIFT_OVERLAP'
    );
  });

  it('does not treat expired shifts as current', async () => {
    // Complete current by creating with past window via direct mutation path:
    // create a fresh station to isolate.
    const st2 = await store.createStation({ key: 'expired-station', name: 'Expired Station' });
    const pastStart = new Date(Date.now() - 5 * 3600 * 1000);
    const pastEnd = new Date(Date.now() - 1 * 3600 * 1000);
    // Bypass overlap by using create then force ends_at in the past through ensure path.
    const created = await store.createActiveShift({
      stationId: st2.id,
      actorEmail: 'scheduler@example.com',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 1000).toISOString(),
      name: 'Short',
    });
    // Wait briefly then re-check after end.
    await new Promise((r) => setTimeout(r, 1100));
    const ctx = await store.getCurrentShiftContext(st2.id, 'viewer@example.com');
    assert.equal(ctx.shift, null);
    assert.ok(created.shift);
  });
});
