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
RESOURCES = ("locations", "assets")
RETRYABLE = (429, 502, 503, 504)
MAX_PAGES = 500


def fetch_resource(client, resource, *, pause=time.sleep):
    if resource not in RESOURCES:
        raise ValueError("Unsupported resource")
    seen_pages, seen_ids, out = set(), set(), []
    url, params = BASE + resource, {"limit": 100}
    for _ in range(MAX_PAGES):
        parsed = urlparse(url)
        pinned = (parsed.scheme, parsed.netloc, parsed.path.rstrip("/")) == ("https", "api.getmaintainx.com", "/v1/" + resource)
        if not pinned or parsed.username or parsed.password or parsed.fragment:
            raise ValueError("MaintainX pagination destination rejected")
        page_key = (url, encode(params or {}))
        if page_key in seen_pages:
            raise ValueError("MaintainX pagination loop")
        seen_pages.add(page_key)
        response = _get_with_retry(client, url, params, pause)
        data = response.json()
        if not isinstance(data, dict) or not isinstance(data.get(resource), list):
            raise ValueError("Unexpected MaintainX collection envelope")
        for row in data[resource]:
            if not isinstance(row, dict) or not isinstance(row.get("id"), (str, int)) or not str(row["id"]).strip():
                raise ValueError("MaintainX record lacks stable ID")
            key = str(row["id"])
            if key in seen_ids:
                raise ValueError("Duplicate MaintainX ID; snapshot not committed")
            seen_ids.add(key)
            out.append(row)
        if data.get("nextCursor"):
            url, params = BASE + resource, {"limit": 100, "cursor": str(data["nextCursor"])}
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
    with httpx.Client(headers=headers, timeout=30, follow_redirects=False) as client:
        data = {k: fetch_resource(client, k) for k in RESOURCES}
    if not data["locations"]:
        raise RuntimeError("No locations returned; refusing to replace latest complete snapshot")
    return persist(db, org, data)


def persist(db, org, data):
    run, at = uid(), now()
    with db.tx(True) as q:
        q.lock("maintainx-snapshot")
        q.execute("INSERT INTO mx_runs VALUES (?,?,?,?,?)", (run, org, at, len(data["locations"]), len(data["assets"])))
        for kind in RESOURCES:
            for row in data[kind]:
                q.execute("INSERT INTO mx_entities VALUES (?,?,?,?,?)", (run, kind, str(row["id"]), encode(row), digest(row)))
        audit(
            q,
            "integration:maintainx",
            "maintainx.snapshot",
            run,
            {"org": org, "locations": len(data["locations"]), "assets": len(data["assets"])},
        )
    return {"run_id": run, "locations": len(data["locations"]), "assets": len(data["assets"])}


def latest(q):
    org = os.environ.get("MAINTAINX_ORG_ID", "default")
    return q.one("SELECT * FROM mx_runs WHERE org_scope=? ORDER BY captured_at DESC, id DESC LIMIT 1", (org,))


def inventory(q):
    run = latest(q)
    if not run:
        return None, {}, {}
    items = {k: {} for k in RESOURCES}
    for row in q.all("SELECT * FROM mx_entities WHERE run_id=?", (run["id"],)):
        raw = json.loads(row["payload"])
        if digest(raw) != row["sha256"]:
            fail(500, "MaintainX snapshot integrity failure")
        items[row["kind"]][row["external_id"]] = raw
    return run, items["locations"], items["assets"]


def mapped_assets(q, location_id):
    """Assets whose MaintainX location (directly, or via parent assets/locations) maps to ``location_id``."""
    run, locs, assets = inventory(q)
    if not run:
        return {"snapshot": None, "assets": []}
    canonical = {}
    for loc in q.all("SELECT * FROM locations WHERE active=1"):
        mx_id = json.loads(loc["external_ids"]).get("MaintainX")
        if mx_id:
            canonical.setdefault(str(mx_id), set()).add(loc["id"])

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

    return {
        "snapshot": run["captured_at"],
        "assets": [
            {
                "id": x,
                "name": str(a.get("name") or x),
                "parent_id": str(a.get("parentId") or ""),
                "source": "MaintainX",
                "snapshot_id": run["id"],
            }
            for x, a in assets.items()
            if resolve_asset(x) == location_id
        ],
    }
