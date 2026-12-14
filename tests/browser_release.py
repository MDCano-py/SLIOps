"""Chromium coverage for release-critical workflows beyond the baseline smoke suite.

Run: python -m tests.browser_release
"""

from __future__ import annotations

import os
import re
import shutil
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient
from playwright.sync_api import sync_playwright

from app.catalog import Policy
from app.core.db import DB, digest, encode
from app.main import create_app
from app.maintainx import persist
from app.pdfs import Objects

ORIGIN = "https://sliops.test"
C = {
    "mode": "header",
    "origin": ORIGIN,
    "secret": "s" * 40,
    "bridge_secret": "b" * 40,
    "domains": ["example.test"],
    "logout": "",
    "pdf_preview_command": shutil.which("pdftoppm")
    or (sys.executable, str(Path(__file__).with_name("render_preview.py").resolve())),
}
USERS = [
    ("admin", "Test Administrator", ["employee", "admin", "high_admin", "operator", "legal"]),
    ("sup", "Test Supervisor", ["employee", "supervisor"]),
    ("op", "Operator One", ["employee", "operator"]),
    ("op2", "Operator Two", ["employee", "operator"]),
    ("op3", "Operator Three", ["employee", "operator"]),
    ("ap", "Payables", ["employee", "ap"]),
]


def run():
    with tempfile.TemporaryDirectory() as tmp:
        db = DB(test_path=tmp + "/test.db").initialize()
        with db.tx(True) as q:
            for email, name, roles in USERS:
                q.execute(
                    "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)",
                    (email + "@example.test", name, encode(roles)),
                )
            for i in (1, 2, 3):
                q.execute("INSERT INTO locations VALUES (?,?,?,1)", (f"loc{i}", f"Site {i}", encode({"MaintainX": f"mx-{i}"})))
        persist(
            db,
            "default",
            {
                "locations": [{"id": "mx-1", "name": "Site 1"}],
                "assets": [{"id": "a1", "locationId": "mx-1", "name": "Pump"}],
                "workOrders": [{"id": "wo1", "sequentialId": 7, "title": "Inspect seal", "status": "OPEN", "locationId": "mx-1"}],
            },
        )
        client = TestClient(
            create_app(db, C, Objects(C, tmp + "/objects"), Policy({"SLIOPS_EXTERNAL_SIGNING": "on"})),
            base_url=ORIGIN,
        )
        who = {"email": "admin@example.test"}

        def api(method, path, body=None, user="admin"):
            r = client.request(
                method,
                path,
                headers={
                    "x-authbridge-secret": C["bridge_secret"],
                    "x-authbridge-email": user + "@example.test",
                    "x-sliops-request": "1",
                    "origin": ORIGIN,
                },
                json=body,
            )
            assert r.status_code == 200, f"{method} {path}: {r.text}"
            return r.json() if r.content else {}

        def route(r):
            req = r.request
            forward = {
                k: v
                for k, v in req.headers.items()
                if k.lower() in ("content-type", "x-sliops-request", "origin", "idempotency-key")
            }
            ident = {"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": who["email"]}
            res = client.request(req.method, req.url[len(ORIGIN) :], headers={**forward, **ident}, content=req.post_data_buffer)
            r.fulfill(status=res.status_code, headers=dict(res.headers), body=res.content)

        recovered = api("POST", "/api/safety-forms/schemas/import-recovered", {})
        assert len(recovered["items"]) == 4
        print("Recovered safety definition import: passed")

        start = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(timespec="milliseconds")
        end = (datetime.now(timezone.utc) + timedelta(hours=5)).isoformat(timespec="milliseconds")
        delegation = api(
            "POST",
            "/api/workflows/delegations",
            {"delegate": "op2@example.test", "start": start, "end": end, "reason": "Coverage", "scopes": ["workflow"]},
            "op",
        )
        assert delegation["state"] == "active"
        print("Temporary delegation create: passed")

        report = api("GET", "/api/operations/supervisor-report?days=7", user="sup")
        assert "pending_sop_acknowledgements" in report and "operational_exceptions" in report
        print("Supervisor report payload: passed")

        pref_start = datetime.now(timezone.utc) - timedelta(hours=1)
        shift = api(
            "POST",
            "/api/records",
            {
                "kind": "shift",
                "title": "Day shift",
                "state": "published",
                "payload": {
                    "start": pref_start.isoformat(timespec="milliseconds"),
                    "end": (pref_start + timedelta(hours=12)).isoformat(timespec="milliseconds"),
                    "shift_type": "Day",
                    "assignments": [
                        {"email": "op@example.test", "locations": ["loc1"]},
                        {"email": "op2@example.test", "locations": ["loc2"]},
                        {"email": "op3@example.test", "locations": ["loc3"]},
                    ],
                },
            },
            "sup",
        )
        pref = api("GET", f"/api/operations/handovers/prefill/{shift['id']}", user="op")
        assert any(w.get("maintainx_wo_id") == "wo1" for w in pref["work_orders"])
        print("MaintainX work-order prefill: passed")

        at = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="milliseconds")
        rows = [
            {
                "name": "Vendor Co",
                "source": "Jordan inventory",
                "source_ref": "J-1",
                "source_recorded_at": at,
                "evidence": "Reviewed",
            }
        ]
        preview = api("POST", "/api/vendors/registry/import", {"rows": rows}, "ap")
        applied = api(
            "POST",
            "/api/vendors/registry/import",
            {"rows": rows, "apply": True, "fingerprint": preview["fingerprint"]},
            "ap",
        )
        assert applied["mode"] == "apply"
        print("Vendor registry import: passed")

        snap = {"id": "h1", "title": "Legacy", "body": "x"}
        mig = api(
            "POST",
            "/api/admin/migration/native",
            {"rows": [{"source_table": "cr_handovers", "source_id": "h1", "source_sha256": digest(snap), "snapshot": snap}]},
            "admin",
        )
        assert mig["mode"] == "dry_run"
        print("Historical migration dry-run: passed")

        assert api("GET", "/api/external/status")["enabled"] is True
        print("External signing boundary status: passed")

        errors, csp = [], []
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH") or None, headless=True, args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, timezone_id="America/Chicago")
            ctx.route(ORIGIN + "/**", route)
            page = ctx.new_page()
            page.set_default_timeout(10000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: csp.append(m.text) if "Content Security Policy" in m.text else None)
            page.goto(ORIGIN + "/")
            page.get_by_role("heading", name="Your workspace").wait_for()
            page.locator("nav").get_by_role("button", name="Forms", exact=False).click()
            page.get_by_role("heading", name="My safety forms").wait_for()
            print("Safety forms UI reachable: passed")
            page.locator("nav").get_by_role("button", name="Documents", exact=False).click()
            page.get_by_role("heading", name=re.compile("Document", re.I)).first.wait_for()
            print("Documents UI reachable: passed")
            for theme in ("light", "dark", "classic"):
                api("POST", "/api/preferences", {"theme": theme}, "admin")
                page.reload()
                page.get_by_role("heading", name="Your workspace").wait_for()
                print(f"Theme {theme}: passed")
            browser.close()
        assert not errors, errors
        assert not csp, csp
        client.close()
        db.close()
    print("browser_release: all checks passed")


if __name__ == "__main__":
    run()
