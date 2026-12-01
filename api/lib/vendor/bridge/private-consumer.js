'use strict';

/**
 * Private WOS Vendor Bridge consumer (testable without AWS).
 * Authorizes producer identity independently of vendor-supplied vendorRef/contactId.
 * Applies employee review decisions and outbound status sync.
 */

const { validateEnvelope, MESSAGE_KINDS, buildEnvelope } = require('./schemas');
const { createImportAdapter, createMemoryStore } = require('./import-adapter');

function createPrivateBridgeConsumer(deps = {}) {
  const store = deps.store || createMemoryStore();
  const importer = createImportAdapter({
    store,
    resolveVendor: deps.resolveVendor,
    assertContactBelongs: deps.assertContactBelongs,
    scanObject: deps.scanObject,
    audit: deps.audit,
  });

  const reviews = new Map(); // idempotencyKey -> review record
  const corrections = new Map();

  async function assertProducer(ctx = {}) {
    const producer = ctx.producer || {};
    if (!producer.authenticated) {
      const err = new Error('Bridge producer must be authenticated');
      err.code = 'BRIDGE_PRODUCER_UNAUTHENTICATED';
      err.status = 401;
      throw err;
    }
    if (producer.expiresAt && Date.parse(producer.expiresAt) < Date.now()) {
      const err = new Error('Bridge producer credential expired');
      err.code = 'BRIDGE_PRODUCER_EXPIRED';
      err.status = 401;
      throw err;
    }
    // Independent binding: ignore vendor-supplied identity; use authorized binding.
    if (!producer.vendorId || !producer.vendorRef) {
      const err = new Error('Producer vendor binding required');
      err.code = 'BRIDGE_PRODUCER_BINDING';
      err.status = 403;
      throw err;
    }
    return producer;
  }

  async function consumeInbound(rawMessage, ctx = {}) {
    const producer = await assertProducer(ctx);
    const msg = validateEnvelope(rawMessage, { direction: 'inbound' });
    // Never trust message vendorRef/contactId alone — overwrite from producer binding.
    const authorized = {
      ...rawMessage,
      vendorRef: producer.vendorRef,
      contactId: producer.contactId || null,
      schemaVersion: msg.schemaVersion,
      kind: msg.kind,
      idempotencyKey: msg.idempotencyKey,
      payload: msg.payload,
      objectKey: msg.objectKey,
      contentType: msg.contentType,
      sha256: msg.sha256,
    };
    return importer.importInbound(authorized, {
      actor: producer.actor || 'vendor-bridge-producer',
    });
  }

  async function applyEmployeeReview({
    idempotencyKey,
    decision,
    reviewerEmail,
    note = '',
    vendorRef,
  }) {
    if (!idempotencyKey || !vendorRef || !reviewerEmail) {
      const err = new Error('Review requires idempotencyKey, vendorRef, reviewerEmail');
      err.code = 'BRIDGE_REVIEW_INVALID';
      err.status = 400;
      throw err;
    }
    if (!['approved', 'rejected', 'needs_correction'].includes(decision)) {
      const err = new Error('Invalid review decision');
      err.code = 'BRIDGE_REVIEW_DECISION';
      err.status = 400;
      throw err;
    }
    if (reviews.has(idempotencyKey)) {
      return { ok: true, duplicate: true, review: reviews.get(idempotencyKey) };
    }
    const review = {
      idempotencyKey,
      vendorRef,
      decision,
      reviewerEmail,
      note,
      reviewedAt: new Date().toISOString(),
    };
    reviews.set(idempotencyKey, review);

    let outboundKind = MESSAGE_KINDS.WOS_STATUS_UPDATE;
    if (decision === 'needs_correction') {
      outboundKind = MESSAGE_KINDS.WOS_STATUS_UPDATE;
      corrections.set(idempotencyKey, review);
    }
    const outbound = buildEnvelope(outboundKind, {
      idempotencyKey: `review:${idempotencyKey}`,
      vendorRef,
      payload: {
        submission_idempotency_key: idempotencyKey,
        status: decision,
        note: note || null,
        reviewed_at: review.reviewedAt,
      },
    });
    await store.enqueueOutbound(outbound);
    if (typeof deps.audit === 'function') {
      await deps.audit({
        action: 'vendor_bridge.employee_review',
        vendor_ref: vendorRef,
        decision,
        idempotency_key: idempotencyKey,
        reviewer: reviewerEmail,
      });
    }
    return { ok: true, duplicate: false, review, outbound };
  }

  async function publishReleasedDocument({ vendorRef, documentId, title, sha256, downloadToken }) {
    const outbound = buildEnvelope(MESSAGE_KINDS.WOS_DOCUMENT_AVAILABLE, {
      idempotencyKey: `doc-release:${documentId}`,
      vendorRef,
      payload: {
        document_id: documentId,
        title,
        sha256,
        // Tokenized download — never a raw internal S3 URL.
        download_token: downloadToken,
      },
    });
    await store.enqueueOutbound(outbound);
    return outbound;
  }

  async function publishSigningInvite({ vendorRef, contactId, envelopeId, documentVersion, documentSha256, inviteExpiresAt }) {
    // Signing keys stay in private WOS; only an opaque invite reference is published.
    const outbound = buildEnvelope(MESSAGE_KINDS.WOS_SIGNING_INVITE, {
      idempotencyKey: `sign-invite:${envelopeId}:${contactId || 'na'}`,
      vendorRef,
      contactId,
      payload: {
        envelope_id: envelopeId,
        document_version: documentVersion,
        document_sha256: documentSha256,
        invite_expires_at: inviteExpiresAt,
        signing_authority: 'private_wos',
      },
    });
    await store.enqueueOutbound(outbound);
    return outbound;
  }

  return {
    consumeInbound,
    applyEmployeeReview,
    publishReleasedDocument,
    publishSigningInvite,
    store,
    listReviews: async () => Array.from(reviews.values()),
    listCorrections: async () => Array.from(corrections.values()),
  };
}

module.exports = {
  createPrivateBridgeConsumer,
};
