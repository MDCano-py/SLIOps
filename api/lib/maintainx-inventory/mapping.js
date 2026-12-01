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
  parentMxAssetId = null,
  rootsOnly = false,
  unmappedOnly = false,
  includeMissing = false,
  includeChildCount = false,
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
  if (parentMxAssetId) {
    params.push(String(parentMxAssetId));
    where.push(`a.parent_mx_asset_id = $${params.length}`);
  } else if (rootsOnly) {
    where.push('a.parent_mx_asset_id IS NULL');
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
  const childSelect = includeChildCount
    ? `,(SELECT COUNT(*)::int FROM mx_assets c
         WHERE c.org_scope = a.org_scope AND c.parent_mx_asset_id = a.mx_asset_id
           AND NOT COALESCE(c.missing_from_upstream, false)) AS child_count`
    : ', NULL::int AS child_count';
  const r = await pool.query(
    `SELECT a.*,
       (SELECT json_agg(json_build_object(
          'id', m.id, 'unit_id', m.unit_id, 'station_id', m.station_id, 'status', m.status,
          'mapping_role', m.mapping_role, 'classification_reason', m.classification_reason
        ))
        FROM mx_unit_mappings m
        WHERE m.org_scope = a.org_scope AND m.mx_asset_id = a.mx_asset_id
       ) AS mappings
       ${childSelect}
     FROM mx_assets a
     WHERE ${where.join(' AND ')}
     ORDER BY a.name ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows.map((row) => ({
    ...row,
    review: hierarchy.reviewFlagsForAsset(row, { childCount: row.child_count }),
  }));
}

async function listStationMappings(stationId) {
  const orgScope = client.orgScope();
  const locations = await pool.query(
    `SELECT m.*, l.name AS mx_location_name, l.parent_mx_location_id, l.missing_from_upstream
     FROM mx_station_mappings m
     LEFT JOIN mx_locations l ON l.org_scope=m.org_scope AND l.mx_location_id=m.mx_location_id
     WHERE m.org_scope=$1 AND m.station_id=$2
     ORDER BY m.updated_at DESC NULLS LAST, m.created_at DESC`,
    [orgScope, stationId]
  );
  const units = await pool.query(
    `SELECT m.*, a.name AS mx_asset_name, a.parent_mx_asset_id, a.mx_location_id AS asset_mx_location_id,
            a.missing_from_upstream, u.key AS unit_key, u.name AS unit_name, u.active AS unit_active,
            COALESCE(m.inherit_descendants, true) AS inherit_descendants
     FROM mx_unit_mappings m
     LEFT JOIN mx_assets a ON a.org_scope=m.org_scope AND a.mx_asset_id=m.mx_asset_id
     LEFT JOIN cr_units u ON u.id=m.unit_id
     WHERE m.org_scope=$1 AND m.station_id=$2
     ORDER BY m.updated_at DESC NULLS LAST, m.created_at DESC`,
    [orgScope, stationId]
  ).catch(async (err) => {
    if (!String(err.message || '').includes('inherit_descendants')) throw err;
    return pool.query(
      `SELECT m.*, a.name AS mx_asset_name, a.parent_mx_asset_id, a.mx_location_id AS asset_mx_location_id,
              a.missing_from_upstream, u.key AS unit_key, u.name AS unit_name, u.active AS unit_active,
              true AS inherit_descendants
       FROM mx_unit_mappings m
       LEFT JOIN mx_assets a ON a.org_scope=m.org_scope AND a.mx_asset_id=m.mx_asset_id
       LEFT JOIN cr_units u ON u.id=m.unit_id
       WHERE m.org_scope=$1 AND m.station_id=$2
       ORDER BY m.updated_at DESC NULLS LAST, m.created_at DESC`,
      [orgScope, stationId]
    );
  });
  return {
    station_id: stationId,
    location_mappings: locations.rows,
    unit_mappings: units.rows,
    synced_vs_approved: {
      note: 'Synced MaintainX inventory is mirrored; only approved mappings become Control Room stations/units/equipment.',
    },
  };
}

async function reviewProposedMapping({
  kind,
  mxLocationId = null,
  mxAssetId = null,
  stationId = null,
  mappingRole = null,
} = {}) {
  const orgScope = client.orgScope();
  if (kind === 'station' || mxLocationId) {
    const loc = await pool.query(
      `SELECT * FROM mx_locations WHERE org_scope=$1 AND mx_location_id=$2`,
      [orgScope, String(mxLocationId)]
    );
    if (!loc.rowCount) {
      throw Object.assign(new Error('MaintainX location not found in mirrored inventory'), {
        status: 404,
        code: 'MX_LOCATION_NOT_SYNCED',
      });
    }
    const existing = stationId
      ? await pool.query(
          `SELECT * FROM mx_station_mappings WHERE org_scope=$1 AND mx_location_id=$2 AND station_id=$3`,
          [orgScope, String(mxLocationId), stationId]
        )
      : { rows: [] };
    const other = await pool.query(
      `SELECT * FROM mx_station_mappings WHERE org_scope=$1 AND mx_location_id=$2 AND status='approved'${stationId ? ' AND station_id<>$3' : ''}`,
      stationId ? [orgScope, String(mxLocationId), stationId] : [orgScope, String(mxLocationId)]
    );
    const review = hierarchy.reviewFlagsForLocation(loc.rows[0]);
    return {
      kind: 'station',
      record: loc.rows[0],
      review,
      existing_mapping: existing.rows[0] || null,
      conflicts: other.rows,
      suggested_role: mappingRole || 'operating_location',
      auto_activate: false,
      can_approve: !loc.rows[0].missing_from_upstream,
      blocking_flags: review.flags.filter((f) => f.severity === 'exclude_review'),
    };
  }

  if (kind === 'unit' || mxAssetId) {
    const asset = await pool.query(
      `SELECT a.*,
         (SELECT COUNT(*)::int FROM mx_assets c
           WHERE c.org_scope=a.org_scope AND c.parent_mx_asset_id=a.mx_asset_id
             AND NOT COALESCE(c.missing_from_upstream,false)) AS child_count
       FROM mx_assets a WHERE a.org_scope=$1 AND a.mx_asset_id=$2`,
      [orgScope, String(mxAssetId)]
    );
    if (!asset.rowCount) {
      throw Object.assign(new Error('MaintainX asset not found in mirrored inventory'), {
        status: 404,
        code: 'MX_ASSET_NOT_SYNCED',
      });
    }
    const row = asset.rows[0];
    const review = hierarchy.reviewFlagsForAsset(row, { childCount: row.child_count });
    const existing = await pool.query(
      `SELECT * FROM mx_unit_mappings WHERE org_scope=$1 AND mx_asset_id=$2 AND status='approved'`,
      [orgScope, String(mxAssetId)]
    );
    let locationAligned = null;
    if (stationId && row.mx_location_id) {
      const locMap = await pool.query(
        `SELECT 1 FROM mx_station_mappings
         WHERE org_scope=$1 AND station_id=$2 AND mx_location_id=$3 AND status='approved'`,
        [orgScope, stationId, row.mx_location_id]
      );
      locationAligned = locMap.rowCount > 0;
      if (!locationAligned) {
        review.flags.push({
          code: 'asset_location_not_on_station',
          severity: 'review',
          message: `Asset location ${row.mx_location_id} is not an approved location for this station.`,
        });
      }
    }
    const role = mappingRole || (row.parent_mx_asset_id ? 'equipment_component' : 'production_unit');
    const blockAsUnit = role === 'production_unit' && !!row.parent_mx_asset_id;
    if (blockAsUnit) {
      review.flags.push({
        code: 'child_as_production_unit',
        severity: 'block_as_unit',
        message: 'Child assets must stay equipment under a parent production unit — do not create a WOS unit per instrument.',
      });
    }
    return {
      kind: 'unit',
      record: row,
      review,
      existing_mappings: existing.rows,
      location_aligned: locationAligned,
      suggested_role: role,
      auto_activate: false,
      creates_cr_units_for_children: false,
      child_count: row.child_count,
      can_approve: !row.missing_from_upstream && !blockAsUnit,
      blocking_flags: review.flags.filter((f) => f.severity === 'block_as_unit' || f.severity === 'exclude_review'),
    };
  }

  throw Object.assign(new Error('kind must be station or unit'), { status: 400, code: 'INVALID_INPUT' });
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
      // A12: no implicit rename/reactivation of a different station identity.
      // Idempotent retries may reuse an existing key when reuse_if_exists is not false.
      const existingKey = await c.query(`SELECT * FROM cr_stations WHERE key=$1`, [createStation.key]);
      if (existingKey.rowCount) {
        if (createStation.reuse_if_exists === false) {
          throw Object.assign(
            new Error(
              `Station key "${createStation.key}" already exists (id ${existingKey.rows[0].id}). Select that station explicitly or choose a new key.`
            ),
            { status: 409, code: 'STATION_KEY_CONFLICT', existing: existingKey.rows[0] }
          );
        }
        sid = existingKey.rows[0].id;
      } else {
        const st = await c.query(
          `INSERT INTO cr_stations (key, name, active)
           VALUES ($1,$2,true)
           RETURNING *`,
          [createStation.key, createStation.name]
        );
        sid = st.rows[0].id;
      }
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
  inheritDescendants = true,
  allowUnmatchedLocation = false,
  allowChildAsUnit = false,
} = {}) {
  if (!actorEmail) throw Object.assign(new Error('actor required'), { status: 401 });
  if (!mxAssetId) throw Object.assign(new Error('mx_asset_id required'), { status: 400, code: 'INVALID_INPUT' });

  return tx(async (c) => {
    let uid = unitId;
    let sid = stationId;
    let reusedExisting = false;
    let reusedUnit = false;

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

    if (
      mappingRole === 'production_unit' &&
      asset.rows[0].parent_mx_asset_id &&
      !allowChildAsUnit
    ) {
      throw Object.assign(
        new Error(
          'This MaintainX asset has a parent. Map the parent production unit instead of creating a WOS unit for each component.'
        ),
        {
          status: 409,
          code: 'CHILD_ASSET_NOT_UNIT',
          parent_mx_asset_id: asset.rows[0].parent_mx_asset_id,
        }
      );
    }

    if (!uid && createUnit?.station_id && createUnit?.key && createUnit?.name) {
      sid = createUnit.station_id;
      const existingUnit = await c.query(
        `SELECT * FROM cr_units WHERE station_id=$1 AND key=$2`,
        [sid, createUnit.key]
      );
      if (existingUnit.rowCount) {
        // Idempotent retries / double-clicks reuse the existing unit by default.
        if (createUnit.reuse_if_exists === false) {
          throw Object.assign(
            new Error(`Unit key "${createUnit.key}" already exists on this station. Select it explicitly.`),
            { status: 409, code: 'UNIT_KEY_CONFLICT', existing: existingUnit.rows[0] }
          );
        }
        uid = existingUnit.rows[0].id;
        reusedUnit = true;
      } else {
        const u = await c.query(
          `INSERT INTO cr_units (station_id, key, name, active)
           VALUES ($1,$2,$3,true)
           RETURNING *`,
          [sid, createUnit.key, createUnit.name]
        );
        uid = u.rows[0].id;
      }
    }

    if (!uid) throw Object.assign(new Error('unit_id or create_unit required'), { status: 400, code: 'INVALID_INPUT' });

    const unitRow = (await c.query(`SELECT * FROM cr_units WHERE id=$1`, [uid])).rows[0];
    if (!unitRow) throw Object.assign(new Error('unit not found'), { status: 404 });
    sid = unitRow.station_id;

    if (stationId && String(stationId) !== String(sid)) {
      throw Object.assign(new Error('Selected unit does not belong to the selected station'), {
        status: 409,
        code: 'UNIT_STATION_MISMATCH',
      });
    }

    const assetLoc = asset.rows[0].mx_location_id;
    if (assetLoc && !allowUnmatchedLocation) {
      const locMap = await c.query(
        `SELECT 1 FROM mx_station_mappings
         WHERE org_scope=$1 AND station_id=$2 AND mx_location_id=$3 AND status='approved'`,
        [client.orgScope(), sid, String(assetLoc)]
      );
      if (!locMap.rowCount) {
        throw Object.assign(
          new Error(
            `Asset location ${assetLoc} is not approved for this station. Map the location first or set allow_unmatched_location.`
          ),
          { status: 409, code: 'ASSET_LOCATION_NOT_ON_STATION', mx_location_id: assetLoc }
        );
      }
    }

    const already = await c.query(
      `SELECT * FROM mx_unit_mappings
       WHERE org_scope=$1 AND mx_asset_id=$2 AND unit_id=$3 AND status='approved'`,
      [client.orgScope(), String(mxAssetId), uid]
    );
    if (already.rowCount) {
      reusedExisting = true;
      const preview = await previewProductionUnitEquipment({
        mxAssetId: String(mxAssetId),
        stationId: sid,
        unitId: uid,
        client: c,
      });
      return {
        mapping: already.rows[0],
        conflicts: [],
        unit: unitRow,
        descendant_preview: preview,
        reused: true,
        reused_unit: reusedUnit,
      };
    }

    const conflicts = await c.query(
      `SELECT m.*, u.name AS unit_name, u.key AS unit_key, s.name AS station_name
       FROM mx_unit_mappings m
       LEFT JOIN cr_units u ON u.id=m.unit_id
       LEFT JOIN cr_stations s ON s.id=m.station_id
       WHERE m.org_scope=$1 AND m.mx_asset_id=$2 AND m.unit_id<>$3 AND m.status='approved'`,
      [client.orgScope(), String(mxAssetId), uid]
    );
    if (conflicts.rowCount) {
      throw Object.assign(
        new Error('Asset is already approved for another unit. Resolve the conflict before approval.'),
        { status: 409, code: 'MAPPING_CONFLICT', conflicts: conflicts.rows }
      );
    }

    const inherit = mappingRole === 'production_unit' ? inheritDescendants !== false : false;
    let r;
    try {
      r = await c.query(
        `INSERT INTO mx_unit_mappings (
           org_scope, unit_id, station_id, mx_asset_id, mapping_role, classification_source,
           classification_reason, status, approved_by, approved_at, created_by, inherit_descendants
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'approved',$8,now(),$8,$9)
         ON CONFLICT (org_scope, mx_asset_id, unit_id) DO UPDATE SET
           station_id = EXCLUDED.station_id,
           mapping_role = EXCLUDED.mapping_role,
           classification_source = EXCLUDED.classification_source,
           classification_reason = EXCLUDED.classification_reason,
           status = 'approved',
           approved_by = EXCLUDED.approved_by,
           approved_at = now(),
           excluded_reason = NULL,
           inherit_descendants = EXCLUDED.inherit_descendants,
           updated_at = now()
         RETURNING *`,
        [
          client.orgScope(), uid, sid, String(mxAssetId), mappingRole,
          classificationSource, classificationReason, actorEmail, inherit,
        ]
      );
    } catch (err) {
      // Migration 032 may not be applied yet — fall back without inherit column.
      if (!String(err.message || '').includes('inherit_descendants')) throw err;
      r = await c.query(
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
      r.rows[0].inherit_descendants = inherit;
    }

    await writeAudit(c, {
      action: 'unit_mapping_approved',
      mapping_type: 'unit',
      mapping_id: r.rows[0].id,
      station_id: sid,
      unit_id: uid,
      mx_asset_id: String(mxAssetId),
      actor_email: actorEmail,
      details: {
        mapping_role: mappingRole,
        inherit_descendants: inherit,
        conflicts: conflicts.rows.map((x) => x.id),
      },
    });

    const preview = await previewProductionUnitEquipment({
      mxAssetId: String(mxAssetId),
      stationId: sid,
      unitId: uid,
      client: c,
    });

    return {
      mapping: r.rows[0],
      conflicts: conflicts.rows,
      unit: unitRow,
      descendant_preview: preview,
      reused: reusedExisting,
      reused_unit: reusedUnit,
      creates_cr_units_for_children: false,
    };
  });
}

/**
 * Multi-item approve with explicit per-item outcomes.
 * Never reports overall success when any item fails.
 */
async function approveMappingsBatch({ items = [], actorEmail } = {}) {
  if (!actorEmail) throw Object.assign(new Error('actor required'), { status: 401 });
  if (!Array.isArray(items) || !items.length) {
    throw Object.assign(new Error('items array required'), { status: 400, code: 'INVALID_INPUT' });
  }
  if (items.length > 50) {
    throw Object.assign(new Error('Batch limited to 50 items'), { status: 400, code: 'BATCH_TOO_LARGE' });
  }

  const results = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] || {};
    const index = i;
    try {
      if (item.kind === 'station' || item.mx_location_id) {
        const result = await approveStationMapping({
          stationId: item.station_id,
          mxLocationId: item.mx_location_id,
          mappingRole: item.mapping_role || 'operating_location',
          classificationSource: item.classification_source || 'manual',
          classificationReason: item.classification_reason || null,
          actorEmail,
          createStation: item.create_station || null,
          allowSharedMapping: !!item.allow_shared_mapping,
          siteKey: item.site_key || null,
        });
        results.push({ index, kind: 'station', ok: true, result });
      } else if (item.kind === 'unit' || item.mx_asset_id) {
        const result = await approveUnitMapping({
          unitId: item.unit_id,
          stationId: item.station_id,
          mxAssetId: item.mx_asset_id,
          mappingRole: item.mapping_role || 'production_unit',
          classificationSource: item.classification_source || 'manual',
          classificationReason: item.classification_reason || null,
          actorEmail,
          createUnit: item.create_unit || null,
          inheritDescendants: item.inherit_descendants !== false,
          allowUnmatchedLocation: !!item.allow_unmatched_location,
          allowChildAsUnit: !!item.allow_child_as_unit,
        });
        results.push({ index, kind: 'unit', ok: true, result });
      } else {
        results.push({
          index,
          kind: item.kind || 'unknown',
          ok: false,
          error: { code: 'INVALID_INPUT', message: 'Each item needs mx_location_id or mx_asset_id' },
        });
      }
    } catch (err) {
      results.push({
        index,
        kind: item.kind || (item.mx_asset_id ? 'unit' : 'station'),
        ok: false,
        error: {
          code: err.code || 'MAPPING_FAILED',
          message: err.message,
          conflicts: err.conflicts || undefined,
          existing: err.existing || undefined,
          parent_mx_asset_id: err.parent_mx_asset_id || undefined,
          mx_location_id: err.mx_location_id || undefined,
        },
      });
    }
  }

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  return {
    ok: failed === 0,
    succeeded,
    failed,
    results,
    note: failed
      ? 'One or more mappings failed. Successful items above were committed individually; failed items were not applied.'
      : 'All mapping items succeeded.',
  };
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

async function loadStationMappingContext(stationId, queryClient = null) {
  const q = queryClient || pool;
  const orgScope = client.orgScope();

  const locations = await q.query(
    `SELECT l.*, m.mapping_role, m.status AS mapping_status, m.id AS mapping_id
     FROM mx_station_mappings m
     JOIN mx_locations l ON l.org_scope=m.org_scope AND l.mx_location_id=m.mx_location_id
     WHERE m.station_id=$1 AND m.org_scope=$2 AND m.status='approved'
       AND NOT COALESCE(l.missing_from_upstream, false)
     ORDER BY l.name`,
    [stationId, orgScope]
  );

  const mappings = await q.query(
    `SELECT um.id, um.mx_asset_id, um.unit_id, um.station_id, um.mapping_role, um.status,
            COALESCE(um.inherit_descendants, true) AS inherit_descendants,
            u.key AS unit_key, u.name AS unit_name, COALESCE(u.active, true) AS unit_active
     FROM mx_unit_mappings um
     LEFT JOIN cr_units u ON u.id=um.unit_id
     WHERE um.station_id=$1 AND um.org_scope=$2 AND um.status='approved'`,
    [stationId, orgScope]
  ).catch(async (err) => {
    if (!String(err.message || '').includes('inherit_descendants')) throw err;
    return q.query(
      `SELECT um.id, um.mx_asset_id, um.unit_id, um.station_id, um.mapping_role, um.status,
              true AS inherit_descendants,
              u.key AS unit_key, u.name AS unit_name, COALESCE(u.active, true) AS unit_active
       FROM mx_unit_mappings um
       LEFT JOIN cr_units u ON u.id=um.unit_id
       WHERE um.station_id=$1 AND um.org_scope=$2 AND um.status='approved'`,
      [stationId, orgScope]
    );
  });

  const stationLocIds = locations.rows.map((l) => l.mx_location_id);
  const rootIds = mappings.rows.map((m) => m.mx_asset_id);

  // Assets at approved locations, plus any explicitly mapped roots / their mirrored rows.
  const assets = await q.query(
    `SELECT a.*
     FROM mx_assets a
     WHERE a.org_scope=$1
       AND (
         (cardinality($2::text[]) > 0 AND a.mx_location_id = ANY($2::text[]))
         OR a.mx_asset_id = ANY($3::text[])
         OR a.parent_mx_asset_id = ANY($3::text[])
       )`,
    [orgScope, stationLocIds, rootIds.length ? rootIds : ['__none__']]
  );

  // Ensure full descendant closure for production-unit roots (nested analyzers, etc.).
  const known = new Set(assets.rows.map((a) => a.mx_asset_id));
  let frontier = rootIds.filter(Boolean);
  for (let depth = 0; depth < 64 && frontier.length; depth += 1) {
    const childRows = await q.query(
      `SELECT a.* FROM mx_assets a
       WHERE a.org_scope=$1 AND a.parent_mx_asset_id = ANY($2::text[])`,
      [orgScope, frontier]
    );
    const next = [];
    for (const row of childRows.rows) {
      if (known.has(row.mx_asset_id)) continue;
      known.add(row.mx_asset_id);
      assets.rows.push(row);
      next.push(row.mx_asset_id);
    }
    frontier = next;
  }

  const exclusions = await q.query(
    `SELECT mx_resource_id FROM mx_inventory_exclusions
     WHERE org_scope=$1 AND resource_type='asset'`,
    [orgScope]
  );

  const foreignMappings = await q.query(
    `SELECT mx_asset_id, station_id, unit_id
     FROM mx_unit_mappings
     WHERE org_scope=$1 AND status='approved' AND station_id<>$2`,
    [orgScope, stationId]
  );

  const foreignLocations = await q.query(
    `SELECT mx_location_id
     FROM mx_station_mappings
     WHERE org_scope=$1 AND status='approved' AND station_id<>$2`,
    [orgScope, stationId]
  );

  return {
    orgScope,
    locations: locations.rows,
    mappings: mappings.rows,
    assets: assets.rows,
    exclusions: exclusions.rows.map((r) => r.mx_resource_id),
    foreignApprovedAssetIds: foreignMappings.rows.map((r) => r.mx_asset_id),
    foreignStationLocationIds: foreignLocations.rows.map((r) => r.mx_location_id),
    stationLocationIds: stationLocIds,
  };
}

/**
 * Preview equipment that becomes accessible if a production-unit parent is approved.
 * Does not write mappings or create cr_units for components.
 */
async function previewProductionUnitEquipment({
  mxAssetId,
  stationId = null,
  unitId = null,
  client: queryClient = null,
} = {}) {
  if (!mxAssetId) {
    throw Object.assign(new Error('mx_asset_id required'), { status: 400, code: 'INVALID_INPUT' });
  }
  const q = queryClient || pool;
  const orgScope = client.orgScope();

  const root = await q.query(
    `SELECT * FROM mx_assets WHERE org_scope=$1 AND mx_asset_id=$2`,
    [orgScope, String(mxAssetId)]
  );
  if (!root.rowCount) {
    throw Object.assign(new Error('MaintainX asset not found in mirrored inventory'), {
      status: 404,
      code: 'MX_ASSET_NOT_SYNCED',
    });
  }

  const assets = [root.rows[0]];
  const known = new Set([root.rows[0].mx_asset_id]);
  let frontier = [root.rows[0].mx_asset_id];
  for (let depth = 0; depth < 64 && frontier.length; depth += 1) {
    const childRows = await q.query(
      `SELECT a.* FROM mx_assets a
       WHERE a.org_scope=$1 AND a.parent_mx_asset_id = ANY($2::text[])`,
      [orgScope, frontier]
    );
    const next = [];
    for (const row of childRows.rows) {
      if (known.has(row.mx_asset_id)) continue;
      known.add(row.mx_asset_id);
      assets.push(row);
      next.push(row.mx_asset_id);
    }
    frontier = next;
  }

  const exclusions = await q.query(
    `SELECT mx_resource_id FROM mx_inventory_exclusions
     WHERE org_scope=$1 AND resource_type='asset'`,
    [orgScope]
  );
  const foreignMappings = stationId
    ? await q.query(
        `SELECT mx_asset_id FROM mx_unit_mappings
         WHERE org_scope=$1 AND status='approved' AND station_id<>$2`,
        [orgScope, stationId]
      )
    : await q.query(
        `SELECT mx_asset_id FROM mx_unit_mappings
         WHERE org_scope=$1 AND status='approved'`,
        [orgScope]
      );

  let stationLocationIds = [];
  let foreignStationLocationIds = [];
  if (stationId) {
    const locs = await q.query(
      `SELECT mx_location_id FROM mx_station_mappings
       WHERE org_scope=$1 AND station_id=$2 AND status='approved'`,
      [orgScope, stationId]
    );
    stationLocationIds = locs.rows.map((r) => r.mx_location_id);
    const foreignLocs = await q.query(
      `SELECT mx_location_id FROM mx_station_mappings
       WHERE org_scope=$1 AND station_id<>$2 AND status='approved'`,
      [orgScope, stationId]
    );
    foreignStationLocationIds = foreignLocs.rows.map((r) => r.mx_location_id);
  }

  const resolved = hierarchy.resolveAccessibleEquipment({
    stationId,
    approvedMappings: [
      {
        id: null,
        mx_asset_id: String(mxAssetId),
        unit_id: unitId,
        mapping_role: 'production_unit',
        inherit_descendants: true,
        unit_active: true,
        unit_key: null,
        unit_name: null,
      },
    ],
    assets,
    exclusions: exclusions.rows.map((r) => r.mx_resource_id),
    foreignApprovedAssetIds: foreignMappings.rows.map((r) => r.mx_asset_id),
    foreignStationLocationIds,
    stationLocationIds,
  });

  return {
    root: {
      mx_asset_id: root.rows[0].mx_asset_id,
      name: root.rows[0].name,
      mx_location_id: root.rows[0].mx_location_id,
      missing_from_upstream: root.rows[0].missing_from_upstream,
    },
    creates_cr_units_for_components: false,
    ...resolved,
    generated_at: nowIso(),
  };
}

async function getStationEquipment(stationId) {
  const ctx = await loadStationMappingContext(stationId);
  const resolved = hierarchy.resolveAccessibleEquipment({
    stationId,
    approvedMappings: ctx.mappings,
    assets: ctx.assets,
    exclusions: ctx.exclusions,
    foreignApprovedAssetIds: ctx.foreignApprovedAssetIds,
    foreignStationLocationIds: ctx.foreignStationLocationIds,
    stationLocationIds: ctx.stationLocationIds,
  });

  return {
    station_id: stationId,
    locations: ctx.locations,
    assets: resolved.assets,
    unavailable_assets: resolved.unavailable_assets,
    skipped_assets: resolved.skipped_assets,
    warnings: resolved.warnings,
    counts: resolved.counts,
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
  listStationMappings,
  reviewProposedMapping,
  previewSuggestions,
  approveStationMapping,
  approveUnitMapping,
  approveMappingsBatch,
  excludeInventory,
  getStationEquipment,
  previewProductionUnitEquipment,
  loadStationMappingContext,
  controlRoomReadiness,
};
