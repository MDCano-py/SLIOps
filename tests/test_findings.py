"""Regression tests: one per defect reported in the SLIOps 2.0 engineering review, plus the
data-layer improvements made in response. Each of these behaviours passed silently before."""

import base64
import hashlib
import json
import threading
import time
import unittest

from app.core.db import now
from app.core.notifications import deliver_batch
from tests.harness import PG, Base, vendor_fixture


class ReviewFindings(Base):
    # 1. Publish a shift with only one operator -----------------------------------
    def test_published_shift_requires_three_operators(self):
        one = self.shift_payload(ops=("op",))
        self.create("shift", one, code=422)
        draft = self.create("shift", one, state="draft")  # Partial staffing is fine while drafting.
        self.edit(draft, self.shift_payload(ops=("op", "op2")), state="published", code=422)
        self.edit(draft, self.shift_payload(ops=("op", "op2", "op3")), state="published")

    # 2. Access another employee's assigned but unpublished draft --------------------
    def test_assignee_cannot_read_unpublished_draft(self):
        t = self.create("task", {"body": "Inspect pump", "assignees": ["op@example.test"]}, state="draft", user="sup")
        self.req("GET", f"/records/{t['id']}", user="op", code=404)
        self.req("GET", f"/records/{t['id']}/history", user="op", code=404)
        self.assertNotIn(t["id"], [r["id"] for r in self.items("/records?kind=task", user="op")])
        self.assertEqual(self.req("GET", "/notifications", user="op").json(), [])  # No notification for drafts.
        t = self.edit(t, state="submitted", user="sup")
        self.req("GET", f"/records/{t['id']}", user="op")
        history = self.req("GET", f"/records/{t['id']}/history", user="op").json()
        self.assertEqual([h["revision"] for h in history], [2])  # Earlier draft revision stays private.
        self.assertEqual(len(self.req("GET", "/notifications", user="op").json()), 1)

    # 3. Complete a task that has not been published ------------------------------
    def test_cannot_progress_unpublished_task(self):
        t = self.create("task", {"body": "Inspect pump", "assignees": ["op@example.test"]}, state="draft", user="sup")
        self.req("POST", f"/tasks/{t['id']}/progress", {"revision": 1, "progress": 100}, user="sup", code=422)
        t = self.edit(t, state="submitted", user="sup")
        t = self.req("POST", f"/tasks/{t['id']}/progress", {"revision": t["revision"], "progress": 40}, user="op").json()
        self.assertEqual(t["state"], "submitted")
        t = self.req("POST", f"/tasks/{t['id']}/progress", {"revision": t["revision"], "progress": 100}, user="op").json()
        self.assertEqual(t["state"], "closed")
        self.req("POST", f"/tasks/{t['id']}/progress", {"revision": t["revision"], "progress": 50}, user="op", code=422)
        self.edit(t, state="closed", user="sup", code=422)  # Closed is final.

    # 4. Malformed document signer information --------------------------------------
    def test_malformed_signers_are_rejected_cleanly(self):
        pdf = base64.b64encode(self.pdf_bytes()).decode()
        bad = [
            ["op@example.test"],
            [{"email": "op@example.test", "page": "1", "x": 72, "y": 72, "w": 220, "h": 65}],
            [{"email": "op@example.test", "page": 1, "x": "a", "y": 72, "w": 220, "h": 65}],
            [{"email": "op@example.test", "page": 1, "x": None, "y": 72, "w": 220, "h": 65}],
            [{"page": 1, "x": 72, "y": 72, "w": 220, "h": 65}],
            [{"email": "nobody@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65}],
            [{"email": "op@example.test", "page": 9, "x": 72, "y": 72, "w": 220, "h": 65}],
            "not-a-list",
            [],
        ]
        for signers in bad:
            with self.subTest(signers=signers):
                self.req("POST", "/documents", {"title": "Agreement", "pdf": pdf, "signers": signers}, user="legal", code=422)
        self.req("POST", "/documents", {"title": "Agreement", "pdf": "%%%", "signers": []}, user="legal", code=422)

    # 5. Employee directory exposes privileged roles -------------------------------
    def test_directory_does_not_expose_privileged_roles(self):
        users = self.req("GET", "/catalog", user="employee").json()["users"]
        admin = next(u for u in users if u["email"] == "admin@example.test")
        self.assertNotIn("roles", admin)
        self.assertEqual(admin["assignable_as"], [])
        self.assertEqual(next(u for u in users if u["email"] == "op@example.test")["assignable_as"], ["operator"])
        self.req("GET", "/admin/users", user="employee", code=422)
        full = self.req("GET", "/admin/users").json()
        self.assertIn("high_admin", next(u for u in full if u["email"] == "admin@example.test")["roles"])

    # 6. Assign every vendor section to the same person ----------------------------
    def test_vendor_workflow_policy(self):
        solo = self.vendor(owners=("employee",) * 4)
        self.assertEqual(self.complete_vendor(solo["id"], owners=("employee",) * 4)["payload"]["stage"], "review")
        self.vendor(owners=("employee", "employee", "op", "op2"))
        self.vendor(reviewer="review", ap="review", code=422)
        self.vendor(owners=("employee", "review", "op2", "op3"), code=422)  # Reviewer may not contribute.
        self.vendor()

    # Source finding: vendor contributors could read the whole case ----------------
    def test_vendor_sections_are_redacted_per_contributor(self):
        rid = self.vendor()["id"]
        secret = {**vendor_fixture(0), "service": "confidential service"}
        self.section(rid, 0, secret, "employee", submit=False)
        view = self.req("GET", f"/records/{rid}", user="op").json()
        self.assertTrue(view["redacted"])
        self.assertTrue(view["payload"]["sections"][0]["restricted"])
        self.assertNotIn("confidential service", self.req("GET", f"/records/{rid}/history", user="op").text)
        self.assertNotIn("confidential service", self.req("GET", "/records?kind=vendor", user="op").text)
        exported = self.req("POST", f"/records/{rid}/export", {"format": "json"}, user="op").text
        self.assertNotIn("confidential service", exported)  # Exports carry only the caller's view.
        # The reviewer sees nothing before review, and the requester sees only their own section.
        self.assertNotIn("confidential service", self.req("GET", f"/records/{rid}", user="review").text)
        self.section(rid, 1, vendor_fixture(1), "op", submit=False)
        self.assertNotIn("Test city", self.req("GET", f"/records/{rid}", user="employee").text)

    def test_tax_id_restricted_to_ap(self):
        rid = self.vendor()["id"]
        self.complete_vendor(rid)
        review_view = self.req("GET", f"/records/{rid}", user="review").json()
        self.assertEqual(review_view["payload"]["sections"][3]["value"]["tax_id"], "[restricted]")
        self.assertIn("Test service", json.dumps(review_view))
        r = self.req(
            "POST", f"/vendor/{rid}/transition", {"revision": review_view["revision"], "action": "approve"}, user="review"
        ).json()
        ap_view = self.req("GET", f"/records/{rid}", user="ap").json()
        self.assertEqual(ap_view["payload"]["sections"][3]["value"]["tax_id"], "00-0000000")
        self.assertEqual(r["payload"]["stage"], "ap")

    def test_vendor_autosave_skips_unchanged_values(self):
        rid = self.vendor()["id"]
        draft = {**vendor_fixture(1), "city": "Draft city"}
        r = self.section(rid, 1, draft, "op", submit=False)
        same = self.section(rid, 1, draft, "op", submit=False)
        self.assertEqual(same["revision"], r["revision"])

    def test_vendor_contributors_edit_different_sections_without_conflict(self):
        """2.1 defect reproduced by the comparison: a save on one section 409'd another contributor."""
        rid = self.vendor()["id"]
        self.section(rid, 1, vendor_fixture(1), "op", submit=False, version=1)
        self.section(rid, 2, vendor_fixture(2), "op2", submit=False, version=1)  # Case revision moved on; still fine.
        self.section(
            rid, 1, vendor_fixture(1) | {"city": "Other"}, "op", submit=False, version=1, code=409
        )  # Same section, stale.
        self.section(rid, 1, vendor_fixture(1) | {"city": "Other"}, "op", submit=False, version=2)

    def test_vendor_structured_fields_validated_on_submit(self):
        rid = self.vendor()["id"]
        self.section(rid, 3, {**vendor_fixture(3), "ap_email": "not-an-email"}, "op3", code=422)
        self.section(rid, 3, {**vendor_fixture(3), "credit_limit": "$-5"}, "op3", code=422)
        self.section(rid, 2, {**vendor_fixture(2), "same_as_physical": "no"}, "op2", code=422)
        self.section(rid, 1, {"street": "x"}, "op", code=422)  # Field set must match the schema.
        self.section(rid, 0, {**vendor_fixture(0), "company": "Another name"}, "employee", code=422)
        r = self.section(rid, 3, {**vendor_fixture(3), "credit_limit": "$12,500"}, "op3")
        self.assertEqual(
            self.req("GET", f"/records/{rid}", user="op3").json()["payload"]["sections"][3]["value"]["credit_limit"], "12500.00"
        )
        self.assertTrue(r["payload"]["sections"][3]["submitted_at"])

    # Source finding: record listing capped at 1,000 without pagination -------------
    def test_records_are_paginated(self):
        for i in range(7):
            self.create(
                "shift_log",
                {
                    "location": "loc1",
                    "category": "Operations",
                    "summary": f"Event {i}",
                    "details": "Observed",
                    "start": now(),
                    "assignees": [],
                },
                state="submitted",
                user="op",
            )
        seen, cursor, pages = [], "", 0
        while True:
            page = self.req("GET", f"/records?kind=shift_log&limit=3&cursor={cursor}", user="sup").json()
            seen += [r["id"] for r in page["items"]]
            pages += 1
            if not page["next_cursor"]:
                break
            cursor = page["next_cursor"]
        self.assertEqual(len(seen), 7)
        self.assertEqual(len(set(seen)), 7)
        self.assertGreaterEqual(pages, 3)
        self.req("GET", "/records?limit=5000", code=422)

    # Source finding: historical PDF revisions not retrievable -----------------------
    def test_document_revisions_are_retrievable(self):
        raw = self.pdf_bytes()
        signers = [{"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65}]
        r = self.req(
            "POST", "/documents", {"title": "NDA", "pdf": base64.b64encode(raw).decode(), "signers": signers}, user="legal"
        ).json()
        self.req("GET", f"/documents/{r['id']}/pdf", user="op")
        self.req("POST", f"/documents/{r['id']}/sign", {"revision": 1, "field": 0, "consent": True}, user="op")
        original = self.req("GET", f"/documents/{r['id']}/pdf?revision=1", user="legal").content
        executed = self.req("GET", f"/documents/{r['id']}/pdf", user="legal").content
        self.assertEqual(hashlib.sha256(original).hexdigest(), hashlib.sha256(raw).hexdigest())
        self.assertNotEqual(original, executed)
        revs = self.req("GET", f"/documents/{r['id']}/revisions", user="legal").json()
        self.assertEqual([x["revision"] for x in revs], [2, 1])
        self.assertTrue(revs[0]["signed"][0]["signed_at"])

    # Data integrity: workflow state machine --------------------------------------
    def test_state_transitions_are_enforced(self):
        n = self.create("note", {"type": "Operational note", "body": "Info", "assignees": []}, user="sup")
        self.edit(n, state="draft", user="sup", code=422)  # Cannot unpublish.
        self.create(
            "note", {"type": "Operational note", "body": "Info", "assignees": []}, state="submitted", user="sup", code=422
        )
        self.create(
            "shift_log",
            {"location": "loc1", "category": "Operations", "summary": "x", "start": now(), "assignees": []},
            state="published",
            user="op",
            code=422,
        )
        n = self.edit(n, state="closed", user="sup")
        self.edit(n, state="closed", user="sup", code=422)

    def test_task_assignees_must_have_operations_access(self):
        self.create("task", {"body": "x", "assignees": ["employee@example.test"]}, state="submitted", user="sup", code=422)

    # Duplicate-submission protection ---------------------------------------------
    def test_idempotent_create(self):
        payload = {
            "form_type": "general",
            "fields": {"Subject": "Chairs", "Description": "Need chairs", "Requested date": "2026-12-10"},
        }
        key = {"Idempotency-Key": "test-key-0123456789abcdef"}
        a = self.create("form", payload, state="submitted", user="employee", headers=key)
        b = self.create("form", payload, state="submitted", user="employee", headers=key)
        self.assertEqual(a["id"], b["id"])
        self.assertEqual(len(self.items("/records?kind=form", user="employee")), 1)
        self.req("POST", "/vendor", {"title": "x"}, user="employee", code=422, headers=key)  # Key bound to its route.
        other = self.create("form", payload, state="submitted", user="employee2", headers=key)  # Keys are per user.
        self.assertNotEqual(other["id"], a["id"])

    # Export outcome tracking --------------------------------------------------------
    def test_export_outcome_is_recorded(self):
        n = self.create("note", {"type": "Operational note", "body": "Info", "assignees": []}, user="sup")
        res = self.req("POST", f"/records/{n['id']}/export", {"format": "pdf"}, user="sup")
        with self.db.tx() as q:
            row = q.one("SELECT * FROM export_outcomes WHERE export_id=?", (res.headers["x-sliops-export"],))
        self.assertEqual(row["status"], "delivered")
        self.assertEqual(row["output_sha256"], hashlib.sha256(res.content).hexdigest())

    # Errors never surface as tracebacks -------------------------------------------
    def test_malformed_bodies_return_json_errors(self):
        r = self.client.post(
            "/api/records",
            content=b"{not json",
            headers={
                "x-authbridge-secret": "b" * 40,
                "x-authbridge-email": "admin@example.test",
                "x-sliops-request": "1",
                "origin": "https://sliops.test",
                "content-type": "application/json",
            },
        )
        self.assertEqual(r.status_code, 422)
        self.assertIn("detail", r.json())
        self.req("POST", "/tasks/none/progress", {"revision": "1", "progress": 5}, code=422)
        self.req("POST", "/coverage", {"shift_id": None, "revision": 1, "reason": "x"}, user="op", code=404)

    def test_audit_explorer_filters_and_pages(self):
        for i in range(5):
            self.req("POST", "/activity", {"action": "page_view", "target": f"Page{i}"}, user="op")
        first = self.req("GET", "/admin/audit?actor=op@example.test&action=ui.&limit=3").json()
        self.assertEqual(len(first["items"]), 3)
        nxt = first["next"]
        second = self.req(
            "GET", f"/admin/audit?actor=op@example.test&action=ui.&limit=3&before={nxt['before']}&before_id={nxt['before_id']}"
        ).json()
        self.assertEqual(len(second["items"]), 2)

    def test_access_denials_are_audited(self):
        t = self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="draft", user="sup")
        self.req("POST", f"/tasks/{t['id']}/progress", {"revision": 1, "progress": 5}, user="op2", code=404)
        with self.db.tx() as q:
            self.assertTrue(q.one("SELECT id FROM audit WHERE action='access.denied' AND actor=?", ("op2@example.test",)))

    def test_sync_reports_changes(self):
        before = self.req("GET", "/sync", user="op").json()
        self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        after = self.req("GET", "/sync", user="op").json()
        self.assertNotEqual(before["version"], after["version"])
        self.assertEqual(after["unread"], before["unread"] + 1)


class Notifications(Base):
    policy_env = {"SLIOPS_NOTIFY_CHANNELS": "email"}

    def test_outbox_written_in_transaction_and_delivered_with_retry(self):
        self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        with self.db.tx() as q:
            rows = q.all("SELECT * FROM outbox")
        self.assertEqual([(r["email"], r["channel"], r["status"]) for r in rows], [("op@example.test", "email", "pending")])

        class Flaky:
            calls = 0

            def send(self, channel, email, payload):
                Flaky.calls += 1
                if Flaky.calls == 1:
                    raise RuntimeError("SMTP down")

        self.assertEqual(deliver_batch(self.db, Flaky()), 0)
        with self.db.tx(True) as q:
            row = q.one("SELECT * FROM outbox")
            self.assertEqual((row["status"], row["attempts"]), ("pending", 1))
            q.execute("UPDATE outbox SET next_attempt_at=?", (now(),))
        self.assertEqual(deliver_batch(self.db, Flaky()), 1)
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT status FROM outbox")["status"], "delivered")

    def test_failed_business_write_sends_nothing(self):
        self.create(
            "task",
            {"body": "x", "assignees": ["op@example.test", "nobody@example.test"]},
            state="submitted",
            user="sup",
            code=422,
        )
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM outbox")["n"], 0)
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM notifications")["n"], 0)

    def test_assignment_notifications_are_not_duplicated(self):
        t = self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        self.edit(t, {"body": "y", "assignees": ["op@example.test", "op2@example.test"]}, user="sup")
        self.assertEqual(len(self.req("GET", "/notifications", user="op").json()), 1)
        self.assertEqual(len(self.req("GET", "/notifications", user="op2").json()), 1)


@unittest.skipUnless(PG, "row-level locking is validated on PostgreSQL")
class PostgresConcurrency(Base):
    def test_unrelated_writes_do_not_wait_on_each_other(self):
        """While one transaction holds a record lock, a write to a different record completes immediately."""
        a = self.create("note", {"type": "Operational note", "body": "A", "assignees": []}, user="sup")
        b = self.create("note", {"type": "Operational note", "body": "B", "assignees": []}, user="sup")
        locked, release = threading.Event(), threading.Event()

        def hold():
            with self.db.tx(True) as q:
                q.one("SELECT id FROM records WHERE id=?", (a["id"],), lock=True)
                locked.set()
                release.wait(5)

        t = threading.Thread(target=hold)
        t.start()
        locked.wait(5)
        started = time.monotonic()
        self.edit(b, {"type": "Operational note", "body": "B2", "assignees": []}, user="sup")
        elapsed = time.monotonic() - started
        release.set()
        t.join()
        self.assertLess(elapsed, 1.0)

    def test_concurrent_edits_of_same_revision_only_one_wins(self):
        n = self.create("note", {"type": "Operational note", "body": "A", "assignees": []}, user="sup")
        codes = []

        def edit(body):
            r = self.client.put(
                f"/api/records/{n['id']}",
                json=dict(
                    kind="note",
                    title="t",
                    payload={"type": "Operational note", "body": body, "assignees": []},
                    state="published",
                    revision=1,
                ),
                headers={
                    "x-authbridge-secret": "b" * 40,
                    "x-authbridge-email": "sup@example.test",
                    "x-sliops-request": "1",
                    "origin": "https://sliops.test",
                },
            )
            codes.append(r.status_code)

        threads = [threading.Thread(target=edit, args=(f"v{i}",)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(codes), [200] + [409] * 5)
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM revisions WHERE id=?", (n["id"],))["n"], 2)

    def test_concurrent_overlapping_shift_publications(self):
        payload = self.shift_payload()
        codes = []

        def publish():
            r = self.client.post(
                "/api/records",
                json=dict(kind="shift", title="Day", payload=payload, state="published"),
                headers={
                    "x-authbridge-secret": "b" * 40,
                    "x-authbridge-email": "sup@example.test",
                    "x-sliops-request": "1",
                    "origin": "https://sliops.test",
                },
            )
            codes.append(r.status_code)

        threads = [threading.Thread(target=publish) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(codes), [200, 422, 422, 422])

    def test_concurrent_duplicate_submission(self):
        payload = {"form_type": "general", "fields": {"Subject": "S", "Description": "D", "Requested date": "x"}}
        out = []

        def submit():
            r = self.client.post(
                "/api/records",
                json=dict(kind="form", title="t", payload=payload, state="submitted"),
                headers={
                    "x-authbridge-secret": "b" * 40,
                    "x-authbridge-email": "employee@example.test",
                    "x-sliops-request": "1",
                    "origin": "https://sliops.test",
                    "Idempotency-Key": "dup-key-0123456789abcdef",
                },
            )
            out.append((r.status_code, r.json().get("id")))

        threads = [threading.Thread(target=submit) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertTrue(all(code == 200 for code, _ in out), out)
        self.assertEqual(len({rid for _, rid in out}), 1)


if __name__ == "__main__":
    unittest.main()
