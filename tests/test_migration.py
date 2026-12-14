"""A database created by the SLIOps 2.0 build upgrades in place without data loss."""

import tempfile
import unittest

from app.core import schema
from app.core.db import DB, encode, now
from tests.harness import PG, reset_pg


class Migration(unittest.TestCase):
    def test_upgrade_from_2_0_schema(self):
        tmp = tempfile.TemporaryDirectory()
        if PG:
            reset_pg(PG)
            db = DB(PG)
        else:
            db = DB(test_path=tmp.name + "/legacy.db")
        # Exactly what the 2.0 build created: v1 tables, no schema_migrations table.
        with db.tx(True) as q:
            schema.m1(q)
            q.execute(
                "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", ("op@example.test", "Op", encode(["operator"]))
            )
            q.execute("INSERT INTO locations VALUES (?,?,?,1)", ("loc1", "Site", "{}"))
            payload = {
                "start": now(),
                "end": "2999-01-01T00:00:00.000+00:00",
                "shift_type": "Day",
                "assignments": [{"email": "op@example.test", "locations": ["loc1"]}],
            }
            q.execute(
                "INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    "s1",
                    "shift",
                    "Legacy shift",
                    "op@example.test",
                    1,
                    "published",
                    encode(payload),
                    encode(["op@example.test"]),
                    now(),
                    now(),
                ),
            )
            q.execute("INSERT INTO notifications VALUES (?,?,?,?,?,NULL)", ("n1", "op@example.test", "s1", "Legacy", now()))
        db.initialize()
        db.initialize()  # Idempotent.
        with db.tx() as q:
            self.assertEqual(
                [r["version"] for r in q.all("SELECT version FROM schema_migrations ORDER BY version")], [1, 2, 3, 4, 5]
            )
            self.assertEqual(
                q.one("SELECT email,location_id,published FROM shift_assignments WHERE shift_id='s1'"),
                {"email": "op@example.test", "location_id": "loc1", "published": 1},
            )
            self.assertEqual(q.one("SELECT message FROM notifications WHERE id='n1'")["message"], "Legacy")
        db.close()
        tmp.cleanup()

    def test_upgrade_from_2_1_schema(self):
        """A 2.1 database (migrations 1-2 applied, notification queued) gains migration 3 only."""
        from unittest import mock

        tmp = tempfile.TemporaryDirectory()
        if PG:
            reset_pg(PG)
            db = DB(PG)
        else:
            db = DB(test_path=tmp.name + "/v21.db")
        with mock.patch.object(schema, "MIGRATIONS", schema.MIGRATIONS[:2]):
            db.initialize()
        with db.tx(True) as q:
            q.execute(
                "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", ("op@example.test", "Op", encode(["operator"]))
            )
            q.execute(
                "INSERT INTO notifications (id,email,record_id,message,created) VALUES (?,?,?,?,?)",
                ("n1", "op@example.test", "r", "m", now()),
            )
            q.execute(
                "INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                ("o1", "n1", "op@example.test", "email", "{}", "pending", 0, now(), now(), None, None),
            )
        db.initialize()
        with db.tx() as q:
            self.assertEqual(
                [r["version"] for r in q.all("SELECT version FROM schema_migrations ORDER BY version")], [1, 2, 3, 4, 5]
            )
            self.assertEqual(
                q.one("SELECT status,claimed_until FROM outbox WHERE id='o1'"), {"status": "pending", "claimed_until": None}
            )
        db.close()
        tmp.cleanup()

    def test_upgrade_from_2_0_corrective_schema(self):
        """A staging database created by the 2.0 Corrective build upgrades in place and keeps working."""
        from pathlib import Path

        from fastapi.testclient import TestClient

        from app.catalog import Policy
        from app.main import create_app
        from app.pdfs import Objects
        from tests.harness import C, vendor_fixture

        tmp = tempfile.TemporaryDirectory()
        if PG:
            reset_pg(PG)
            db = DB(PG)
        else:
            db = DB(test_path=tmp.name + "/corrective.db")
        ddl = Path(__file__).with_name("fixtures").joinpath("corrective_2_0_schema.sql").read_text()
        with db.tx(True) as q:
            for sql in ddl.split(";"):
                body = "\n".join(line for line in sql.splitlines() if not line.startswith("--"))
                if body.strip():
                    q.execute(body)
            schema._immutable(
                q,
                (
                    "audit",
                    "revisions",
                    "exports",
                    "events",
                    "sop_ack",
                    "handover_ack",
                    "mx_runs",
                    "mx_entities",
                    "event_receipts",
                ),
            )
            for user, roles in [
                ("employee", ["employee"]),
                ("op", ["operator"]),
                ("op2", ["operator"]),
                ("op3", ["operator"]),
                ("review", ["vendor_reviewer"]),
                ("ap", ["ap"]),
            ]:
                q.execute(
                    "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", (f"{user}@example.test", user, encode(roles))
                )
            sections = [
                {
                    "label": label,
                    "owner": f"{o}@example.test",
                    "value": vendor_fixture(i) if i else {**vendor_fixture(0), "company": "Legacy"},
                    "submitted_by": None,
                    "submitted_at": None,
                    "version": 3,
                }
                for i, (label, o) in enumerate(zip(["A", "B", "C", "D"], ["employee", "op", "op2", "op3"]))
            ]
            payload = {
                "schema_version": 2,
                "sections": sections,
                "reviewer": "review@example.test",
                "ap": "ap@example.test",
                "stage": "contributors",
                "erp_status": "unverified",
            }
            audience = [s["owner"] for s in sections] + ["review@example.test", "ap@example.test"]
            q.execute(
                "INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    "v1",
                    "vendor",
                    "Legacy",
                    "employee@example.test",
                    7,
                    "draft",
                    encode(payload),
                    encode(sorted(audience)),
                    now(),
                    now(),
                ),
            )
            q.execute("INSERT INTO events VALUES (?,?,?,?,?,?)", ("e1", now(), "vendor", "v1", 7, "{}"))
            q.execute("INSERT INTO event_receipts VALUES (?,?,?)", ("uns", "e1", now()))
        db.initialize()
        with db.tx() as q:
            self.assertEqual(
                [r["version"] for r in q.all("SELECT version FROM schema_migrations ORDER BY version")], [1, 2, 3, 4, 5]
            )
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM vendor_sections WHERE record_id='v1'")["n"], 4)
            self.assertEqual(q.one("SELECT consumer FROM event_receipts")["consumer"], "uns")
        client = TestClient(create_app(db, C, Objects(C, tmp.name + "/objects"), Policy({})), base_url=C["origin"])
        h = {
            "x-authbridge-secret": C["bridge_secret"],
            "x-authbridge-email": "op@example.test",
            "x-sliops-request": "1",
            "origin": C["origin"],
        }
        r = client.post(
            "/api/vendor/v1/section",
            json={"index": 1, "section_version": 3, "value": vendor_fixture(1), "submit": True},
            headers=h,
        )
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["payload"]["sections"][1]["version"], 4)
        client.close()
        db.close()
        tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
