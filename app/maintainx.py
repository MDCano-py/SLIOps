"""Read-only MaintainX inventory discovery (ported from the 2.0 Corrective build).

* ``collect`` fetches locations and assets over HTTPS with pinned pagination targets, retries
  rate limits, and refuses incomplete or inconsistent snapshots. Network calls happen before
  any database transaction is opened.
* Snapshots are append-only raw observations, separate from the approved canonical location
  crosswalk (``locations.external_ids["MaintainX"]``). Nothing is written back to MaintainX.
* ``mapped_assets`` resolves which assets inherit to a canonical location by walking the
  MaintainX asset and location parent chains.
"""

from __future__ import annotations

import json
import os
import time
from urllib.parse import urljoin, urlparse

import httpx

from app.core.db import digest, encode, now, uid
from app.core.records import audit
from app.core.validation import fail

BASE = "https://api.getmaintainx.com/v1/"
# The REST endpoint is /workorders. Preserve workOrders for stored snapshots and callers.
RESOURCES = ("locations", "assets", "workOrders")
RETRYABLE = (429, 502, 503, 504)
MAX_PAGES = 500


def fetch_resource(client, resource, *, pause=time.sleep):
    if resource not in RESOURCES:
        raise ValueError("Unsupported resource")
    seen_pages, seen_ids, out = set(), set(), []
    endpoint = resource.lower()
    url, params = BASE + endpoint, {"limit": 100}
    for _ in range(MAX_PAGES):
        parsed = urlparse(url)
        pinned = (parsed.scheme, parsed.netloc, parsed.path.rstrip("/")) == ("https", "api.getmaintainx.com", "/v1/" + endpoint)
        if not pinned or parsed.username or parsed.password or parsed.fragment:
            raise ValueError("MaintainX pagination destination rejected")
        page_key = (url, encode(params or {}))
        if page_key in seen_pages:
            raise ValueError("MaintainX pagination loop")
        seen_pages.add(page_key)
        response = _get_with_retry(client, url, params, pause)
        data = response.json()
        items = data.get(resource, data.get(endpoint)) if isinstance(data, dict) else None
        if not isinstance(items, list):
            raise ValueError("Unexpected MaintainX collection envelope")
        for row in items:
            if not isinstance(row, dict) or not isinstance(row.get("id"), (str, int)) or not str(row["id"]).strip():
                raise ValueError("MaintainX record lacks stable ID")
            key = str(row["id"])
            if key in seen_ids:
                raise ValueError("Duplicate MaintainX ID; snapshot not committed")
            seen_ids.add(key)
            out.append(row)
        if data.get("nextCursor"):
            url, params = BASE + endpoint, {"limit": 100, "cursor": str(data["nextCursor"])}
        elif data.get("nextPageUrl"):
            url, params = urljoin(BASE, str(data["nextPageUrl"])), None
        else:
            return out
        pause(0.35)
    raise RuntimeError("MaintainX pagination limit reached; snapshot not committed")


def _get_with_retry(client, url, params, pause):
    for attempt in range(4):
        response = client.get(url, params=params)
        if response.status_code not in RETRYABLE:
            break
        if attempt == 3:
            raise RuntimeError("MaintainX unavailable or rate limited")
        try:
            wait = float(response.headers.get("retry-after", "1"))
        except ValueError:
            wait = 2**attempt
        pause(min(60, max(1, wait)))
    if response.status_code != 200:
        raise RuntimeError(f"MaintainX returned HTTP {response.status_code}")
    return response


def collect(db):
    """Fetch a complete snapshot and store it. Run by ``python -m app.manage maintainx-sync``."""
    key = os.environ.get("MAINTAINX_API_KEY")
    if not key:
        raise RuntimeError("MAINTAINX_API_KEY must be configured in the protected environment")
    org = os.environ.get("MAINTAINX_ORG_ID", "default")
    headers = {"Authorization": "Bearer " + key, "Accept": "application/json"}
    if org != "default":
        headers["x-organization-id"] = org
    try:
        with httpx.Client(headers=headers, timeout=30, follow_redirects=False) as client:
            data = {k: fetch_resource(client, k) for k in RESOURCES}
        if not data["locations"]:
            raise RuntimeError("No locations returned; refusing to replace latest complete snapshot")
        return persist(db, org, data)
    except Exception as exc:
        record_sync_failure(db, str(exc))
        raise


def persist(db, org, data):
    run, at = uid(), now()
    with db.tx(True) as q:
        q.lock("maintainx-snapshot")
        for kind in RESOURCES:
            data.setdefault(kind, [])
        q.execute(
            "INSERT INTO mx_runs VALUES (?,?,?,?,?)",
            (run, org, at, len(data["locations"]), len(data["assets"])),
        )
        for kind in RESOURCES:
            for row in data[kind]:
                q.execute(
                    "INSERT INTO mx_entities VALUES (?,?,?,?,?)",
                    (run, kind, str(row["id"]), encode(row), digest(row)),
                )
        # Freshness / failure visibility for operators (append-only via audit + mx_runs).
        audit(
            q,
            "integration:maintainx",
            "maintainx.snapshot",
            run,
            {
                "org": org,
                "locations": len(data["locations"]),
                "assets": len(data["assets"]),
                "workOrders": len(data["workOrders"]),
                "captured_at": at,
            },
        )
        q.execute(
            "INSERT INTO mx_sync_status(org_scope,captured_at,run_id,location_count,asset_count,work_order_count,status,detail) VALUES (?,?,?,?,?,?,?,?)",
            (
                org,
                at,
                run,
                len(data["locations"]),
                len(data["assets"]),
                len(data["workOrders"]),
                "ok",
                encode({"source": "maintainx", "resources": list(RESOURCES)}),
            ),
        )
    return {
        "run_id": run,
        "locations": len(data["locations"]),
        "assets": len(data["assets"]),
        "workOrders": len(data["workOrders"]),
    }


def latest(q):
    org = os.environ.get("MAINTAINX_ORG_ID", "default")
    return q.one("SELECT * FROM mx_runs WHERE org_scope=? ORDER BY captured_at DESC, id DESC LIMIT 1", (org,))


def inventory(q):
    run = latest(q)
    if not run:
        return None, {}, {}, {}
    items = {k: {} for k in RESOURCES}
    for row in q.all("SELECT * FROM mx_entities WHERE run_id=?", (run["id"],)):
        raw = json.loads(row["payload"])
        if digest(raw) != row["sha256"]:
            fail(500, "MaintainX snapshot integrity failure")
        items[row["kind"]][row["external_id"]] = raw
    return run, items["locations"], items["assets"], items["workOrders"]


def record_sync_failure(db, error: str):
    """Persist a failed sync attempt without inventing an empty successful snapshot."""
    org = os.environ.get("MAINTAINX_ORG_ID", "default")
    with db.tx(True) as q:
        q.execute(
            "INSERT INTO mx_sync_status(org_scope,captured_at,run_id,location_count,asset_count,work_order_count,status,detail) VALUES (?,?,?,?,?,?,?,?)",
            (org, now(), None, 0, 0, 0, "failed", encode({"error": error[:500]})),
        )
        audit(q, "integration:maintainx", "maintainx.sync_failed", org, {"error": error[:200]})


def _canonical_map(q):
    canonical = {}
    for loc in q.all("SELECT * FROM locations WHERE active=1"):
        mx_id = json.loads(loc["external_ids"]).get("MaintainX")
        if mx_id:
            canonical.setdefault(str(mx_id), set()).add(loc["id"])
    return canonical


def mapped_assets(q, location_id):
    """Assets whose MaintainX location (directly, or via parent assets/locations) maps to ``location_id``."""
    run, locs, assets, _work_orders = inventory(q)
    if not run:
        return {"snapshot": None, "assets": []}
    canonical = _canonical_map(q)

    def resolve_location(mx_id):
        seen = set()
        while mx_id and mx_id not in seen:
            seen.add(mx_id)
            if mx_id in canonical:
                return next(iter(canonical[mx_id])) if len(canonical[mx_id]) == 1 else None
            mx_id = str(locs.get(mx_id, {}).get("parentId") or "")
        return None

    def resolve_asset(asset_id):
        seen = set()
        while asset_id and asset_id not in seen:
            seen.add(asset_id)
            a = assets.get(asset_id, {})
            if a.get("locationId") is not None:
                return resolve_location(str(a["locationId"]))
            asset_id = str(a.get("parentId") or "")
        return None

    def path(asset_id):
        # Follow the same approved crosswalk as the asset lookup. Never reveal another site's parent.
        chain, seen = [], set()
        while asset_id and asset_id not in seen and len(chain) < 32:
            seen.add(asset_id)
            item = assets.get(asset_id, {})
            if not item or resolve_asset(asset_id) != location_id:
                break
            chain.append(str(item.get("name") or asset_id))
            asset_id = str(item.get("parentId") or "")
        return " / ".join(reversed(chain))

    return {
        "snapshot": run["captured_at"],
        "assets": [
            {
                "id": x,
                "name": str(a.get("name") or x),
                "path": path(x),
                "parent_id": str(a.get("parentId") or ""),
                "source": "MaintainX",
                "snapshot_id": run["id"],
            }
            for x, a in assets.items()
            if resolve_asset(x) == location_id
        ],
    }


def mapped_work_orders(q, location_ids: set[str]):
    """Open work orders inherited by the approved MaintainX location crosswalk."""
    run, locs, assets, work_orders = inventory(q)
    if not run:
        return {"snapshot": None, "freshness": "missing", "work_orders": []}
    canonical = _canonical_map(q)

    def resolve_location(mx_id):
        seen = set()
        while mx_id and mx_id not in seen:
            seen.add(mx_id)
            if mx_id in canonical:
                return next(iter(canonical[mx_id])) if len(canonical[mx_id]) == 1 else None
            mx_id = str(locs.get(mx_id, {}).get("parentId") or "")
        return None

    def resolve_asset_location(asset_id):
        seen = set()
        while asset_id and asset_id not in seen:
            seen.add(asset_id)
            a = assets.get(asset_id, {})
            if a.get("locationId") is not None:
                return resolve_location(str(a["locationId"]))
            asset_id = str(a.get("parentId") or "")
        return None

    out = []
    for wid, wo in work_orders.items():
        status = str(wo.get("status") or wo.get("statusLabel") or "")
        if status.lower() in ("canceled", "cancelled", "done", "completed", "closed"):
            continue
        site = None
        if wo.get("locationId") is not None:
            site = resolve_location(str(wo["locationId"]))
        elif wo.get("assetId") is not None:
            site = resolve_asset_location(str(wo["assetId"]))
        if location_ids and site not in location_ids:
            continue
        out.append(
            {
                "wo_number": str(wo.get("sequentialId") or wo.get("number") or wid),
                "description": str(wo.get("title") or wo.get("description") or "")[:1800],
                "maintainx_wo_id": str(wid),
                "status": status,
                "location_id": site or "",
                "source": "MaintainX",
                "snapshot_id": run["id"],
                "captured_at": run["captured_at"],
            }
        )
        if len(out) >= 100:
            break
    return {"snapshot": run["captured_at"], "freshness": "ok", "work_orders": out}


def sync_status(q):
    row = q.one(
        "SELECT * FROM mx_sync_status WHERE org_scope=? ORDER BY captured_at DESC LIMIT 1",
        (os.environ.get("MAINTAINX_ORG_ID", "default"),),
    )
    return row


def write_enabled() -> bool:
    """Live MaintainX writes stay off until Operations/Cyber accept the write adapter."""
    return os.environ.get("MAINTAINX_WRITE_ENABLED", "").strip().lower() in ("1", "true", "on", "yes")


def create_work_order(payload: dict) -> dict:
    """Gated work-order create. Default returns a no-op status without contacting MaintainX."""
    if not write_enabled():
        return {
            "status": "gated_off",
            "maintainx_wo_id": "",
            "detail": "MaintainX write adapter is disabled until MAINTAINX_WRITE_ENABLED is accepted.",
        }
    key = os.environ.get("MAINTAINX_API_KEY")
    if not key:
        fail("MAINTAINX_API_KEY must be configured before enabling MaintainX writes")
    title = str(payload.get("title") or payload.get("description") or "").strip()
    if not title:
        fail("Work order title is required")
    # Live create path is intentionally unimplemented until the write contract is accepted.
    fail("MaintainX write adapter is not activated for this environment")
