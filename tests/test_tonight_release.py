"""Independent release audit regressions (no network or production access)."""

import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.db import DB
from app.main import create_app
from app.pdfs import Objects
from tests.harness import C


class TonightRelease(unittest.TestCase):
    def test_unmigrated_database_fails_health(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = DB(test_path=str(Path(tmp) / "missing.db"))
            with TestClient(create_app(db, C, Objects(C, tmp + "/objects"))) as client:
                self.assertEqual(client.get("/health").status_code, 503)

    def test_behind_schema_fails_health(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = DB(test_path=str(Path(tmp) / "old.db")).initialize()
            with db.tx(True) as q:
                q.execute("DELETE FROM schema_migrations WHERE version=5")
            with TestClient(create_app(db, C, Objects(C, tmp + "/objects"))) as client:
                self.assertEqual(client.get("/health").status_code, 503)

    def test_runtime_grants_cover_new_tables(self):
        script = (Path(__file__).resolve().parents[1] / "deploy/runtime-grants.sql").read_text()
        for table in (
            "form_schemas",
            "external_invitations",
            "external_deliveries",
            "external_evidence",
            "mx_sync_status",
            "bc_observations",
            "migration_batches",
            "migration_rows",
            "schema_migrations",
        ):
            self.assertIn(table, script)
