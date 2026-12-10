"""Read-only Business Central eligibility adapter.

Live credentials stay outside the repository. Automated tests use contract fixtures only.
Observed statuses never auto-activate a vendor.
"""

from __future__ import annotations

import json
import os
from urllib.parse import urlparse

import httpx

from app.core.db import now, uid
from app.core.records import audit
from app.core.validation import fail, need, text


STATUSES = {"present", "not_eligible", "requires_review", "unknown", "unavailable", "stale", "mismatch"}


class BusinessCentralClient:
    def __init__(self, env=None, *, transport=None):
        self.env = os.environ if env is None else env
        self.transport = transport

    def configured(self) -> bool:
        return bool(self.env.get("SLIOPS_BC_BASE_URL") and self.env.get("SLIOPS_BC_TOKEN"))

    def _client(self):
        headers = {"Authorization": "Bearer " + self.env["SLIOPS_BC_TOKEN"], "Accept": "application/json"}
        return httpx.Client(headers=headers, timeout=30, follow_redirects=False, transport=self.transport)

    def lookup_vendor(self, company_name: str, *, company_id: str | None = None) -> dict:
        company_name = text(company_name, "Company name", 200)
        if not self.configured() and self.transport is None:
            return {
                "status": "unavailable",
                "source_ref": "",
                "matches": [],
                "observed_at": now(),
                "detail": "Business Central credentials are not configured",
            }
        base = self.env.get("SLIOPS_BC_BASE_URL", "https://api.businesscentral.dynamics.com/")
        parsed = urlparse(base)
        need(parsed.scheme == "https", "Business Central base URL must be HTTPS")
        company = company_id or self.env.get("SLIOPS_BC_COMPANY_ID", "")
        path = f"/v2.0/{company}/vendors" if company else "/v2.0/vendors"
        url = base.rstrip("/") + path
        try:
            with self._client() as client:
                response = client.get(url, params={"$filter": f"contains(displayName,'{company_name}')", "$top": 20})
        except Exception as exc:
            return {
                "status": "unavailable",
                "source_ref": "",
                "matches": [],
                "observed_at": now(),
                "detail": str(exc)[:300],
            }
        if response.status_code in (401, 403):
            return {
                "status": "unavailable",
                "source_ref": "",
                "matches": [],
                "observed_at": now(),
                "detail": f"Business Central authorization failed ({response.status_code})",
            }
        if response.status_code != 200:
            return {
                "status": "unavailable",
                "source_ref": "",
                "matches": [],
                "observed_at": now(),
                "detail": f"Business Central returned HTTP {response.status_code}",
            }
        payload = response.json()
        rows = payload.get("value") if isinstance(payload, dict) else payload
        if not isinstance(rows, list):
            fail(502, "Unexpected Business Central envelope")
        matches = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            matches.append(
                {
                    "id": str(row.get("number") or row.get("id") or ""),
                    "name": str(row.get("displayName") or row.get("name") or ""),
                    "blocked": bool(row.get("blocked")),
                }
            )
        if not matches:
            status = "unknown"
        elif len(matches) > 1:
            status = "mismatch"
        elif matches[0]["blocked"]:
            status = "not_eligible"
        elif matches[0]["name"].casefold() != company_name.casefold():
            status = "mismatch"
        else:
            status = "present"
        return {
            "status": status,
            "source_ref": matches[0]["id"] if len(matches) == 1 else "",
            "matches": matches,
            "observed_at": now(),
            "detail": "",
        }


def remember(q, actor: str, company_name: str, result: dict) -> str:
    oid = uid()
    q.execute(
        "INSERT INTO bc_observations VALUES (?,?,?,?,?,?,?,?,?)",
        (
            oid,
            company_name.casefold(),
            company_name,
            result["status"],
            result.get("source_ref") or "",
            result["observed_at"],
            result.get("detail") or "adapter observation",
            actor,
            json.dumps(result, sort_keys=True, separators=(",", ":")),
        ),
    )
    audit(q, actor, "bc.observe", oid, {"company": company_name, "status": result["status"]})
    return oid
