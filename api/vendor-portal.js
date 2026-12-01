'use strict';

/**
 * Public Vendor Portal API entrypoint.
 * Allowlists vendor identity/workspace routes only — never MaintainX inventory
 * or employee /hub/* or /vendors* management APIs.
 */

const vendorStore = require('./lib/vendor/store.js');
const auth = require('./lib/auth.js');
const { handleVendorIdentityRoute } = require('./lib/vendor/identity/routes');
const { createPublicVendorApiAdapter } = require('./lib/vendor/bridge/public-api-adapter');

const adapter = createPublicVendorApiAdapter({
  handleVendorIdentityRoute,
  routeDeps: {
    vendorStore,
    requirePermissions: async () => ({ ok: false }),
    auth,
  },
});

module.exports = async function vendorPortalHandler(req, res) {
  const path = String((req.query && req.query.path) || '').trim() || '/';
  return adapter.handle(path, req, res);
};

module.exports.adapter = adapter;
