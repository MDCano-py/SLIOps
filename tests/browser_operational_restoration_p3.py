"""Local Playwright acceptance for P3. No live integrations or production data."""
import os
for key in list(os.environ):
    if key == "DATABASE_URL" or key.startswith(("SLIOPS_", "MAINTAINX_", "AUTHBRIDGE_", "AWS_")):
        os.environ.pop(key, None)

from playwright.sync_api import sync_playwright  # noqa: E402
from tests.harness import Base, C  # noqa: E402


def run():
    fixture = Base()
    fixture.setUp()
    try:
        fixture.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True})
        shift = fixture.shift()
        cov = fixture.req("POST", "/coverage", {"shift_id": shift["id"], "revision": shift["revision"], "reason": "Coverage test"}, user="op").json()
        actor = "op4"
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, executable_path=os.environ.get("CHROMIUM_PATH") or None)
            context = browser.new_context()
            def route(r):
                req = r.request
                if not req.url.startswith(C["origin"] + "/"):
                    return r.abort()
                headers = {k: v for k, v in req.headers.items() if k.lower() in ("content-type", "origin", "x-sliops-request", "idempotency-key", "cookie")}
                headers.update({"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": actor + "@example.test"})
                res = fixture.client.request(req.method, req.url[len(C["origin"]):], headers=headers, content=req.post_data_buffer, follow_redirects=False)
                r.fulfill(status=res.status_code, headers=dict(res.headers), body=res.content)
            context.route("**/*", route)
            page = context.new_page()
            page.set_default_timeout(15000)
            def nav(name):
                page.locator("#nav").get_by_role("button", name=name, exact=True).click()
            page.goto(C["origin"] + "/")
            nav("Start Center")
            page.get_by_role("heading", name="Control Room", exact=True).wait_for()
            page.locator("#find-help").fill("mandatory acknowledgements")
            page.get_by_text("Control Room: mandatory acknowledgements", exact=True).wait_for()
            nav("Control Room")
            page.get_by_role("tab", name="Notes & MOC", exact=True).click()
            assert not page.get_by_role("tab", name="ACT", exact=True).count()
            page.get_by_role("button", name="New short-term ACT", exact=True).wait_for()
            nav("Job Board")
            page.get_by_role("button", name="Pick up shift", exact=True).first.click()
            page.locator("#generic").get_by_role("button", name="Save", exact=True).click()
            page.get_by_role("button", name="Withdraw application", exact=True).first.wait_for()
            actor = "op"
            page.reload()
            page.get_by_role("button", name="Cancel request", exact=True).first.wait_for()
            page.get_by_role("button", name="Cancel request", exact=True).first.click()
            page.locator("#generic").get_by_role("button", name="Save", exact=True).click()
            page.wait_for_function("() => !document.querySelector('[data-act=coverage-cancel]')")
            nav("Forms")
            page.locator(".safety-tile").filter(has_text="Safe Work Permit").get_by_role("button", name="Start", exact=True).click()
            page.locator("#signer-person_in_charge").select_option("sup@example.test")
            assert page.locator('#approver-permit_approver option[value="sup@example.test"]').is_disabled()
            # Use an otherwise untouched fixture page for the logout/game check.
            page.goto(C["origin"] + "/#/home")
            page.locator("#logout").click()
            page.wait_for_url("**/signed-out")
            page.get_by_role("heading", name="You're signed out.").wait_for()
            page.get_by_role("button", name="Start game").click()
            page.get_by_text("Flowing", exact=True).wait_for()
            page.get_by_role("button", name="Pause").click()
            page.get_by_text("Paused", exact=True).wait_for()
            browser.close()
        print("PASS: help, ACT consolidation, pickup, cancellation, independent signer filtering, signed-out screen and Flowline")
    finally:
        fixture.tearDown()


if __name__ == "__main__":
    run()
