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

  it('parses Retry-After and x-ratelimit-reset headers', () => {
    client.resetSharedPaceForTests();
    assert.equal(client.parseRetryAfterMs({ retryAfter: '2' }), 2000);
    const resetEpoch = Math.floor(Date.now() / 1000) + 5;
    const ms = client.parseRetryAfterMs({ rateLimitReset: String(resetEpoch) });
    assert.ok(ms > 0 && ms <= 120_000);
  });

  it('connection status exposes pacing and disabled periodic sync by default', () => {
    const status = client.connectionStatus();
    assert.ok(status.min_interval_ms >= 120);
    assert.equal(status.periodic_sync_enabled, false);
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

  it('collects nested descendants under a production unit parent', () => {
    const assets = [
      { mx_asset_id: '15833795', name: 'Colorado 2 • GS290020', parent_mx_asset_id: null, mx_location_id: 'co2' },
      { mx_asset_id: '15965042', name: 'H2S Analyzer', parent_mx_asset_id: '15833795', mx_location_id: 'co2' },
      { mx_asset_id: '15965099', name: 'H2S Sensor Head', parent_mx_asset_id: '15965042', mx_location_id: 'co2' },
      { mx_asset_id: '15965100', name: 'Inlet Valve', parent_mx_asset_id: '15833795', mx_location_id: 'co2' },
    ];
    const { descendants, cycles } = hierarchy.collectDescendants(assets, '15833795');
    assert.equal(cycles.length, 0);
    assert.equal(descendants.length, 3);
    assert.ok(descendants.some((d) => d.mx_asset_id === '15965099' && d.depth === 2));
  });

  it('inherits descendants for approved production unit without per-component mappings', () => {
    const assets = [
      { mx_asset_id: '15833795', name: 'Colorado 2 • GS290020', parent_mx_asset_id: null, mx_location_id: 'co2' },
      { mx_asset_id: '15965042', name: 'H2S Analyzer', parent_mx_asset_id: '15833795', mx_location_id: 'co2' },
      { mx_asset_id: '15965099', name: 'H2S Sensor Head', parent_mx_asset_id: '15965042', mx_location_id: 'co2' },
    ];
    const resolved = hierarchy.resolveAccessibleEquipment({
      stationId: 'station-co2',
      approvedMappings: [
        {
          id: 'map-1',
          mx_asset_id: '15833795',
          unit_id: 'unit-gs',
          unit_name: 'GS290020',
          mapping_role: 'production_unit',
          inherit_descendants: true,
          unit_active: true,
        },
      ],
      assets,
      stationLocationIds: ['co2'],
      foreignStationLocationIds: [],
      foreignApprovedAssetIds: [],
      exclusions: [],
    });
    assert.equal(resolved.counts.production_units, 1);
    assert.equal(resolved.counts.inherited, 2);
    assert.equal(resolved.counts.accessible, 3);
    assert.ok(resolved.assets.every((a) => a.mx_asset_id));
    assert.ok(resolved.assets.some((a) => a.mx_asset_id === '15965099' && a.access_source === 'inherited'));
    assert.ok(resolved.assets.every((a) => a.operational_kind === 'production_unit' || a.operational_kind === 'equipment_component'));
  });

  it('rejects cross-station inherited equipment and foreign approvals', () => {
    const assets = [
      { mx_asset_id: 'parent-a', name: 'Unit A', parent_mx_asset_id: null, mx_location_id: 'loc-a' },
      { mx_asset_id: 'child-own', name: 'Pump', parent_mx_asset_id: 'parent-a', mx_location_id: 'loc-a' },
      { mx_asset_id: 'child-foreign-map', name: 'Shared Meter', parent_mx_asset_id: 'parent-a', mx_location_id: 'loc-a' },
      { mx_asset_id: 'child-foreign-loc', name: 'Wrong Site Valve', parent_mx_asset_id: 'parent-a', mx_location_id: 'loc-b' },
    ];
    const resolved = hierarchy.resolveAccessibleEquipment({
      stationId: 'station-a',
      approvedMappings: [
        {
          mx_asset_id: 'parent-a',
          unit_id: 'unit-a',
          mapping_role: 'production_unit',
          inherit_descendants: true,
          unit_active: true,
        },
      ],
      assets,
      stationLocationIds: ['loc-a'],
      foreignStationLocationIds: ['loc-b'],
      foreignApprovedAssetIds: ['child-foreign-map'],
      exclusions: [],
    });
    const ids = resolved.assets.map((a) => a.mx_asset_id);
    assert.ok(ids.includes('parent-a'));
    assert.ok(ids.includes('child-own'));
    assert.ok(!ids.includes('child-foreign-map'));
    assert.ok(!ids.includes('child-foreign-loc'));
    assert.ok(resolved.skipped_assets.some((s) => s.mx_asset_id === 'child-foreign-map' && s.reason === 'mapped_to_other_station'));
    assert.ok(resolved.skipped_assets.some((s) => s.mx_asset_id === 'child-foreign-loc' && s.reason === 'cross_station_location'));
  });

  it('detects cycles while collecting descendants', () => {
    const mutual = [
      { mx_asset_id: 'a', name: 'A', parent_mx_asset_id: 'b' },
      { mx_asset_id: 'b', name: 'B', parent_mx_asset_id: 'a' },
    ];
    assert.ok(
      hierarchy.detectCycles(mutual, { idField: 'mx_asset_id', parentField: 'parent_mx_asset_id' }).length >= 1
    );
    const walked = hierarchy.collectDescendants(mutual, 'a');
    assert.ok(walked.cycles.length >= 1);
    assert.ok(walked.descendants.every((d) => d.mx_asset_id !== 'a'));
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
