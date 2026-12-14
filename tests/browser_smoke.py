"""Browser end-to-end check with real Chromium.

Every browser request (HTML, ES modules, CSS and API) is routed to the actual FastAPI
application in-process, so real response headers - including the Content-Security-Policy -
apply. The browser runs in Asia/Tokyo to prove SLIOps displays Central time regardless of the
employee's machine. Uses temporary data and the test-only trusted-header identity, which the
test can switch to exercise two-person workflows.

Run: python -m tests.browser_smoke   (set CHROMIUM_PATH if Playwright's browser is elsewhere)
"""

import os
import shutil
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from fastapi.testclient import TestClient  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

from app.catalog import Policy  # noqa: E402
from app.core.db import DB, encode  # noqa: E402
from app.main import create_app  # noqa: E402
from app.maintainx import persist  # noqa: E402
from app.pdfs import Objects  # noqa: E402
from app.schedule_import import COLUMNS  # noqa: E402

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
    ("admin", "Test Administrator", ["employee", "admin", "high_admin", "operator"]),
    ("sup", "Test Supervisor", ["employee", "supervisor"]),
    ("op2", "Operator Two", ["employee", "operator"]),
    ("op3", "Operator Three", ["employee", "operator"]),
    ("op4", "Operator Four", ["employee", "operator"]),
    ("review", "Reviewer", ["employee", "vendor_reviewer"]),
    ("ap", "Payables", ["employee", "ap"]),
]
SAVED = "(sel)=>(document.querySelector(sel)?.innerText||'').startsWith('Saved')"


def run():
    with tempfile.TemporaryDirectory() as tmp:
        db = DB(test_path=tmp + "/test.db").initialize()
        with db.tx(True) as q:
            for email, name, roles in USERS:
                q.execute(
                    "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", (email + "@example.test", name, encode(roles))
                )
            for i in (1, 2, 3, 4):
                ext = {"MaintainX": "mx-site-1"} if i == 1 else {}
                q.execute("INSERT INTO locations VALUES (?,?,?,1)", (f"loc{i}", f"Site {i}", encode(ext)))
        persist(
            db,
            "default",
            {
                "locations": [{"id": "mx-site-1", "name": "Site 1"}],
                "assets": [{"id": "pump-7", "locationId": "mx-site-1", "name": "Transfer pump 7"}],
            },
        )
        client = TestClient(create_app(db, C, Objects(C, tmp + "/objects"), Policy({})), base_url=ORIGIN)
        who = {"email": "admin@example.test"}

        def headers(user=None):
            return {
                "x-authbridge-secret": C["bridge_secret"],
                "x-authbridge-email": user or who["email"],
                "x-sliops-request": "1",
                "origin": ORIGIN,
            }

        def api(method, path, body, user):
            r = client.request(method, path, headers=headers(user + "@example.test"), json=body)
            assert r.status_code == 200, r.text
            return r.json()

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

        t = datetime.now(timezone.utc)

        def shift(start, ops, kind, title):
            return api(
                "POST",
                "/api/records",
                {
                    "kind": "shift",
                    "title": title,
                    "state": "published",
                    "payload": {
                        "start": start.isoformat(),
                        "end": (start + timedelta(hours=12)).isoformat(),
                        "shift_type": kind,
                        "assignments": [{"email": f"{o}@example.test", "locations": [f"loc{i}"]} for i, o in enumerate(ops, 1)],
                    },
                },
                "sup",
            )

        night = shift(t - timedelta(hours=13), ("admin", "op3", "op4"), "Night", "Night shift")
        shift(t - timedelta(hours=1), ("op2", "op3", "op4"), "Day", "Day shift")

        errors, csp = [], []
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH") or None, headless=True, args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, timezone_id="Asia/Tokyo")
            ctx.route(ORIGIN + "/**", route)
            page = ctx.new_page()
            page.set_default_timeout(8000)
            page.on("pageerror", lambda e: errors.append(str(e) + " :: " + (e.stack or "")[:600]))
            page.on("console", lambda m: csp.append(m.text) if "Content Security Policy" in m.text else None)
            nav = lambda name: page.locator("nav").get_by_role("button", name=name, exact=False).click()  # noqa: E731

            page.goto(ORIGIN + "/")
            page.get_by_role("heading", name="Your workspace").wait_for()
            print("Boot with ES modules under production CSP: passed")

            for dest in [
                "My Work",
                "Requests",
                "Forms",
                "Documents",
                "Records & Archive",
                "Control Room",
                "Schedule",
                "Job Board",
                "Data & Reports",
                "Start Center",
                "Administration",
            ]:
                nav(dest)
                page.locator("#crumb").get_by_text(dest, exact=True).wait_for()
                assert page.locator("#alert").inner_text() == "", page.locator("#alert").inner_text()
            print("Navigation (11 destinations): passed")

            for theme in ["dark", "classic", "light"]:
                page.locator("#theme").select_option(theme)
                page.wait_for_function("(t)=>document.documentElement.dataset.theme===t", arg=theme)
            print("Three appearance modes: passed")

            # Shift Log in Central time from Tokyo, linked to a MaintainX asset inherited by the site.
            nav("Control Room")
            page.get_by_role("tab", name="Shift Log", exact=True).click()
            page.locator("form.entry #location").select_option("loc1")
            page.wait_for_function("()=>document.querySelectorAll('#asset_id option').length>1")
            page.locator("#asset_id").select_option("pump-7")
            page.locator("form.entry #start").fill("2026-12-09T21:00")
            page.locator("#summary").fill("Browser observation")
            page.locator("#details").fill("Recorded from browser integration fixture")
            page.get_by_role("button", name="Submit", exact=True).click()
            page.locator("tbody").get_by_text("Browser observation", exact=False).wait_for()
            body = page.locator("tbody").inner_text()
            assert "Dec 9, 2026, 9:00 PM CT" in body and "Transfer pump 7" in body, body
            with db.tx() as q:
                stored = q.one("SELECT payload FROM records WHERE kind='shift_log'")["payload"]
            assert '"start":"2026-12-10T03:00:00.000+00:00"' in stored and '"asset_source":"MaintainX"' in stored, stored
            print("Shift Log: Central time from a Tokyo browser + MaintainX asset picker: passed")

            # Handover autosave on the night shift (queued edits, flush on submit).
            page.get_by_role("tab", name="Handovers", exact=True).click()
            page.locator("#handover-select select").select_option(night["id"])
            page.get_by_role("button", name="Open handover").click()
            page.locator("#section0").fill("First note")
            page.wait_for_function("()=>/^(Saving|Saved)/.test(document.querySelector('form.entry .autosave')?.innerText||'')")
            page.locator("#section0").fill("First note, then more typed while saving")
            page.wait_for_function(SAVED, arg="form.entry .autosave")
            time.sleep(1.6)
            page.wait_for_function(SAVED, arg="form.entry .autosave")
            with db.tx() as q:
                h = q.one("SELECT id,payload,state FROM records WHERE kind='handover'")
            assert "then more typed while saving" in h["payload"] and h["state"] == "draft", h

            # Inline mandatory notice: arrives while the editor is open; the editor is preserved.
            api(
                "POST",
                "/api/records",
                {
                    "kind": "note",
                    "title": "Valve isolation update",
                    "state": "published",
                    "payload": {
                        "type": "Mandatory notice",
                        "body": "Read before next round",
                        "assignees": [],
                        "audience_mode": "all_operators",
                        "confirm_all_operators": True,
                    },
                },
                "sup",
            )
            page.locator("#inline-notices").get_by_text("Valve isolation update").wait_for(timeout=15000)
            assert page.locator("#section0").input_value() == "First note, then more typed while saving"
            page.get_by_role("button", name="Read and acknowledge").click()
            page.wait_for_function("()=>!document.querySelector('#inline-notices .notice')")
            print("Mandatory notice shown inline without losing the open editor: passed")

            page.locator("#section1").fill("Incoming: Operator Two")
            page.get_by_role("button", name="Submit", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                h = q.one("SELECT id,payload,state FROM records WHERE kind='handover'")
                count = q.one("SELECT COUNT(*) AS n FROM records WHERE kind='handover'")["n"]
            assert h["state"] == "submitted" and "Incoming: Operator Two" in h["payload"] and count == 1, h
            print("Handover autosave (queued edits, flush on submit, single record): passed")

            # Schedule CSV import: preview, then atomic publish.
            day = (t + timedelta(days=5)).date().isoformat()
            csv = (
                ",".join(COLUMNS)
                + "\n"
                + "\n".join(
                    f"{o}@example.test,,loc{i},{day},06:00,18:00,operator,Day," for i, o in enumerate(("op2", "op3", "op4"), 1)
                )
            )
            nav("Schedule")
            page.get_by_role("button", name="Import schedule CSV").click()
            page.locator("#schedule-file").set_input_files(
                {"name": "schedule.csv", "mimeType": "text/csv", "buffer": csv.encode()}
            )
            page.get_by_role("button", name="Validate and preview").click()
            page.get_by_role("button", name="Publish 1 shift(s)").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                assert q.one("SELECT COUNT(*) AS n FROM records WHERE kind='shift' AND state='published'")["n"] == 3
            page.get_by_role("button", name="Month", exact=True).click()
            assert page.locator(".calcell").count() == 42
            print("Schedule CSV preview + publish, month grid in Central time: passed")

            # Structured vendor request with per-section autosave.
            nav("Requests")
            page.get_by_role("button", name="Request vendor").click()
            page.locator("#title").fill("Acme Chemical")
            for i, who_ in zip((2, 3, 4), ("op2", "op3", "op4")):
                page.locator(f"#owner{i}").select_option(f"{who_}@example.test")
            page.locator("#reviewer").select_option("review@example.test")
            page.locator("#ap").select_option("ap@example.test")
            page.get_by_role("button", name="Save", exact=True).click()
            page.get_by_role("button", name="Workspace").first.click()
            page.locator("#v0-service").fill("Caustic delivery and tank service")
            page.locator("#v0-msa_required").select_option("yes")
            page.wait_for_function(SAVED, arg="#vendor-status-0")
            with db.tx() as q:
                v = q.one("SELECT payload FROM records WHERE kind='vendor'")["payload"]
            assert '"service":"Caustic delivery and tank service"' in v and '"msa_required":"yes"' in v, v
            page.keyboard.press("Escape")
            page.locator("#modal").wait_for(state="hidden")
            print("Structured vendor section autosave: passed")

            nav("Administration")
            page.get_by_role("tab", name="Locations", exact=True).click()
            page.get_by_role("button", name="MaintainX discovery").click()
            page.locator("#modal").get_by_text("mx-site-1").wait_for()
            page.keyboard.press("Escape")
            page.get_by_role("tab", name="Audit Explorer", exact=True).click()
            page.locator("#auditfilter #action").fill("record.")
            page.get_by_role("button", name="Load audit events").click()
            page.get_by_role("columnheader", name="Actor").wait_for()
            print("MaintainX discovery and Audit Explorer: passed")

            # Live sync: a change made elsewhere appears without any click or reload.
            nav("Records & Archive")
            page.locator("#crumb").get_by_text("Records & Archive", exact=True).wait_for()
            api(
                "POST",
                "/api/records",
                {
                    "kind": "note",
                    "title": "Pushed from elsewhere",
                    "state": "published",
                    "payload": {"type": "Operational note", "body": "x", "assignees": []},
                },
                "sup",
            )
            page.get_by_text("Pushed from elsewhere").wait_for(timeout=15000)
            print("Workspace refresh after external change: passed")

            # Second person: the incoming operator acknowledges the handover during their shift.
            who["email"] = "op2@example.test"
            page.goto(ORIGIN + "/")
            page.get_by_role("heading", name="Your workspace").wait_for()
            if page.get_by_role("button", name="I have read and acknowledge").count():
                page.get_by_role("button", name="I have read and acknowledge").click()
                page.locator("#modal").wait_for(state="hidden")
            nav("Control Room")
            page.get_by_role("tab", name="Handovers", exact=True).click()
            page.locator("tbody").get_by_role("button", name="Open").first.click()
            page.get_by_role("button", name="Acknowledge incoming handover").click()
            page.locator("#modal").get_by_text("Acknowledged").wait_for()
            with db.tx() as q:
                assert q.one("SELECT email FROM handover_ack")["email"] == "op2@example.test"
            print("Incoming handover acknowledgement by the receiving operator: passed")

            assert not errors, errors
            assert not csp, csp
            print("No page errors or CSP violations")
            browser.close()
        client.close()


if __name__ == "__main__":
    run()
