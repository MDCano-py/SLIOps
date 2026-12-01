#!/usr/bin/env node
'use strict';

/**
 * Disposable PG harness for schedule import publication.
 * SLIOPS_TEST_DATABASE_URL must point at a named disposable local DB.
 */
const { Client } = require('pg');
const {
  loadDbEnv,
  getPgClientConfig,
  assertDestructiveTestDbAllowed,
} = require('../db/env');
const { setEmployeeDirectoryForTests } = require('../../api/lib/user-directory');
const service = require('../../api/lib/control-room/schedule-import/service');

loadDbEnv();

async function main() {
  let url;
  try {
    ({ url } = assertDestructiveTestDbAllowed({ label: 'schedule-import-pg-harness' }));
  } catch (err) {
    console.error('NOT RUN:', err.message);
    process.exit(2);
  }

  const client = new Client(getPgClientConfig(url));
  await client.connect();
  const results = [];
  const pass = (n, d) => results.push({ n, ok: true, d });
  const fail = (n, d) => results.push({ n, ok: false, d });

  try {
    setEmployeeDirectoryForTests(() => [
      { id: 'e1', email: 'sched.import@example.test', name: 'Sched Import' },
    ]);

    const station = await client.query(
      `INSERT INTO cr_stations (key, name, active) VALUES ($1,$2,true)
       ON CONFLICT (key) DO UPDATE SET name=EXCLUDED.name, active=true RETURNING *`,
      [`import-harness-${Date.now()}`, 'Import Harness Station']
    );
    const stationId = station.rows[0].id;

    const csv = Buffer.from(
      `employee_email,station_key,work_date,shift_start,shift_end,assignment_category\n` +
        `sched.import@example.test,${station.rows[0].key},2099-01-06,06:00,18:00,operator\n`,
      'utf8'
    );

    const up = await service.uploadWorkbook({
      buffer: csv,
      filename: 'harness.csv',
      contentType: 'text/csv',
      actorEmail: 'supervisor@example.test',
    });
    if (up.batch?.id) pass('upload', up.batch.id);
    else fail('upload', 'no batch');

    await service.configureBatch(
      up.batch.id,
      {
        worksheet_name: 'Sheet1',
        header_row: 1,
        schedule_format: 'row',
        mode: 'append',
        timezone: 'UTC',
        mapping: {
          employee_email: 'employee_email',
          station: 'station_key',
          work_date: 'work_date',
          shift_start: 'shift_start',
          shift_end: 'shift_end',
          assignment_category: 'assignment_category',
          default_station_id: stationId,
        },
      },
      'supervisor@example.test'
    );
    pass('configure', 'ok');

    // Preview must not insert
    const before = await client.query(`SELECT count(*)::int AS n FROM cr_schedule_assignments WHERE station_id=$1`, [
      stationId,
    ]);
    await service.validateBatch(up.batch.id);
    const mid = await client.query(`SELECT count(*)::int AS n FROM cr_schedule_assignments WHERE station_id=$1`, [
      stationId,
    ]);
    if (before.rows[0].n === mid.rows[0].n) pass('preview_no_write', 'unchanged');
    else fail('preview_no_write', `${before.rows[0].n} -> ${mid.rows[0].n}`);

    const pub = await service.publish(up.batch.id, 'supervisor@example.test', { confirm: true });
    if (pub.summary?.new_assignments >= 1) pass('publish', JSON.stringify(pub.summary));
    else fail('publish', JSON.stringify(pub.summary));

    const again = await service.uploadWorkbook({
      buffer: csv,
      filename: 'harness.csv',
      contentType: 'text/csv',
      actorEmail: 'supervisor@example.test',
    });
    if (again.duplicate) pass('idempotent_reupload', again.batch.status);
    else fail('idempotent_reupload', 'expected duplicate');
  } catch (err) {
    fail('harness', err.message);
  } finally {
    setEmployeeDirectoryForTests(null);
    await client.end();
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.n} — ${r.d}`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
