"""Deployment packaging, compatibility gates, checksum activation and UI rollback."""

from __future__ import annotations

import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path

from app.deploy_packaging import (
    build_backend_package,
    build_ui_package,
    extract_and_activate_ui,
    rewrite_asset_refs,
    rollback_ui,
)
from app.release_info import API_COMPAT_VERSION, validate_ui_tree

ROOT = Path(__file__).resolve().parents[1]


class DeployPackagingTests(unittest.TestCase):
    def test_rewrite_asset_refs_versioned_and_idempotent(self):
        html = '<script src="/assets/core.js"></script><link href="/assets/theme.css">'
        out = rewrite_asset_refs(html, "/assets/releases/r1/")
        self.assertIn("/assets/releases/r1/core.js", out)
        self.assertIn("/assets/releases/r1/theme.css", out)
        again = rewrite_asset_refs(out, "/assets/releases/r1/")
        self.assertEqual(out, again)

    def test_ui_package_checksum_activate_and_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            releases = Path(tmp) / "releases"
            a = build_ui_package(release_id="rel-a", commit="aaa111", out_dir=out)
            b = build_ui_package(release_id="rel-b", commit="bbb222", out_dir=out)
            zip_a = out / a["artifact"]
            zip_b = out / b["artifact"]
            self.assertEqual(len(a["sha256"]), 64)

            with self.assertRaises(ValueError):
                extract_and_activate_ui(zip_a, releases, expected_sha256="0" * 64)

            ma = extract_and_activate_ui(zip_a, releases, expected_sha256=a["sha256"])
            self.assertEqual(ma["release_id"], "rel-a")
            current = releases / "current"
            self.assertTrue((current / "index.html").is_file())
            index = (current / "index.html").read_text(encoding="utf-8")
            self.assertIn("/assets/releases/rel-a/", index)

            extract_and_activate_ui(zip_b, releases, expected_sha256=b["sha256"])
            self.assertIn("/assets/releases/rel-b/", (releases / "current" / "index.html").read_text(encoding="utf-8"))

            rb = rollback_ui(releases, "rel-a")
            self.assertEqual(rb["release_id"], "rel-a")
            self.assertIn("/assets/releases/rel-a/", (releases / "current" / "index.html").read_text(encoding="utf-8"))

    def test_ui_rejects_backend_and_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            dirty = Path(tmp) / "web"
            shutil.copytree(ROOT / "web", dirty)
            (dirty / "evil.py").write_text("print('no')\n", encoding="utf-8")
            (dirty / ".env").write_text("SECRET=1\n", encoding="utf-8")
            errors = validate_ui_tree(dirty)
            self.assertTrue(any("evil.py" in e or "forbidden" in e for e in errors))
            out = Path(tmp) / "out"
            with self.assertRaises(ValueError):
                build_ui_package(source_web=dirty, release_id="bad", commit="c", out_dir=out)

    def test_backend_package_excludes_env_and_includes_app(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            info = build_backend_package(release_id="be1", commit="ccc333", out_dir=out, include_web_fallback=False)
            zpath = out / info["artifact"]
            with zipfile.ZipFile(zpath) as zf:
                names = zf.namelist()
            self.assertTrue(any(n.endswith("app/main.py") or n.endswith("app\\main.py") or "/app/main.py" in n for n in names))
            self.assertFalse(any(n.endswith(".env") for n in names))
            self.assertFalse(any("/web/" in n.replace("\\", "/") for n in names))
            self.assertEqual(info["api_compat"], API_COMPAT_VERSION)

    def test_health_release_metadata_shape(self):
        from fastapi.testclient import TestClient

        from app.catalog import Policy
        from app.core.db import DB
        from app.main import create_app
        from app.pdfs import Objects

        with tempfile.TemporaryDirectory() as tmp:
            db = DB(test_path=str(Path(tmp) / "t.db"))
            db.initialize()
            cfg = {
                "mode": "header",
                "origin": "https://example.test",
                "secret": "s" * 40,
                "bridge_secret": "b" * 40,
                "domains": ["example.test"],
                "logout": "",
                "bucket": "bucket",
                "scanner": "true",
                "pdf_preview_command": "pdftoppm",
            }
            app = create_app(db, cfg, Objects(cfg, str(Path(tmp) / "obj")), Policy({}))
            client = TestClient(app)
            health = client.get("/health").json()
            self.assertIn(health["status"], ("ok", "degraded"))
            self.assertEqual(health["logistics"], "disabled")
            self.assertEqual(health["api_compat"], API_COMPAT_VERSION)
            self.assertIsInstance(health["schema_version"], int)
            self.assertIn("frontend", health)
            self.assertIn("backend", health)
            release = client.get("/api/release").json()
            self.assertEqual(release["service"], "sliops-next")
            self.assertIn("schema_version", release)

    def test_interrupted_transfer_partial_cleaned(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            releases = Path(tmp) / "releases"
            info = build_ui_package(release_id="rel-c", commit="ddd", out_dir=out)
            # Simulate leftover partial from a prior interrupted extract.
            partial = releases / f".partial-rel-c-99999"
            partial.mkdir(parents=True)
            (partial / "junk").write_text("x", encoding="utf-8")
            extract_and_activate_ui(out / info["artifact"], releases, expected_sha256=info["sha256"])
            self.assertFalse(partial.exists())
            self.assertTrue((releases / "rel-c" / "release.manifest.json").is_file())


if __name__ == "__main__":
    unittest.main()
