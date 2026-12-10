"""Operational completion regression tests. All identities and records are temporary fixtures."""

from datetime import datetime, timedelta, timezone

from app.core.db import encode
from tests.test_merged import Fixtures


class OperationalCompletion(Fixtures):
    def test_completed_shift_retains_historical_site_access(self):
        t = datetime.now(timezone.utc)
        shift = self.published_shift(t - timedelta(hours=15))
        log = self.create("shift_log", self.observation("loc1", t - timedelta(hours=10)), state="submitted", user="sup")
        self.req("GET", f"/records/{log['id']}", user="op")
        r = self.req(
            "POST",
            f"/schedule/{shift['id']}/lifecycle",
            {"state": "completed", "revision": 1, "reason": "Shift finished"},
            user="sup",
        ).json()
        self.assertEqual(r["state"], "completed")
        self.req("GET", f"/records/{log['id']}", user="op")
        self.req("GET", f"/records/{log['id']}", user="op2", code=404)
        self.assertEqual(self.req("GET", "/operations/context", user="op").json()["current"], [])
        self.edit(r, state="published", user="sup", code=422)

    def test_cancel_future_shift_releases_overlap_but_preserves_history(self):
        shift = self.shift()
        self.req(
            "POST",
            f"/schedule/{shift['id']}/lifecycle",
            {"state": "completed", "revision": 1, "reason": "Too soon"},
            user="sup",
            code=422,
        )
        self.req(
            "POST",
            f"/schedule/{shift['id']}/lifecycle",
            {"state": "cancelled", "revision": 1, "reason": "Roster changed"},
            user="op",
            code=422,
        )
        r = self.req(
            "POST",
            f"/schedule/{shift['id']}/lifecycle",
            {"state": "cancelled", "revision": 1, "reason": "Roster changed"},
            user="sup",
        ).json()
        self.assertEqual(r["state"], "cancelled")
        self.create("shift", shift["payload"], user="sup")
        self.assertEqual(len(self.req("GET", f"/records/{r['id']}/history", user="sup").json()), 2)

    def test_targeted_notice_includes_dual_role_operator_not_unassigned(self):
        with self.db.tx(True) as q:
            q.execute(
                "UPDATE users SET roles=? WHERE email=?",
                (encode(["employee", "operator", "admin", "high_admin"]), "admin@example.test"),
            )
        note = self.create(
            "note",
            {
                "type": "Mandatory notice",
                "body": "Read this",
                "assignees": ["admin@example.test", "op@example.test"],
                "audience_mode": "selected",
            },
            user="sup",
        )
        self.assertEqual(len(self.req("GET", "/notices", user="admin").json()), 1)
        self.assertEqual(len(self.req("GET", "/notices", user="op").json()), 1)
        self.assertEqual(self.req("GET", "/notices", user="op2").json(), [])
        self.req("GET", "/operations/context", user="admin", code=428)
        self.req("POST", f"/notices/{note['id']}/ack", {"revision": 1}, user="admin")
        self.req("GET", "/operations/context", user="admin")

    def test_prefill_filters_sites_and_preserves_source_revision(self):
        t = datetime.now(timezone.utc)
        s = self.published_shift(t - timedelta(hours=1))
        good = self.create("shift_log", self.observation("loc1", t - timedelta(minutes=20)), state="submitted", user="sup")
        bad = self.create("shift_log", self.observation("loc2", t - timedelta(minutes=20)), state="submitted", user="sup")
        pref = self.req("GET", f"/operations/handovers/prefill/{s['id']}", user="op").json()
        ids = {x["id"] for x in pref["prefill_sources"]}
        self.assertIn(good["id"], ids)
        self.assertNotIn(bad["id"], ids)
        h = self.create("handover", pref, state="draft", user="op")
        payload = {**h["payload"], "sections": {**h["payload"]["sections"], "General notes": "Reviewed"}}
        h = self.edit(h, payload, state="submitted", user="op")
        self.assertEqual(h["payload"]["prefill_sources"], pref["prefill_sources"])

    def test_form_amendment_preserves_original_and_rejects_unrelated_user(self):
        p = {"form_type": "general", "fields": {"Subject": "Original", "Description": "Details", "Requested date": "2026-12-10"}}
        r = self.create("form", p, state="submitted", user="employee")
        changed = {**p, "fields": {**p["fields"], "Subject": "Corrected"}}
        body = {"revision": 1, "reason": "Fix subject", "payload": changed}
        self.req("POST", f"/records/{r['id']}/amend", body, user="employee2", code=404)
        updated = self.req("POST", f"/records/{r['id']}/amend", body, user="employee").json()
        self.assertEqual(updated["revision"], 2)
        hist = self.req("GET", f"/records/{r['id']}/history", user="employee").json()
        self.assertEqual(hist[-1]["snapshot"]["payload"]["fields"]["Subject"], "Original")
        self.assertEqual(hist[0]["snapshot"]["payload"]["amendment"]["reason"], "Fix subject")
        self.req("POST", f"/records/{r['id']}/amend", body, user="employee", code=409)

    def test_handover_amendment_after_completion_requires_new_ack_revision(self):
        t = datetime.now(timezone.utc)
        s = self.published_shift(t - timedelta(hours=13))
        self.published_shift(t - timedelta(hours=1), ops=("op2", "op3", "op4"))
        h = self.create("handover", self.handover_payload(s["id"]), state="submitted", user="op")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op3", code=422)
        self.req("POST", f"/schedule/{s['id']}/lifecycle", {"revision": 1, "state": "completed", "reason": "Ended"}, user="sup")
        updated = self.req(
            "POST", f"/records/{h['id']}/amend", {"revision": 1, "reason": "Corrected note", "payload": h["payload"]}, user="op"
        ).json()
        self.assertEqual(updated["revision"], 2)
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 2}, user="op2")
        self.assertEqual(len(self.req("GET", "/operations/handover-acks", user="op2").json()), 2)


class Workflows(Fixtures):
    def template(self, publish=True):
        return {
            "title": "Internal review",
            "description": "Review request",
            "publish": publish,
            "steps": [
                {"label": "Review", "kind": "decision", "mode": "user", "assignee": "review@example.test", "yes": 1, "no": None},
                {"label": "Process", "kind": "task", "mode": "role", "assignee": "ap", "next": None},
            ],
        }

    def test_template_permissions_and_branching_run(self):
        self.req("POST", "/workflows/templates", self.template(), user="employee", code=422)
        t = self.req("POST", "/workflows/templates", self.template()).json()
        body = {"template_id": t["id"], "revision": 1, "details": "Process internal request"}
        run = self.req("POST", "/workflows/start", body, user="employee").json()
        self.assertEqual(run["payload"]["template_revision"], 1)
        self.req("GET", f"/records/{run['id']}", user="employee2", code=404)
        self.req(
            "POST",
            f"/workflows/{run['id']}/advance",
            {"revision": 1, "result": "yes", "comment": "Approved"},
            user="employee",
            code=422,
        )
        run = self.req(
            "POST", f"/workflows/{run['id']}/advance", {"revision": 1, "result": "yes", "comment": "Approved"}, user="review"
        ).json()
        self.assertEqual(run["payload"]["current_assignees"], ["ap@example.test"])
        self.req(
            "POST",
            f"/workflows/{run['id']}/advance",
            {"revision": 2, "result": "complete", "comment": ""},
            user="review",
            code=422,
        )
        end = self.req(
            "POST", f"/workflows/{run['id']}/advance", {"revision": 2, "result": "complete", "comment": "Done"}, user="ap"
        ).json()
        self.assertEqual(end["state"], "closed")
        self.assertEqual(len(end["payload"]["decisions"]), 2)

    def test_workflow_draft_publish_retire_and_invalid_branch(self):
        b = self.template(False)
        b["steps"][0]["yes"] = 0
        self.req("POST", "/workflows/templates", b, code=422)
        t = self.req("POST", "/workflows/templates", self.template(False)).json()
        self.req("GET", f"/records/{t['id']}", user="employee", code=404)
        t = self.req("POST", "/workflows/templates", {**self.template(), "id": t["id"], "revision": 1}).json()
        self.req("POST", "/workflows/templates", {**self.template(), "id": t["id"], "revision": 2}, code=422)
        run = self.req(
            "POST", "/workflows/start", {"template_id": t["id"], "revision": 2, "details": "Test rejection"}, user="employee"
        ).json()
        self.req("POST", f"/workflows/templates/{t['id']}/retire", {"revision": 2, "reason": "Replaced"})
        self.req("POST", "/workflows/start", {"template_id": t["id"], "revision": 3, "details": "No"}, user="employee", code=404)
        result = self.req(
            "POST", f"/workflows/{run['id']}/advance", {"revision": 1, "result": "no", "comment": "Declined"}, user="review"
        ).json()
        self.assertEqual(result["state"], "closed")
        self.assertEqual(result["payload"]["template_revision"], 2)


class FileWorkflows(Fixtures):
    def test_xlsx_schedule_preview_and_atomic_publication(self):
        import base64
        import io
        from datetime import date, time

        from openpyxl import Workbook

        from app.schedule_import import COLUMNS

        wb = Workbook()
        ws = wb.active
        ws.title = "Schedule"
        ws.append(COLUMNS)
        day = date.today() + timedelta(days=15)
        for i, op in enumerate(("op", "op2", "op3"), 1):
            ws.append([op + "@example.test", op, "loc" + str(i), day, time(6), time(18), "Operator", "Day", ""])
        buf = io.BytesIO()
        wb.save(buf)
        data = base64.b64encode(buf.getvalue()).decode()
        p = self.req("POST", "/schedule/import", {"xlsx": data}, user="sup").json()
        self.assertEqual(p["count"], 1)
        self.req("POST", "/schedule/import", {"xlsx": data, "publish": True, "fingerprint": p["fingerprint"]}, user="sup")
        self.assertEqual(len(self.items("/records?kind=shift")), 1)
        ws["A2"] = "=1+1"
        buf = io.BytesIO()
        wb.save(buf)
        self.req("POST", "/schedule/import", {"xlsx": base64.b64encode(buf.getvalue()).decode()}, user="sup", code=422)

    def test_pdf_preview_authorization_and_dimensions(self):
        import base64
        import shutil

        if not shutil.which("pdftoppm"):
            self.skipTest("Poppler PDF renderer not installed")
        payload = {"pdf": base64.b64encode(self.pdf_bytes()).decode(), "page": 1}
        self.req("POST", "/documents/preview", payload, user="employee", code=422)
        result = self.req("POST", "/documents/preview", payload, user="legal").json()
        self.assertTrue(base64.b64decode(result["png"]).startswith(b"\x89PNG"))
        self.assertGreater(result["width"], 0)
        self.assertEqual(result["page_count"], 1)
        self.req("POST", "/documents/preview", {**payload, "page": 2}, user="legal", code=422)


class StructuredWorkflow(Fixtures):
    template = Workflows.template

    def test_structured_request_fields_are_validated_and_versioned(self):
        b = {
            **self.template(),
            "fields": [
                {"label": "Quantity", "kind": "number", "required": True},
                {"label": "Date needed", "kind": "date", "required": False},
            ],
        }
        t = self.req("POST", "/workflows/templates", b).json()
        request = {"template_id": t["id"], "revision": 1, "details": "Order request"}
        self.req("POST", "/workflows/start", {**request, "values": {"field_1": "5", "field_2": ""}}, user="employee", code=422)
        self.req("POST", "/workflows/start", {**request, "values": {"field_1": 5, "field_2": "bad"}}, user="employee", code=422)
        result = self.req(
            "POST", "/workflows/start", {**request, "values": {"field_1": 5, "field_2": "2026-12-10"}}, user="employee"
        ).json()
        self.assertEqual(result["payload"]["values"]["field_1"], 5)
        self.assertEqual(result["payload"]["fields"][0]["label"], "Quantity")
