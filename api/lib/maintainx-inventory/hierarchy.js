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
  suggestLocationClassifications,
  suggestAssetClassifications,
  analyzeInventory,
  looksLikeTruckOrFleet,
};
