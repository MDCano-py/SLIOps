'use strict';

/**
 * Versioned Vendor Bridge message schemas.
 * Public vendor app never talks to internal PostgreSQL directly.
 * Only these message kinds are accepted by the private import worker.
 */

const SCHEMA_VERSION = 1;

const MESSAGE_KINDS = Object.freeze({
  VENDOR_PROFILE_SUBMITTED: 'vendor.profile.submitted',
  VENDOR_CONTACT_SUBMITTED: 'vendor.contact.submitted',
  VENDOR_FORM_DRAFT_SAVED: 'vendor.form.draft_saved',
  VENDOR_FORM_SUBMITTED: 'vendor.form.submitted',
  VENDOR_DOCUMENT_UPLOADED: 'vendor.document.uploaded',
  VENDOR_CORRECTION_RESPONSE: 'vendor.correction.response',
  VENDOR_SESSION_REVOKED: 'vendor.session.revoked',
  WOS_STATUS_UPDATE: 'wos.status.update',
  WOS_DOCUMENT_AVAILABLE: 'wos.document.available',
  WOS_SIGNING_INVITE: 'wos.signing.invite',
  WOS_SUBMISSION_RECEIPT: 'wos.submission.receipt',
  WOS_CORRECTION_REQUEST: 'wos.correction.request',
  WOS_SIGNING_EVIDENCE: 'wos.signing.evidence',
});

const INBOUND_KINDS = new Set([
  MESSAGE_KINDS.VENDOR_PROFILE_SUBMITTED,
  MESSAGE_KINDS.VENDOR_CONTACT_SUBMITTED,
  MESSAGE_KINDS.VENDOR_FORM_DRAFT_SAVED,
  MESSAGE_KINDS.VENDOR_FORM_SUBMITTED,
  MESSAGE_KINDS.VENDOR_DOCUMENT_UPLOADED,
  MESSAGE_KINDS.VENDOR_CORRECTION_RESPONSE,
  MESSAGE_KINDS.VENDOR_SESSION_REVOKED,
]);

const OUTBOUND_KINDS = new Set([
  MESSAGE_KINDS.WOS_STATUS_UPDATE,
  MESSAGE_KINDS.WOS_DOCUMENT_AVAILABLE,
  MESSAGE_KINDS.WOS_SIGNING_INVITE,
  MESSAGE_KINDS.WOS_SUBMISSION_RECEIPT,
  MESSAGE_KINDS.WOS_CORRECTION_REQUEST,
  MESSAGE_KINDS.WOS_SIGNING_EVIDENCE,
]);

function err(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function assertNoInjection(value, field) {
  const s = String(value || '');
  if (/[;\n\r]|--|\/\*|\*\/|xp_|union\s+select|drop\s+table/i.test(s)) {
    throw err('BRIDGE_INJECTION_REJECTED', `Rejected unsafe content in ${field}`);
  }
  if (/^https?:\/\//i.test(s) && !field.includes('url') && !field.includes('link')) {
    throw err('BRIDGE_URL_REJECTED', `Unexpected URL in ${field}`);
  }
}

function validateEnvelope(raw, { direction = 'inbound' } = {}) {
  if (!raw || typeof raw !== 'object') throw err('BRIDGE_INVALID_ENVELOPE', 'Message envelope required');
  const schemaVersion = Number(raw.schemaVersion || raw.schema_version);
  if (schemaVersion !== SCHEMA_VERSION) {
    throw err('BRIDGE_SCHEMA_VERSION', `Unsupported schemaVersion ${schemaVersion}`);
  }
  const kind = String(raw.kind || '');
  const allowed = direction === 'outbound' ? OUTBOUND_KINDS : INBOUND_KINDS;
  if (!allowed.has(kind)) {
    throw err('BRIDGE_KIND_REJECTED', `Message kind not allowed: ${kind}`);
  }
  const idempotencyKey = String(raw.idempotencyKey || raw.idempotency_key || '').trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw err('BRIDGE_IDEMPOTENCY_REQUIRED', 'idempotencyKey required');
  }
  const vendorRef = String(raw.vendorRef || raw.vendor_ref || '').trim();
  const contactId = String(raw.contactId || raw.contact_id || '').trim();
  if (!vendorRef) throw err('BRIDGE_VENDOR_REQUIRED', 'vendorRef required');
  assertNoInjection(vendorRef, 'vendorRef');
  assertNoInjection(contactId, 'contactId');
  assertNoInjection(idempotencyKey, 'idempotencyKey');

  // Forbidden fields — never accept internal commands/paths/SQL.
  for (const banned of ['sql', 'command', 'internalPath', 'apiPath', 'execute', 'role', 'permissions']) {
    if (Object.prototype.hasOwnProperty.call(raw, banned)) {
      throw err('BRIDGE_FORBIDDEN_FIELD', `Field ${banned} is not allowed`);
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind,
    idempotencyKey,
    vendorRef,
    contactId: contactId || null,
    submittedAt: raw.submittedAt || raw.submitted_at || new Date().toISOString(),
    payload: raw.payload && typeof raw.payload === 'object' ? raw.payload : {},
    objectKey: raw.objectKey || raw.object_key || null,
    contentType: raw.contentType || raw.content_type || null,
    sha256: raw.sha256 || null,
  };
}

function buildEnvelope(kind, fields = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind,
    idempotencyKey: fields.idempotencyKey,
    vendorRef: fields.vendorRef,
    contactId: fields.contactId || null,
    submittedAt: fields.submittedAt || new Date().toISOString(),
    payload: fields.payload || {},
    objectKey: fields.objectKey || null,
    contentType: fields.contentType || null,
    sha256: fields.sha256 || null,
  };
}

module.exports = {
  SCHEMA_VERSION,
  MESSAGE_KINDS,
  INBOUND_KINDS,
  OUTBOUND_KINDS,
  validateEnvelope,
  buildEnvelope,
};
