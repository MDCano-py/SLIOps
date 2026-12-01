'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const hierarchy = require('../../api/lib/maintainx-inventory/hierarchy');

describe('MaintainX mapping onboarding classification', () => {
  it('never auto-activates location review flags', () => {
    const review = hierarchy.reviewFlagsForLocation({
      mx_location_id: '4572622',
      name: 'Colorado 2',
      parent_mx_location_id: '1',
    });
    assert.equal(review.auto_activate, false);
    assert.ok(review.flags.some((f) => f.code === 'nested_location'));
  });

  it('flags warehouse/training/fleet for review without approving', () => {
    const wh = hierarchy.reviewFlagsForLocation({ name: 'Central Warehouse', mx_location_id: '9' });
    assert.ok(wh.flags.some((f) => f.code === 'warehouse_or_support'));
    assert.equal(wh.auto_activate, false);
    const train = hierarchy.reviewFlagsForLocation({ name: 'Training Yard', mx_location_id: '8' });
    assert.ok(train.flags.some((f) => f.code === 'training_inventory'));
    const fleet = hierarchy.reviewFlagsForLocation({ name: 'ALEXANDER | I&E | TRK 2947', mx_location_id: '4' });
    assert.ok(fleet.flags.some((f) => f.code === 'fleet_or_mobile'));
  });

  it('treats root assets as unit candidates and children as equipment', () => {
    const root = hierarchy.reviewFlagsForAsset(
      { mx_asset_id: '15833795', name: 'Colorado 2 • GS290020', parent_mx_asset_id: null },
      { childCount: 147 }
    );
    assert.equal(root.auto_activate, false);
    assert.ok(root.flags.some((f) => f.code === 'root_asset_candidate'));
    assert.ok(root.flags.some((f) => f.code === 'has_descendants'));
    const child = hierarchy.reviewFlagsForAsset(
      { mx_asset_id: '15965042', name: 'H2S Analyzer', parent_mx_asset_id: '15833795' },
      { childCount: 2 }
    );
    assert.ok(child.flags.some((f) => f.code === 'equipment_component' && f.severity === 'block_as_unit'));
  });

  it('does not exclude childless roots solely for missing children', () => {
    const lonely = hierarchy.reviewFlagsForAsset(
      { mx_asset_id: '100', name: 'Solo Skid', parent_mx_asset_id: null },
      { childCount: 0 }
    );
    assert.ok(lonely.flags.some((f) => f.code === 'no_children' && f.severity === 'info'));
    assert.ok(!lonely.flags.some((f) => f.severity === 'block_as_unit'));
  });

  it('inherits equipment under production unit without creating component units', () => {
    const assets = [
      { mx_asset_id: '15833795', name: 'Colorado 2 • GS290020', parent_mx_asset_id: null, mx_location_id: '4572622' },
      { mx_asset_id: '15965042', name: 'H2S Analyzer', parent_mx_asset_id: '15833795', mx_location_id: '4572622' },
      { mx_asset_id: 'c1', name: 'Child sensor', parent_mx_asset_id: '15965042', mx_location_id: '4572622' },
    ];
    const resolved = hierarchy.resolveAccessibleEquipment({
      stationId: '42756cbe-c71b-4202-b051-97e390b5c40f',
      approvedMappings: [
        {
          mx_asset_id: '15833795',
          unit_id: 'unit-1',
          unit_name: 'GS290020',
          mapping_role: 'production_unit',
          inherit_descendants: true,
          unit_active: true,
        },
      ],
      assets,
      stationLocationIds: ['4572622'],
      foreignStationLocationIds: [],
      foreignApprovedAssetIds: [],
      exclusions: [],
    });
    assert.equal(resolved.counts.production_units, 1);
    assert.equal(resolved.counts.inherited, 2);
    assert.ok(resolved.assets.every((a) => a.operational_kind !== 'production_unit' || a.mx_asset_id === '15833795'));
    assert.ok(resolved.assets.some((a) => a.mx_asset_id === '15965042' && a.access_source === 'inherited'));
  });
});

describe('MaintainX mapping onboarding UI contracts', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '../..');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const ops = fs.readFileSync(path.join(root, 'hub-ops-unified.js'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'api/lib/maintainx-inventory/routes.js'), 'utf8');

  it('Station Setup exposes review, queue, roots-only, and approved mappings', () => {
    assert.match(html, /id="opsMxReviewPanel"/);
    assert.match(html, /id="opsMxMappingQueue"/);
    assert.match(html, /id="opsMxAssetRootsOnly"/);
    assert.match(html, /id="opsMxApprovedMappings"/);
    assert.match(ops, /mappings\/review/);
    assert.match(ops, /mappings\/batch/);
    assert.match(ops, /reuse_if_exists:\s*true/);
    assert.match(ops, /CHILD|can_approve|reviewSelection/);
  });

  it('API routes expose review, station mappings, and batch approve', () => {
    assert.ok(routes.includes("/mappings/review"));
    assert.ok(routes.includes("/mappings/batch"));
    assert.ok(routes.includes('listStationMappings'));
    assert.ok(routes.includes('roots_only'));
  });
});
