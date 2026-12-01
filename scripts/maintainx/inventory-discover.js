#!/usr/bin/env node
'use strict';

/**
 * READ-ONLY MaintainX inventory discovery.
 * Does not write to PostgreSQL. Does not mutate MaintainX.
 *
 * Usage:
 *   node scripts/maintainx/inventory-discover.js
 *   node scripts/maintainx/inventory-discover.js --with-records
 */

const { loadDbEnv } = require('../db/env');
loadDbEnv();

async function main() {
  const sync = require('../../api/lib/maintainx-inventory/sync');
  const withRecords = process.argv.includes('--with-records');
  if (withRecords) {
    const result = await sync.discoverInventoryWithRecords();
    console.log(JSON.stringify({
      mode: 'discovery_with_records',
      org_scope: result.org_scope,
      locations: result.locations.records.length,
      assets: result.assets.records.length,
      analysis_warnings: result.analysis.warnings,
      sample_locations: result.locations.records.slice(0, 5).map((l) => ({
        id: l.id, name: l.name, parentId: l.parentId,
      })),
      sample_assets: result.assets.records.slice(0, 5).map((a) => ({
        id: a.id, name: a.name, locationId: a.locationId, parentId: a.parentId,
      })),
    }, null, 2));
    return;
  }
  const result = await sync.discoverInventory();
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
