"""Explicit deployment operations. No demo seed, automatic reset or production migration of old tables."""

import argparse
import json
import os
import sys

from app.core.db import DB, encode, uid
from app.core.records import audit
from app.main import config_env


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("migrate")
    sub.add_parser("notify-worker")
    sub.add_parser("preflight")
    sub.add_parser("maintainx-sync")
    sub.add_parser("workflow-escalate-due")
    sub.add_parser("verify")
    b = sub.add_parser("bootstrap")
    b.add_argument("--email", required=True)
    b.add_argument("--name", required=True)
    b.add_argument("--subject")
    imp = sub.add_parser("import-locations")
    imp.add_argument("path")
    imp.add_argument("--apply", action="store_true")
    a = p.parse_args()
    db = DB(os.environ.get("DATABASE_URL"))
    if a.cmd == "migrate":
        db.initialize()
        print("Schema migrated to latest version; no legacy tables modified")
        return
    if a.cmd == "verify":
        from app.core.records import verify_integrity

        with db.tx() as q:
            problems = verify_integrity(q)
        for problem in problems:
            print("INTEGRITY", problem)
        print(f"{len(problems)} integrity problem(s)")
        sys.exit(1 if problems else 0)
    if a.cmd == "workflow-escalate-due":
        from app.core.workflow_due import escalate_due

        print(f"{escalate_due(db)} workflow deadlines escalated")
        return
    if a.cmd == "maintainx-sync":
        from app.maintainx import collect

        print(collect(db))  # Read-only fetch; stores an append-only snapshot. No mapping changes.
        return
    if a.cmd == "notify-worker":
        import logging

        from app.core.notifications import run_worker

        logging.basicConfig(level=logging.INFO)
        run_worker(db)
        return
    config = config_env()
    if a.cmd == "bootstrap":
        email = a.email.lower().strip()
        assert email.rsplit("@", 1)[-1] in config["domains"], "Domain must be approved"
        assert config["mode"] != "oidc" or a.subject, "Verified OIDC subject required"
        with db.tx(True) as q:
            if q.one("SELECT email FROM users LIMIT 1"):
                raise SystemExit("Bootstrap allowed only before enrollment; use high-admin UI afterward")
            q.execute(
                "INSERT INTO users(email,name,roles,enabled,subject) VALUES (?,?,?,?,?)",
                (email, a.name, encode(["admin", "employee", "high_admin"]), 1, a.subject),
            )
            audit(q, email, "bootstrap.admin", email)
        print("High administrator enrolled; operator role NOT assigned")
        return
    if a.cmd == "import-locations":
        data = json.load(open(a.path, encoding="utf-8"))
        assert isinstance(data, list) and len(data) <= 10000, "Expected a list of canonical locations"
        names = set()
        ids = set()
        with db.tx(a.apply) as q:
            for r in q.all("SELECT * FROM locations"):
                names.add(r["name"].casefold())
                ids.update((k, v) for k, v in json.loads(r["external_ids"]).items() if v)
            for x in data:
                name = x["name"].strip()
                ext = x["external_ids"]
                assert (
                    name
                    and len(name) <= 200
                    and isinstance(ext, dict)
                    and all(isinstance(k, str) and isinstance(v, str) for k, v in ext.items())
                ), "Invalid mapping"
                assert name.casefold() not in names, "Duplicate name: " + name
                assert not ids.intersection((k, v) for k, v in ext.items() if v), "External ID collision"
                names.add(name.casefold())
                ids.update((k, v) for k, v in ext.items() if v)
                if a.apply:
                    id = uid()
                    q.execute("INSERT INTO locations VALUES (?,?,?,1)", (id, name, encode(ext)))
                    audit(q, "deployment:location-import", "location.import", id, {"name": name, "external_ids": ext})
        print(
            f"{len(data)} location mappings " + ("imported" if a.apply else "validated; no changes (use --apply after approval)")
        )
        return
    failures = []
    with db.tx() as q:
        users = q.all("SELECT * FROM users WHERE enabled=1")
        locations = q.one("SELECT COUNT(*) AS n FROM locations WHERE active=1")["n"]
        ops = [u for u in users if "operator" in json.loads(u["roles"])]
        admins = [u for u in users if "high_admin" in json.loads(u["roles"])]
        for ok, msg in [
            (admins, "No active high administrator"),
            (ops, "No actual operators enrolled"),
            (locations, "No verified active locations"),
            (config.get("bucket"), "Document bucket not configured"),
            (config.get("scanner"), "Document scanning not configured"),
        ]:
            print(
                ("PASS " if ok else "BLOCK ") + msg
                if not ok
                else "PASS " + msg.replace("No ", "").replace("not configured", "configured")
            )
            if not ok:
                failures.append(msg)
        from app.core.records import legacy_review

        for label, ids in legacy_review(q).items():
            if ids:
                print(f"REVIEW {len(ids)} {label.replace('_', ' ')} (left unchanged; decide manually): {', '.join(ids[:20])}")
    import shutil

    print(
        "PASS PDF page preview available"
        if shutil.which("pdftoppm")
        else "REVIEW pdftoppm missing: visual PDF placement disabled"
    )
    print(
        "Manual gates: real SSO, Appgate, PostgreSQL acceptance, S3 integrity, roster/schedule import, security review, backups and rollback. Safety forms publish only with an approval reference. External signing stays off until SLIOPS_EXTERNAL_SIGNING is enabled. Logistics disabled."
    )
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
