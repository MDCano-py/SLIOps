"""Pre-staging corrections: explicit mandatory-notice audience, configurable workflow role assignment,
and negative paths for interrupted saves, duplicate submissions, unauthorized workflow actions and
notification targeting. All identities and records are temporary fixtures."""

import base64
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from app.catalog import Policy
from app.core.db import encode, now
from app.core.records import legacy_review
from tests.test_merged import Fixtures


def notice(body="Read before work", **extra):
    return {"type": "Mandatory notice", "body": body, "assignees": [], **extra}


class NoticeAudience(Fixtures):
    def operators_notified(self, note_id):
        with self.db.tx() as q:
            return sorted(r["email"] for r in q.all("SELECT email FROM notices WHERE id=?", (note_id,)))

    def test_audience_must_be_explicit(self):
        self.create("note", notice(), user="sup", code=422)  # No audience chosen.
        self.create("note", notice(audience_mode="everyone"), user="sup", code=422)
        self.create("note", notice(audience_mode="selected"), user="sup", code=422)  # Nobody selected.
        self.create("note", notice(audience_mode="selected", assignees=["employee@example.test"]), user="sup", code=422)
        self.create(
            "note", notice(audience_mode="selected", assignees=["op@example.test"]), user="op", code=422
        )  # Not a supervisor.
        draft = self.create("note", notice(), state="draft", user="sup")  # Drafts may defer the choice.
        self.assertEqual(draft["state"], "draft")

    def test_all_operators_requires_confirmation(self):
        self.create("note", notice(audience_mode="all_operators"), user="sup", code=422)
        self.create("note", notice(audience_mode="all_operators", confirm_all_operators="yes"), user="sup", code=422)
        self.create(
            "note",
            notice(audience_mode="all_operators", assignees=["op@example.test"], confirm_all_operators=True),
            user="sup",
            code=422,
        )
        n = self.create("note", notice(audience_mode="all_operators", confirm_all_operators=True), user="sup")
        self.assertEqual(n["payload"]["all_operators_confirmed_by"], "sup@example.test")
        self.assertNotIn("confirm_all_operators", n["payload"])
        self.assertEqual(self.operators_notified(n["id"]), sorted(f"op{i}@example.test" for i in ("", "2", "3", "4")))
        # Revising a notice needs the confirmation again.
        self.edit(n, notice("Revised", audience_mode="all_operators"), user="sup", code=422)

    def test_selected_notice_reaches_only_selected_operators(self):
        n = self.create("note", notice(audience_mode="selected", assignees=["op2@example.test"]), user="sup")
        self.assertEqual(self.operators_notified(n["id"]), ["op2@example.test"])
        self.req("GET", "/operations/context", user="op2", code=428)
        self.req("GET", "/operations/context", user="op")  # Not selected: not gated.
        self.req("GET", "/operations/context", user="sup")  # Supervisors are never gated.
        self.assertEqual(len(self.req("GET", "/notifications", user="op2").json()), 1)
        for user in ("op", "op3", "sup", "employee", "admin"):
            self.assertEqual(self.req("GET", "/notifications", user=user).json(), [], user)
        self.req("GET", f"/records/{n['id']}", user="op", code=404)  # Targeted notice is not visible to others.

    def test_new_operator_inherits_only_all_operator_notices(self):
        targeted = self.create("note", notice("Targeted", audience_mode="selected", assignees=["op@example.test"]), user="sup")
        broadcast = self.create("note", notice("Everyone", audience_mode="all_operators", confirm_all_operators=True), user="sup")
        self.req("POST", "/admin/users", {"email": "new@example.test", "name": "New", "roles": ["employee", "operator"]})
        pending = {x["id"] for x in self.req("GET", "/notices", user="new").json()}
        self.assertEqual(pending, {broadcast["id"]})
        self.assertNotIn(targeted["id"], pending)

    def test_legacy_notice_keeps_its_published_behaviour_and_is_reported(self):
        with self.db.tx(True) as q:  # Published by an earlier build: no audience_mode, empty assignees.
            payload = notice("Legacy")
            q.execute(
                "INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?)",
                ("legacy-note", "note", "Legacy", "sup@example.test", 1, "published", encode(payload), "[]", now(), now()),
            )
        self.req("POST", "/admin/users", {"email": "new@example.test", "name": "New", "roles": ["operator"]})
        self.assertEqual([x["id"] for x in self.req("GET", "/notices", user="new").json()], ["legacy-note"])
        with self.db.tx() as q:
            self.assertEqual(legacy_review(q)["notices_without_explicit_audience"], ["legacy-note"])


class WorkflowFixtures(Fixtures):
    def setUp(self):
        super().setUp()
        with self.db.tx(True) as q:
            q.execute(
                "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)",
                ("sup2@example.test", "Sup2", encode(["supervisor"])),
            )

    def publish(self, policy=None, designee=None, kind="decision", code=200, user="admin"):
        step = {"label": "Approve", "kind": kind, "mode": "role", "assignee": "supervisor"}
        step.update({"yes": 1, "no": None} if kind == "decision" else {"next": 1})
        if policy:
            step["role_policy"] = policy
        if designee:
            step["designee"] = designee
        body = {
            "title": "Purchase",
            "publish": True,
            "fields": [],
            "steps": [step, {"label": "Process", "kind": "task", "mode": "user", "assignee": "ap@example.test", "next": None}],
        }
        return self.req("POST", "/workflows/templates", body, user=user, code=code).json()

    def start(self, t, user="employee", code=200, headers=None):
        return self.req(
            "POST",
            "/workflows/start",
            {"template_id": t["id"], "revision": t["revision"], "details": "Need a pump", "values": {}},
            user=user,
            code=code,
            headers=headers,
        ).json()

    def advance(self, run, user, result="yes", code=200, comment="ok", headers=None, revision=None):
        body = {"revision": revision or run["revision"], "result": result, "comment": comment}
        return self.req("POST", f"/workflows/{run['id']}/advance", body, user=user, code=code, headers=headers).json()

    def current(self, run, user="admin"):
        return self.req("GET", f"/records/{run['id']}", user=user).json()


class WorkflowAssignment(WorkflowFixtures):
    def test_first_qualified_responder(self):
        run = self.start(self.publish("first_responder"))
        self.assertEqual(run["payload"]["current_assignees"], ["sup2@example.test", "sup@example.test"])
        run = self.advance(run, "sup2")
        self.assertEqual(run["payload"]["current_step"], 1)
        self.advance(run, "sup", code=422)  # Step already decided by the first responder.

    def test_designated_individual(self):
        self.publish("designated", code=422)  # A designee is required.
        self.publish("designated", designee="op@example.test", code=422)  # Must hold the role.
        t = self.publish("designated", designee="sup2@example.test")
        run = self.start(t)
        self.assertEqual(run["payload"]["current_assignees"], ["sup2@example.test"])
        self.assertEqual([n["kind"] for n in self.req("GET", "/notifications", user="sup2").json()], ["workflow"])
        self.assertEqual(self.req("GET", "/notifications", user="sup").json(), [])  # Other holders aren't notified.
        self.advance(run, "sup", code=404)  # Not a participant at all.
        with self.db.tx(True) as q:  # The designee leaves the role: new runs fail closed.
            q.execute("UPDATE users SET roles=? WHERE email=?", (encode(["employee"]), "sup2@example.test"))
        self.start(t, code=422)

    def test_all_required_approvers(self):
        t = self.publish("all_approvers")
        run = self.start(t)
        self.assertEqual(len(self.req("GET", "/notifications", user="sup").json()), 1)
        self.assertEqual(len(self.req("GET", "/notifications", user="sup2").json()), 1)
        run = self.advance(run, "sup")
        self.assertEqual((run["payload"]["current_step"], run["payload"]["current_assignees"]), (0, ["sup2@example.test"]))
        self.advance(run, "sup", code=422)  # Already responded.
        run = self.advance(run, "sup2")
        self.assertEqual(run["payload"]["current_step"], 1)
        self.assertEqual(run["payload"]["current_assignees"], ["ap@example.test"])
        # A single "No" decides immediately.
        run2 = self.start(t)
        run2 = self.advance(run2, "sup2", result="no", comment="Over budget")
        self.assertEqual((run2["state"], run2["payload"]["current_step"]), ("closed", None))

    def test_all_approvers_task_step_waits_for_everyone(self):
        run = self.start(self.publish("all_approvers", kind="task"))
        run = self.advance(run, "sup", result="complete", comment="")
        self.assertEqual(run["payload"]["current_step"], 0)
        run = self.advance(run, "sup2", result="complete", comment="")
        self.assertEqual(run["payload"]["current_step"], 1)

    def test_environment_default_policy(self):
        self.assertRaises(RuntimeError, Policy, {"SLIOPS_WORKFLOW_ROLE_POLICY": "anyone"})
        self.policy.workflow_role_policy = "all_approvers"  # Builder left the choice to the default.
        t = self.publish()
        self.assertEqual(t["payload"]["steps"][0]["role_policy"], "all_approvers")

    def test_pinned_runs_without_policy_behave_as_published(self):
        """Runs pinned before role policies existed keep first-responder behaviour."""
        t = self.publish("first_responder")
        run = self.start(t)
        with self.db.tx(True) as q:
            p = run["payload"]
            del p["steps"][0]["role_policy"]
            q.execute("UPDATE records SET payload=? WHERE id=?", (encode(p), run["id"]))
        run = self.advance(self.current(run), "sup")
        self.assertEqual(run["payload"]["current_step"], 1)

    def test_role_holders_lookup_is_admin_only(self):
        self.assertEqual(
            {h["email"] for h in self.req("GET", "/workflows/role-holders?role=supervisor").json()},
            {"sup@example.test", "sup2@example.test"},
        )
        self.req("GET", "/workflows/role-holders?role=supervisor", user="sup", code=422)
        self.req("GET", "/workflows/role-holders?role=nonsense", code=422)


class UnauthorizedWorkflowActions(WorkflowFixtures):
    def test_unauthorized_actions_are_rejected(self):
        self.publish("first_responder", user="sup", code=422)  # Only administrators publish definitions.
        t = self.publish("first_responder")
        self.req(
            "POST", f"/workflows/templates/{t['id']}/retire", {"revision": t["revision"], "reason": "x"}, user="sup", code=422
        )
        run = self.start(t)
        self.advance(run, "employee", code=422)  # The requester is a participant but not an assignee.
        self.advance(run, "op", code=404)  # Not a participant.
        self.req("GET", f"/records/{run['id']}", user="op", code=404)
        self.advance(run, "sup", result="complete", code=422)  # Wrong result type for a decision.
        self.advance(run, "sup", comment="", code=422)  # Decisions need a comment.
        self.advance(run, "sup", revision=99, code=409)  # Stale revision.
        with self.db.tx(True) as q:  # Role removed mid-step.
            q.execute("UPDATE users SET roles=? WHERE email=?", (encode(["employee"]), "sup2@example.test"))
        self.advance(run, "sup2", code=422)
        done = self.advance(self.advance(run, "sup"), "ap", result="complete", comment="")
        self.assertEqual(done["state"], "closed")
        self.advance(done, "ap", result="complete", comment="", code=422)  # Closed run.
        self.req("POST", f"/workflows/templates/{t['id']}/retire", {"revision": t["revision"], "reason": "Replaced"})
        self.start(t, code=404)  # Retired definitions are hidden from employees.
        draft = self.req(
            "POST",
            "/workflows/templates",
            {
                "title": "Draft",
                "publish": False,
                "fields": [],
                "steps": [{"label": "A", "kind": "task", "mode": "user", "assignee": "ap@example.test", "next": None}],
            },
        ).json()
        self.start(draft, code=404)  # Drafts are not visible to employees.


class DuplicateSubmissions(WorkflowFixtures):
    def test_workflow_start_and_advance_are_idempotent(self):
        t = self.publish("first_responder")
        key = {"Idempotency-Key": "start-key-0123456789"}
        a = self.start(t, headers=key)
        b = self.start(t, headers=key)
        self.assertEqual(a["id"], b["id"])
        self.req(
            "POST",
            "/workflows/start",
            {"template_id": t["id"], "revision": t["revision"], "details": "Different", "values": {}},
            user="employee",
            code=409,
            headers=key,
        )
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM records WHERE kind='workflow_run'")["n"], 1)
        k2 = {"Idempotency-Key": "advance-key-0123456789"}
        first = self.advance(a, "sup", headers=k2)
        again = self.advance(a, "sup", headers=k2)  # Retry of the same click.
        self.assertEqual(first["revision"], again["revision"])
        self.assertEqual(len(self.current(a)["payload"]["decisions"]), 1)
        self.advance(a, "sup", code=409)  # A second click without the key hits the revision check.

    def test_create_endpoints_are_idempotent(self):
        key = {"Idempotency-Key": "vendor-key-0123456789"}
        body = {
            "title": "Vendor",
            "owners": [f"{u}@example.test" for u in ("employee", "op", "op2", "op3")],
            "reviewer": "review@example.test",
            "ap": "ap@example.test",
        }
        a = self.req("POST", "/vendor", body, user="employee", headers=key).json()
        b = self.req("POST", "/vendor", body, user="employee", headers=key).json()
        self.assertEqual(a["id"], b["id"])
        raw = base64.b64encode(self.pdf_bytes()).decode()
        doc = {
            "title": "NDA",
            "pdf": raw,
            "signers": [{"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65}],
        }
        dkey = {"Idempotency-Key": "doc-key-0123456789ab"}
        d1 = self.req("POST", "/documents", doc, user="legal", headers=dkey).json()
        d2 = self.req("POST", "/documents", doc, user="legal", headers=dkey).json()
        self.assertEqual(d1["id"], d2["id"])
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM records WHERE kind IN ('vendor','document')")["n"], 2)
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM notifications WHERE kind='signature'")["n"], 1)


class InterruptedSaves(Fixtures):
    def test_retry_after_lost_response_does_not_duplicate(self):
        """The request committed but the browser never saw the response; the retry resolves the outcome."""
        s = self.published_shift(datetime.now(timezone.utc) - timedelta(hours=13))
        key = {"Idempotency-Key": "handover-key-0123456789"}
        h1 = self.create("handover", self.handover_payload(s["id"]), state="draft", user="op", headers=key)
        h2 = self.create("handover", self.handover_payload(s["id"]), state="draft", user="op", headers=key)
        self.assertEqual(h1["id"], h2["id"])
        edited = {**h1["payload"], "sections": {**h1["payload"]["sections"], "General notes": "Edited"}}
        self.edit(h1, edited, user="op")
        self.edit(h1, edited, user="op", code=409)  # Retried edit with the old revision: no double apply.
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM revisions WHERE id=?", (h1["id"],))["n"], 2)

    def test_failure_mid_transaction_leaves_nothing_behind(self):
        t = self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        with self.db.tx() as q:
            before = {k: q.one(f"SELECT COUNT(*) AS n FROM {k}")["n"] for k in ("revisions", "events", "audit", "notifications")}
        with mock.patch("app.core.records.project", side_effect=RuntimeError("disk full")):
            r = self.req(
                "PUT",
                f"/records/{t['id']}",
                {
                    "kind": "task",
                    "title": "t",
                    "payload": {"body": "y", "assignees": ["op@example.test", "op2@example.test"]},
                    "state": "submitted",
                    "revision": 1,
                },
                user="sup",
                code=500,
            )
        self.assertIn("reference", r.json())
        with self.db.tx() as q:
            after = {k: q.one(f"SELECT COUNT(*) AS n FROM {k}")["n"] for k in ("revisions", "events", "audit", "notifications")}
            self.assertEqual(q.one("SELECT revision FROM records WHERE id=?", (t["id"],))["revision"], 1)
        self.assertEqual(before, after)
        self.edit(t, {"body": "y", "assignees": ["op@example.test"]}, user="sup")  # Same revision still editable.


class HandoverRevisions(Fixtures):
    def test_acknowledgements_stay_revision_specific(self):
        t = datetime.now(timezone.utc)
        s = self.published_shift(t - timedelta(hours=13))
        self.published_shift(t - timedelta(hours=1), ops=("op2", "op3", "op4"))
        h = self.create("handover", self.handover_payload(s["id"]), state="submitted", user="op")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2")
        self.req("POST", f"/records/{h['id']}/amend", {"revision": 1, "reason": "Typo", "payload": h["payload"]}, user="op")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2", code=409)  # Stale revision.
        acks = self.req("GET", "/operations/handover-acks", user="op2").json()
        self.assertEqual([(a["id"], a["revision"]) for a in acks], [(h["id"], 1)])  # Original receipt kept.
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 2}, user="op2")
        revisions = sorted(a["revision"] for a in self.req("GET", "/operations/handover-acks", user="op2").json())
        self.assertEqual(revisions, [1, 2])
        with self.assertRaises(Exception):  # Receipts are append-only.
            with self.db.tx(True) as q:
                q.execute("DELETE FROM handover_ack")


class HistoricalShiftStates(Fixtures):
    def test_states_are_preserved_and_legacy_closed_is_reported_not_reclassified(self):
        t = datetime.now(timezone.utc)
        done = self.published_shift(t - timedelta(hours=14))
        future = self.published_shift(t + timedelta(days=3))
        self.req(
            "POST", f"/schedule/{done['id']}/lifecycle", {"revision": 1, "state": "completed", "reason": "Ended"}, user="sup"
        )
        self.req(
            "POST",
            f"/schedule/{future['id']}/lifecycle",
            {"revision": 1, "state": "cancelled", "reason": "Plant outage"},
            user="sup",
        )
        with self.db.tx(True) as q:  # A shift closed by an earlier build.
            q.execute("UPDATE records SET state='closed' WHERE id=?", (future["id"],))
        legacy = self.req("GET", f"/records/{future['id']}", user="sup").json()
        self.assertEqual(legacy["state"], "closed")
        self.req(
            "POST",
            f"/schedule/{future['id']}/lifecycle",
            {"revision": legacy["revision"], "state": "completed", "reason": "guess"},
            user="sup",
            code=422,
        )  # No automatic or ad-hoc reclassification.
        with self.db.tx() as q:
            self.assertEqual(legacy_review(q)["legacy_closed_shifts"], [future["id"]])
            states = {r["id"]: r["state"] for r in q.all("SELECT id,state FROM records WHERE kind='shift'")}
        self.assertEqual(states[done["id"]], "completed")
        self.db.initialize()  # Re-running migrations changes nothing.
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT state FROM records WHERE id=?", (future["id"],))["state"], "closed")


if __name__ == "__main__":
    unittest.main()
