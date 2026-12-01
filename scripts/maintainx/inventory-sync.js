#!/usr/bin/env node
'use strict';

/**
 * LOCAL DATABASE WRITE — MaintainX inventory synchronization into WOS mirror tables.
 * Does not modify MaintainX locations/assets.
 * Independent of the hub integration worker.
 *
 * Usage:
 *   node scripts/maintainx/inventory-sync.js
 *   node scripts/maintainx/inventory-sync.js --incremental
 */

const { loadDbEnv } = require('../db/env');
loadDbEnv();

async function main() {
  const sync = require('../../api/lib/maintainx-inventory/sync');
  const incremental = process.argv.includes('--incremental');
  const result = await sync.runFullSync({
    triggeredBy: `cli:${process.env.USER || process.env.USERNAME || 'operator'}`,
    incremental,
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
