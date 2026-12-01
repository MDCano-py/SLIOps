'use strict';

/**
 * Hierarchy analysis and explainable classification suggestions.
 * Suggestions are never activated automatically.
 */

function asId(v) {
  return v == null || v === '' ? null : String(v);
}

function indexById(records, idField = 'id') {
  const map = new Map();
  for (const row of records || []) {
    const id = asId(row[idField] ?? row.mx_location_id ?? row.mx_asset_id);
    if (id) map.set(id, row);
  }
  return map;
}

function detectCycles(records, { idField = 'id', parentField = 'parentId' } = {}) {
  const byId = indexById(records, idField);
  const cycles = [];
  const visiting = new Set();
  const visited = new Set();

  function walk(id, path) {
    if (visiting.has(id)) {
      cycles.push({ cycle_at: id, path: [...path, id] });
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    const node = byId.get(id);
    const parentId = asId(node?.[parentField] ?? node?.parent_mx_location_id ?? node?.parent_mx_asset_id);
    if (parentId && byId.has(parentId)) walk(parentId, [...path, id]);
    visiting.delete(id);
    visited.add(id);
  }

  for (const id of byId.keys()) walk(id, []);
  return cycles;
}

function findMissingParents(records, { idField = 'id', parentField = 'parentId' } = {}) {
  const byId = indexById(records, idField);
  const missing = [];
  for (const row of records || []) {
    const parentId = asId(row[parentField] ?? row.parent_mx_location_id ?? row.parent_mx_asset_id);
    if (parentId && !byId.has(parentId)) {
      missing.push({
        id: asId(row[idField] ?? row.mx_location_id ?? row.mx_asset_id),
        name: row.name || null,
        missing_parent_id: parentId,
      });
    }
  }
  return missing;
}

function buildLocationForest(locations) {
  const byId = indexById(locations);
  const roots = [];
  const children = new Map();

  for (const loc of locations || []) {
    const id = asId(loc.id ?? loc.mx_location_id);
    const parentId = asId(loc.parentId ?? loc.parent_mx_location_id);
    if (!children.has(id)) children.set(id, []);
    if (parentId && byId.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(id);
    } else {
      roots.push(id);
    }
  }

  function toNode(id, depth = 0) {
    const loc = byId.get(id);
    return {
      id,
      name: loc?.name || id,
      depth,
      parent_id: asId(loc?.parentId ?? loc?.parent_mx_location_id),
      address: loc?.address || null,
      external_id: loc?.externalId || loc?.external_id || null,
      children: (children.get(id) || []).map((cid) => toNode(cid, depth + 1)),
    };
  }

  return {
    roots: roots.map((id) => toNode(id)),
    total: byId.size,
    missing_parents: findMissingParents(locations),
    cycles: detectCycles(locations),
  };
}

function looksLikeTruckOrFleet(name) {
  const n = String(name || '').toUpperCase();
  return /\bTRK\b|\bTRUCK\b|\bFLEET\b|\bVEHICLE\b|\bTRAILER\b|\bI&E\b/.test(n);
}

function looksLikeWarehouseOrSupport(name) {
  const n = String(name || '').toUpperCase();
  return /\bWAREHOUSE\b|\bYARD\b|\bSHOP\b|\bOFFICE\b|\bSUPPORT\b|\bLAYDOWN\b|\bSTAGING\b/.test(n);
}

function looksLikeTraining(name) {
  const n = String(name || '').toUpperCase();
  return /\bTRAIN(ING)?\b|\bSIMULATOR\b|\bDEMO\b|\bSANDBOX\b/.test(n);
}

function looksLikeInactive(name) {
  const n = String(name || '').toUpperCase();
  return /\bINACTIVE\b|\bDECOM\b|\bABANDON\b|\bIDLE\b|\bOUT OF SERVICE\b|\bOOS\b/.test(n);
}

/**
 * Review flags only — never auto-approves. Naming patterns suggest, administrators decide.
 */
function reviewFlagsForLocation(loc = {}) {
  const name = loc.name || loc.mx_location_id || '';
  const parentId = asId(loc.parentId ?? loc.parent_mx_location_id);
  const flags = [];
  if (looksLikeTruckOrFleet(name)) {
    flags.push({
      code: 'fleet_or_mobile',
      severity: 'exclude_review',
      message: 'Name resembles fleet/mobile inventory — review before treating as an operating station.',
    });
  }
  if (looksLikeWarehouseOrSupport(name)) {
    flags.push({
      code: 'warehouse_or_support',
      severity: 'review',
      message: 'Name resembles warehouse/support inventory — may not be an operating station.',
    });
  }
  if (looksLikeTraining(name)) {
    flags.push({
      code: 'training_inventory',
      severity: 'review',
      message: 'Name resembles training inventory — keep out of production stations unless intentional.',
    });
  }
  if (looksLikeInactive(name)) {
    flags.push({
      code: 'inactive_signal',
      severity: 'review',
      message: 'Name suggests inactive/decommissioned inventory.',
    });
  }
  if (parentId) {
    flags.push({
      code: 'nested_location',
      severity: 'info',
      message: 'Nested location — confirm whether the parent or this node is the operating station.',
    });
  } else {
    flags.push({
      code: 'root_location',
      severity: 'info',
      message: 'Root location — often a customer/organization, not automatically an operating station.',
    });
  }
  return {
    mx_location_id: asId(loc.id ?? loc.mx_location_id),
    name,
    flags,
    auto_activate: false,
  };
}

function reviewFlagsForAsset(asset = {}, { childCount = null } = {}) {
  const name = asset.name || asset.mx_asset_id || '';
  const parentId = asId(asset.parentId ?? asset.parent_mx_asset_id);
  const flags = [];
  if (parentId) {
    flags.push({
      code: 'equipment_component',
      severity: 'block_as_unit',
      message: 'Has a parent asset — treat as equipment under the production unit, not a separate WOS unit.',
    });
  } else {
    flags.push({
      code: 'root_asset_candidate',
      severity: 'info',
      message: 'Root asset — candidate production unit after administrator review (not automatic).',
    });
  }
  if (childCount === 0) {
    flags.push({
      code: 'no_children',
      severity: 'info',
      message: 'No child assets — still a valid production-unit candidate; do not exclude solely for missing children.',
    });
  } else if (childCount > 0) {
    flags.push({
      code: 'has_descendants',
      severity: 'info',
      message: `${childCount} direct child asset(s) will remain equipment under this unit when inheritance is enabled.`,
    });
  }
  if (looksLikeWarehouseOrSupport(name) || looksLikeTraining(name) || looksLikeInactive(name) || looksLikeTruckOrFleet(name)) {
    flags.push({
      code: 'name_pattern_review',
      severity: 'review',
      message: 'Name pattern suggests support, training, inactive, or mobile inventory — review before approval.',
    });
  }
  return {
    mx_asset_id: asId(asset.id ?? asset.mx_asset_id),
    name,
    parent_mx_asset_id: parentId,
    child_count: childCount,
    flags,
    auto_activate: false,
  };
}

/**
 * Explainable suggestions only. Never auto-approved.
 */
function suggestLocationClassifications(locations) {
  const byId = indexById(locations);
  const suggestions = [];

  for (const loc of locations || []) {
    const id = asId(loc.id ?? loc.mx_location_id);
    const parentId = asId(loc.parentId ?? loc.parent_mx_location_id);
    const name = loc.name || id;
    const reasons = [];
    let role = 'other';
    let confidence = 0.35;

    if (!parentId) {
      role = 'customer';
      confidence = 0.7;
      reasons.push('Root location (no parentId) — likely customer/organization.');
    } else if (looksLikeTruckOrFleet(name)) {
      role = 'exclude_candidate';
      confidence = 0.75;
      reasons.push('Name matches truck/fleet pattern; recommend exclusion from Control Room stations.');
    } else {
      const parent = parentId ? byId.get(parentId) : null;
      const parentIsRoot = parent && !asId(parent.parentId ?? parent.parent_mx_location_id);
      if (parentIsRoot) {
        role = 'operating_location';
        confidence = 0.55;
        reasons.push(`Child of root location "${parent.name}" — candidate operating location.`);
      } else if (parent) {
        role = 'nested_location';
        confidence = 0.45;
        reasons.push(`Nested under "${parent.name}" — review before station mapping.`);
      } else {
        role = 'operating_location';
        confidence = 0.4;
        reasons.push('Parent missing from inventory page set; treat as candidate operating location after review.');
      }
    }

    suggestions.push({
      mx_location_id: id,
      name,
      suggested_role: role,
      confidence,
      explanation: reasons.join(' '),
      parent_mx_location_id: parentId,
      auto_activate: false,
    });
  }

  return suggestions;
}

function suggestAssetClassifications(assets, { locationSuggestions = [] } = {}) {
  const locationRole = new Map(locationSuggestions.map((s) => [s.mx_location_id, s]));
  const byId = indexById(assets);
  const suggestions = [];

  for (const asset of assets || []) {
    const id = asId(asset.id ?? asset.mx_asset_id);
    const parentId = asId(asset.parentId ?? asset.parent_mx_asset_id);
    const locationId = asId(asset.locationId ?? asset.mx_location_id);
    const name = asset.name || id;
    const reasons = [];
    let role = 'other';
    let confidence = 0.35;

    if (!parentId) {
      role = 'production_unit';
      confidence = 0.55;
      reasons.push('Top-level asset at location — candidate production unit.');
    } else {
      role = 'equipment_component';
      confidence = 0.6;
      const parent = byId.get(parentId);
      reasons.push(`Has parent asset${parent?.name ? ` "${parent.name}"` : ''} — candidate equipment component.`);
    }

    const locSug = locationId ? locationRole.get(locationId) : null;
    if (locSug?.suggested_role === 'exclude_candidate') {
      role = 'exclude_candidate';
      confidence = Math.max(confidence, 0.7);
      reasons.push('Associated location suggested for fleet/truck exclusion.');
    }

    suggestions.push({
      mx_asset_id: id,
      name,
      mx_location_id: locationId,
      parent_mx_asset_id: parentId,
      criticality_id: asset.criticalityId != null ? String(asset.criticalityId) : asset.criticality_id || null,
      suggested_role: role,
      confidence,
      explanation: reasons.join(' '),
      auto_activate: false,
    });
  }

  return suggestions;
}

/**
 * Build parent → child id lists for asset hierarchy walks.
 */
function buildAssetChildrenIndex(assets, { idField = 'mx_asset_id', parentField = 'parent_mx_asset_id' } = {}) {
  const children = new Map();
  for (const row of assets || []) {
    const id = asId(row[idField] ?? row.id ?? row.mx_asset_id);
    const parentId = asId(row[parentField] ?? row.parentId ?? row.parent_mx_asset_id);
    if (!id) continue;
    if (!children.has(id)) children.set(id, []);
    if (parentId) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(id);
    }
  }
  return children;
}

/**
 * Recursively collect descendants of a root asset.
 * Does not include the root itself. Stops on cycles and reports them.
 */
function collectDescendants(assets, rootId, { maxDepth = 64 } = {}) {
  const root = asId(rootId);
  const byId = indexById(assets, 'mx_asset_id');
  // Also index by id for fixtures that use `id`.
  for (const row of assets || []) {
    const alt = asId(row.id);
    const canon = asId(row.mx_asset_id ?? row.id);
    if (alt && canon && !byId.has(alt)) byId.set(alt, row);
  }
  const children = buildAssetChildrenIndex(assets);
  const descendants = [];
  const cycles = [];
  const visited = new Set();

  function walk(id, depth, path) {
    if (depth > maxDepth) return;
    for (const childId of children.get(id) || []) {
      if (path.includes(childId)) {
        cycles.push({ cycle_at: childId, path: [...path, childId] });
        continue;
      }
      if (visited.has(childId)) continue;
      visited.add(childId);
      const node = byId.get(childId) || null;
      descendants.push({
        mx_asset_id: childId,
        depth: depth + 1,
        parent_mx_asset_id: id,
        asset: node,
      });
      walk(childId, depth + 1, [...path, childId]);
    }
  }

  if (root) walk(root, 0, [root]);
  return { root_mx_asset_id: root, descendants, cycles };
}

/**
 * Resolve equipment accessible from approved unit mappings.
 * Production-unit parents expose valid descendants without per-component mappings.
 * Explicit mappings / exclusions / foreign-station approvals override inheritance.
 */
function resolveAccessibleEquipment({
  stationId,
  approvedMappings = [],
  assets = [],
  exclusions = [],
  foreignApprovedAssetIds = [],
  foreignStationLocationIds = [],
  stationLocationIds = [],
} = {}) {
  const station = asId(stationId);
  const byId = indexById(assets, 'mx_asset_id');
  for (const row of assets || []) {
    const alt = asId(row.id);
    const canon = asId(row.mx_asset_id ?? row.id);
    if (alt && canon && !byId.has(alt)) byId.set(alt, { ...row, mx_asset_id: canon });
  }
  const excluded = new Set((exclusions || []).map((x) => asId(x)).filter(Boolean));
  const foreignAssets = new Set((foreignApprovedAssetIds || []).map((x) => asId(x)).filter(Boolean));
  const foreignLocs = new Set((foreignStationLocationIds || []).map((x) => asId(x)).filter(Boolean));
  const stationLocs = new Set((stationLocationIds || []).map((x) => asId(x)).filter(Boolean));

  const explicitByAsset = new Map();
  for (const m of approvedMappings || []) {
    const aid = asId(m.mx_asset_id);
    if (aid) explicitByAsset.set(aid, m);
  }

  const accessible = [];
  const unavailable = [];
  const skipped = [];
  const warnings = [];
  const seen = new Set();

  function pushAccessible(entry) {
    const id = asId(entry.mx_asset_id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    accessible.push(entry);
  }

  function locationBlocks(asset) {
    const loc = asId(asset?.mx_location_id ?? asset?.locationId);
    if (!loc) return false;
    // Cross-station: location approved only for another station, not this one.
    if (foreignLocs.has(loc) && stationLocs.size && !stationLocs.has(loc)) return true;
    if (foreignLocs.has(loc) && !stationLocs.has(loc)) return true;
    return false;
  }

  for (const mapping of approvedMappings || []) {
    const rootId = asId(mapping.mx_asset_id);
    const asset = byId.get(rootId);
    const role = mapping.mapping_role || 'production_unit';
    const unitActive = mapping.unit_active !== false;

    if (!asset) {
      unavailable.push({
        mx_asset_id: rootId,
        name: null,
        reason: 'asset_not_in_mirror',
        unit_id: mapping.unit_id || null,
        access_source: 'explicit',
      });
      continue;
    }

    if (asset.missing_from_upstream) {
      unavailable.push({
        mx_asset_id: rootId,
        name: asset.name || null,
        reason: 'missing_from_upstream',
        unit_id: mapping.unit_id || null,
        access_source: 'explicit',
      });
      continue;
    }

    if (!unitActive) {
      unavailable.push({
        mx_asset_id: rootId,
        name: asset.name || null,
        reason: 'inactive_unit',
        unit_id: mapping.unit_id || null,
        access_source: 'explicit',
      });
      continue;
    }

    if (excluded.has(rootId)) {
      skipped.push({ mx_asset_id: rootId, reason: 'excluded', access_source: 'explicit' });
      continue;
    }

    pushAccessible({
      ...asset,
      mx_asset_id: rootId,
      unit_id: mapping.unit_id || null,
      unit_key: mapping.unit_key || null,
      unit_name: mapping.unit_name || null,
      unit_active: true,
      mapping_id: mapping.id || mapping.mapping_id || null,
      mapping_role: role,
      mapping_status: 'approved',
      access_source: 'explicit',
      inherited_from_mx_asset_id: null,
      depth: 0,
      operational_kind: role === 'production_unit' ? 'production_unit' : 'equipment_component',
    });

    const inherit = mapping.inherit_descendants !== false && role === 'production_unit';
    if (!inherit) continue;

    const { descendants, cycles } = collectDescendants(assets, rootId);
    if (cycles.length) {
      warnings.push({
        type: 'hierarchy_cycle',
        root_mx_asset_id: rootId,
        cycles,
      });
    }

    for (const d of descendants) {
      const childId = asId(d.mx_asset_id);
      const child = d.asset || byId.get(childId);
      if (!child) {
        unavailable.push({
          mx_asset_id: childId,
          name: null,
          reason: 'asset_not_in_mirror',
          unit_id: mapping.unit_id || null,
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
        });
        continue;
      }
      if (child.missing_from_upstream) {
        unavailable.push({
          mx_asset_id: childId,
          name: child.name || null,
          reason: 'missing_from_upstream',
          unit_id: mapping.unit_id || null,
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
        });
        continue;
      }
      if (excluded.has(childId)) {
        skipped.push({
          mx_asset_id: childId,
          reason: 'excluded',
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
        });
        continue;
      }
      if (foreignAssets.has(childId)) {
        skipped.push({
          mx_asset_id: childId,
          name: child.name || null,
          reason: 'mapped_to_other_station',
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
        });
        continue;
      }
      if (locationBlocks(child)) {
        skipped.push({
          mx_asset_id: childId,
          name: child.name || null,
          reason: 'cross_station_location',
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
        });
        continue;
      }
      const explicit = explicitByAsset.get(childId);
      if (explicit) {
        // Explicit mapping on this station wins; skip duplicate inherited row.
        skipped.push({
          mx_asset_id: childId,
          reason: 'explicit_override_on_station',
          access_source: 'inherited',
          inherited_from_mx_asset_id: rootId,
          override_unit_id: explicit.unit_id || null,
        });
        continue;
      }

      pushAccessible({
        ...child,
        mx_asset_id: childId,
        unit_id: mapping.unit_id || null,
        unit_key: mapping.unit_key || null,
        unit_name: mapping.unit_name || null,
        unit_active: true,
        mapping_id: mapping.id || mapping.mapping_id || null,
        mapping_role: 'equipment_component',
        mapping_status: 'approved',
        access_source: 'inherited',
        inherited_from_mx_asset_id: rootId,
        depth: d.depth,
        parent_mx_asset_id: asId(child.parent_mx_asset_id ?? child.parentId) || d.parent_mx_asset_id,
        operational_kind: 'equipment_component',
      });
    }
  }

  accessible.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return {
    station_id: station,
    assets: accessible,
    unavailable_assets: unavailable,
    skipped_assets: skipped,
    warnings,
    counts: {
      accessible: accessible.length,
      production_units: accessible.filter((a) => a.operational_kind === 'production_unit').length,
      equipment_components: accessible.filter((a) => a.operational_kind === 'equipment_component').length,
      inherited: accessible.filter((a) => a.access_source === 'inherited').length,
      explicit: accessible.filter((a) => a.access_source === 'explicit').length,
      unavailable: unavailable.length,
      skipped: skipped.length,
    },
  };
}

function analyzeInventory({ locations = [], assets = [] } = {}) {
  const locationForest = buildLocationForest(locations);
  const locationSuggestions = suggestLocationClassifications(locations);
  const assetSuggestions = suggestAssetClassifications(assets, { locationSuggestions });
  const assetMissingParents = findMissingParents(assets, {
    idField: 'id',
    parentField: 'parentId',
  });
  const assetCycles = detectCycles(assets, { idField: 'id', parentField: 'parentId' });

  const assetsMissingLocation = (assets || []).filter((a) => {
    const locId = asId(a.locationId ?? a.mx_location_id);
    if (!locId) return true;
    return !(locations || []).some((l) => asId(l.id ?? l.mx_location_id) === locId);
  }).map((a) => ({
    id: asId(a.id ?? a.mx_asset_id),
    name: a.name || null,
    mx_location_id: asId(a.locationId ?? a.mx_location_id),
  }));

  return {
    locations: {
      total: locations.length,
      roots: locationForest.roots.length,
      missing_parents: locationForest.missing_parents,
      cycles: locationForest.cycles,
      forest: locationForest.roots,
    },
    assets: {
      total: assets.length,
      missing_parents: assetMissingParents,
      cycles: assetCycles,
      missing_or_unknown_location: assetsMissingLocation,
    },
    suggestions: {
      locations: locationSuggestions,
      assets: assetSuggestions,
    },
    warnings: [
      ...(locationForest.cycles.length ? ['Location hierarchy cycles detected'] : []),
      ...(assetCycles.length ? ['Asset hierarchy cycles detected'] : []),
      ...(locationForest.missing_parents.length ? ['Location records reference missing parents'] : []),
      ...(assetMissingParents.length ? ['Asset records reference missing parents'] : []),
      ...(assetsMissingLocation.length ? ['Assets reference missing/unknown locations'] : []),
    ],
  };
}

module.exports = {
  asId,
  indexById,
  detectCycles,
  findMissingParents,
  buildLocationForest,
  buildAssetChildrenIndex,
  collectDescendants,
  resolveAccessibleEquipment,
  suggestLocationClassifications,
  suggestAssetClassifications,
  analyzeInventory,
  looksLikeTruckOrFleet,
  looksLikeWarehouseOrSupport,
  looksLikeTraining,
  looksLikeInactive,
  reviewFlagsForLocation,
  reviewFlagsForAsset,
};
