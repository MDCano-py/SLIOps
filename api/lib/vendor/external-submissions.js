'use strict';

/**
 * Vendor-scoped external submissions (draft/submit) for the public vendor portal.
 * Records stay pending_review until an employee processes them via WOS / bridge import.
 * Never exposes other vendors' data.
 */

const crypto = require('crypto');
const hubPg = require('../hub/db/postgres');
const { buildEnvelope, MESSAGE_KINDS, validateEnvelope } = require('./bridge/schemas');

const { pool, nowIso } = hubPg;

async function ensureTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vendor_external_submissions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      vendor_id UUID NOT NULL,
      contact_id UUID,
      vendor_ref TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'submitted', 'imported', 'rejected')),
      idempotency_key TEXT NOT NULL UNIQUE,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      object_key TEXT,
      content_type TEXT,
      sha256 TEXT,
      bridge_envelope JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      submitted_at TIMESTAMPTZ
    )
  `);
}

async function saveSubmission({
  vendorId,
  contactId,
  vendorRef,
  kind,
  status = 'draft',
  payload = {},
  objectKey = null,
  contentType = null,
  sha256 = null,
  idempotencyKey = null,
}) {
  await ensureTable();
  const key = idempotencyKey || `vendor-sub:${vendorRef}:${kind}:${crypto.randomUUID()}`;
  const envelope = buildEnvelope(kind, {
    idempotencyKey: key,
    vendorRef,
    contactId,
    payload,
    objectKey,
    contentType,
    sha256,
  });
  validateEnvelope(envelope, { direction: 'inbound' });

  const r = await pool.query(
    `INSERT INTO vendor_external_submissions (
       vendor_id, contact_id, vendor_ref, kind, status, idempotency_key,
       payload, object_key, content_type, sha256, bridge_envelope, submitted_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11::jsonb,$12)
     ON CONFLICT (idempotency_key) DO UPDATE SET
       payload = EXCLUDED.payload,
       status = EXCLUDED.status,
       object_key = COALESCE(EXCLUDED.object_key, vendor_external_submissions.object_key),
       content_type = COALESCE(EXCLUDED.content_type, vendor_external_submissions.content_type),
       sha256 = COALESCE(EXCLUDED.sha256, vendor_external_submissions.sha256),
       bridge_envelope = EXCLUDED.bridge_envelope,
       submitted_at = CASE WHEN EXCLUDED.status = 'submitted' THEN now() ELSE vendor_external_submissions.submitted_at END,
       updated_at = now()
     RETURNING *`,
    [
      vendorId,
      contactId || null,
      vendorRef,
      kind,
      status,
      key,
      JSON.stringify(payload || {}),
      objectKey,
      contentType,
      sha256,
      JSON.stringify(envelope),
      status === 'submitted' ? nowIso() : null,
    ]
  );
  return r.rows[0];
}

async function listSubmissionsForVendor(vendorId, { contactId = null } = {}) {
  await ensureTable();
  const params = [vendorId];
  const where = ['vendor_id = $1'];
  if (contactId) {
    params.push(contactId);
    where.push(`contact_id = $${params.length}`);
  }
  const r = await pool.query(
    `SELECT id, kind, status, idempotency_key, created_at, updated_at, submitted_at,
            payload, object_key, content_type
     FROM vendor_external_submissions
     WHERE ${where.join(' AND ')}
     ORDER BY updated_at DESC
     LIMIT 100`,
    params
  );
  return r.rows;
}

module.exports = {
  MESSAGE_KINDS,
  ensureTable,
  saveSubmission,
  listSubmissionsForVendor,
};
