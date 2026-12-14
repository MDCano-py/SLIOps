"""Shared test fixture.

By default each test runs on a temporary SQLite database. Set
``SLIOPS_TEST_DATABASE_URL=postgresql://...`` to run the same suite against a real,
disposable PostgreSQL database (the public schema is dropped and recreated per test).
"""

import io
import os
import re
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient
from reportlab.pdfgen import canvas

from app.catalog import HANDOVER, Policy
from app.core.db import DB, encode
from app.main import create_app
from app.pdfs import Objects

C = {
    "mode": "header",
    "origin": "https://sliops.test",
    "secret": "x" * 40,
    "bridge_secret": "b" * 40,
    "domains": ["example.test"],
    "logout": "",
    "pdf_preview_command": shutil.which("pdftoppm")
    or (sys.executable, str(Path(__file__).with_name("render_preview.py").resolve())),
}
PG = os.environ.get("SLIOPS_TEST_DATABASE_URL")
USERS = [
    ("admin", ["employee", "high_admin", "admin"]),
    ("sup", ["employee", "supervisor"]),
    ("op", ["employee", "operator"]),
    ("op2", ["employee", "operator"]),
    ("op3", ["employee", "operator"]),
    ("op4", ["employee", "operator"]),
    ("employee", ["employee"]),
    ("employee2", ["employee"]),
    ("review", ["employee", "vendor_reviewer"]),
    ("ap", ["employee", "ap"]),
    ("legal", ["employee", "legal"]),
]


def vendor_fixture(i):
    """Valid structured values for vendor section i (test data only)."""
    from app.vendor_fields import blank

    values = [
        {
            "company": "Vendor",
            "contact_name": "Test contact",
            "contact_email": "contact@example.test",
            "service": "Test service",
            "msa_required": "no",
            "nda_required": "no",
        },
        {"street": "1 Test street", "city": "Test city", "state": "TX", "zip": "00000"},
        {"same_as_physical": "yes"},
        {"ap_name": "Test AP", "ap_email": "ap@example.test", "tax_id": "00-0000000"},
    ]
    return {**blank(i), **values[i]}


def reset_pg(url):
    """Drop and recreate the public schema of a DISPOSABLE test database.

    Requires a dedicated local test instance, strict test database name, and explicit opt-in.
    Never point this at staging or production, even if their names contain "test".
    """
    import psycopg
    from psycopg.conninfo import conninfo_to_dict

    settings = conninfo_to_dict(url)
    name = settings.get("dbname", "")
    host = settings.get("host", "")
    hostaddr = settings.get("hostaddr", "")
    local = host in ("localhost", "127.0.0.1", "::1") or host.startswith("/")
    if not (
        re.fullmatch(r"sliops_test(?:_[A-Za-z0-9]+)?", name)
        and local
        and hostaddr in ("", "127.0.0.1", "::1")
        and os.environ.get("SLIOPS_ALLOW_TEST_SCHEMA_RESET") == "1"
    ):
        raise RuntimeError(
            "Refusing destructive reset: use a dedicated local sliops_test[_suffix] database, explicit local host, restricted test credentials and SLIOPS_ALLOW_TEST_SCHEMA_RESET=1"
        )

    with psycopg.connect(url, autocommit=True) as con:
        con.execute("DROP SCHEMA IF EXISTS public CASCADE")
        con.execute("CREATE SCHEMA public")


class Base(unittest.TestCase):
    policy_env: dict = {}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        if PG:
            reset_pg(PG)
            self.db = DB(PG, pool_size=8)
        else:
            self.db = DB(test_path=self.tmp.name + "/test.db")
        self.db.initialize()
        self.objects = Objects(C, self.tmp.name + "/objects")
        self.policy = Policy(self.policy_env)
        self.app = create_app(self.db, C, self.objects, self.policy)
        self.client = TestClient(self.app, base_url=C["origin"], raise_server_exceptions=False)
        with self.db.tx(True) as q:
            for user, roles in USERS:
                q.execute(
                    "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)",
                    (user + "@example.test", user.title(), encode(roles)),
                )
            for i in range(1, 5):
                q.execute("INSERT INTO locations VALUES (?,?,?,1)", (f"loc{i}", f"Test Location {i}", "{}"))

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.tmp.cleanup()

    # ------------------------------------------------------------------ helpers
    def req(self, method, path, body=None, user="admin", code=200, origin=True, headers=None):
        h = {
            "x-authbridge-secret": C["bridge_secret"],
            "x-authbridge-email": user + "@example.test",
            "x-sliops-request": "1",
            "origin": C["origin"] if origin else "https://bad.test",
            **(headers or {}),
        }
        r = self.client.request(method, "/api" + path, json=body, headers=h)
        self.assertEqual(r.status_code, code, f"{method} {path}: {r.text[:800]}")
        return r

    def create(self, kind, payload, title="Test record", state="published", user="admin", code=200, headers=None):
        return self.req(
            "POST", "/records", dict(kind=kind, title=title, payload=payload, state=state), user, code, headers=headers
        ).json()

    def edit(self, r, payload=None, state=None, user="admin", code=200, title=None):
        body = dict(
            kind=r["kind"],
            title=title or r["title"],
            payload=payload or r["payload"],
            state=state or r["state"],
            revision=r["revision"],
        )
        return self.req("PUT", f"/records/{r['id']}", body, user, code).json()

    def items(self, path, user="admin"):
        return self.req("GET", path, user=user).json()["items"]

    def shift_payload(self, ops=("op", "op2", "op3"), days=1):
        start = datetime.now(timezone.utc) + timedelta(days=days)
        return {
            "start": start.isoformat(),
            "end": (start + timedelta(hours=12)).isoformat(),
            "shift_type": "Day",
            "assignments": [{"email": f"{o}@example.test", "locations": [f"loc{i + 1}"]} for i, o in enumerate(ops)],
        }

    def shift(self, **kw):
        return self.create("shift", self.shift_payload(**kw))

    def handover_payload(self, shift_id):
        return {
            "shift_id": shift_id,
            "sections": {k: ("Test notes" if k == "General notes" else "") for k in HANDOVER},
            "work_orders": [{"wo_number": "123", "description": "Review", "maintainx_wo_id": ""}],
            "unit_conditions": [],
        }

    def vendor(self, owners=("employee", "op", "op2", "op3"), reviewer="review", ap="ap", user="employee", code=200):
        return self.req(
            "POST",
            "/vendor",
            {
                "title": "Vendor",
                "owners": [o + "@example.test" for o in owners],
                "reviewer": reviewer + "@example.test",
                "ap": ap + "@example.test",
            },
            user,
            code,
        ).json()

    def section(self, rid, index, value, user, submit=True, code=200, version=None):
        if version is None:
            version = self.req("GET", f"/records/{rid}", user=user).json()["payload"]["sections"][index]["version"]
        return self.req(
            "POST",
            f"/vendor/{rid}/section",
            {"index": index, "section_version": version, "value": value, "submit": submit},
            user,
            code,
        ).json()

    def complete_vendor(self, rid, owners=("employee", "op", "op2", "op3")):
        r = None
        for i, user in enumerate(owners):
            r = self.section(rid, i, vendor_fixture(i), user)
        return r

    @staticmethod
    def pdf_bytes(text="Test agreement"):
        b = io.BytesIO()
        c = canvas.Canvas(b)
        c.drawString(70, 700, text)
        c.save()
        return b.getvalue()
