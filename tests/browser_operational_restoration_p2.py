"""Manual/CI Playwright regression against disposable in-process application only.
Run: python -m tests.browser_operational_restoration_p2
"""
import os

# Ensure this script never opens a configured database or remote integration.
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
        for i in range(2):
            fixture.create("note", {"type": "Mandatory notice", "body": "Read this test notice", "assignees": ["op@example.test"], "audience_mode": "selected"}, title=f"Notice {i + 1}")
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=os.environ.get("CHROMIUM_PATH") or None)
            context = browser.new_context()
            def route(r):
                request = r.request
                if not request.url.startswith(C["origin"] + "/"):
                    return r.abort()
                headers = {k: v for k, v in request.headers.items() if k.lower() in ("content-type", "origin", "x-sliops-request", "idempotency-key", "cookie")}
                headers.update({"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": "op@example.test"})
                result = fixture.client.request(request.method, request.url[len(C["origin"]):], headers=headers, content=request.post_data_buffer)
                r.fulfill(status=result.status_code, headers=dict(result.headers), body=result.content)
            context.route("**/*", route)
            page = context.new_page()
            page.set_default_timeout(15000)
            page.goto(C["origin"] + "/")
            page.get_by_role("heading", name="Your workspace").wait_for()
            assert not page.locator("#mandatory-gate").count(), "Notice should wait for Control Room entry"
            page.locator("#nav").get_by_role("button", name="Control Room", exact=True).click()
            page.locator("#mandatory-gate").wait_for()
            assert not page.locator("#modal [data-act=close]").is_visible()
            page.keyboard.press("Escape")
            assert page.locator("#mandatory-gate").is_visible(), "Escape must not dismiss the gate"
            page.reload()
            page.locator("#mandatory-gate").wait_for()
            ack = page.get_by_role("button", name="I have read and acknowledge", exact=True)
            ack.first.click()
            page.wait_for_function("() => document.querySelectorAll('#mandatory-gate [data-act=ack]').length === 1")
            ack.first.click()
            page.locator("#mandatory-gate").wait_for(state="hidden")
            page.get_by_role("tab", name="Notes & MOC", exact=True).wait_for()
            page.locator("#nav").get_by_role("button", name="Forms", exact=True).click()
            page.locator(".safety-tile").first.wait_for()
            assert page.locator(".safety-tile [data-act=safety-new]").count() == 4
            page.locator("#nav").get_by_role("button", name="Control Room", exact=True).click()
            page.get_by_role("tab", name="Notes & MOC", exact=True).wait_for()
            assert not page.locator("#mandatory-gate").is_visible()
            assert fixture.req("GET", "/notices", user="op").json() == []
            browser.close()
            print("PASS: acknowledgement on entry, Escape protection, reload, two receipts, ACT, four active safety templates")
    finally:
        fixture.tearDown()


if __name__ == "__main__":
    run()
