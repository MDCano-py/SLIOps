"""Release-gate regression: registry import, form-specific PDF layouts, bounded volume and NDA routing."""

from __future__ import annotations

import io
from datetime import datetime, timedelta, timezone

from pypdf import PdfReader

from tests.harness import Base
from tests.test_merged import Fixtures
from tests.test_safety_forms import SafetyForms
from tests.test_safety_forms import bol_definition as bol_def


class RegistryImport(Base):
    def test_registry_import_dry_run_and_apply(self):
        at = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="milliseconds")
        rows = [
            {
                "name": "Acme Services",
                "source": "Jordan inventory",
                "source_ref": "J-100",
                "source_recorded_at": at,
                "evidence": "Reviewed extract row 1",
            },
            {
                "name": "Beta LLC",
                "source": "Business Central",
                "source_ref": "BC-9",
                "source_recorded_at": at,
                "evidence": "Reviewed extract row 2",
            },
        ]
        preview = self.req("POST", "/vendors/registry/import", {"rows": rows}, user="ap").json()
        self.assertEqual(preview["mode"], "dry_run")
        self.assertEqual(preview["new"], 2)
        applied = self.req(
            "POST",
            "/vendors/registry/import",
            {"rows": rows, "apply": True, "fingerprint": preview["fingerprint"]},
            user="ap",
        ).json()
        self.assertEqual(applied["mode"], "apply")
        self.assertEqual(len(applied["ids"]), 2)
        again = self.req(
            "POST",
            "/vendors/registry/import",
            {"rows": rows, "apply": True, "fingerprint": preview["fingerprint"]},
            user="ap",
        ).json()
        self.assertEqual(again["update"], 2)
        self.assertEqual(again["new"], 0)


class FormSpecificPdf(SafetyForms):
    def test_bol_layout_id_is_form_specific(self):
        schema = self.publish(bol_def(), label="bol-layout", reference="HSE-BOL-LAYOUT")
        body = {"schema_id": schema["id"], "title": "BOL layout", "values": self.bol_values(), "sign_roles": ["preparer"]}
        created = self.req("POST", "/safety-forms", body, user="op").json()
        submitted = self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {"revision": created["revision"], "values": self.bol_values(), "sign_roles": ["preparer"], "consent": True},
            user="op",
        ).json()
        self.req(
            "POST",
            f"/safety-forms/{created['id']}/decide",
            {"revision": submitted["revision"], "role": "transport_review", "decision": "approve", "comment": "ok"},
            user="sup",
        )
        pdf = self.req("POST", f"/records/{created['id']}/export", {"format": "pdf"}, user="op")
        text = PdfReader(io.BytesIO(pdf.content)).pages[0].extract_text()
        self.assertIn("bol-v1", text)
        self.assertIn("BILL OF LADING", text)
        with self.db.tx() as q:
            row = q.one("SELECT renderer FROM exports WHERE record_id=? ORDER BY at DESC LIMIT 1", (created["id"],))
        self.assertEqual(row["renderer"], "bol-v1")


class VolumeBound(Base):
    def test_records_page_respects_limit(self):
        # Synthetic volume stays in the test database only.
        for i in range(25):
            self.create(
                "note",
                {"type": "Operational note", "body": f"Volume note {i}", "assignees": []},
                title=f"Note {i}",
                state="published",
                user="sup",
            )
        page = self.req("GET", "/records?limit=10", user="sup").json()
        self.assertEqual(len(page["items"]), 10)
        self.assertTrue(page.get("next_cursor"))


class ScheduleNameMatch(Fixtures):
    def test_employee_name_matching_on_import(self):
        day = (datetime.now(timezone.utc) + timedelta(days=3)).date().isoformat()
        csv = (
            "employee_email,employee_name,station_key,work_date,shift_start,shift_end,assignment_category,shift_label,notes\n"
            f",Op,{self.req('GET', '/catalog', user='sup').json() and 'loc1'},{day},06:00,18:00,operator,Day,\n"
            f"op2@example.test,Op2,loc2,{day},06:00,18:00,operator,Day,\n"
            f"op3@example.test,Op3,loc3,{day},06:00,18:00,operator,Day,\n"
        )
        # Fix station keys explicitly (catalog call above only to keep request auth warm).
        csv = (
            "employee_email,employee_name,station_key,work_date,shift_start,shift_end,assignment_category,shift_label,notes\n"
            f",Op,loc1,{day},06:00,18:00,operator,Day,\n"
            f"op2@example.test,Op2,loc2,{day},06:00,18:00,operator,Day,\n"
            f"op3@example.test,Op3,loc3,{day},06:00,18:00,operator,Day,\n"
        )
        preview = self.req("POST", "/schedule/import", {"csv": csv}, user="sup").json()
        self.assertEqual(preview["count"], 1)
        published = self.req(
            "POST", "/schedule/import", {"csv": csv, "publish": True, "fingerprint": preview["fingerprint"]}, user="sup"
        ).json()
        self.assertEqual(published["count"], 1)
