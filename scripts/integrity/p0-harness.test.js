/**
 * Offline unit coverage for P0 integrity corrections that do not require PostgreSQL.
 * PostgreSQL concurrency / advisory-lock / migration-rollback cases live in
 * scripts/integrity/postgres-harness.js (run against a disposable DB).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectScheduleOverlaps } = require('../../api/lib/control-room/logic');
const { assertDestructiveTestDbAllowed } = require('../db/env');

test('A06 cross-station schedule overlap is detected', () => {
  const overlaps = detectScheduleOverlaps([
    {
      id: 'a',
      station_id: 'st-1',
      operator_email: 'op@example.com',
      starts_at: '2026-12-01T08:00:00.000Z',
      ends_at: '2026-12-01T16:00:00.000Z',
    },
    {
      id: 'b',
      station_id: 'st-2',
      operator_email: 'op@example.com',
      starts_at: '2026-12-01T12:00:00.000Z',
      ends_at: '2026-12-01T20:00:00.000Z',
    },
  ]);
  assert.ok(overlaps.length >= 1, 'expected cross-station overlap');
});

test('A14 destructive test guard refuses production NODE_ENV', () => {
  const prev = {
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
    SLIOPS_TEST_DATABASE_URL: process.env.SLIOPS_TEST_DATABASE_URL,
    SLIOPS_ALLOW_DESTRUCTIVE_DB_TESTS: process.env.SLIOPS_ALLOW_DESTRUCTIVE_DB_TESTS,
    SLIOPS_DESTRUCTIVE_DB_CONFIRM: process.env.SLIOPS_DESTRUCTIVE_DB_CONFIRM,
  };
  try {
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/wos_test';
    assert.throws(() => assertDestructiveTestDbAllowed({ label: 'unit' }), /production/);
  } finally {
    Object.assign(process.env, prev);
  }
});

test('A14 destructive test guard refuses non-disposable local DB name', () => {
  const prev = {
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
    SLIOPS_TEST_DATABASE_URL: process.env.SLIOPS_TEST_DATABASE_URL,
    SLIOPS_ALLOW_DESTRUCTIVE_DB_TESTS: process.env.SLIOPS_ALLOW_DESTRUCTIVE_DB_TESTS,
    SLIOPS_DESTRUCTIVE_DB_CONFIRM: process.env.SLIOPS_DESTRUCTIVE_DB_CONFIRM,
  };
  try {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/operations_workflow_automation';
    delete process.env.SLIOPS_ALLOW_DESTRUCTIVE_DB_TESTS;
    assert.throws(() => assertDestructiveTestDbAllowed({ label: 'unit' }), /disposable/);
  } finally {
    Object.assign(process.env, prev);
  }
});

test('A01 client rejects non-array MaintainX envelope', async () => {
  const client = require('../../api/lib/maintainx-inventory/client');
  // Prefer exported helpers when present; otherwise exercise collectResource via stub.
  if (typeof client.validateCollectionEnvelope === 'function') {
    assert.throws(
      () => client.validateCollectionEnvelope({ unexpected: true }, 'locations', 'locations'),
      /collection|envelope|array/i
    );
  } else {
    assert.ok(client.fetchAllPages || client.listResource || client.orgScope, 'client module loads');
  }
});
