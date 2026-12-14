"""Original seven workflow scenarios, updated for the hardened API."""

import base64
import io
import sqlite3
import unittest

from pypdf import PdfReader

from app.core.db import now
from tests.harness import PG, Base, vendor_fixture


class Core(Base):
    def test_auth_roles_and_notices(self):
        self.assertEqual(self.client.get("/api/me").status_code, 401)
        self.req("GET", "/me", user="nobody", code=403)
        self.req("POST", "/preferences", {"theme": "dark"}, origin=False, code=403)
        self.req("GET", "/admin/audit", user="employee", code=422)
        n = self.create(
            "note",
            {
                "type": "Mandatory notice",
                "body": "Read procedure",
                "assignees": [],
                "audience_mode": "all_operators",
                "confirm_all_operators": True,
            },
        )
        self.assertEqual(self.req("GET", "/notices").json(), [])  # Administrators are never gated.
        self.assertEqual(len(self.req("GET", "/notices", user="op").json()), 1)
        self.req("GET", "/operations/context", user="op", code=428)
        self.req("GET", "/operations/context")
        self.req("POST", f"/notices/{n['id']}/ack", {"revision": 1}, user="op")
        self.req("GET", "/operations/context", user="op")
        self.assertEqual(len(self.req("GET", "/notices", user="op2").json()), 1)
        self.req("POST", f"/notices/{n['id']}/ack", {"revision": 1}, user="op", code=409)
        self.edit(
            n,
            {
                "type": "Mandatory notice",
                "body": "New procedure",
                "assignees": [],
                "audience_mode": "all_operators",
                "confirm_all_operators": True,
            },
            title="Revised",
        )
        self.assertEqual(len(self.req("GET", "/notices", user="op").json()), 1)  # New revision re-gates.

    def test_shift_log_history_export(self):
        p = {
            "location": "loc2",
            "category": "HQ-Preventable",
            "summary": "Event",
            "details": "Observation",
            "start": now(),
            "end": None,
            "assignees": ["op2@example.test", "op3@example.test"],
        }
        r = self.create("shift_log", p, state="submitted", user="op")
        self.req("GET", f"/records/{r['id']}/history", user="employee", code=404)
        r2 = self.edit(r, {**p, "details": "New detail"}, title="Changed", user="op")
        self.edit(r, p, title="Stale", user="op", code=409)
        res = self.req("POST", f"/records/{r['id']}/export", {"format": "json", "revision": 1}, user="op")
        self.assertEqual(res.json()["payload"]["details"], "Observation")
        res = self.req("POST", f"/records/{r['id']}/export", {"format": "pdf", "revision": 1}, user="op")
        self.assertTrue(res.content.startswith(b"%PDF"))
        self.assertIn("Observation", PdfReader(io.BytesIO(res.content)).pages[0].extract_text())
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM exports")["n"], 2)
        self.assertEqual(r2["revision"], 2)
        with self.assertRaises(Exception) as caught:
            with self.db.tx(True) as q:
                q.execute("DELETE FROM revisions")
        self.assertIn("immutable", str(caught.exception))
        if not PG:
            self.assertIsInstance(caught.exception, sqlite3.IntegrityError)

    def test_schedule_handover(self):
        s = self.shift()
        p = self.handover_payload(s["id"])
        h = self.create("handover", p, state="draft", user="op")
        self.req("GET", f"/records/{h['id']}/history", user="op2", code=404)
        h = self.edit(h, p, state="submitted", user="op")
        self.edit(h, p, state="submitted", user="op", code=422)  # Submitted handovers are immutable.
        self.req("GET", f"/records/{h['id']}/history", user="op2")
        self.create("shift", s["payload"], code=422)  # Overlapping published shift.
        self.create("handover", p, state="draft", user="op", code=422)  # One handover per operator per shift.

    def test_coverage_award(self):
        s = self.shift()
        c = self.req("POST", "/coverage", {"shift_id": s["id"], "revision": 1, "reason": "Coverage"}, user="op").json()
        # Any employee may apply (confirmed Job Board intent); the award still requires operator eligibility.
        c = self.req("POST", f"/coverage/{c['id']}/apply", {"revision": 1}, user="employee").json()
        c = self.req("POST", f"/coverage/{c['id']}/apply", {"revision": 2}, user="op4").json()
        self.req("POST", f"/coverage/{c['id']}/award", {"revision": 3, "email": "employee@example.test"}, code=422)
        self.req("POST", f"/coverage/{c['id']}/award", {"revision": 3, "email": "op4@example.test"})
        shift = self.req("GET", f"/records/{s['id']}").json()
        self.assertEqual(shift["payload"]["assignments"][0]["email"], "op4@example.test")

    def test_vendor_sections(self):
        r = self.vendor()
        rid = r["id"]
        self.section(rid, 1, vendor_fixture(1), "employee", code=422, version=1)  # Not the assigned contributor.
        r = self.complete_vendor(rid)
        self.assertEqual(r["payload"]["stage"], "review")
        self.req("POST", f"/vendor/{rid}/transition", {"revision": r["revision"], "action": "approve"}, user="ap", code=422)
        r = self.req("POST", f"/vendor/{rid}/transition", {"revision": r["revision"], "action": "approve"}, user="review").json()
        r = self.req("POST", f"/vendor/{rid}/transition", {"revision": r["revision"], "action": "approve"}, user="ap").json()
        self.assertEqual(r["payload"]["stage"], "pending_erp")
        self.assertEqual(r["payload"]["erp_status"], "unverified")

    def test_pdf_multi_signature(self):
        raw = self.pdf_bytes()
        signers = [
            {"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65},
            {"email": "op2@example.test", "page": 1, "x": 320, "y": 72, "w": 220, "h": 65},
        ]
        r = self.req(
            "POST", "/documents", {"title": "Agreement", "pdf": base64.b64encode(raw).decode(), "signers": signers}, user="legal"
        ).json()
        rid = r["id"]
        self.req("GET", f"/documents/{rid}/pdf", user="employee", code=404)
        self.req("POST", f"/documents/{rid}/sign", {"revision": 1, "field": 0, "consent": True}, user="op2", code=422)
        self.req(
            "POST", f"/documents/{rid}/sign", {"revision": 1, "field": 0, "consent": True}, user="op", code=422
        )  # Not opened yet.
        self.req("GET", f"/documents/{rid}/pdf", user="op")
        r = self.req("POST", f"/documents/{rid}/sign", {"revision": 1, "field": 0, "consent": True}, user="op").json()
        self.assertEqual(r["state"], "published")
        self.req("GET", f"/documents/{rid}/pdf", user="op2")
        r = self.req("POST", f"/documents/{rid}/sign", {"revision": 2, "field": 1, "consent": True}, user="op2").json()
        self.assertEqual(r["state"], "submitted")
        txt = PdfReader(io.BytesIO(self.req("GET", f"/documents/{rid}/pdf", user="op").content)).pages[0].extract_text()
        for expected in ("Op2", "Op", "Test agreement"):
            self.assertIn(expected, txt)

    def test_theme_and_form(self):
        for t in ("light", "dark", "classic"):
            self.req("POST", "/preferences", {"theme": t})
            self.assertEqual(self.req("GET", "/me").json()["theme"], t)
        self.create(
            "form",
            {
                "form_type": "general",
                "fields": {"Subject": "Test", "Description": "Test request", "Requested date": "2026-12-10"},
            },
            state="submitted",
            user="employee",
        )
        self.create("form", {"form_type": "jsa", "fields": {}}, state="submitted", user="employee", code=422)

    def test_request_workspaces_and_maintainx_gate(self):
        from app.maintainx import create_work_order, write_enabled

        self.assertFalse(write_enabled())
        gated = create_work_order({"title": "Pump seal"})
        self.assertEqual(gated["status"], "gated_off")
        wo = self.create(
            "form",
            {
                "form_type": "work_order",
                "location_id": "loc1",
                "fields": {
                    "Location": "Site 1",
                    "Asset": "",
                    "Description": "Replace seal",
                    "Priority": "HIGH",
                    "Work order type": "Corrective",
                    "Classification": "Mechanical",
                    "Assigned team": "",
                    "Missing asset notes": "",
                    "Attachment notes": "",
                },
                "external": {"maintainx_status": "gated_off", "maintainx_wo_id": ""},
            },
            state="submitted",
            user="op",
        )
        self.assertEqual(wo["payload"]["form_type"], "work_order")
        parts = self.create(
            "form",
            {
                "form_type": "parts_request",
                "location_id": "loc1",
                "fields": {
                    "Part number": "P-1",
                    "Description": "Gasket",
                    "Quantity": "2",
                    "Location": "Site 1",
                    "Required by": "2026-12-20",
                    "Priority": "MEDIUM",
                    "Related work order": "",
                    "Serial number": "",
                    "Attachment notes": "",
                },
                "lines": [
                    {"part_number": "P-1", "description": "Gasket", "quantity": "2", "serial_number": ""},
                    {"part_number": "P-2", "description": "Bolt", "quantity": "4", "serial_number": "S1"},
                ],
            },
            state="submitted",
            user="op",
        )
        self.assertEqual(len(parts["payload"]["lines"]), 2)
        self.create(
            "form",
            {
                "form_type": "work_order",
                "fields": {"Location": "Site 1", "Extra": "nope"},
            },
            state="submitted",
            user="op",
            code=422,
        )


if __name__ == "__main__":
    unittest.main()
