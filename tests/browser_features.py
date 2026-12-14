"""Browser regression tests for the operational features (Chromium, production CSP, Tokyo time zone).

Complements tests/browser_smoke.py. Every browser request is served by the real application
in-process with its real security headers. The identity is the test-only trusted header and can
be switched to exercise multi-person workflows. Each check reports PASS/FAIL independently, and
the script exits non-zero if any check fails.

Run: python -m tests.browser_features   (set CHROMIUM_PATH if Playwright's browser is elsewhere)
"""

import io
import os
import shutil
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from fastapi.testclient import TestClient
from playwright.sync_api import sync_playwright
from reportlab.pdfgen import canvas

from app.catalog import Policy
from app.core.db import DB, encode
from app.main import create_app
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
    ("admin", "Test Administrator", ["employee", "admin", "high_admin"]),
    ("sup", "Test Supervisor", ["employee", "supervisor"]),
    ("op", "Operator One", ["employee", "operator"]),
    ("op2", "Operator Two", ["employee", "operator"]),
    ("op3", "Operator Three", ["employee", "operator"]),
    ("employee", "Employee", ["employee"]),
    ("legal", "Legal", ["employee", "legal"]),
]
results = []


def check(name, fn):
    try:
        fn()
        results.append(("PASS", name, ""))
    except Exception as e:
        results.append(("FAIL", name, f"{type(e).__name__}: {str(e)[:300]}"))


with tempfile.TemporaryDirectory() as tmp:
    db = DB(test_path=tmp + "/t.db").initialize()
    with db.tx(True) as q:
        for e, n, r in USERS:
            q.execute("INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", (e + "@example.test", n, encode(r)))
        for i in (1, 2, 3):
            q.execute("INSERT INTO locations VALUES (?,?,?,1)", (f"loc{i}", f"Site {i}", "{}"))
    client = TestClient(create_app(db, C, Objects(C, tmp + "/obj"), Policy({})), base_url=ORIGIN)
    who = {"email": "admin@example.test"}

    def api(method, path, body, user):
        r = client.request(
            method,
            path,
            json=body,
            headers={
                "x-authbridge-secret": "b" * 40,
                "x-authbridge-email": user + "@example.test",
                "x-sliops-request": "1",
                "origin": ORIGIN,
            },
        )
        assert r.status_code == 200, r.text
        return r.json()

    drop = {"next": None}  # Path prefix whose next response is lost AFTER the server commits it.

    def route(r):
        req = r.request
        fwd = {
            k: v for k, v in req.headers.items() if k.lower() in ("content-type", "x-sliops-request", "origin", "idempotency-key")
        }
        path = req.url[len(ORIGIN) :]
        res = client.request(
            req.method,
            path,
            headers={**fwd, "x-authbridge-secret": "b" * 40, "x-authbridge-email": who["email"]},
            content=req.post_data_buffer,
        )
        if drop["next"] and req.method == "POST" and path.startswith(drop["next"]):
            drop["next"] = None
            r.abort("connectionreset")  # Committed on the server, but the browser never sees the response.
            return
        r.fulfill(status=res.status_code, headers=dict(res.headers), body=res.content)

    t = datetime.now(timezone.utc)
    past = api(
        "POST",
        "/api/records",
        {
            "kind": "shift",
            "title": "Night shift",
            "state": "published",
            "payload": {
                "start": (t - timedelta(hours=14)).isoformat(),
                "end": (t - timedelta(hours=2)).isoformat(),
                "shift_type": "Night",
                "assignments": [
                    {"email": f"{o}@example.test", "locations": [f"loc{i}"]} for i, o in enumerate(("op", "op2", "op3"), 1)
                ],
            },
        },
        "sup",
    )
    errors = []
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH") or None, headless=True, args=["--no-sandbox"])
        ctx = b.new_context(viewport={"width": 1440, "height": 900}, timezone_id="Asia/Tokyo")
        ctx.route(ORIGIN + "/**", route)
        page = ctx.new_page()
        page.set_default_timeout(8000)
        page.on("pageerror", lambda e: errors.append(str(e) + " :: " + (e.stack or "")[:300]))
        page.on("console", lambda m: errors.append("CSP: " + m.text) if "Content Security Policy" in m.text else None)

        def nav(n):
            page.locator("nav").get_by_role("button", name=n, exact=False).click()

        def login(user):
            who["email"] = user + "@example.test"
            page.goto(ORIGIN + "/")
            page.get_by_role("heading", name="Your workspace").wait_for()

        def workflow():
            login("admin")
            nav("Requests")
            page.get_by_role("button", name="Build workflow").click()
            page.locator("#wf-title").fill("Equipment purchase")
            page.get_by_role("button", name="Add request field").click()
            page.locator("[data-request-field] [data-key=label]").fill("Amount")
            page.locator("[data-request-field] [data-key=kind]").select_option("number")
            s0 = page.locator("[data-step='0']")
            s0.locator("[data-field=label]").fill("Supervisor approval")
            s0.locator("[data-field=kind]").select_option("decision")
            page.locator("[data-step='0'] [data-field=mode]").select_option("role")
            page.locator("[data-step='0'] [data-field=assignee]").select_option("supervisor")
            page.get_by_role("button", name="Publish").click()
            page.locator("#modal").wait_for(state="hidden")
            login("employee")
            nav("Requests")
            page.locator("tbody").get_by_text("Equipment purchase").first.wait_for()
            page.locator("tr", has_text="Equipment purchase").get_by_role("button", name="Open").first.click()
            page.get_by_role("button", name="Start request").click()
            page.locator("#modal textarea").first.fill("Need a new transfer pump")
            page.locator("#modal input[type=number]").first.fill("2500")
            page.locator("#modal").get_by_role("button", name="Save").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                run = q.one("SELECT id,payload,state FROM records WHERE kind='workflow_run'")
            assert run and '"field_1":2500' in run["payload"].replace(".0", ""), run
            login("sup")
            nav("Requests")
            page.locator("tr", has_text="Equipment purchase").last.get_by_role("button", name="Open").click()
            page.get_by_role("button", name="Complete current step").click()
            page.locator("#modal select").first.select_option("yes")
            page.locator("#modal textarea").first.fill("Approved within budget")
            page.locator("#modal").get_by_role("button", name="Save").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                assert q.one("SELECT state FROM records WHERE kind='workflow_run'")["state"] == "closed"

        def acknowledge_notices(user):
            with db.tx() as q:
                pending = q.all(
                    "SELECT id,revision FROM notices WHERE email=? AND acknowledged IS NULL", (user + "@example.test",)
                )
            for n in pending:
                api("POST", f"/api/notices/{n['id']}/ack", {"revision": n["revision"]}, user)

        def handover_prefill_and_amend():
            acknowledge_notices("op")
            login("op")
            api(
                "POST",
                "/api/records",
                {
                    "kind": "shift_log",
                    "title": "Leak",
                    "state": "submitted",
                    "payload": {
                        "location": "loc1",
                        "category": "Safety",
                        "summary": "Small leak at pump",
                        "details": "Contained",
                        "start": (t - timedelta(hours=10)).isoformat(),
                        "assignees": [],
                    },
                },
                "op",
            )
            nav("Control Room")
            page.get_by_role("tab", name="Handovers", exact=True).click()
            page.locator("#handover-select select").select_option(past["id"])
            page.get_by_role("button", name="Open handover").click()
            page.get_by_text("Suggested from", exact=False).wait_for()
            assert "Small leak at pump" in page.locator("form.entry").inner_text() + "".join(
                page.locator("form.entry textarea").evaluate_all("els=>els.map(e=>e.value)")
            )
            page.get_by_role("button", name="Submit", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            page.locator("tbody").get_by_role("button", name="Open").first.click()
            page.get_by_role("button", name="Amend submitted record").click()
            page.locator("[name=amend_reason]").fill("Leak was at pump 2, not pump 1")
            page.locator("#section0").fill("Corrected: leak at pump 2")
            page.locator("#modal button.primary").last.click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                h = q.one("SELECT revision,payload FROM records WHERE kind='handover'")
                first = q.one(
                    "SELECT snapshot FROM revisions WHERE id=(SELECT id FROM records WHERE kind='handover') ORDER BY revision LIMIT 1"
                )
            assert "pump 2" in h["payload"] and "Corrected" not in first["snapshot"], h

        def shift_lifecycle():
            login("sup")
            nav("Schedule")
            page.get_by_role("button", name="Week", exact=True).click()
            page.locator(".shiftchip", has_text="Night shift").get_by_role("button", name="View").first.click()
            page.get_by_role("button", name="Complete shift").click()
            page.locator("#modal textarea").first.fill("Shift ended normally")
            page.locator("#modal").get_by_role("button", name="Save").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                assert q.one("SELECT state FROM records WHERE id=?", (past["id"],))["state"] == "completed"

        def pdf_preview_placement():
            login("legal")
            nav("Documents")
            page.get_by_role("button", name="Prepare document").click()
            buf = io.BytesIO()
            c = canvas.Canvas(buf)
            c.drawString(72, 700, "Agreement")
            c.save()
            page.locator("#title").fill("NDA")
            page.locator("[name=pdf]").set_input_files(
                {"name": "nda.pdf", "mimeType": "application/pdf", "buffer": buf.getvalue()}
            )
            page.get_by_role("button", name="Load page preview").click()
            page.locator("#pdf-preview-stage img").wait_for()
            page.locator(".signerrow select[data-field=email]").select_option("op@example.test")
            page.get_by_role("button", name="Place on PDF preview").click()
            box = page.locator("#pdf-preview-stage img").bounding_box()
            page.mouse.click(box["x"] + box["width"] * 0.15, box["y"] + box["height"] * 0.5)
            page.get_by_role("button", name="Publish to signers").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                d = q.one("SELECT payload FROM records WHERE kind='document'")
            assert d and '"page":1' in d["payload"], d

        def xlsx_import():
            import openpyxl

            from app.schedule_import import COLUMNS

            wb = openpyxl.Workbook()
            ws = wb.active
            ws.append(COLUMNS)
            day = (t + timedelta(days=6)).date()
            for i, o in enumerate(("op", "op2", "op3"), 1):
                ws.append(
                    [
                        f"{o}@example.test",
                        "",
                        f"loc{i}",
                        day,
                        datetime.strptime("06:00", "%H:%M").time(),
                        datetime.strptime("18:00", "%H:%M").time(),
                        "operator",
                        "Day",
                        "",
                    ]
                )
            out = io.BytesIO()
            wb.save(out)
            login("sup")
            nav("Schedule")
            page.get_by_role("button", name="Import schedule").click()
            page.locator("#schedule-file").set_input_files(
                {
                    "name": "rota.xlsx",
                    "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    "buffer": out.getvalue(),
                }
            )
            page.get_by_role("button", name="Validate and preview").click()
            page.get_by_role("button", name="Publish 1 shift(s)").click()
            page.locator("#modal").wait_for(state="hidden")

        def notice_audience():
            login("sup")
            nav("Control Room")
            page.get_by_role("tab", name="Notes & MOC", exact=True).click()
            page.get_by_role("button", name="New record").click()
            page.locator("#title").fill("Valve lockout change")
            page.locator("#type").select_option("Mandatory notice")
            page.locator("#body").fill("New lockout sequence for valve V-12")
            page.get_by_label("All active operators", exact=False).check()
            page.get_by_role("button", name="Publish", exact=True).click()
            page.locator("#modalerror").get_by_text("Confirm that this mandatory notice", exact=False).wait_for()
            with db.tx() as q:
                assert q.one("SELECT COUNT(*) AS n FROM notices")["n"] == 0  # Nothing sent without confirmation.
            page.locator("[name=confirm_all_operators]").check()
            page.get_by_role("button", name="Publish", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                rows = q.all("SELECT email FROM notices ORDER BY email")
            assert [r["email"] for r in rows] == ["op2@example.test", "op3@example.test", "op@example.test"], rows

            # Selected-operator mode: independent acknowledgements for each identity.
            page.get_by_role("button", name="New record").click()
            page.locator("#title").fill("Selected notice")
            page.locator("#type").select_option("Mandatory notice")
            page.locator("#body").fill("Only chosen operators must acknowledge")
            page.get_by_label("Selected operators", exact=False).check()
            for email in ("op@example.test", "op2@example.test"):
                page.locator(f'[data-multipicker][data-key="assignees"] input[value="{email}"]').check()
            page.get_by_role("button", name="Publish", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                notice = q.one("SELECT id FROM records WHERE title='Selected notice'")
                targeted = q.all(
                    "SELECT email, acknowledged FROM notices WHERE id=? ORDER BY email",
                    (notice["id"],),
                )
            assert [r["email"] for r in targeted] == ["op2@example.test", "op@example.test"], targeted
            assert all(r["acknowledged"] is None for r in targeted), targeted

        def assignee_multipicker():
            login("sup")
            nav("Control Room")
            page.get_by_role("tab", name="Working Board", exact=True).click()
            page.get_by_role("button", name="New record").click()
            page.locator("#title").fill("Board coverage task")
            page.locator("#body").fill("Cover three operators without Ctrl-click")
            picker = page.locator('[data-multipicker][data-key="assignees"]')
            picker.locator('input[value="op@example.test"]').check()
            picker.locator('input[value="op2@example.test"]').check()
            picker.locator('input[value="op3@example.test"]').check()
            picker.get_by_text("3 selected", exact=True).wait_for()
            page.get_by_role("button", name="Submit", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            page.reload()
            login("sup")
            nav("Control Room")
            page.get_by_role("tab", name="Working Board", exact=True).click()
            page.locator("tr", has_text="Board coverage task").get_by_role("button", name="Open", exact=True).click()
            page.get_by_role("button", name="Edit", exact=True).click()
            picker = page.locator('[data-multipicker][data-key="assignees"]')
            assert picker.locator('input[value="op@example.test"]').is_checked()
            assert picker.locator('input[value="op2@example.test"]').is_checked()
            assert picker.locator('input[value="op3@example.test"]').is_checked()
            picker.locator('input[value="op2@example.test"]').uncheck()
            picker.locator(".mp-search").fill("op3")
            assert picker.locator('input[value="op@example.test"]').evaluate("el => el.closest('.mp-option').style.display") == "none"
            picker.locator(".mp-search").fill("")
            page.get_by_role("button", name="Submit", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                row = q.one("SELECT payload FROM records WHERE title='Board coverage task'")
            assert '"op@example.test"' in row["payload"] and '"op3@example.test"' in row["payload"]
            assert '"op2@example.test"' not in row["payload"]

        def designated_workflow():
            login("admin")
            nav("Requests")
            page.get_by_role("button", name="Build workflow").click()
            page.locator("#wf-title").fill("Capital approval")
            s0 = page.locator("[data-step='0']")
            s0.locator("[data-field=label]").fill("Plant manager approval")
            s0.locator("[data-field=mode]").select_option("role")
            page.locator("[data-step='0'] [data-field=assignee]").select_option("supervisor")
            page.locator("[data-step='0'] [data-field=role_policy]").select_option("designated")
            page.wait_for_function("()=>document.querySelectorAll(\"[data-step='0'] [data-field=designee] option\").length>1")
            page.locator("[data-step='0'] [data-field=designee]").select_option("sup@example.test")
            page.get_by_role("button", name="Publish").click()
            page.locator("#modal").wait_for(state="hidden")
            with db.tx() as q:
                t = q.one("SELECT payload FROM records WHERE kind='workflow_template' AND title='Capital approval'")
            assert '"designee":"sup@example.test"' in t["payload"] and '"role_policy":"designated"' in t["payload"], t

        def interrupted_autosave():
            login("employee")
            nav("Forms")
            page.get_by_role("button", name="Open form").first.click()
            drop["next"] = "/api/records"  # The first autosave commits but its response is lost.
            page.locator("form.entry textarea").first.fill("Ergonomic chairs for the control room")
            page.wait_for_function("()=>(document.querySelector('form.entry .autosave')?.innerText||'').startsWith('Not saved')")
            page.wait_for_function(
                "()=>(document.querySelector('form.entry .autosave')?.innerText||'').startsWith('Saved')", timeout=20000
            )
            with db.tx() as q:
                rows = q.all("SELECT payload FROM records WHERE kind='form'")
            assert len(rows) == 1 and "Ergonomic chairs" in rows[0]["payload"], rows  # Retried with the same key: no duplicate.

        def discovery_and_feedback():
            login("employee")
            nav("Home")
            page.get_by_role("button", name="Send feedback", exact=True).click()
            page.locator("#category").select_option("Issue")
            page.locator("#title").fill("Browser feedback check")
            page.locator("#detail").fill("Check operational feedback workflow")
            page.get_by_role("button", name="Save", exact=True).click()
            page.locator("#modal").wait_for(state="hidden")
            page.get_by_role("button", name="Search SLIOps", exact=True).click()
            page.locator("#query").fill("Browser feedback check")
            page.get_by_role("button", name="Search", exact=True).click()
            page.locator("#discovery-results").get_by_text("Browser feedback check", exact=False).wait_for()
            page.locator("#discovery-results").get_by_role("button", name="Open", exact=True).click()
            page.locator("#modalbody").get_by_text("Check operational feedback workflow", exact=True).wait_for()

        def site_and_health():
            login("sup")
            nav("Home")
            page.get_by_role("button", name="Site & asset history", exact=True).click()
            page.locator("#site").select_option("loc1")
            page.get_by_role("button", name="View history", exact=True).click()
            page.locator("#site-results").get_by_role("heading", name="Site 1", exact=True).wait_for()
            page.get_by_role("button", name="Close", exact=True).click()
            nav("Data & Reports")
            page.get_by_role("button", name="Integration health", exact=True).click()
            page.locator("#modalbody").get_by_text("not_integrated", exact=True).first.wait_for()

        for name, fn in [
            ("Discovery: submit feedback, search and open authorized result", discovery_and_feedback),
            ("Discovery: site history and integration status", site_and_health),
            ("Workflow builder: build, publish, start with typed field, role decision", workflow),
            ("Mandatory notice: explicit audience, all-operators requires confirmation", notice_audience),
            ("Searchable multi-select: ordinary clicks persist after refresh and edit", assignee_multipicker),
            ("Workflow builder: designated individual for a role step", designated_workflow),
            ("Interrupted autosave: response lost after commit, retried without duplicate", interrupted_autosave),
            ("Handover prefill from site records + historized amendment", handover_prefill_and_amend),
            ("Shift lifecycle: complete an elapsed shift", shift_lifecycle),
            ("PDF preview and click-to-place signature field", pdf_preview_placement),
            ("Excel (.xlsx) schedule import preview and publish", xlsx_import),
        ]:
            n_err = len(errors)
            check(name, fn)
            if len(errors) > n_err and results[-1][0] == "PASS":
                results[-1] = ("FAIL", name, "page error: " + errors[-1][:300])
            try:
                page.keyboard.press("Escape")
            except Exception:
                pass
        b.close()
    client.close()
for status, name, detail in results:
    print(f"{status}  {name}" + (f"\n      {detail}" if detail else ""))
print("Page errors / CSP:", errors or "none")
sys.exit(1 if errors or any(status != "PASS" for status, _, _ in results) else 0)
