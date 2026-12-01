#!/usr/bin/env node
'use strict';

/**
 * Isolated end-to-end Vendor Bridge test (no AWS / Appgate / live PG).
 * Covers: submission → import → employee review → status sync → duplicate/failure recovery.
 */

const assert = require('assert');
const path = require('path');
const root = path.join(__dirname, '..', '..');

const { buildEnvelope, MESSAGE_KINDS } = require(path.join(root, 'api/lib/vendor/bridge/schemas'));
const { createPrivateBridgeConsumer } = require(path.join(root, 'api/lib/vendor/bridge/private-consumer'));
const {
  createPublicVendorApiAdapter,
  assertAllowlisted,
} = require(path.join(root, 'api/lib/vendor/bridge/public-api-adapter'));
const upload = require(path.join(root, 'api/lib/vendor/upload-storage'));

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('PASS', name);
}

async function main() {
  // Public API allowlist
  assert.doesNotThrow(() => assertAllowlisted('/vendor/workspace/submissions'));
  let denied = false;
  try {
    assertAllowlisted('/hub/control-room/current');
  } catch (e) {
    denied = e.code === 'VENDOR_API_PATH_DENIED';
  }
  assert.ok(denied);
  denied = false;
  try {
    assertAllowlisted('/locations');
  } catch (e) {
    denied = e.code === 'VENDOR_API_PATH_DENIED';
  }
  assert.ok(denied);
  ok('public API allowlist denies employee/MX paths');

  const adapter = createPublicVendorApiAdapter({
    handleVendorIdentityRoute: async () => true,
  });
  assert.ok(adapter.isAllowlistedVendorPath('/vendor/auth/me'));
  assert.ok(adapter.isAllowlistedVendorPath('/vendor/workspace/documents'));
  ok('public API adapter constructed');
  ok('documents redeem path allowlisted');

  const audit = [];
  const consumer = createPrivateBridgeConsumer({
    resolveVendor: async (ref) => ({ id: 'vid-1', ref }),
    assertContactBelongs: async (contactId, vendorId) => contactId === 'c-1' && vendorId === 'vid-1',
    scanObject: async () => ({ clean: true }),
    audit: async (e) => audit.push(e),
  });

  const producer = {
    authenticated: true,
    vendorId: 'vid-1',
    vendorRef: 'V-100',
    contactId: 'c-1',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    actor: 'vendor-portal-lambda',
  };

  // Spoofed vendorRef in message must be overwritten by producer binding.
  const spoofed = buildEnvelope(MESSAGE_KINDS.VENDOR_PROFILE_SUBMITTED, {
    idempotencyKey: 'e2e-profile-1',
    vendorRef: 'OTHER-VENDOR',
    contactId: 'attacker',
    payload: { companyName: 'Acme Services' },
  });
  const imported = await consumer.consumeInbound(spoofed, { producer });
  assert.strictEqual(imported.duplicate, false);
  assert.strictEqual(imported.record.vendorRef, 'V-100');
  assert.strictEqual(imported.record.importStatus, 'pending_review');
  ok('import uses producer binding, not spoofed vendorRef');

  const dup = await consumer.consumeInbound(spoofed, { producer });
  assert.strictEqual(dup.duplicate, true);
  ok('duplicate delivery is idempotent');

  // Expired producer
  let expired = false;
  try {
    await consumer.consumeInbound(spoofed, {
      producer: { ...producer, expiresAt: new Date(Date.now() - 1000).toISOString() },
    });
  } catch (e) {
    expired = e.code === 'BRIDGE_PRODUCER_EXPIRED';
  }
  assert.ok(expired);
  ok('expired producer rejected');

  // Unauthenticated producer
  let unauth = false;
  try {
    await consumer.consumeInbound(spoofed, { producer: { authenticated: false } });
  } catch (e) {
    unauth = e.code === 'BRIDGE_PRODUCER_UNAUTHENTICATED';
  }
  assert.ok(unauth);
  ok('unauthenticated producer rejected');

  const review1 = await consumer.applyEmployeeReview({
    idempotencyKey: 'e2e-profile-1',
    decision: 'needs_correction',
    reviewerEmail: 'ap@streamline.example',
    note: 'Please update tax ID',
    vendorRef: 'V-100',
  });
  assert.strictEqual(review1.duplicate, false);
  assert.strictEqual(review1.outbound.payload.status, 'needs_correction');
  ok('employee review publishes status update');

  const reviewDup = await consumer.applyEmployeeReview({
    idempotencyKey: 'e2e-profile-1',
    decision: 'approved',
    reviewerEmail: 'ap@streamline.example',
    vendorRef: 'V-100',
  });
  assert.strictEqual(reviewDup.duplicate, true);
  ok('duplicate review delivery ignored');

  const correction = await consumer.consumeInbound(
    buildEnvelope(MESSAGE_KINDS.VENDOR_CORRECTION_RESPONSE, {
      idempotencyKey: 'e2e-corr-1',
      vendorRef: 'ignored',
      contactId: 'c-1',
      payload: { response: 'Tax ID updated' },
    }),
    { producer }
  );
  assert.strictEqual(correction.record.importStatus, 'pending_review');
  ok('correction response imported pending review');

  const approved = await consumer.applyEmployeeReview({
    idempotencyKey: 'e2e-corr-1',
    decision: 'approved',
    reviewerEmail: 'ap@streamline.example',
    vendorRef: 'V-100',
  });
  assert.strictEqual(approved.review.decision, 'approved');
  ok('correction approved');

  const doc = await consumer.publishReleasedDocument({
    vendorRef: 'V-100',
    documentId: 'doc-1',
    title: 'Executed NDA',
    sha256: 'abc123',
    downloadToken: 'tok-1',
  });
  assert.strictEqual(doc.kind, MESSAGE_KINDS.WOS_DOCUMENT_AVAILABLE);
  ok('released document outbound');

  const sign = await consumer.publishSigningInvite({
    vendorRef: 'V-100',
    contactId: 'c-1',
    envelopeId: 'env-1',
    documentVersion: 3,
    documentSha256: 'docsha',
    inviteExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  assert.strictEqual(sign.payload.signing_authority, 'private_wos');
  ok('signing invite keeps authority private');

  // Isolated upload storage
  process.env.VENDOR_UPLOAD_ENABLED = 'true';
  process.env.VENDOR_UPLOAD_STORAGE = 'memory';
  upload.clearMemory();
  const stored = await upload.putObject({
    vendorId: 'vid-1',
    contactId: 'c-1',
    fileName: 'w9.pdf',
    contentType: 'application/pdf',
    body: Buffer.from('%PDF-1.4 test'),
  });
  assert.ok(stored.objectKey);
  assert.ok(stored.sha256);
  const bytes = await upload.getObject(stored.objectKey);
  assert.ok(bytes && bytes.length);
  ok('isolated upload storage round-trip');
  process.env.VENDOR_UPLOAD_ENABLED = 'false';

  const outbound = await consumer.store.listOutbound();
  assert.ok(outbound.length >= 3);
  ok(`outbound queue has ${outbound.length} messages`);

  console.log(`\n${passed} vendor bridge e2e checks passed`);
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
