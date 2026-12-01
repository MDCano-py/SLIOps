'use strict';

/**
 * Explicitly allowlisted public Vendor Portal API adapter.
 * Does NOT expose MaintainX inventory, employee hub routes, or vendor-mgmt employee APIs.
 * Suitable for API Gateway → Lambda in front of vendors.streamlinescada.com.
 */

const ALLOWED_PREFIXES = Object.freeze([
  '/vendor/auth/',
  '/vendor/workspace',
]);

const ALLOWED_EXACT = Object.freeze([
  '/vendor/auth/me',
  '/vendor/auth/logout',
  '/vendor/auth/consume',
  '/vendor/auth/code/request',
  '/vendor/auth/code/verify',
  '/vendor/workspace',
  '/vendor/workspace/',
  '/vendor/workspace/submissions',
  '/vendor/workspace/submissions/',
  '/vendor/workspace/uploads',
  '/vendor/workspace/uploads/',
  '/vendor/workspace/agreements',
  '/vendor/workspace/agreements/',
  '/vendor/workspace/documents',
  '/vendor/workspace/documents/',
]);

function normalizePath(raw) {
  let p = String(raw || '').trim();
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.includes('?')) p = p.slice(0, p.indexOf('?'));
  // Collapse accidental double slashes
  p = p.replace(/\/{2,}/g, '/');
  return p;
}

function isAllowlistedVendorPath(path) {
  const p = normalizePath(path);
  if (ALLOWED_EXACT.includes(p)) return true;
  return ALLOWED_PREFIXES.some((prefix) => p === prefix.slice(0, -1) || p.startsWith(prefix));
}

function assertAllowlisted(path) {
  const p = normalizePath(path);
  if (!isAllowlistedVendorPath(p)) {
    const err = new Error('Path is not available on the vendor portal API');
    err.code = 'VENDOR_API_PATH_DENIED';
    err.status = 404;
    throw err;
  }
  // Hard deny employee / MX surfaces even if somehow prefixed.
  if (
    p.startsWith('/hub/') ||
    p.startsWith('/vendors') ||
    p.startsWith('/locations') ||
    p.startsWith('/assets') ||
    p.startsWith('/workorders') ||
    p.startsWith('/workrequests') ||
    p.includes('maintainx')
  ) {
    const err = new Error('Path is not available on the vendor portal API');
    err.code = 'VENDOR_API_PATH_DENIED';
    err.status = 404;
    throw err;
  }
  return p;
}

/**
 * @param {object} deps
 * @param {(path:string,req:object,res:object)=>Promise<boolean>} deps.handleVendorIdentityRoute
 */
function createPublicVendorApiAdapter(deps = {}) {
  async function handle(path, req, res) {
    let safe;
    try {
      safe = assertAllowlisted(path);
    } catch (err) {
      if (res && typeof res.status === 'function') {
        return res.status(err.status || 404).json({ error: err.message, code: err.code });
      }
      throw err;
    }
    if (typeof deps.handleVendorIdentityRoute !== 'function') {
      return res.status(503).json({ error: 'Vendor API unavailable', code: 'VENDOR_API_UNAVAILABLE' });
    }
    return deps.handleVendorIdentityRoute(safe, req, res, deps.routeDeps || {});
  }

  return {
    handle,
    isAllowlistedVendorPath,
    assertAllowlisted,
    ALLOWED_EXACT,
    ALLOWED_PREFIXES,
  };
}

module.exports = {
  createPublicVendorApiAdapter,
  isAllowlistedVendorPath,
  assertAllowlisted,
  normalizePath,
  ALLOWED_EXACT,
  ALLOWED_PREFIXES,
};
