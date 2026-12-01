'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const client = require('../../api/lib/maintainx-inventory/client');
const hierarchy = require('../../api/lib/maintainx-inventory/hierarchy');
const { classifySkippedDelivery, isDevSkippedDelivery } = require('../../api/lib/hub/email-delivery');
const { classifySideEffects } = require('../../api/lib/hub/integration-backlog');

describe('MaintainX inventory client pagination guards', () => {
  it('accepts MaintainX origin relative nextPageUrl for locations', () => {
    const url = client.resolvePaginationUrl('/v1/locations?cursor=abc', 'locations');
    assert.match(url, /^https:\/\/api\.getmaintainx\.com\/v1\/locations\?cursor=abc$/);
  });

  it('rejects foreign pagination origins', () => {
    assert.throws(
      () => client.resolvePaginationUrl('https://evil.example/v1/locations?cursor=1', 'locations'),
      (err) => err.code === 'MX_PAGINATION_ORIGIN_REJECTED'
    );
  });

  it('rejects resource path mismatches', () => {
    assert.throws(
      () => client.resolvePaginationUrl('/v1/assets?cursor=1', 'locations'),
      (err) => err.code === 'MX_PAGINATION_RESOURCE_REJECTED'
    );
  });
});

describe('MaintainX hierarchy analysis', () => {
  const locations = [
    { id: 1, name: 'Apache Corporation', parentId: null },
    { id: 2, name: 'Aspen Pad', parentId: 1 },
    { id: 3, name: 'Aspen 1', parentId: 2 },
    { id: 4, name: 'ALEXANDER | I&E | TRK 2947', parentId: 1 },
    { id: 99, name: 'Orphan', parentId: 404 },
  ];
  const assets = [
    { id: 10, name: 'Unit A', parentId: null, locationId: 3 },
    { id: 11, name: 'Pump', parentId: 10, locationId: 3 },
    { id: 12, name: 'Missing parent', parentId: 777, locationId: 3 },
  ];

  it('detects missing parents and suggest exclusions for trucks', () => {
    const analysis = hierarchy.analyzeInventory({ locations, assets });
    assert.equal(analysis.locations.missing_parents.length, 1);
    assert.equal(analysis.assets.missing_parents.length, 1);
    const truck = analysis.suggestions.locations.find((s) => s.mx_location_id === '4');
    assert.equal(truck.suggested_role, 'exclude_candidate');
    assert.equal(truck.auto_activate, false);
  });

  it('never auto-activates suggestions', () => {
    const analysis = hierarchy.analyzeInventory({ locations, assets });
    assert.ok(analysis.suggestions.locations.every((s) => s.auto_activate === false));
    assert.ok(analysis.suggestions.assets.every((s) => s.auto_activate === false));
  });

  it('detects hierarchy cycles', () => {
    const cyclic = [
      { id: 'a', name: 'A', parentId: 'b' },
      { id: 'b', name: 'B', parentId: 'a' },
    ];
    const cycles = hierarchy.detectCycles(cyclic);
    assert.ok(cycles.length >= 1);
  });
});

describe('Email delivery audit integrity', () => {
  it('does not treat disabled delivery as sent', () => {
    assert.equal(isDevSkippedDelivery({ skipped: true, reason: 'disabled' }), false);
    const c = classifySkippedDelivery({ skipped: true, reason: 'disabled' });
    assert.equal(c.disposition, 'deferred');
  });

  it('fails missing recipient without marking sent', () => {
    const c = classifySkippedDelivery({ skipped: true, reason: 'no_recipient' });
    assert.equal(c.disposition, 'failed');
    assert.equal(c.retryable, false);
  });
});

describe('Integration backlog classification', () => {
  it('marks lifecycle events as not auto-dispatchable', () => {
    const side = classifySideEffects('workflow_step.created');
    assert.equal(side.dispatch_eligible_without_review, false);
    assert.equal(side.class, 'lifecycle_informational');
  });

  it('flags work-order events as external-write capable', () => {
    const side = classifySideEffects('work_order.sent_to_maintainx');
    assert.equal(side.class, 'external_write_capable');
  });
});
