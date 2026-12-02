'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const ops = require('../../api/lib/control-room/ops-usability');
const parity = require('../../api/lib/control-room/parity');

describe('Control Room ops usability helpers', () => {
  it('rejects end before start', () => {
    assert.throws(
      () =>
        ops.validateEventWindow({
          event_started_at: '2026-12-02T10:00:00.000Z',
          event_ended_at: '2026-12-02T09:00:00.000Z',
          ongoing: false,
        }),
      /precede|EVENT_END_BEFORE_START/i
    );
  });

  it('allows ongoing events without end', () => {
    const w = ops.validateEventWindow({
      event_started_at: '2026-12-02T10:00:00.000Z',
      event_ended_at: null,
      ongoing: true,
    });
    assert.equal(w.endIso, null);
    assert.ok(w.startIso);
  });

  it('allows overnight spans', () => {
    const w = ops.validateEventWindow({
      event_started_at: '2026-12-02T22:00:00.000Z',
      event_ended_at: '2026-12-03T06:00:00.000Z',
      ongoing: false,
    });
    assert.ok(w.endIso > w.startIso);
  });

  it('deduplicates assignees', () => {
    assert.deepEqual(ops.uniqEmails(['A@x.com', 'a@x.com', 'b@x.com', '']), ['a@x.com', 'b@x.com']);
  });

  it('exempts mandatory ack endpoints from gate', () => {
    assert.equal(ops.isAckGateExemptPath('/hub/control-room/notes/mandatory', 'GET'), true);
    assert.equal(ops.isAckGateExemptPath('/hub/control-room/notes/abc/ack', 'POST'), true);
    assert.equal(ops.isAckGateExemptPath('/hub/control-room/logs', 'POST'), false);
  });

  it('note audience ignores untrusted single-station narrowing for control_room', () => {
    assert.equal(ops.noteInAudience({ audience_scope: 'control_room', station_id: 'x' }, []), true);
    assert.equal(ops.noteInAudience({ audience_scope: 'station', station_id: 'a' }, ['a']), true);
    assert.equal(ops.noteInAudience({ audience_scope: 'station', station_id: 'a' }, ['b']), false);
  });

  it('consolidates legacy OOS sections for new handovers', () => {
    const c = parity.consolidateOosSections({
      mechanical_oos: 'Pump A',
      buckets_oos: 'Bucket 2',
    });
    assert.match(c.oos_equipment_devices, /Pump A/);
    assert.match(c.oos_equipment_devices, /Bucket 2/);
  });

  it('catalog exposes consolidated OOS and retains legacy keys separately', () => {
    const keys = parity.catalogSections().map((s) => s.key);
    assert.ok(keys.includes('oos_equipment_devices'));
    assert.ok(!keys.includes('mechanical_oos'));
    assert.ok(parity.HANDOVER_LEGACY_SECTION_KEYS.some((s) => s.key === 'buckets_oos'));
  });
});

describe('Control Room ops usability UI contracts', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'hub-control-room-unified.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'hub-ops-unified.css'), 'utf8');
  const mig = fs.readFileSync(path.join(root, 'migrations/033_control_room_ops_usability.sql'), 'utf8');

  it('removes Quick Entry Grid and ACT tab; renames Tasks', () => {
    assert.ok(!html.includes('id="crQuickEntry"'));
    assert.ok(!html.includes('data-cr-tab="act"'));
    assert.match(html, /data-cr-tab="tasks">Tasks</);
    assert.match(html, /Shift Log History/);
    assert.match(html, /Record Shift Event/);
    assert.match(html, /Requires acknowledgement/);
    assert.match(html, /OOS Equipment and Devices|oos_equipment_devices|crHandoverSaveStatus/);
  });

  it('wires mandatory ack overlay and employee multi-select', () => {
    assert.match(html, /id="crMandatoryAck"/);
    assert.match(html, /data-emp-multi="crBoardAssignees"/);
    assert.match(js, /CR_MANDATORY_ACK_REQUIRED|notes\/mandatory/);
    assert.match(js, /mountEmpMulti|getEmpMultiValues/);
    assert.match(js, /DRAFT_REVISION_CONFLICT|Keep my changes|handoverConflict/);
    assert.match(js, /note_version|data-note-version|noteVersion/);
    assert.match(css, /\.wos-ops-modal/);
    assert.match(css, /data-theme="dark"\] \.wos-ops-modal/);
  });

  it('migration 033 is additive for HQ-Preventable, drafts, and note acks', () => {
    assert.match(mig, /HQ-Preventable/);
    assert.match(mig, /cr_note_acknowledgements/);
    assert.match(mig, /event_started_at/);
    assert.match(mig, /status TEXT/);
    assert.match(mig, /cr_board_assignees/);
    assert.match(mig, /cr_assignee_history/);
  });
});
