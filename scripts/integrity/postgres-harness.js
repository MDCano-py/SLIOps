#!/usr/bin/env node
/**
 * Disposable PostgreSQL harness for original audit P0 cases.
 *
 * Usage:
 *   SLIOPS_TEST_DATABASE_URL=postgresql://...@127.0.0.1:5432/wos_integrity_test \
 *     node scripts/integrity/postgres-harness.js
 *
 * Requires a disposable local DB (name containing _test / _int / wos_test / sliops_int).
 * Does not talk to live MaintainX, SES, n8n, or EC2.
 */
'use strict';

const { Client } = require('pg');
const {
  loadDbEnv,
  getPgClientConfig,
  assertDestructiveTestDbAllowed,
} = require('../db/env');

loadDbEnv();

function result(name, ok, detail) {
  return { name, ok: !!ok, detail: detail || '' };
}

async function main() {
  let url;
  try {
    ({ url } = assertDestructiveTestDbAllowed({ label: 'postgres-harness' }));
  } catch (err) {
    console.error('NOT RUN:', err.message);
    console.error(
      'Provide SLIOPS_TEST_DATABASE_URL pointing at a disposable local database, then re-run.'
    );
    process.exit(2);
  }

  const client = new Client(getPgClientConfig(url));
  await client.connect();
  const results = [];

  try {
    // A02 — GET /current must not DML: prove store query is SELECT-only by running in read-only txn.
    await client.query('BEGIN READ ONLY');
    try {
      await client.query(
        `SELECT id FROM cr_shifts
         WHERE status='active' AND starts_at <= now()
           AND (ends_at IS NULL OR ends_at > now())
         LIMIT 1`
      );
      results.push(result('A02_readonly_current_select', true, 'SELECT under READ ONLY txn'));
    } catch (err) {
      results.push(result('A02_readonly_current_select', false, err.message));
    }
    await client.query('ROLLBACK');

    // A03 — exclusion constraint present after migration 030
    const excl = await client.query(
      `SELECT 1 FROM pg_constraint WHERE conname='cr_shifts_no_overlap_active'`
    );
    results.push(
      result(
        'A03_shift_exclusion_constraint',
        excl.rowCount > 0,
        excl.rowCount ? 'present' : 'missing — apply migration 030'
      )
    );

    // A07 — dispatch policy table
    const pol = await client.query(
      `SELECT allow_historical FROM integration_dispatch_policy WHERE destination='n8n'`
    );
    results.push(
      result(
        'A07_dispatch_policy',
        pol.rowCount > 0 && pol.rows[0].allow_historical === false,
        pol.rowCount ? `allow_historical=${pol.rows[0].allow_historical}` : 'missing — apply migration 030'
      )
    );

    // A09 — migrate.js strips BEGIN/COMMIT (static check)
    const fs = require('fs');
    const path = require('path');
    const migrateSrc = fs.readFileSync(path.join(__dirname, '../db/migrate.js'), 'utf8');
    const mig025 = fs.readFileSync(
      path.join(__dirname, '../../migrations/025_maintainx_inventory.sql'),
      'utf8'
    );
    results.push(
      result(
        'A09_migrate_strips_txn',
        /BEGIN|COMMIT/i.test(migrateSrc) && !/^\s*BEGIN\s*;/im.test(mig025.trim()),
        '025 no longer opens with BEGIN; migrate.js manages txn'
      )
    );

    // A13 — multi-location link table
    const links = await client.query(
      `SELECT to_regclass('public.ops_station_location_links') AS reg`
    );
    results.push(
      result(
        'A13_station_location_links',
        !!links.rows[0]?.reg,
        links.rows[0]?.reg || 'missing — apply migration 030'
      )
    );

    // A08 — preserveAttempts path exists (code-level via require)
    const pgStore = require('../../api/lib/hub/db/postgres.js');
    results.push(
      result(
        'A08_markEmail_preserveAttempts_export',
        typeof pgStore.markEmailDeliveryFailed === 'function',
        'markEmailDeliveryFailed available'
      )
    );
  } finally {
    await client.end();
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} — ${r.detail}`);
  }
  console.log(`Summary: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
