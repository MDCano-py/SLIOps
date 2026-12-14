"""Exercise the same local preview as the operator review, including hard reloads."""

import io
import os
from pathlib import Path

from playwright.sync_api import sync_playwright
from reportlab.pdfgen import canvas

from app.maintainx import persist
from tests.harness import Base, C


def run():
    fixture = Base()
    fixture.setUp()
    errors = []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None, headless=True)
            ctx = browser.new_context(viewport={"width": 1280, "height": 800}, timezone_id="America/Chicago")
            actor = "admin"

            def route(r):
                req = r.request
                if not req.url.startswith(C["origin"] + "/"):
                    return r.abort()
                headers = {
                    k: v
                    for k, v in req.headers.items()
                    if k.lower() in ("content-type", "origin", "x-sliops-request", "idempotency-key", "cookie")
                }
                headers.update({"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": actor + "@example.test"})
                res = fixture.client.request(
                    req.method, req.url[len(C["origin"]) :], headers=headers, content=req.post_data_buffer
                )
                if res.status_code >= 400:
                    errors.append((req.method, req.url, res.status_code, res.text[:150]))
                r.fulfill(status=res.status_code, headers=dict(res.headers), body=res.content)

            ctx.route(C["origin"] + "/**", route)
            p = ctx.new_page()
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("console", lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None)
            p.set_default_timeout(6500)

            def nav(name):
                p.locator("nav").get_by_role("button", name=name, exact=True).click()
                p.locator("#crumb").get_by_text(name, exact=True).wait_for(state="attached")

            def act(name, scope=None):
                (scope or p).get_by_role("button", name=name, exact=True).first.click()

            def tab(name):
                p.get_by_role("tab", name=name, exact=True).click()

            def reload():
                p.reload()
                p.get_by_role("heading", name="Your workspace").wait_for()

            def shot(name):
                if os.getenv("WORKSPACE_UI_CHECK"):
                    p.screenshot(path=str(Path(os.environ["WORKSPACE_UI_CHECK"]) / (name + ".png")))

            def dismiss():
                p.keyboard.press("Escape")
                p.locator("#modal").wait_for(state="hidden")

            def saved(selector):
                p.wait_for_function("sel=>document.querySelector(sel)?.textContent.includes('Saved')", arg=selector)

            p.goto(C["origin"] + "/")
            nav("Forms")
            shot("forms")
            assert p.locator(".safety-tile").count() == 4
            p.locator("#find-form").fill("permit")
            assert p.locator(".form-tile:visible").count() == 1
            act("View form")
            p.locator(".safety-workspace #person_in_charge").fill("Preview author")
            assert not p.locator("[data-block=hot_work]").is_visible()
            p.locator("#work_type").select_option("hot_work")
            assert p.locator("[data-block=hot_work]").is_visible()
            shot("swp")
            reload()
            act("Resume")
            assert p.locator(".safety-workspace #person_in_charge").input_value() == "Preview author"
            assert not p.locator("#safety-editor button.primary").count()
            act("Close reference")
            print("Safety references, conditions, recovery and approval boundary passed")
            nav("Forms")
            p.get_by_role("heading", name="Equipment Request", exact=True).locator("..").get_by_role(
                "button", name="Open form"
            ).click()
            p.locator("#request-form #equipment").fill("New test equipment")
            p.locator("#request-form #business_reason").fill("Parity check")
            p.locator("#request-form #needed_by").fill("2026-12-20")
            p.locator("#request-form #quantity").fill("2")
            saved("#request-form .autosave")
            assert p.locator(".request-workspace").count() == 1
            reload()
            nav("Forms")
            tab("My drafts")
            act("Continue")
            assert p.locator("#request-form #equipment").input_value() == "New test equipment"
            act("Back to Forms")
            p.get_by_text("Manage safety forms", exact=True).click()
            act("Review recovered forms")
            act("Inspect")
            p.get_by_text("Required roles", exact=True).wait_for()
            act("Back to definitions")
            p.get_by_text("Safety form definitions", exact=True).wait_for()
            dismiss()
            print("Server-saved request workspace, draft reopening and revision review passed")
            nav("Control Room")
            tab("Handovers")
            act("Create shift")
            assert p.locator("#modal #operator2").count() == 1
            dismiss()
            tab("Ops Calendar")
            act("Add event")
            p.locator("#title").fill("Crew meeting")
            p.locator("#body").fill("Review weekend coverage")
            today = p.evaluate("new Date().toLocaleDateString('sv-SE',{timeZone:'America/Chicago'})")
            p.locator("#due").fill(today + "T13:00")
            saved("#modal form.entry .autosave")
            with fixture.db.tx() as q:
                assert q.one("SELECT state FROM records WHERE kind='calendar'")["state"] == "draft"
            act("Submit")
            p.locator(".eventchip").get_by_text("Crew meeting").wait_for()
            p.locator(f'[data-day="{today}"] [data-act=day-shift]').click()
            assert p.locator("#modal #start").input_value().startswith(today)
            p.locator("#shift_type").select_option("Night")
            assert p.locator("#end").input_value()[:10] > today
            p.locator("#shift_type").select_option("Day")
            for i, user in enumerate(["op", "op2", "op3"]):
                p.locator(f"#operator{i}").select_option(user + "@example.test")
                p.locator(f'[data-multipicker][data-key="locations{i}"] input[value="loc{i + 1}"]').check()
            saved("#modal form.entry .autosave")
            with fixture.db.tx() as q:
                assert q.one("SELECT state FROM records WHERE kind='shift'")["state"] == "draft"
            act("Publish")
            p.locator("#modal").wait_for(state="hidden")
            p.locator(".shiftchip").get_by_text("Day shift", exact=False).first.wait_for()
            shot("calendar")
            nav("Schedule")
            assert p.locator(".shiftchip").count() >= 1
            with p.expect_download() as dl:
                act("Excel template")
            assert dl.value.suggested_filename == "SLIOps-Schedule.xlsx"
            assert dl.value.path().read_bytes().startswith(b"PK")
            print("Calendar event, handover shortcut, shift publication, shared schedule and Excel download passed")
            nav("Requests")
            act("Request vendor")
            shot("vendor")
            assert "Rebekah" not in p.locator("#modal").inner_text()
            assert "Authorized reviewer" in p.locator("#modal").inner_text()
            p.locator("#title").fill("Vendor")
            for i, u in enumerate(["employee", "op", "op2", "op3"], 1):
                p.locator(f"#owner{i}").select_option(u + "@example.test")
            p.locator("#reviewer").select_option("review@example.test")
            p.locator("#ap").select_option("ap@example.test")
            reload()
            act("Resume", p.locator(".listrow", has_text="Vendor case"))
            assert p.locator("#owner1").input_value() == "employee@example.test"
            act("Save")
            p.locator("#modal").wait_for(state="hidden")
            with fixture.db.tx() as q:
                import json

                row = q.one("SELECT owner,payload FROM records WHERE kind='vendor'")
                assert (
                    row["owner"] == "admin@example.test"
                    and json.loads(row["payload"])["sections"][0]["owner"] == "employee@example.test"
                )
            print("Independent vendor creator, Sections 1 and 5 owner and authorized reviewer passed")
            nav("Administration")
            act("Edit roles", p.locator("tr", has_text="employee2@example.test"))
            assert "OIDC" not in p.locator("#modal").inner_text()
            p.locator("input[name=roles][value=operator]").check()
            p.locator("input[name=roles][value=supervisor]").check()
            shot("roles")
            act("Save")
            p.locator("#modal").wait_for(state="hidden")
            p.locator("tr", has_text="employee2@example.test").get_by_text("Employee, Operator, Supervisor").wait_for()
            persist(
                fixture.db,
                "default",
                {
                    "locations": [{"id": "mx9", "name": "New site"}],
                    "assets": [{"id": "a", "name": "Unit 2", "locationId": "mx9"}, {"id": "b", "name": "Pump", "parentId": "a"}],
                    "workOrders": [],
                },
            )
            tab("Locations")
            act("MaintainX discovery")
            act("Link site")
            p.locator("#site").select_option("__new__")
            p.locator("[name=confirm]").check()
            act("Save")
            p.locator("#modal").wait_for(state="hidden")
            nav("Control Room")
            act("Site & asset history")
            act("New site")
            p.wait_for_function("()=>document.querySelector('#site-asset')?.innerText.includes('Unit 2 / Pump')")
            shot("sites")
            dismiss()
            print("Multiple employee roles, site approval and equipment hierarchy passed")
            nav("Forms")
            act("Open form", p.locator(".form-tile", has_text="Work Order Request"))
            p.locator("#request-form #location_id").select_option(label="New site")
            p.locator('#request-form #asset_id option[value="b"]').wait_for(state="attached")
            act("Back to Forms")
            nav("Control Room")
            tab("Shift Log")
            p.locator("form.entry #location").select_option(label="New site")
            p.locator("#asset_id").select_option("b")
            p.locator("#summary").fill("Draft sent to server")
            saved("form.entry .autosave")
            p.locator("#details").fill("Last keystroke immediately before reload")
            reload()
            p.locator(".listrow", has_text="Shift log").get_by_role("button", name="Resume", exact=True).click()
            assert p.locator("#details").input_value() == "Last keystroke immediately before reload"
            p.wait_for_function("()=>document.querySelector('#asset_id')?.value==='b'")
            act("Submit")
            p.locator("#modal").wait_for(state="hidden")
            with fixture.db.tx() as q:
                saved_logs = q.all("SELECT state,payload FROM records WHERE kind='shift_log'")
                assert len(saved_logs) == 1 and saved_logs[0]["state"] == "submitted"
                assert "Last keystroke" in saved_logs[0]["payload"]
            print("Hard reload before debounce, selected equipment and single submitted entry passed")
            nav("Documents")
            act("Prepare document")
            stream = io.BytesIO()
            c = canvas.Canvas(stream)
            c.drawString(72, 670, "Synthetic agreement")
            c.save()
            file = {"name": "agreement.pdf", "mimeType": "application/pdf", "buffer": stream.getvalue()}
            p.locator("[name=pdf]").set_input_files(file)
            p.locator("#pdf-preview-stage img").wait_for()
            p.locator("[data-field=email]").select_option("op@example.test")
            p.locator("#pdf-preview-stage img").click(position={"x": 115, "y": 240})
            x = p.locator("[data-field=x]").input_value()
            reload()
            act("Resume", p.locator(".listrow", has_text="agreement"))
            assert p.locator("[data-field=x]").input_value() == x
            assert p.locator("[data-field=email]").input_value() == "op@example.test"
            assert p.locator("[name=pdf]").input_value() == ""
            p.locator("[name=pdf]").set_input_files(file)
            p.locator("#pdf-preview-stage img").wait_for()
            act("Publish to signers")
            p.locator("#modal").wait_for(state="hidden")
            print("PDF preview, metadata recovery, file re-selection and publication passed")
            nav("Data & Reports")
            assert "Integration configuration" not in p.locator("#content").inner_text()
            nav("Start Center")
            p.locator("#find-help").fill("vendor")
            assert p.locator(".qa:visible").count()
            actor = "employee"
            reload()
            assert not p.locator('[data-act="recover"]').count()
            nav("Start Center")
            assert not p.get_by_text("Admin setup", exact=True).count()
            p.set_viewport_size({"width": 390, "height": 844})
            nav("Forms")
            shot("mobile")
            assert p.evaluate("document.documentElement.scrollWidth<=window.innerWidth")
            print("Reports, Start Center, sign-in isolation and narrow layout passed")
            assert not errors, errors
            browser.close()
    finally:
        print(errors)
        fixture.tearDown()


if __name__ == "__main__":
    run()
