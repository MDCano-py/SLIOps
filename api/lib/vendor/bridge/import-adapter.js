'use strict';

/**
 * Private WOS Vendor Bridge import adapter (testable without live AWS).
 * Validates authorization + schema, records audit, optionally queues inbound payloads.
 * Does NOT accept arbitrary commands/URLs/SQL/internal API paths.
 */

const crypto = require('crypto');
const { validateEnvelope, MESSAGE_KINDS, buildEnvelope } = require('./schemas');

function hashIdempotency(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

function createMemoryStore() {
  const seen = new Map();
  const imported = [];
  const outbound = [];
  return {
    async hasProcessed(idempotencyKey) {
      return seen.has(hashIdempotency(idempotencyKey));
    },
    async markProcessed(idempotencyKey, record) {
      seen.set(hashIdempotency(idempotencyKey), record);
      imported.push(record);
    },
    async listImported() {
      return imported.slice();
    },
    async enqueueOutbound(msg) {
      outbound.push(msg);
      return msg;
    },
    async listOutbound() {
      return outbound.slice();
    },
  };
}

/**
 * @param {object} deps
 * @param {{ hasProcessed, markProcessed, enqueueOutbound }} deps.store
 * @param {(vendorRef:string)=>Promise<{id:string,ref:string}|null>} [deps.resolveVendor]
 * @param {(contactId:string,vendorId:string)=>Promise<boolean>} [deps.assertContactBelongs]
 * @param {(objectKey:string)=>Promise<{clean:boolean,reason?:string}>} [deps.scanObject]
 * @param {(event:object)=>Promise<void>} [deps.audit]
 */
function createImportAdapter(deps = {}) {
  const store = deps.store || createMemoryStore();

  async function importInbound(rawMessage, ctx = {}) {
    const msg = validateEnvelope(rawMessage, { direction: 'inbound' });

    if (await store.hasProcessed(msg.idempotencyKey)) {
      return { ok: true, duplicate: true, idempotencyKey: msg.idempotencyKey };
    }

    if (typeof deps.resolveVendor === 'function') {
      const vendor = await deps.resolveVendor(msg.vendorRef);
      if (!vendor) {
        const err = new Error('Unknown vendorRef');
        err.code = 'BRIDGE_VENDOR_UNKNOWN';
        err.status = 404;
        throw err;
      }
      if (msg.contactId && typeof deps.assertContactBelongs === 'function') {
        const ok = await deps.assertContactBelongs(msg.contactId, vendor.id);
        if (!ok) {
          const err = new Error('Contact does not belong to vendor');
          err.code = 'BRIDGE_CONTACT_SCOPE';
          err.status = 403;
          throw err;
        }
      }
    }

    if (msg.kind === MESSAGE_KINDS.VENDOR_DOCUMENT_UPLOADED) {
      if (!msg.objectKey || !msg.sha256) {
        const err = new Error('Document upload requires objectKey and sha256');
        err.code = 'BRIDGE_DOCUMENT_INCOMPLETE';
        err.status = 400;
        throw err;
      }
      if (typeof deps.scanObject === 'function') {
        const scan = await deps.scanObject(msg.objectKey);
        if (!scan?.clean) {
          const err = new Error(scan?.reason || 'Document failed quarantine scan');
          err.code = 'BRIDGE_DOCUMENT_QUARANTINED';
          err.status = 422;
          throw err;
        }
      }
    }

    // Import stays pending employee review — never auto-approve compliance.
    const record = {
      ...msg,
      importStatus: 'pending_review',
      importedAt: new Date().toISOString(),
      actor: ctx.actor || 'vendor-bridge-worker',
    };
    await store.markProcessed(msg.idempotencyKey, record);
    if (typeof deps.audit === 'function') {
      await deps.audit({
        action: 'vendor_bridge.import',
        vendor_ref: msg.vendorRef,
        kind: msg.kind,
        idempotency_key: msg.idempotencyKey,
        import_status: 'pending_review',
      });
    }

    // Narrow receipt back to vendor portal queue.
    const receipt = buildEnvelope(MESSAGE_KINDS.WOS_SUBMISSION_RECEIPT, {
      idempotencyKey: `receipt:${msg.idempotencyKey}`,
      vendorRef: msg.vendorRef,
      contactId: msg.contactId,
      payload: {
        received_kind: msg.kind,
        status: 'pending_review',
        note: 'Submission accepted for employee review. Vendors cannot approve themselves.',
      },
    });
    await store.enqueueOutbound(receipt);

    return { ok: true, duplicate: false, record, receipt };
  }

  return {
    importInbound,
    store,
  };
}

module.exports = {
  createImportAdapter,
  createMemoryStore,
  hashIdempotency,
};
