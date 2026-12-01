'use strict';

const { recordSecurityAudit } = require('../security-audit');
const { mayAdmin, mayRead, has } = require('../ops-platform/domain');
const client = require('./client');
const sync = require('./sync');
const mapping = require('./mapping');

const PREFIX = '/hub/maintainx-inventory';

function respond(res, status, obj) {
  res.status(status).json(obj);
  return true;
}

function parseBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === 'object') return req.body;
  try {
    const obj = JSON.parse(req.body);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function requireAdmin(ctx, res) {
  if (!ctx.actorEmail) return respond(res, 401, { error: 'Login required', code: 'AUTH_REQUIRED' });
  if (!mayAdmin(ctx)) return respond(res, 403, { error: 'Administrator permission required', code: 'PERMISSION_DENIED' });
  return null;
}

function requireRead(ctx, res) {
  if (!ctx.actorEmail) return respond(res, 401, { error: 'Login required', code: 'AUTH_REQUIRED' });
  if (!mayRead(ctx) && !mayAdmin(ctx) && !has(ctx.permissions, 'control_room_view')) {
    return respond(res, 403, { error: 'Permission denied', code: 'PERMISSION_DENIED' });
  }
  return null;
}

async function handleMaintainxInventoryRoutes(path, req, res, ctx) {
  if (!path.startsWith(PREFIX)) return false;
  const rest = path.slice(PREFIX.length).split('?')[0];
  const method = String(req.method || 'GET').toUpperCase();
  const q = req.query || {};

  try {
    if (rest === '/status' && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      return respond(res, 200, await sync.getSyncStatus());
    }

    if (rest === '/connection' && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      return respond(res, 200, client.connectionStatus());
    }

    if (rest === '/discover' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      // Read-only against MaintainX + no DB writes.
      const result = await sync.discoverInventory({
        includeAssets: q.assets !== 'false',
        maxPages: q.max_pages ? Number(q.max_pages) : undefined,
      });
      recordSecurityAudit('maintainx.inventory_discover', {
        actor: ctx.actorEmail,
        locations: result.locations.count,
        assets: result.assets.count,
      });
      return respond(res, 200, result);
    }

    if (rest === '/sync' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const body = parseBody(req);
      const result = await sync.runFullSync({
        triggeredBy: ctx.actorEmail,
        incremental: body.incremental === true,
        assetsOnly: body.assets_only === true || body.resource === 'assets',
        resources: Array.isArray(body.resources) ? body.resources : null,
      });
      recordSecurityAudit('maintainx.inventory_sync', {
        actor: ctx.actorEmail,
        ok: result.ok,
        locations: result.locations?.records_seen ?? result.locations?.skipped,
        assets: result.assets?.records_seen,
        assets_only: body.assets_only === true || body.resource === 'assets',
      });
      return respond(res, 200, result);
    }

    if (rest === '/locations' && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      const rows = await mapping.listMirroredLocations({
        q: q.q || q.search || null,
        unmappedOnly: q.unmapped === 'true',
        includeMissing: q.include_missing === 'true',
        limit: q.limit,
        offset: q.offset,
      });
      return respond(res, 200, { locations: rows });
    }

    if (rest === '/assets' && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      const rows = await mapping.listMirroredAssets({
        q: q.q || q.search || null,
        mxLocationId: q.location_id || null,
        parentMxAssetId: q.parent_id || null,
        rootsOnly: q.roots_only === 'true',
        unmappedOnly: q.unmapped === 'true',
        includeMissing: q.include_missing === 'true',
        includeChildCount: q.include_child_count !== 'false',
        limit: q.limit,
        offset: q.offset,
      });
      return respond(res, 200, { assets: rows });
    }

    if (rest === '/suggestions' && method === 'GET') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      return respond(res, 200, await mapping.previewSuggestions({
        limit: q.limit ? Number(q.limit) : 100,
      }));
    }

    if (rest === '/mappings/review' && method === 'GET') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const review = await mapping.reviewProposedMapping({
        kind: q.kind || (q.mx_asset_id ? 'unit' : 'station'),
        mxLocationId: q.mx_location_id || null,
        mxAssetId: q.mx_asset_id || null,
        stationId: q.station_id || null,
        mappingRole: q.mapping_role || null,
      });
      return respond(res, 200, review);
    }

    const stationMaps = rest.match(/^\/stations\/([0-9a-f-]{36})\/mappings$/i);
    if (stationMaps && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      return respond(res, 200, await mapping.listStationMappings(stationMaps[1]));
    }

    if (rest === '/mappings/stations' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const body = parseBody(req);
      const result = await mapping.approveStationMapping({
        stationId: body.station_id,
        mxLocationId: body.mx_location_id,
        mappingRole: body.mapping_role || 'operating_location',
        classificationSource: body.classification_source || 'manual',
        classificationReason: body.classification_reason || null,
        actorEmail: ctx.actorEmail,
        createStation: body.create_station || null,
        allowSharedMapping: !!body.allow_shared_mapping,
        siteKey: body.site_key || null,
      });
      recordSecurityAudit('maintainx.station_mapping_approved', {
        actor: ctx.actorEmail,
        station_id: result.mapping.station_id,
        mx_location_id: result.mapping.mx_location_id,
      });
      return respond(res, 201, result);
    }

    if (rest === '/mappings/units/descendant-preview' && method === 'GET') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      if (!q.mx_asset_id) {
        return respond(res, 400, { error: 'mx_asset_id required', code: 'INVALID_INPUT' });
      }
      const preview = await mapping.previewProductionUnitEquipment({
        mxAssetId: q.mx_asset_id,
        stationId: q.station_id || null,
        unitId: q.unit_id || null,
      });
      return respond(res, 200, preview);
    }

    if (rest === '/mappings/units' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const body = parseBody(req);
      const result = await mapping.approveUnitMapping({
        unitId: body.unit_id,
        stationId: body.station_id,
        mxAssetId: body.mx_asset_id,
        mappingRole: body.mapping_role || 'production_unit',
        classificationSource: body.classification_source || 'manual',
        classificationReason: body.classification_reason || null,
        actorEmail: ctx.actorEmail,
        createUnit: body.create_unit || null,
        inheritDescendants: body.inherit_descendants !== false,
        allowUnmatchedLocation: !!body.allow_unmatched_location,
        allowChildAsUnit: !!body.allow_child_as_unit,
      });
      recordSecurityAudit('maintainx.unit_mapping_approved', {
        actor: ctx.actorEmail,
        unit_id: result.mapping.unit_id,
        mx_asset_id: result.mapping.mx_asset_id,
        inherit_descendants: result.mapping.inherit_descendants !== false,
        descendant_count: result.descendant_preview?.counts?.inherited || 0,
        reused: !!result.reused,
      });
      return respond(res, result.reused ? 200 : 201, result);
    }

    if (rest === '/mappings/batch' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const body = parseBody(req);
      const result = await mapping.approveMappingsBatch({
        items: body.items || [],
        actorEmail: ctx.actorEmail,
      });
      recordSecurityAudit('maintainx.mappings_batch', {
        actor: ctx.actorEmail,
        ok: result.ok,
        succeeded: result.succeeded,
        failed: result.failed,
      });
      return respond(res, result.ok ? 200 : 207, result);
    }

    if (rest === '/exclusions' && method === 'POST') {
      const denied = requireAdmin(ctx, res);
      if (denied) return true;
      const body = parseBody(req);
      const row = await mapping.excludeInventory({
        resourceType: body.resource_type,
        mxResourceId: body.mx_resource_id,
        reason: body.reason,
        actorEmail: ctx.actorEmail,
      });
      recordSecurityAudit('maintainx.inventory_excluded', {
        actor: ctx.actorEmail,
        resource_type: body.resource_type,
        mx_resource_id: body.mx_resource_id,
      });
      return respond(res, 201, { exclusion: row });
    }

    if (rest === '/readiness' && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      return respond(res, 200, await mapping.controlRoomReadiness());
    }

    const equip = rest.match(/^\/stations\/([0-9a-f-]{36})\/equipment$/i);
    if (equip && method === 'GET') {
      const denied = requireRead(ctx, res);
      if (denied) return true;
      return respond(res, 200, await mapping.getStationEquipment(equip[1]));
    }

    return respond(res, 404, { error: 'Unknown MaintainX inventory endpoint' });
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('[maintainx-inventory]', err.code || err.name, err.message);
    return respond(res, status, {
      error: status >= 500 ? 'MaintainX inventory unavailable' : err.message,
      code: err.code || 'MX_INVENTORY_ERROR',
      active: err.active || undefined,
    });
  }
}

module.exports = { handleMaintainxInventoryRoutes, PREFIX };
