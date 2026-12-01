'use strict';

const hubPg = require('../hub/db/postgres');
const client = require('./client');
const hierarchy = require('./hierarchy');

const { pool, tx, nowIso } = hubPg;

async function writeAudit(c, entry) {
  await c.query(
    `INSERT INTO mx_mapping_audit (
       org_scope, action, mapping_type, mapping_id, station_id, unit_id,
       mx_location_id, mx_asset_id, actor_email, details
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
    [
      entry.org_scope || client.orgScope(),
      entry.action,
      entry.mapping_type,
      entry.mapping_id || null,
      entry.station_id || null,
      entry.unit_id || null,
      entry.mx_location_id || null,
      entry.mx_asset_id || null,
      entry.actor_email,
      JSON.stringify(entry.details || {}),
    ]
  );
}

async function listMirroredLocations({
  q = null,
  unmappedOnly = false,
  includeMissing = false,
  limit = 200,
  offset = 0,
} = {}) {
  const orgScope = client.orgScope();
  const params = [orgScope];
  const where = ['l.org_scope = $1'];
  if (!includeMissing) where.push('NOT l.missing_from_upstream');
  if (q) {
    params.push(`%${String(q).toLowerCase()}%`);
    where.push(`(lower(l.name) LIKE $${params.length} OR l.mx_location_id LIKE $${params.length} OR lower(COALESCE(l.address,'')) LIKE $${params.length})`);
  }
  if (unmappedOnly) {
    where.push(`NOT EXISTS (
      SELECT 1 FROM mx_station_mappings m
      WHERE m.org_scope = l.org_scope AND m.mx_location_id = l.mx_location_id
        AND m.status IN ('approved','suggested','excluded')
    )`);
  }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
  params.push(Math.max(Number(offset) || 0, 0));
  const r = await pool.query(
    `SELECT l.*,
       (SELECT json_agg(json_build_object(
          'id', m.id, 'station_id', m.station_id, 'status', m.status,
          'mapping_role', m.mapping_role, 'classification_reason', m.classification_reason
        ))
        FROM mx_station_mappings m
        WHERE m.org_scope = l.org_scope AND m.mx_location_id = l.mx_location_id
       ) AS mappings
     FROM mx_locations l
     WHERE ${where.join(' AND ')}
     ORDER BY l.name ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows;
}

async function listMirroredAssets({
  q = null,
  mxLocationId = null,
  unmappedOnly = false,
  includeMissing = false,
  limit = 200,
  offset = 0,
} = {}) {
  const orgScope = client.orgScope();
  const params = [orgScope];
  const where = ['a.org_scope = $1'];
  if (!includeMissing) where.push('NOT a.missing_from_upstream');
  if (mxLocationId) {
    params.push(String(mxLocationId));
    where.push(`a.mx_location_id = $${params.length}`);
  }
  if (q) {
    params.push(`%${String(q).toLowerCase()}%`);
    where.push(`(lower(a.name) LIKE $${params.length} OR a.mx_asset_id LIKE $${params.length} OR lower(COALESCE(a.serial_number,'')) LIKE $${params.length})`);
  }
  if (unmappedOnly) {
    where.push(`NOT EXISTS (
      SELECT 1 FROM mx_unit_mappings m
      WHERE m.org_scope = a.org_scope AND m.mx_asset_id = a.mx_asset_id
        AND m.status IN ('approved','suggested','excluded')
    )`);
  }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
  params.push(Math.max(Number(offset) || 0, 0));
  const r = await pool.query(
    `SELECT a.*,
       (SELECT json_agg(json_build_object(
          'id', m.id, 'unit_id', m.unit_id, 'station_id', m.station_id, 'status', m.status,
          'mapping_role', m.mapping_role, 'classification_reason', m.classification_reason
        ))
        FROM mx_unit_mappings m
        WHERE m.org_scope = a.org_scope AND m.mx_asset_id = a.mx_asset_id
       ) AS mappings
     FROM mx_assets a
     WHERE ${where.join(' AND ')}
     ORDER BY a.name ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows;
}

async function previewSuggestions({ limit = 100 } = {}) {
  const orgScope = client.orgScope();
  const locs = await pool.query(
    `SELECT mx_location_id AS id, name, parent_mx_location_id AS "parentId", address, external_id AS "externalId"
     FROM mx_locations WHERE org_scope=$1 AND NOT missing_from_upstream
     ORDER BY name LIMIT 5000`,
    [orgScope]
  );
  const assets = await pool.query(
    `SELECT mx_asset_id AS id, name, parent_mx_asset_id AS "parentId",
            mx_location_id AS "locationId", criticality_id AS "criticalityId"
     FROM mx_assets WHERE org_scope=$1 AND NOT missing_from_upstream
     ORDER BY name LIMIT 5000`,
    [orgScope]
  );
  const analysis = hierarchy.analyzeInventory({
    locations: locs.rows,
    assets: assets.rows,
  });
  return {
    org_scope: orgScope,
    location_suggestions: analysis.suggestions.locations.slice(0, limit),
    asset_suggestions: analysis.suggestions.assets.slice(0, limit),
    warnings: analysis.warnings,
  };
}

async function approveStationMapping({
  stationId,
  mxLocationId,
  mappingRole = 'operating_location',
  classificationSource = 'manual',
  classificationReason = null,
  actorEmail,
  createStation = null,
  allowSharedMapping = false,
  siteKey = null,
} = {}) {
  if (!actorEmail) throw Object.assign(new Error('actor required'), { status: 401 });
  if (!mxLocationId) throw Object.assign(new Error('mx_location_id required'), { status: 400, code: 'INVALID_INPUT' });

  return tx(async (c) => {
    let sid = stationId;
    if (!sid && createStation?.key && createStation?.name) {
      // A12: no implicit rename/reactivation of an existing different station.
      const existingKey = await c.query(`SELECT * FROM cr_stations WHERE key=$1`, [createStation.key]);
      if (existingKey.rowCount) {
        throw Object.assign(
          new Error(
            `Station key "${createStation.key}" already exists (id ${existingKey.rows[0].id}). Select that station explicitly or choose a new key.`
          ),
          { status: 409, code: 'STATION_KEY_CONFLICT', existing: existingKey.rows[0] }
        );
      }
      const st = await c.query(
        `INSERT INTO cr_stations (key, name, active)
         VALUES ($1,$2,true)
         RETURNING *`,
        [createStation.key, createStation.name]
      );
      sid = st.rows[0].id;
    }
    if (!sid) throw Object.assign(new Error('station_id or create_station required'), { status: 400, code: 'INVALID_INPUT' });

    const loc = await c.query(
      `SELECT * FROM mx_locations WHERE org_scope=$1 AND mx_location_id=$2`,
      [client.orgScope(), String(mxLocationId)]
    );
    if (!loc.rowCount) {
      throw Object.assign(new Error('MaintainX location not found in mirrored inventory'), {
        status: 404,
        code: 'MX_LOCATION_NOT_SYNCED',
      });
    }
    if (loc.rows[0].missing_from_upstream) {
      throw Object.assign(new Error('Cannot approve mapping for inventory marked missing upstream'), {
        status: 409,
        code: 'MX_LOCATION_MISSING',
      });
    }

    const excluded = await c.query(
      `SELECT 1 FROM mx_inventory_exclusions
       WHERE org_scope=$1 AND resource_type='location' AND mx_resource_id=$2`,
      [client.orgScope(), String(mxLocationId)]
    );
    if (excluded.rowCount) {
      throw Object.assign(new Error('Location is excluded; re-include before approving a mapping'), {
        status: 409,
        code: 'MX_LOCATION_EXCLUDED',
      });
    }

    const conflicts = await c.query(
      `SELECT * FROM mx_station_mappings
       WHERE org_scope=$1 AND mx_location_id=$2 AND station_id<>$3 AND status='approved'`,
      [client.orgScope(), String(mxLocationId), sid]
    );
    // A12: reject conflicts before approval (require explicit shared policy).
    if (conflicts.rowCount && !allowSharedMapping) {
      throw Object.assign(
        new Error('Location is already approved for another station. Resolve the conflict or set allow_shared_mapping.'),
        { status: 409, code: 'MAPPING_CONFLICT', conflicts: conflicts.rows }
      );
    }

    const r = await c.query(
      `INSERT INTO mx_station_mappings (
         org_scope, station_id, mx_location_id, mapping_role, classification_source,
         classification_reason, status, approved_by, approved_at, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,'approved',$7,now(),$7)
       ON CONFLICT (org_scope, mx_location_id, station_id) DO UPDATE SET
         mapping_role = EXCLUDED.mapping_role,
         classification_source = EXCLUDED.classification_source,
         classification_reason = EXCLUDED.classification_reason,
         status = 'approved',
         approved_by = EXCLUDED.approved_by,
         approved_at = now(),
         excluded_reason = NULL,
         updated_at = now()
       RETURNING *`,
      [
        client.orgScope(), sid, String(mxLocationId), mappingRole,
        classificationSource, classificationReason, actorEmail,
      ]
    );

    const station = (await c.query(`SELECT * FROM cr_stations WHERE id=$1`, [sid])).rows[0];
    // A13: multiple physical locations per station — additive location links.
    // Do not overwrite ops_site_identity_links (station key ≠ logistics site key).
    if (station) {
      try {
        await c.query(
          `INSERT INTO ops_station_location_links (
             station_id, site_key, mx_location_id, mx_location_name_snapshot, active
           ) VALUES ($1,$2,$3,$4,true)
           ON CONFLICT (station_id, mx_location_id) DO UPDATE SET
             site_key = COALESCE(EXCLUDED.site_key, ops_station_location_links.site_key),
             mx_location_name_snapshot = EXCLUDED.mx_location_name_snapshot,
             active = true,
             updated_at = now()`,
          [
            sid,
            siteKey || null,
            String(mxLocationId),
            loc.rows[0].name || null,
          ]
        );
      } catch (err) {
        // Table arrives with migration 030; mapping still succeeds without it.
        if (!String(err.message || '').includes('ops_station_location_links')) throw err;
      }
    }

    await writeAudit(c, {
      action: 'station_mapping_approved',
      mapping_type: 'station',
      mapping_id: r.rows[0].id,
      station_id: sid,
      mx_location_id: String(mxLocationId),
      actor_email: actorEmail,
      details: {
        mapping_role: mappingRole,
        conflicts: conflicts.rows.map((x) => x.id),
      },
    });

    return {
      mapping: r.rows[0],
      conflicts: conflicts.rows,
      station,
    };
  });
}

async function approveUnitMapping({
  unitId,
  stationId,
  mxAssetId,
  mappingRole = 'production_unit',
  classificationSource = 'manual',
  classificationReason = null,
  actorEmail,
  createUnit = null,
} = {}) {
  if (!actorEmail) throw Object.assign(new Error('actor required'), { status: 401 });
  if (!mxAssetId) throw Object.assign(new Error('mx_asset_id required'), { status: 400, code: 'INVALID_INPUT' });

  return tx(async (c) => {
    let uid = unitId;
    let sid = stationId;

    const asset = await c.query(
      `SELECT * FROM mx_assets WHERE org_scope=$1 AND mx_asset_id=$2`,
      [client.orgScope(), String(mxAssetId)]
    );
    if (!asset.rowCount) {
      throw Object.assign(new Error('MaintainX asset not found in mirrored inventory'), {
        status: 404,
        code: 'MX_ASSET_NOT_SYNCED',
      });
    }

    if (asset.rows[0].missing_from_upstream) {
      throw Object.assign(new Error('Cannot approve mapping for inventory marked missing upstream'), {
        status: 409,
        code: 'MX_ASSET_MISSING',
      });
    }
    const excludedAsset = await c.query(
      `SELECT 1 FROM mx_inventory_exclusions
       WHERE org_scope=$1 AND resource_type='asset' AND mx_resource_id=$2`,
      [client.orgScope(), String(mxAssetId)]
    );
    if (excludedAsset.rowCount) {
      throw Object.assign(new Error('Asset is excluded; re-include before approving a mapping'), {
        status: 409,
        code: 'MX_ASSET_EXCLUDED',
      });
    }

    if (!uid && createUnit?.station_id && createUnit?.key && createUnit?.name) {
      sid = createUnit.station_id;
      const existingUnit = await c.query(
        `SELECT * FROM cr_units WHERE station_id=$1 AND key=$2`,
        [sid, createUnit.key]
      );
      if (existingUnit.rowCount) {
        throw Object.assign(
          new Error(`Unit key "${createUnit.key}" already exists on this station. Select it explicitly.`),
          { status: 409, code: 'UNIT_KEY_CONFLICT', existing: existingUnit.rows[0] }
        );
      }
      const u = await c.query(
        `INSERT INTO cr_units (station_id, key, name, active)
         VALUES ($1,$2,$3,true)
         RETURNING *`,
        [sid, createUnit.key, createUnit.name]
      );
      uid = u.rows[0].id;
    }

    if (!uid) throw Object.assign(new Error('unit_id or create_unit required'), { status: 400, code: 'INVALID_INPUT' });

    const unitRow = (await c.query(`SELECT * FROM cr_units WHERE id=$1`, [uid])).rows[0];
    if (!unitRow) throw Object.assign(new Error('unit not found'), { status: 404 });
    sid = unitRow.station_id;

    const conflicts = await c.query(
      `SELECT * FROM mx_unit_mappings
       WHERE org_scope=$1 AND mx_asset_id=$2 AND unit_id<>$3 AND status='approved'`,
      [client.orgScope(), String(mxAssetId), uid]
    );
    if (conflicts.rowCount) {
      throw Object.assign(
        new Error('Asset is already approved for another unit. Resolve the conflict before approval.'),
        { status: 409, code: 'MAPPING_CONFLICT', conflicts: conflicts.rows }
      );
    }

    const r = await c.query(
      `INSERT INTO mx_unit_mappings (
         org_scope, unit_id, station_id, mx_asset_id, mapping_role, classification_source,
         classification_reason, status, approved_by, approved_at, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'approved',$8,now(),$8)
       ON CONFLICT (org_scope, mx_asset_id, unit_id) DO UPDATE SET
         station_id = EXCLUDED.station_id,
         mapping_role = EXCLUDED.mapping_role,
         classification_source = EXCLUDED.classification_source,
         classification_reason = EXCLUDED.classification_reason,
         status = 'approved',
         approved_by = EXCLUDED.approved_by,
         approved_at = now(),
         excluded_reason = NULL,
         updated_at = now()
       RETURNING *`,
      [
        client.orgScope(), uid, sid, String(mxAssetId), mappingRole,
        classificationSource, classificationReason, actorEmail,
      ]
    );

    await writeAudit(c, {
      action: 'unit_mapping_approved',
      mapping_type: 'unit',
      mapping_id: r.rows[0].id,
      station_id: sid,
      unit_id: uid,
      mx_asset_id: String(mxAssetId),
      actor_email: actorEmail,
      details: { mapping_role: mappingRole, conflicts: conflicts.rows.map((x) => x.id) },
    });

    return { mapping: r.rows[0], conflicts: conflicts.rows, unit: unitRow };
  });
}

async function excludeInventory({ resourceType, mxResourceId, reason, actorEmail }) {
  if (!['location', 'asset'].includes(resourceType)) {
    throw Object.assign(new Error('resource_type must be location or asset'), { status: 400 });
  }
  return tx(async (c) => {
    const r = await c.query(
      `INSERT INTO mx_inventory_exclusions (org_scope, resource_type, mx_resource_id, reason, created_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (org_scope, resource_type, mx_resource_id) DO UPDATE SET
         reason = EXCLUDED.reason,
         created_by = EXCLUDED.created_by
       RETURNING *`,
      [client.orgScope(), resourceType, String(mxResourceId), String(reason || 'excluded'), actorEmail]
    );

    if (resourceType === 'location') {
      await c.query(
        `UPDATE mx_station_mappings SET status='excluded', excluded_reason=$3, updated_at=now()
         WHERE org_scope=$1 AND mx_location_id=$2`,
        [client.orgScope(), String(mxResourceId), String(reason || 'excluded')]
      );
    } else {
      await c.query(
        `UPDATE mx_unit_mappings SET status='excluded', excluded_reason=$3, updated_at=now()
         WHERE org_scope=$1 AND mx_asset_id=$2`,
        [client.orgScope(), String(mxResourceId), String(reason || 'excluded')]
      );
    }

    await writeAudit(c, {
      action: 'inventory_excluded',
      mapping_type: 'exclusion',
      mapping_id: r.rows[0].id,
      mx_location_id: resourceType === 'location' ? String(mxResourceId) : null,
      mx_asset_id: resourceType === 'asset' ? String(mxResourceId) : null,
      actor_email: actorEmail,
      details: { reason },
    });
    return r.rows[0];
  });
}

async function getStationEquipment(stationId) {
  const orgScope = client.orgScope();
  const locations = await pool.query(
    `SELECT l.*, m.mapping_role, m.status AS mapping_status, m.id AS mapping_id
     FROM mx_station_mappings m
     JOIN mx_locations l ON l.org_scope=m.org_scope AND l.mx_location_id=m.mx_location_id
     WHERE m.station_id=$1 AND m.org_scope=$2 AND m.status='approved'
       AND NOT COALESCE(l.missing_from_upstream, false)
     ORDER BY l.name`,
    [stationId, orgScope]
  );
  const assets = await pool.query(
    `SELECT a.*, um.mapping_role, um.status AS mapping_status, um.unit_id, um.id AS mapping_id,
            u.key AS unit_key, u.name AS unit_name, u.active AS unit_active
     FROM mx_unit_mappings um
     JOIN mx_assets a ON a.org_scope=um.org_scope AND a.mx_asset_id=um.mx_asset_id
     LEFT JOIN cr_units u ON u.id=um.unit_id
     WHERE um.station_id=$1 AND um.org_scope=$2 AND um.status='approved'
       AND NOT COALESCE(a.missing_from_upstream, false)
       AND (u.id IS NULL OR u.active = true)
     ORDER BY a.name`,
    [stationId, orgScope]
  );
  const unavailable = await pool.query(
    `SELECT a.mx_asset_id, a.name, a.missing_from_upstream, um.status AS mapping_status, u.active AS unit_active
     FROM mx_unit_mappings um
     JOIN mx_assets a ON a.org_scope=um.org_scope AND a.mx_asset_id=um.mx_asset_id
     LEFT JOIN cr_units u ON u.id=um.unit_id
     WHERE um.station_id=$1 AND um.org_scope=$2 AND um.status='approved'
       AND (COALESCE(a.missing_from_upstream, false) OR u.active = false)
     ORDER BY a.name`,
    [stationId, orgScope]
  );
  return {
    station_id: stationId,
    locations: locations.rows,
    assets: assets.rows,
    unavailable_assets: unavailable.rows,
    generated_at: nowIso(),
  };
}

async function controlRoomReadiness() {
  const orgScope = client.orgScope();
  let rows = [];
  try {
    const r = await pool.query(
      `SELECT * FROM mx_control_room_readiness ORDER BY station_name`
    );
    rows = r.rows;
  } catch {
    const r = await pool.query(
      `SELECT s.id AS station_id, s.key AS station_key, s.name AS station_name, s.active AS station_active,
              0 AS approved_location_count, 0 AS approved_asset_count,
              (SELECT COUNT(*)::int FROM cr_units u WHERE u.station_id=s.id AND u.active) AS active_unit_count
       FROM cr_stations s ORDER BY s.name`
    );
    rows = r.rows;
  }
  const sync = await pool.query(
    `SELECT resource_type, last_succeeded_at, stale, stats
     FROM mx_sync_checkpoints WHERE org_scope=$1`,
    [orgScope]
  );
  return {
    org_scope: orgScope,
    stations: rows,
    sync_checkpoints: sync.rows,
    ready_stations: rows.filter((s) => s.station_active && Number(s.approved_location_count) > 0),
  };
}

module.exports = {
  listMirroredLocations,
  listMirroredAssets,
  previewSuggestions,
  approveStationMapping,
  approveUnitMapping,
  excludeInventory,
  getStationEquipment,
  controlRoomReadiness,
};
