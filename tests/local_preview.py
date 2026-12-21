"""Manual local UI preview, using only the disposable test harness and synthetic data.
Run on your own workstation, never deploy this module to a server.
"""

import argparse
import os
from pathlib import Path


def web_stamp():
    root = Path(__file__).resolve().parents[1] / "web"
    return tuple(sorted((str(p), p.stat().st_mtime_ns) for p in root.rglob("*") if p.is_file()))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--role",
        default="admin",
        choices=["admin", "sup", "op", "op2", "op3", "op4", "employee", "employee2", "review", "ap", "legal"],
    )
    parser.add_argument("--watch", action="store_true", help="Reload changed web files when no editor is open")
    parser.add_argument("--ops-fixture", action="store_true", help="Seed a disposable published schedule and mandatory notice")
    args = parser.parse_args()
    for key in list(os.environ):
        if key == "DATABASE_URL" or key.startswith(("SLIOPS_", "MAINTAINX_", "AUTHBRIDGE_", "AWS_")):
            os.environ.pop(key, None)
    from playwright.sync_api import sync_playwright

    from tests.harness import Base, C

    fixture = Base()
    fixture.setUp()
    try:
        fixture.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True}, user="admin")
        if args.ops_fixture:
            fixture.shift(days=-0.25)
            fixture.shift(days=0.25, ops=("op2", "op", "op3"))
            fixture.shift(days=1)
            fixture.create("note", {"type": "Mandatory notice", "body": "Local test only: confirm shift safety briefing.", "assignees": ["op@example.test"], "audience_mode": "selected"}, title="Local acknowledgement test")
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=False, executable_path=os.environ.get("CHROMIUM_PATH") or None)
            context = browser.new_context()

            def route(r):
                req = r.request
                if not req.url.startswith(C["origin"] + "/"):
                    return r.abort()
                headers = {
                    k: v
                    for k, v in req.headers.items()
                    if k.lower() in ("content-type", "origin", "x-sliops-request", "idempotency-key", "cookie")
                }
                headers.update({"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": args.role + "@example.test"})
                res = fixture.client.request(
                    req.method, req.url[len(C["origin"]) :], headers=headers, content=req.post_data_buffer
                )
                r.fulfill(status=res.status_code, headers=dict(res.headers), body=res.content)

            context.route("**/*", route)
            page = context.new_page()
            print("Synthetic local SLIOps preview: " + args.role + ". Close window to stop; temporary records are discarded.")
            page.goto(C["origin"] + "/")
            if not args.watch:
                page.wait_for_event("close", timeout=0)
            else:
                from playwright.sync_api import Error

                stamp = web_stamp()
                pending = False
                print("Watching web/ for changes; open editors defer reload. Python changes require restarting the launcher.")
                while not page.is_closed():
                    try:
                        page.wait_for_timeout(750)
                        current = web_stamp()
                        pending = pending or current != stamp
                        stamp = current
                        if pending and page.evaluate("""() => !document.querySelector('dialog[open], #request-form, #safety-editor, form.entry, [data-section], #doc-form, #generic')"""):
                            page.reload()
                            pending = False
                    except Error:
                        if page.is_closed():
                            break
                        raise
    finally:
        fixture.tearDown()


if __name__ == "__main__":
    main()
