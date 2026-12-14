"""Operational release gates: non-operator scheduling, acknowledgement oversight and recovery."""

from datetime import datetime, timedelta, timezone

from tests.harness import Base


class CoreCompletion(Base):
    def test_nonoperator_duty_visibility_overlap_cancel(self):
        start = datetime.now(timezone.utc) + timedelta(days=2)
        body = {
            "email": "employee@example.test",
            "category": "Driver",
            "start": start.isoformat(),
            "end": (start + timedelta(hours=8)).isoformat(),
            "notes": "Assigned delivery duty",
            "location": "loc1",
        }
        self.req("POST", "/schedule/duties", body, user="employee", code=422)
        duty = self.req("POST", "/schedule/duties", body, user="sup").json()
        self.req("GET", "/records/" + duty["id"], user="employee")
        self.req("GET", "/records/" + duty["id"], user="employee2", code=404)
        self.req("POST", "/schedule/duties", body, user="sup", code=422)
        self.req("POST", "/schedule/duties/" + duty["id"] + "/cancel", {"revision": 1, "reason": "Rescheduled"}, user="sup")
        self.req("POST", "/schedule/duties", body, user="sup")

    def test_duty_conflicts_with_operator_shift(self):
        p = self.shift_payload(days=2)
        b = {"email": "op@example.test", "category": "Training", "start": p["start"], "end": p["end"]}
        self.req("POST", "/schedule/duties", b, user="sup")
        self.create("shift", p, user="sup", code=422)

    def test_report_tracks_current_notice_revision(self):
        n = self.create(
            "note",
            {"type": "Mandatory notice", "body": "Read this", "audience_mode": "selected", "assignees": ["op@example.test"]},
            user="sup",
        )
        r = self.req("GET", "/operations/supervisor-report", user="sup").json()
        self.assertEqual(len(r["notices"]), 1)
        self.assertIsNone(r["notices"][0]["acknowledged"])
        self.req("GET", "/operations/supervisor-report", user="employee", code=422)
        self.req("POST", "/notices/" + n["id"] + "/ack", {"revision": 1}, user="op")
        self.assertIsNotNone(self.req("GET", "/operations/supervisor-report", user="sup").json()["notices"][0]["acknowledged"])

    def test_workflow_reassignment_and_escalation(self):
        t = self.req(
            "POST",
            "/workflows/templates",
            {
                "title": "Review request",
                "description": "",
                "fields": [],
                "publish": True,
                "steps": [
                    {
                        "label": "Review",
                        "kind": "decision",
                        "mode": "user",
                        "assignee": "sup@example.test",
                        "yes": None,
                        "no": None,
                    }
                ],
            },
        ).json()
        r = self.req(
            "POST",
            "/workflows/start",
            {"template_id": t["id"], "revision": 1, "details": "Review request", "values": {}},
            user="employee",
        ).json()
        path = "/workflows/" + r["id"]
        r = self.req("POST", path + "/escalate", {"revision": 1, "reason": "Owner unavailable"}, user="employee").json()
        self.req("POST", path + "/escalate", {"revision": 2, "reason": "Again"}, user="employee", code=422)
        b = {
            "revision": 2,
            "from_email": "sup@example.test",
            "to_email": "review@example.test",
            "reason": "Supervisor unavailable",
        }
        self.req("POST", path + "/recover-assignment", b, user="sup", code=422)
        r = self.req("POST", path + "/recover-assignment", b).json()
        self.assertEqual(r["payload"]["current_assignees"], ["review@example.test"])
        self.req("POST", path + "/advance", {"revision": 3, "result": "yes", "comment": "Approved"}, user="sup", code=422)
        closed = self.req(
            "POST", path + "/advance", {"revision": 3, "result": "yes", "comment": "Approved"}, user="review"
        ).json()
        self.assertEqual(closed["state"], "closed")
        self.assertEqual(closed["payload"]["decisions"][0]["by"], "review@example.test")

    def test_mixed_roster_atomic_preview_and_publish(self):
        import csv
        import io
        from datetime import date

        from app.schedule_import import COLUMNS

        day = (date.today() + timedelta(days=5)).isoformat()
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(COLUMNS)
        for i, email in enumerate(("op", "op2", "op3"), 1):
            writer.writerow([email + "@example.test", email, "loc" + str(i), day, "06:00", "18:00", "operator", "Day", ""])
        writer.writerow(["employee@example.test", "Driver", "", day, "06:00", "16:00", "driver", "Day", "Route duty"])
        body = {"csv": buf.getvalue(), "include_duties": True}
        p = self.req("POST", "/schedule/import", body, user="sup").json()
        self.assertEqual(p["count"], 2)
        self.assertEqual(p["duties"][0]["category"], "Driver")
        self.assertEqual(self.items("/records?kind=duty", "employee"), [])
        self.req("POST", "/schedule/import", {**body, "publish": True, "fingerprint": "bad"}, user="sup", code=422)
        result = self.req(
            "POST", "/schedule/import", {**body, "publish": True, "fingerprint": p["fingerprint"]}, user="sup"
        ).json()
        self.assertEqual(result["count"], 2)
        self.assertEqual(len(self.items("/records?kind=duty", "employee")), 1)
        self.assertEqual(len(self.items("/records?kind=shift", "sup")), 1)

    def test_registry_and_manual_erp_evidence_are_restricted(self):
        entry = {
            "name": "Vendor",
            "source": "Business Central",
            "source_ref": "V-100",
            "source_recorded_at": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
            "evidence": "Approved source extract REF-1",
        }
        self.req("POST", "/vendors/registry", entry, user="employee", code=422)
        item = self.req("POST", "/vendors/registry", entry, user="ap").json()
        self.req("GET", "/records/" + item["id"], user="employee", code=404)
        self.req("GET", "/vendors/registry", user="review")
        r = self.vendor()
        r = self.complete_vendor(r["id"])
        for actor in ("review", "ap"):
            r = self.req(
                "POST", "/vendor/" + r["id"] + "/transition", {"revision": r["revision"], "action": "approve"}, user=actor
            ).json()
        b = {"revision": r["revision"], "registry_id": item["id"], "status": "present", "evidence": "AP reviewed source REF-1"}
        self.req("POST", "/vendor/" + r["id"] + "/erp-evidence", b, user="review", code=422)
        out = self.req("POST", "/vendor/" + r["id"] + "/erp-evidence", b, user="ap").json()
        self.assertEqual(out["payload"]["stage"], "pending_erp")
        self.assertEqual(out["payload"]["erp_status"], "manual_present")
        self.assertNotIn("erp_evidence", self.req("GET", "/records/" + r["id"], user="employee").json()["payload"])
        self.assertNotIn("erp_evidence", self.req("GET", "/records/" + r["id"], user="review").json()["payload"])

    def test_legacy_archive_preview_import_and_hash_checks(self):
        from app.core.db import digest

        snap = {
            "id": "legacy-123",
            "created_by": "past operator",
            "acknowledged_at": "2026-01-01T00:00:00Z",
            "summary": "Preserved source",
        }
        rows = [{"table": "cr_acknowledgements", "source_id": "legacy-123", "snapshot": snap, "sha256": digest(snap)}]
        body = {"rows": rows}
        self.req("POST", "/admin/legacy-archive", body, user="sup", code=422)
        p = self.req("POST", "/admin/legacy-archive", body).json()
        self.assertEqual(p["new"], 1)
        self.assertEqual(self.items("/records?kind=legacy_archive"), [])
        self.req("POST", "/admin/legacy-archive", {"rows": [{**rows[0], "sha256": "bad"}]}, code=422)
        a = {**body, "apply": True, "fingerprint": p["fingerprint"], "approval_reference": "TEST-CHANGE"}
        result = self.req("POST", "/admin/legacy-archive", a).json()
        rid = result["ids"][0]
        self.assertEqual(self.req("POST", "/admin/legacy-archive", a).json()["new"], 0)
        self.assertEqual(self.req("GET", "/records/" + rid).json()["payload"]["snapshot"], snap)
        self.req("GET", "/records/" + rid, user="sup", code=404)
        self.assertEqual(self.req("GET", "/notices", user="op").json(), [])

    def test_versioned_handover_pdf_records_layout(self):
        s = self.shift(days=0)
        p = self.handover_payload(s["id"])
        p["sections"]["General notes"] = "Long approved observation. " * 400
        r = self.create("handover", p, state="submitted", user="op")
        response = self.req("POST", "/records/" + r["id"] + "/export", {"format": "pdf"}, user="op")
        self.assertTrue(response.content.startswith(b"%PDF"))
        with self.db.tx() as q:
            row = q.one("SELECT renderer FROM exports WHERE record_id=?", (r["id"],))
        self.assertEqual(row["renderer"], "handover-v1")

    def test_automatic_workflow_deadline_escalates_once(self):
        from app.core.records import load, save
        from app.core.workflow_due import escalate_due

        t = self.req(
            "POST",
            "/workflows/templates",
            {
                "title": "Review due",
                "description": "",
                "publish": True,
                "fields": [],
                "steps": [
                    {
                        "label": "Review",
                        "kind": "task",
                        "mode": "user",
                        "assignee": "sup@example.test",
                        "next": None,
                        "escalation_minutes": 15,
                    }
                ],
            },
        ).json()
        r = self.req(
            "POST",
            "/workflows/start",
            {"template_id": t["id"], "revision": 1, "details": "Review due", "values": {}},
            user="employee",
        ).json()
        self.assertTrue(r["payload"]["escalation_due_at"])
        # Move the deadline into the past in a real test revision, not a direct tampering update.
        with self.db.tx(True) as q:
            old = load(q, r["id"], lock=True)
            p = old["payload"]
            p["escalation_due_at"] = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(timespec="milliseconds")
            save(q, "admin@example.test", old["kind"], old["title"], p, old["audience"], old["state"], old)
        self.assertEqual(escalate_due(self.db, self.policy), 1)
        self.assertEqual(escalate_due(self.db, self.policy), 0)
        out = self.req("GET", "/records/" + r["id"]).json()
        self.assertEqual(out["state"], "submitted")
        self.assertEqual(out["payload"]["current_assignees"], ["sup@example.test"])
        self.assertEqual(len(out["payload"]["decisions"]), 0)
