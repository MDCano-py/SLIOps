#!/usr/bin/env node
'use strict';

/**
 * Vendor Bridge + portal trust-boundary acceptance tests (offline).
 * Does not touch live AWS, DNS, Appgate, or PostgreSQL.
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const { validateEnvelope, buildEnvelope, MESSAGE_KINDS, SCHEMA_VERSION } = require(
  path.join(root, 'api/lib/vendor/bridge/schemas')
);
const { createImportAdapter, createMemoryStore } = require(
  path.join(root, 'api/lib/vendor/bridge/import-adapter')
);

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('PASS', name);
}

function fail(name, err) {
  console.error('FAIL', name, err && err.message ? err.message : err);
  process.exitCode = 1;
}

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => ok(name)).catch((e) => fail(name, e));
    }
    ok(name);
    return Promise.resolve();
  } catch (e) {
    fail(name, e);
    return Promise.resolve();
  }
}

async function main() {
  await test('schema accepts profile submission', () => {
    const env = validateEnvelope(
      buildEnvelope(MESSAGE_KINDS.VENDOR_PROFILE_SUBMITTED, {
        idempotencyKey: 't1',
        vendorRef: 'V-100',
        contactId: 'c1',
        payload: { companyName: 'Acme' },
      })
    );
    assert.strictEqual(env.schemaVersion, SCHEMA_VERSION);
    assert.strictEqual(env.kind, MESSAGE_KINDS.VENDOR_PROFILE_SUBMITTED);
  });

  await test('schema rejects SQL/command fields', () => {
    let threw = false;
    try {
      validateEnvelope({
        schemaVersion: 1,
        kind: MESSAGE_KINDS.VENDOR_FORM_SUBMITTED,
        idempotencyKey: 'x',
        vendorRef: 'V-1',
        sql: 'drop table vendors',
        payload: {},
      });
    } catch (e) {
      threw = e.code === 'BRIDGE_FORBIDDEN_FIELD';
    }
    assert.ok(threw);
  });

  await test('schema rejects unknown inbound kind', () => {
    let threw = false;
    try {
      validateEnvelope({
        schemaVersion: 1,
        kind: 'vendor.admin.elevate',
        idempotencyKey: 'x',
        vendorRef: 'V-1',
        payload: {},
      });
    } catch (e) {
      threw = e.code === 'BRIDGE_KIND_REJECTED';
    }
    assert.ok(threw);
  });

  await test('import adapter idempotent + pending_review', async () => {
    const store = createMemoryStore();
    const adapter = createImportAdapter({
      store,
      resolveVendor: async (ref) => ({ id: 'vid', ref }),
      assertContactBelongs: async () => true,
      audit: async () => {},
    });
    const msg = buildEnvelope(MESSAGE_KINDS.VENDOR_PROFILE_SUBMITTED, {
      idempotencyKey: 'idem-1',
      vendorRef: 'V-200',
      contactId: 'c2',
      payload: { companyName: 'Beta' },
    });
    const first = await adapter.importInbound(msg);
    const second = await adapter.importInbound(msg);
    assert.strictEqual(first.duplicate, false);
    assert.strictEqual(first.record.importStatus, 'pending_review');
    assert.strictEqual(second.duplicate, true);
    const outbound = await store.listOutbound();
    assert.ok(outbound.some((m) => m.kind === MESSAGE_KINDS.WOS_SUBMISSION_RECEIPT));
  });

  await test('import adapter rejects unknown vendor', async () => {
    const adapter = createImportAdapter({
      store: createMemoryStore(),
      resolveVendor: async () => null,
    });
    let code = null;
    try {
      await adapter.importInbound(
        buildEnvelope(MESSAGE_KINDS.VENDOR_CONTACT_SUBMITTED, {
          idempotencyKey: 'idem-2',
          vendorRef: 'missing',
          payload: {},
        })
      );
    } catch (e) {
      code = e.code;
    }
    assert.strictEqual(code, 'BRIDGE_VENDOR_UNKNOWN');
  });

  await test('document quarantine scan failure', async () => {
    const adapter = createImportAdapter({
      store: createMemoryStore(),
      resolveVendor: async (ref) => ({ id: 'vid', ref }),
      scanObject: async () => ({ clean: false, reason: 'malware' }),
    });
    let code = null;
    try {
      await adapter.importInbound(
        buildEnvelope(MESSAGE_KINDS.VENDOR_DOCUMENT_UPLOADED, {
          idempotencyKey: 'idem-doc',
          vendorRef: 'V-9',
          objectKey: 'q/a.pdf',
          sha256: 'abc',
          payload: {},
        })
      );
    } catch (e) {
      code = e.code;
    }
    assert.strictEqual(code, 'BRIDGE_DOCUMENT_QUARANTINED');
  });

  await test('cross-vendor contact scope denial', async () => {
    const adapter = createImportAdapter({
      store: createMemoryStore(),
      resolveVendor: async (ref) => ({ id: 'vid-a', ref }),
      assertContactBelongs: async () => false,
    });
    let code = null;
    try {
      await adapter.importInbound(
        buildEnvelope(MESSAGE_KINDS.VENDOR_FORM_SUBMITTED, {
          idempotencyKey: 'idem-scope',
          vendorRef: 'V-A',
          contactId: 'other-vendor-contact',
          payload: {},
        })
      );
    } catch (e) {
      code = e.code;
    }
    assert.strictEqual(code, 'BRIDGE_CONTACT_SCOPE');
  });

  await test('legal signing URL env split documented', () => {
    // Guard: service uses VENDOR_PORTAL_BASE_URL for external, OPERATIONS/PORTAL for internal.
    const src = require('fs').readFileSync(
      path.join(root, 'api/lib/legal-signing/service.js'),
      'utf8'
    );
    assert.ok(src.includes('VENDOR_PORTAL_BASE_URL'));
    assert.ok(src.includes('OPERATIONS_PORTAL_BASE_URL'));
    assert.ok(src.includes('legal-sign.html'));
    assert.ok(src.includes('legal-console.html'));
  });

  await test('invite redirect targets vendor-portal.html', () => {
    const src = require('fs').readFileSync(
      path.join(root, 'api/lib/vendor/identity/routes.js'),
      'utf8'
    );
    assert.ok(src.includes("'/vendor-portal.html"));
    assert.ok(src.includes('VENDOR_PORTAL_BASE_URL'));
    assert.ok(src.includes('/vendor/workspace/submissions'));
  });

  console.log(`\n${passed} offline acceptance checks completed`);
  console.log(
    'NOTE: External Appgate-free portal acceptance requires provisioned vendors.streamlinescada.com — not claimed here.'
  );
}

main();
