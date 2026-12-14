"""Regression coverage for the December workspace review. No external dependencies."""

import base64
import io
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from openpyxl import load_workbook
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NullObject, NumberObject

from app.maintainx import persist
from app.pdfs import validate_pdf
from app.schedule_import import COLUMNS
from tests.harness import Base, vendor_fixture


class WorkspaceRepair(Base):
    def test_first_sync_uses_documented_paths_and_preserves_previous_data_after_failure(self):
        import os
        from unittest.mock import patch

        import httpx

        from app.maintainx import collect, inventory

        client = httpx.Client
        requests = []
        fail = False

        def reply(req):
            self.assertEqual(req.headers.get("x-organization-id"), "101")
            self.assertEqual(req.headers.get("authorization"), "Bearer fixture")
            requests.append(req.url.path)
            if req.url.path == "/v1/locations":
                return httpx.Response(200, json={"locations": [{"id": 1, "name": "Site A"}]})
            if req.url.path == "/v1/assets":
                return httpx.Response(200, json={"assets": [{"id": 2, "name": "Asset A", "locationId": 1}]})
            self.assertEqual(req.url.path, "/v1/workorders")
            if fail:
                return httpx.Response(403)
            if req.url.params.get("cursor") == "two":
                return httpx.Response(200, json={"workOrders": [{"id": 4}]})
            return httpx.Response(200, json={"workOrders": [{"id": 3}], "nextCursor": "two"})

        def factory(**kw):
            return client(transport=httpx.MockTransport(reply), **kw)

        with (
            patch.dict(os.environ, {"MAINTAINX_API_KEY": "fixture", "MAINTAINX_ORG_ID": "101"}),
            patch("app.maintainx.httpx.Client", factory),
        ):
            result = collect(self.db)
            self.assertEqual(requests, ["/v1/locations", "/v1/assets", "/v1/workorders", "/v1/workorders"])
            self.assertEqual(result["workOrders"], 2)
            fail = True
            with self.assertRaises(RuntimeError):
                collect(self.db)
            with self.db.tx() as q:
                run, _, _, orders = inventory(q)
                self.assertEqual(run["id"], result["run_id"])
                self.assertEqual(set(orders), {"3", "4"})
            self.assertEqual(self.req("GET", "/integrations/maintainx").json()["sync_status"]["status"], "failed")

    def test_pending_employee_can_have_roles_before_company_link(self):
        from unittest.mock import patch

        from app.auth import Identity
        from tests.harness import C

        with self.db.tx(True) as q:
            q.execute("UPDATE users SET subject=? WHERE email=?", ("tester-admin", "admin@example.test"))
        with patch.dict(C, {"mode": "oidc"}):

            def auth(who, subject):
                cookie = Identity(C).signed({"email": who + "@example.test", "sub": subject}, 120)
                return {"cookie": "__Host-sliops-session=" + cookie}

            admin = auth("admin", "tester-admin")
            body = {"name": "New person", "email": "new@example.test", "roles": ["employee", "operator"], "enabled": True}
            saved = self.req("POST", "/admin/users", body, headers=admin).json()
            self.assertTrue(saved["pending_link"])
            self.req("GET", "/me", headers=auth("new", "tester-new"), code=403)
            self.req("POST", "/admin/users", dict(body, subject="tester-new"), headers=admin)
            self.req("GET", "/me", headers=auth("new", "other"), code=403)
            self.assertCountEqual(self.req("GET", "/me", headers=auth("new", "tester-new")).json()["roles"], body["roles"])

    def test_local_pdf_renderer_without_system_poppler(self):
        import sys
        from pathlib import Path

        from app.pdfs import preview_page

        result = preview_page(
            self.pdf_bytes(),
            1,
            self.objects.scan,
            command=(sys.executable, str(Path(__file__).with_name("render_preview.py").resolve())),
        )
        self.assertTrue(base64.b64decode(result["png"]).startswith(b"\x89PNG"))

    def test_assigned_company_owner_and_creator_are_independent(self):
        case = self.vendor(owners=("employee2", "op", "op2", "op3"))
        self.assertEqual(case["owner"], "employee@example.test")
        first = case["payload"]["sections"][0]
        self.assertEqual(first["owner"], "employee2@example.test")
        self.assertTrue(first["restricted"])
        self.section(case["id"], 0, vendor_fixture(0), "employee", code=422)
        self.section(case["id"], 0, vendor_fixture(0), "employee2")
        result = self.req("GET", "/records/" + case["id"], user="employee").json()
        self.assertTrue(result["payload"]["sections"][0]["restricted"])
        self.assertEqual(result["payload"]["sections"][0]["submitted_by"], "employee2@example.test")
        self.assertTrue(any(n["record_id"] == case["id"] for n in self.req("GET", "/notifications", user="employee2").json()))
        for role in ("review", "ap"):
            self.vendor(owners=("employee2", "op", "op2", "op3"), user=role, code=422)

    def test_discovery_requires_review_and_keeps_inherited_equipment(self):
        sample = dict(
            locations=[dict(id="A", name="Station"), dict(id="B", name="Building", parentId="A")],
            assets=[dict(id="1", name="Unit", locationId="B"), dict(id="2", name="Pump", parentId="1")],
            workOrders=[],
        )
        persist(self.db, "default", sample)
        x = self.req("GET", "/integrations/maintainx").json()
        body = {"maintainx_id": "A", "approve": True, "snapshot": x["snapshot"]["id"]}
        path = "/admin/locations/link-maintainx"
        self.req("POST", path, body, user="op", code=422)
        self.req("POST", path, dict(body, approve=False), code=422)
        self.req("POST", path, dict(body, snapshot="older"), code=422)
        self.req("POST", path, dict(body, maintainx_id="not-found"), code=422)
        self.assertEqual(len(self.req("GET", "/catalog", user="op").json()["locations"]), 4)
        site = self.req("POST", path, body).json()["id"]
        self.req("POST", path, dict(body, site_id="loc1"), code=422)
        self.assertEqual(len(self.req("GET", "/catalog", user="op").json()["locations"]), 5)

        def paths():
            return {r["id"]: r["path"] for r in self.req("GET", "/operations/assets/" + site, user="op").json()["assets"]}

        self.assertEqual(paths()["2"], "Unit / Pump")
        sample["assets"][1]["name"] = "Pump 03"
        import time

        time.sleep(0.01)
        persist(self.db, "default", sample)
        self.assertEqual(paths()["2"], "Unit / Pump 03")
        x = self.req("GET", "/integrations/maintainx").json()
        self.req("POST", path, dict(body, site_id="loc1", maintainx_id="B", snapshot=x["snapshot"]["id"]))
        self.assertEqual(paths(), {})
        self.assertEqual(len(self.req("GET", "/operations/assets/loc1", user="op").json()["assets"]), 2)

    def test_template_matches_importer(self):
        self.req("GET", "/schedule/template", user="op", code=422)
        csv = self.req("GET", "/schedule/template?format=csv", user="sup").content.decode()
        self.assertEqual(csv.strip().split(","), COLUMNS)
        workbook = self.req("GET", "/schedule/template", user="sup").content
        wb = load_workbook(io.BytesIO(workbook))
        ws = wb.active
        self.assertEqual([c.value for c in ws[1]], COLUMNS)
        self.assertEqual(len(ws.data_validations.dataValidation), 4)
        for rule in ws.data_validations.dataValidation:
            self.assertEqual(list(wb.defined_names[rule.formula1].destinations)[0][0], "Directory")
        self.assertIn("op@example.test", [c.value for c in wb["Directory"]["A"]])
        date = (datetime.now(timezone.utc) + timedelta(days=10)).date()
        for i, person in enumerate(("op", "op2", "op3"), 1):
            for j, value in enumerate(
                [person + "@example.test", "", f"Test Location {i}", date, "18:00", "06:00", "Operator", "Night", ""], 1
            ):
                ws.cell(i + 1, j, value)
        out = io.BytesIO()
        wb.save(out)
        data = {"xlsx": base64.b64encode(out.getvalue()).decode(), "include_duties": True}
        result = self.req("POST", "/schedule/import", data, user="sup").json()
        self.assertEqual(result["count"], 1)
        self.assertEqual(len(result["shifts"][0]["assignments"]), 3)
        self.req("POST", "/schedule/import", dict(data, publish=True, fingerprint=result["fingerprint"]), user="sup")

    def test_shift_draft_preparer_and_submitter_survive_edits(self):
        p = {
            "location": "",
            "summary": "",
            "details": "Early draft",
            "category": "Operations",
            "start": "2026-12-10T09:00:00Z",
            "assignees": ["op2@example.test"],
            "prepared_by": {"name": "Wrong"},
            "submitted_by": {"name": "Wrong"},
        }
        r = self.create("shift_log", p, user="op", state="draft")
        self.assertEqual(r["payload"]["prepared_by"]["name"], "Op")
        self.assertNotIn("submitted_by", r["payload"])
        self.assertEqual(self.req("GET", "/notifications", user="op2").json(), [])
        self.edit(r, p, "submitted", user="op", code=422)
        with self.db.tx(True) as q:
            q.execute("UPDATE users SET name=? WHERE email=?", ("Renamed", "op@example.test"))
        p.update(location="loc1", summary="Event")
        sent = self.edit(r, p, "submitted", user="op")
        self.assertEqual(sent["payload"]["prepared_by"]["name"], "Op")
        self.assertEqual(sent["payload"]["submitted_by"]["name"], "Renamed")
        changed = self.edit(sent, p, "submitted", user="sup")
        self.assertEqual(sent["payload"]["submitted_by"], changed["payload"]["submitted_by"])
        self.assertEqual(self.req("GET", f"/records/{r['id']}/history", user="op").json()[0]["actor"], "sup@example.test")

    def test_manager_edits_roles_without_rebinding_sign_in(self):
        with self.db.tx(True) as q:
            q.execute("UPDATE users SET subject=? WHERE email=?", ("original-link", "op@example.test"))
        body = dict(email="op@example.test", name="Operator", roles=["employee", "operator", "supervisor"])
        self.req("POST", "/admin/users", body)
        self.req("POST", "/admin/users", dict(body, subject="new-link"), code=422)
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT subject FROM users WHERE email=?", ("op@example.test",))["subject"], "original-link")
        u = next(row for row in self.req("GET", "/admin/users").json() if row["email"] == body["email"])
        self.assertNotIn("subject", u)
        self.assertCountEqual(u["roles"], body["roles"])

    def test_reference_is_available_but_not_a_permit(self):
        defs = self.req("GET", "/safety-forms/reference", user="employee").json()
        self.assertEqual(set(defs), {"swp", "jsa_lite", "jsa_full", "bol"})
        self.assertIn("permit_header", [s["key"] for s in defs["swp"]["sections"]])
        self.req("POST", "/safety-forms", {"schema_id": "reference-swp", "values": {}}, user="employee", code=422)
        for _ in range(2):
            result = self.req("POST", "/safety-forms/schemas/import-recovered", {}).json()
            self.assertEqual(len(result["items"]), 4)
        self.assertEqual(len(self.req("GET", "/safety-forms/schemas").json()["items"]), 4)
        self.assertFalse(self.req("GET", "/catalog", user="employee").json()["safety_schemas"])

    def test_pdf_destination_is_a_view_and_action_dictionaries_are_refused(self):
        writer = PdfWriter()
        page = writer.add_blank_page(612, 792)
        writer.root_object[NameObject("/OpenAction")] = ArrayObject(
            [page.indirect_reference, NameObject("/XYZ"), NullObject(), NullObject(), NumberObject(0)]
        )

        def pdf():
            buf = io.BytesIO()
            writer.write(buf)
            return buf.getvalue()

        signer = dict(email="employee@example.test", page=1, x=20, y=40, w=200, h=65)
        self.assertEqual(len(validate_pdf(pdf(), [signer])), 1)
        with self.assertRaises(HTTPException) as overlapping:
            validate_pdf(pdf(), [signer, signer])
        self.assertIn("overlap", overlapping.exception.detail)
        writer.root_object[NameObject("/OpenAction")] = DictionaryObject({NameObject("/S"): NameObject("/GoTo")})
        with self.assertRaises(HTTPException) as active:
            validate_pdf(pdf(), [])
        self.assertIn("opening action", active.exception.detail)
