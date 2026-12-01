'use strict';

/**
 * MaintainX inventory synchronization (independent of hub integration worker).
 * Full sync with cursor pagination; incremental when updatedAt[gte] is usable.
 * Never marks unseen records missing unless a complete full sync succeeds.
 */

const hubPg = require('../hub/db/postgres');
const client = require('./client');
const hierarchy = require('./hierarchy');

const { pool, tx, nowIso } = hubPg;

let activeSync = null;

function syncIntervalMs() {
  return Number(process.env.MAINTAINX_SYNC_INTERVAL_MINUTES || 15) * 60_000;
}

function isSyncRunning() {
  return Boolean(activeSync);
}

function getActiveSyncInfo() {
  return activeSync ? { ...activeSync } : null;
}

function toTs(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(+d) ? null : d.toISOString();
}

function normalizeLocation(row) {
  return {
    mx_location_id: String(row.id),
    name: String(row.name || `Location ${row.id}`),
    address: row.address || null,
    description: row.description || null,
    parent_mx_location_id: hierarchy.asId(row.parentId),
    external_id: row.externalId != null ? String(row.externalId) : null,
    mx_created_at: toTs(row.createdAt),
    mx_updated_at: toTs(row.updatedAt),
    raw: row,
  };
}

function normalizeAsset(row) {
  return {
    mx_asset_id: String(row.id),
    name: String(row.name || `Asset ${row.id}`),
    description: row.description || null,
    parent_mx_asset_id: hierarchy.asId(row.parentId),
    mx_location_id: hierarchy.asId(row.locationId),
    criticality_id: row.criticalityId != null ? String(row.criticalityId) : null,
    serial_number: row.serialNumber != null ? String(row.serialNumber) : null,
    external_id: row.externalId != null ? String(row.externalId) : null,
    creator_id: row.creatorId != null ? String(row.creatorId) : null,
    status_label: row.status != null ? String(row.status) : (row.statusLabel || null),
    mx_created_at: toTs(row.createdAt),
    mx_updated_at: toTs(row.updatedAt),
    raw: row,
  };
}

async function upsertCheckpoint(db, orgScope, resourceType, patch) {
  await db.query(
    `INSERT INTO mx_sync_checkpoints (
       org_scope, resource_type, last_attempted_at, last_succeeded_at, last_cursor,
       last_full_sync_at, last_incremental_at, last_run_id, stats, stale, updated_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,now()
     )
     ON CONFLICT (org_scope, resource_type) DO UPDATE SET
       last_attempted_at = COALESCE(EXCLUDED.last_attempted_at, mx_sync_checkpoints.last_attempted_at),
       last_succeeded_at = COALESCE(EXCLUDED.last_succeeded_at, mx_sync_checkpoints.last_succeeded_at),
       last_cursor = COALESCE(EXCLUDED.last_cursor, mx_sync_checkpoints.last_cursor),
       last_full_sync_at = COALESCE(EXCLUDED.last_full_sync_at, mx_sync_checkpoints.last_full_sync_at),
       last_incremental_at = COALESCE(EXCLUDED.last_incremental_at, mx_sync_checkpoints.last_incremental_at),
       last_run_id = COALESCE(EXCLUDED.last_run_id, mx_sync_checkpoints.last_run_id),
       stats = EXCLUDED.stats,
       stale = EXCLUDED.stale,
       updated_at = now()`,
    [
      orgScope,
      resourceType,
      patch.last_attempted_at || null,
      patch.last_succeeded_at || null,
      patch.last_cursor || null,
      patch.last_full_sync_at || null,
      patch.last_incremental_at || null,
      patch.last_run_id || null,
      JSON.stringify(patch.stats || {}),
      patch.stale !== false,
    ]
  );
}

async function upsertLocations(c, orgScope, locations) {
  let upserted = 0;
  for (const loc of locations) {
    const n = normalizeLocation(loc);
    await c.query(
      `INSERT INTO mx_locations (
         org_scope, mx_location_id, name, address, description, parent_mx_location_id,
         external_id, mx_created_at, mx_updated_at, raw, first_seen_at, last_seen_at,
         last_synced_at, missing_from_upstream, missing_detected_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,now(),now(),now(),false,null
       )
       ON CONFLICT (org_scope, mx_location_id) DO UPDATE SET
         name = EXCLUDED.name,
         address = EXCLUDED.address,
         description = EXCLUDED.description,
         parent_mx_location_id = EXCLUDED.parent_mx_location_id,
         external_id = EXCLUDED.external_id,
         mx_created_at = EXCLUDED.mx_created_at,
         mx_updated_at = EXCLUDED.mx_updated_at,
         raw = EXCLUDED.raw,
         last_seen_at = now(),
         last_synced_at = now(),
         missing_from_upstream = false,
         missing_detected_at = NULL`,
      [
        orgScope, n.mx_location_id, n.name, n.address, n.description,
        n.parent_mx_location_id, n.external_id, n.mx_created_at, n.mx_updated_at,
        JSON.stringify(n.raw),
      ]
    );
    upserted += 1;
  }
  return { upserted, unchanged: 0 };
}

async function upsertAssets(c, orgScope, assets) {
  let upserted = 0;
  for (const asset of assets) {
    const n = normalizeAsset(asset);
    await c.query(
      `INSERT INTO mx_assets (
         org_scope, mx_asset_id, name, description, parent_mx_asset_id, mx_location_id,
         criticality_id, serial_number, external_id, creator_id, status_label,
         mx_created_at, mx_updated_at, raw, first_seen_at, last_seen_at,
         last_synced_at, missing_from_upstream, missing_detected_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,now(),now(),now(),false,null
       )
       ON CONFLICT (org_scope, mx_asset_id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         parent_mx_asset_id = EXCLUDED.parent_mx_asset_id,
         mx_location_id = EXCLUDED.mx_location_id,
         criticality_id = EXCLUDED.criticality_id,
         serial_number = EXCLUDED.serial_number,
         external_id = EXCLUDED.external_id,
         creator_id = EXCLUDED.creator_id,
         status_label = EXCLUDED.status_label,
         mx_created_at = EXCLUDED.mx_created_at,
         mx_updated_at = EXCLUDED.mx_updated_at,
         raw = EXCLUDED.raw,
         last_seen_at = now(),
         last_synced_at = now(),
         missing_from_upstream = false,
         missing_detected_at = NULL`,
      [
        orgScope, n.mx_asset_id, n.name, n.description, n.parent_mx_asset_id,
        n.mx_location_id, n.criticality_id, n.serial_number, n.external_id,
        n.creator_id, n.status_label, n.mx_created_at, n.mx_updated_at,
        JSON.stringify(n.raw),
      ]
    );
    upserted += 1;
  }
  return { upserted, unchanged: 0 };
}

async function markMissing(c, orgScope, resource, seenIds, syncStartedAt) {
  if (!seenIds.size) return 0;
  const table = resource === 'locations' ? 'mx_locations' : 'mx_assets';
  const idCol = resource === 'locations' ? 'mx_location_id' : 'mx_asset_id';
  const r = await c.query(
    `UPDATE ${table}
     SET missing_from_upstream = true,
         missing_detected_at = COALESCE(missing_detected_at, now())
     WHERE org_scope = $1
       AND missing_from_upstream = false
       AND last_seen_at < $2::timestamptz
       AND ${idCol} <> ALL($3::text[])`,
    [orgScope, syncStartedAt, [...seenIds]]
  );
  return r.rowCount || 0;
}

async function discoverInventory({ includeAssets = true, maxPages } = {}) {
  const locations = await client.paginateResource('locations', { maxPages });
  let assets = { records: [], pages: 0, duplicates: 0, complete: true };
  if (includeAssets) {
    assets = await client.paginateResource('assets', { maxPages });
  }
  const analysis = hierarchy.analyzeInventory({
    locations: locations.records,
    assets: assets.records,
  });
  return {
    mode: 'discovery',
    org_scope: client.orgScope(),
    connection: client.connectionStatus(),
    locations: {
      count: locations.records.length,
      pages: locations.pages,
      duplicates: locations.duplicates,
      complete: locations.complete,
    },
    assets: {
      count: assets.records.length,
      pages: assets.pages,
      duplicates: assets.duplicates,
      complete: assets.complete,
    },
    analysis,
  };
}

async function discoverInventoryWithRecords(options = {}) {
  const locations = await client.paginateResource('locations', options);
  const assets = await client.paginateResource('assets', options);
  const analysis = hierarchy.analyzeInventory({
    locations: locations.records,
    assets: assets.records,
  });
  return { locations, assets, analysis, org_scope: client.orgScope() };
}

async function syncResource(resource, {
  mode = 'full',
  triggeredBy = 'system',
  query = {},
  markMissingOnComplete = true,
} = {}) {
  const orgScope = client.orgScope();
  const startedAt = nowIso();
  const runInsert = await pool.query(
    `INSERT INTO mx_sync_runs (
       org_scope, resource_type, mode, status, started_at, attempted_at, triggered_by
     ) VALUES ($1,$2,$3,'running',$4,$4,$5) RETURNING *`,
    [orgScope, resource, mode, startedAt, triggeredBy]
  );
  const run = runInsert.rows[0];
  await upsertCheckpoint(pool, orgScope, resource, {
    last_attempted_at: startedAt,
    last_run_id: run.id,
    stats: { status: 'running' },
    stale: true,
  });

  let effectiveMode = mode;
  try {
    const pageQuery = { ...query };
    if (effectiveMode === 'incremental' && query.updatedSince) {
      pageQuery['updatedAt[gte]'] = query.updatedSince;
      delete pageQuery.updatedSince;
    }

    let pageResult;
    try {
      pageResult = await client.paginateResource(resource, { query: pageQuery });
    } catch (err) {
      if (effectiveMode === 'incremental') {
        pageResult = await client.paginateResource(resource, { query: {} });
        effectiveMode = 'full';
      } else {
        throw err;
      }
    }

    const analysis = resource === 'locations'
      ? hierarchy.analyzeInventory({ locations: pageResult.records, assets: [] })
      : hierarchy.analyzeInventory({ locations: [], assets: pageResult.records });

    return await tx(async (c) => {
      const upsert = resource === 'locations'
        ? await upsertLocations(c, orgScope, pageResult.records)
        : await upsertAssets(c, orgScope, pageResult.records);

      let missingCount = 0;
      if (markMissingOnComplete && effectiveMode === 'full' && pageResult.complete) {
        const seenIds = new Set(pageResult.records.map((r) => String(r.id)).filter(Boolean));
        missingCount = await markMissing(c, orgScope, resource, seenIds, startedAt);
      }

      const finishedAt = nowIso();
      const diagnostics = {
        pages: pageResult.pages,
        duplicates: pageResult.duplicates,
        missing_parents: (resource === 'locations'
          ? analysis.locations.missing_parents
          : analysis.assets.missing_parents).length,
        hierarchy_cycles: (resource === 'locations'
          ? analysis.locations.cycles
          : analysis.assets.cycles).length,
        missing_marked: missingCount,
        mode: effectiveMode,
        warnings: analysis.warnings,
      };

      await c.query(
        `UPDATE mx_sync_runs SET
           status='succeeded', finished_at=$2, pages_fetched=$3, records_seen=$4,
           records_upserted=$5, records_unchanged=$6, duplicates_skipped=$7,
           missing_parents=$8, hierarchy_cycles=$9, diagnostics=$10::jsonb, mode=$11
         WHERE id=$1`,
        [
          run.id, finishedAt, pageResult.pages, pageResult.records.length,
          upsert.upserted, upsert.unchanged, pageResult.duplicates,
          diagnostics.missing_parents, diagnostics.hierarchy_cycles,
          JSON.stringify(diagnostics), effectiveMode,
        ]
      );

      await upsertCheckpoint(c, orgScope, resource, {
        last_attempted_at: startedAt,
        last_succeeded_at: finishedAt,
        last_run_id: run.id,
        last_full_sync_at: effectiveMode === 'full' ? finishedAt : null,
        last_incremental_at: effectiveMode === 'incremental' ? finishedAt : null,
        stats: diagnostics,
        stale: false,
      });

      return {
        ok: true,
        run_id: run.id,
        org_scope: orgScope,
        resource,
        mode: effectiveMode,
        records_seen: pageResult.records.length,
        ...upsert,
        ...diagnostics,
        finished_at: finishedAt,
      };
    });
  } catch (err) {
    await pool.query(
      `UPDATE mx_sync_runs SET status='failed', finished_at=now(),
         error_summary=$2, diagnostics=$3::jsonb WHERE id=$1`,
      [
        run.id,
        String(err.message || 'sync_failed').slice(0, 1000),
        JSON.stringify({ code: err.code || null, status: err.status || null }),
      ]
    );
    await upsertCheckpoint(pool, orgScope, resource, {
      last_attempted_at: startedAt,
      last_run_id: run.id,
      stats: { status: 'failed', error: err.code || 'sync_failed' },
      stale: true,
    });
    throw err;
  }
}

async function runFullSync({
  triggeredBy = 'system',
  incremental = false,
  resources = null,
  assetsOnly = false,
  skipLocationsIfFreshMinutes = Number(process.env.MAINTAINX_SKIP_LOCATIONS_FRESH_MINUTES || 360),
} = {}) {
  if (activeSync) {
    const err = new Error('MaintainX inventory synchronization already in progress');
    err.code = 'MX_SYNC_IN_PROGRESS';
    err.status = 409;
    err.active = { ...activeSync };
    throw err;
  }

  const orgScope = client.orgScope();
  const syncStartedAt = nowIso();
  const wantAssets = !resources || resources.includes('assets') || assetsOnly;
  let wantLocations = !assetsOnly && (!resources || resources.includes('locations'));

  activeSync = {
    org_scope: orgScope,
    started_at: syncStartedAt,
    triggered_by: triggeredBy,
    resources: [
      ...(wantLocations ? ['locations'] : []),
      ...(wantAssets ? ['assets'] : []),
    ],
    progress: { phase: 'starting' },
  };

  const clientDb = await pool.connect();
  let locked = false;
  try {
    // Cross-process lock (CLI + server) — A10.
    const lock = await clientDb.query(
      `SELECT pg_try_advisory_lock(hashtext($1::text)) AS ok`,
      [`mx_sync:${orgScope}`]
    );
    locked = !!lock.rows[0]?.ok;
    if (!locked) {
      const err = new Error('MaintainX inventory synchronization already in progress');
      err.code = 'MX_SYNC_IN_PROGRESS';
      err.status = 409;
      throw err;
    }

    // Recover stale running rows.
    await clientDb.query(
      `UPDATE mx_sync_runs SET status='failed', finished_at=now(),
         error_summary='stale_run_recovered'
       WHERE org_scope=$1 AND status='running'
         AND started_at < now() - interval '2 hours'`,
      [orgScope]
    );

    let locationResult = null;
    if (wantLocations) {
      const locCp = await clientDb.query(
        `SELECT last_succeeded_at, stale FROM mx_sync_checkpoints
         WHERE org_scope=$1 AND resource_type='locations'`,
        [orgScope]
      );
      const lastOk = locCp.rows[0]?.last_succeeded_at
        ? new Date(locCp.rows[0].last_succeeded_at).getTime()
        : 0;
      const freshMs = Math.max(0, Number(skipLocationsIfFreshMinutes) || 0) * 60_000;
      const locationsFresh =
        lastOk > 0 &&
        !locCp.rows[0]?.stale &&
        freshMs > 0 &&
        Date.now() - lastOk < freshMs;
      if (locationsFresh) {
        wantLocations = false;
        locationResult = {
          ok: true,
          skipped: true,
          reason: 'locations_checkpoint_fresh',
          last_succeeded_at: locCp.rows[0].last_succeeded_at,
          resource: 'locations',
        };
        activeSync.progress = { phase: 'locations_skipped_fresh' };
      }
    }

    if (wantLocations) {
      activeSync.progress = { phase: 'locations' };
      locationResult = await syncResource('locations', {
        mode: 'full',
        triggeredBy,
        markMissingOnComplete: true,
      });
    }

    let updatedSince = null;
    if (incremental) {
      const cp = await clientDb.query(
        `SELECT last_succeeded_at FROM mx_sync_checkpoints
         WHERE org_scope=$1 AND resource_type='assets' AND last_succeeded_at IS NOT NULL`,
        [orgScope]
      );
      // A11: overlap window from last success minus 15 minutes using sync start as high watermark basis.
      if (cp.rows[0]?.last_succeeded_at) {
        const t = new Date(cp.rows[0].last_succeeded_at).getTime() - 15 * 60 * 1000;
        updatedSince = new Date(t).toISOString();
      }
    }

    let assetResult = null;
    if (wantAssets) {
      activeSync.progress = { phase: 'assets' };
      const assetMode = incremental && updatedSince ? 'incremental' : 'full';
      try {
        assetResult = await syncResource('assets', {
          mode: assetMode,
          triggeredBy,
          query: assetMode === 'incremental' ? { updatedSince } : {},
          markMissingOnComplete: assetMode === 'full',
        });
      } catch (err) {
        // Asset-only failure preserves prior location success / existing inventory.
        err.partial = {
          locations: locationResult,
          assets_failed: true,
          code: err.code || null,
        };
        activeSync.progress = { phase: 'assets_failed', error: err.code || err.message };
        throw err;
      }
    }

    activeSync.progress = { phase: 'complete' };
    return {
      ok: true,
      org_scope: orgScope,
      locations: locationResult,
      assets: assetResult,
      sync_started_at: syncStartedAt,
      completed_at: nowIso(),
    };
  } finally {
    if (locked) {
      try {
        await clientDb.query(`SELECT pg_advisory_unlock(hashtext($1::text))`, [`mx_sync:${orgScope}`]);
      } catch {
        /* ignore */
      }
    }
    clientDb.release();
    activeSync = null;
  }
}

async function getSyncStatus() {
  const orgScope = client.orgScope();
  const checkpoints = await pool.query(
    `SELECT * FROM mx_sync_checkpoints WHERE org_scope=$1 ORDER BY resource_type`,
    [orgScope]
  );
  const recent = await pool.query(
    `SELECT id, resource_type, mode, status, started_at, finished_at,
            pages_fetched, records_seen, records_upserted, duplicates_skipped,
            missing_parents, hierarchy_cycles, error_summary, triggered_by
     FROM mx_sync_runs WHERE org_scope=$1
     ORDER BY started_at DESC LIMIT 20`,
    [orgScope]
  );
  const counts = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM mx_locations WHERE org_scope=$1 AND NOT missing_from_upstream) AS locations,
       (SELECT COUNT(*)::int FROM mx_assets WHERE org_scope=$1 AND NOT missing_from_upstream) AS assets,
       (SELECT COUNT(*)::int FROM mx_locations WHERE org_scope=$1 AND missing_from_upstream) AS locations_missing,
       (SELECT COUNT(*)::int FROM mx_assets WHERE org_scope=$1 AND missing_from_upstream) AS assets_missing`,
    [orgScope]
  );
  return {
    connection: client.connectionStatus(),
    active_sync: getActiveSyncInfo(),
    sync_interval_ms: syncIntervalMs(),
    counts: counts.rows[0],
    checkpoints: checkpoints.rows,
    recent_runs: recent.rows,
  };
}

module.exports = {
  syncIntervalMs,
  isSyncRunning,
  getActiveSyncInfo,
  discoverInventory,
  discoverInventoryWithRecords,
  runFullSync,
  syncResource,
  getSyncStatus,
  normalizeLocation,
  normalizeAsset,
};
