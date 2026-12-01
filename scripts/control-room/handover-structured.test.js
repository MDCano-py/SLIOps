'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildHandoverPayload } = require('../../api/lib/control-room/logic');

describe('Handover structured carry-forward', () => {
  it('snapshots ACT, non-routine, MOCs, and unresolved tasks', () => {
    const payload = buildHandoverPayload({
      logs: [{ id: 'l1', priority: 'Urgent', carryover: true }],
      board: [
        { id: 'b1', title: 'Bypass open', status: 'Open', board_kind: 'non_routine' },
        { id: 'b2', title: 'Done', status: 'Resolved', board_kind: 'non_routine' },
      ],
      tasks: [
        { id: 't1', status: 'Open' },
        { id: 't2', status: 'Completed' },
      ],
      actItems: [
        { id: 'a1', title: 'Long ACT', horizon: 'long', urgency: 'Normal', status: 'Open' },
      ],
      notes: [
        { id: 'n1', title: 'MOC-12', note_kind: 'moc', urgency: 'Attention', status: 'Open' },
      ],
    });
    assert.equal(payload.active_non_routine.length, 1);
    assert.equal(payload.open_act_items.length, 1);
    assert.equal(payload.open_mocs.length, 1);
    assert.equal(payload.unfinished_tasks.length, 1);
    assert.equal(payload.active_non_routine[0].title, 'Bypass open');
  });
});
