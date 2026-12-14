"""Manual local UI preview, using only the disposable test harness and synthetic data.
Run on your own workstation, never deploy this module to a server.
"""

import argparse
import os


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--role",
        default="admin",
        choices=["admin", "sup", "op", "op2", "op3", "op4", "employee", "employee2", "review", "ap", "legal"],
    )
    args = parser.parse_args()
    for key in list(os.environ):
        if key == "DATABASE_URL" or key.startswith(("SLIOPS_", "MAINTAINX_", "AUTHBRIDGE_", "AWS_")):
            os.environ.pop(key, None)
    from playwright.sync_api import sync_playwright

    from tests.harness import Base, C

    fixture = Base()
    fixture.setUp()
    try:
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
            page.wait_for_event("close", timeout=0)
    finally:
        fixture.tearDown()


if __name__ == "__main__":
    main()
