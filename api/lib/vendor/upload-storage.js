'use strict';

/**
 * Isolated vendor upload storage for portal document submissions.
 * Modes:
 *   - memory (default for tests)
 *   - local  (VENDOR_UPLOAD_DIR) — still isolated; not public S3
 * Public S3 quarantine remains disabled until Cyber provisions infrastructure
 * (VENDOR_UPLOAD_ENABLED=true required to accept bytes).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const memory = new Map();

function uploadsEnabled() {
  return String(process.env.VENDOR_UPLOAD_ENABLED || '').toLowerCase() === 'true';
}

function mode() {
  return String(process.env.VENDOR_UPLOAD_STORAGE || 'memory').toLowerCase();
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function putObject({ vendorId, contactId, fileName, contentType, body }) {
  if (!uploadsEnabled()) {
    const err = new Error('Document upload is not available yet');
    err.code = 'VENDOR_UPLOAD_DISABLED';
    err.status = 503;
    throw err;
  }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  if (!buf.length) {
    const err = new Error('Empty file');
    err.code = 'VENDOR_UPLOAD_EMPTY';
    err.status = 400;
    throw err;
  }
  if (buf.length > 15 * 1024 * 1024) {
    const err = new Error('File exceeds 15 MB limit');
    err.code = 'VENDOR_UPLOAD_TOO_LARGE';
    err.status = 413;
    throw err;
  }
  const safeName = String(fileName || 'upload.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
  const objectKey = `vendor-quarantine/${vendorId}/${Date.now()}-${safeName}`;
  const digest = sha256Hex(buf);
  const record = {
    objectKey,
    contentType: contentType || 'application/octet-stream',
    sha256: digest,
    size: buf.length,
    vendorId,
    contactId: contactId || null,
    storedAt: new Date().toISOString(),
  };
  if (mode() === 'local') {
    const root = process.env.VENDOR_UPLOAD_DIR || path.join(process.cwd(), '.vendor-upload-isolated');
    const full = path.join(root, objectKey.replace(/\//g, path.sep));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
    record.storage = 'local';
    record.path = full;
  } else {
    memory.set(objectKey, buf);
    record.storage = 'memory';
  }
  return record;
}

async function getObject(objectKey) {
  if (mode() === 'local') {
    const root = process.env.VENDOR_UPLOAD_DIR || path.join(process.cwd(), '.vendor-upload-isolated');
    const full = path.join(root, String(objectKey).replace(/\//g, path.sep));
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full);
  }
  return memory.get(objectKey) || null;
}

function clearMemory() {
  memory.clear();
}

module.exports = {
  uploadsEnabled,
  putObject,
  getObject,
  clearMemory,
  sha256Hex,
};
