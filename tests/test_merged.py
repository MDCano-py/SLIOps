"""Operational features ported from the 2.0 Corrective build, plus regressions for the weaknesses
identified in both builds during the comparison. All data is temporary test data."""

import base64
import sqlite3
import threading
import unittest
from datetime import datetime, timedelta, timezone

import httpx

from app.core.db import encode, now
from app.core.notifications import deliver_batch
from app.maintainx import fetch_resource, persist
from app.schedule_import import COLUMNS
from tests.harness import PG, Base, vendor_fixture


def iso(dt):
    return dt.isoformat()


class Fixtures(Base):
    def published_shift(self, start, hours=12, ops=("op", "op2", "op3"), locs=("loc1", "loc2", "loc3"), shift_type="Day"):
        payload = {
            "start": iso(start),
            "end": iso(start + timedelta(hours=hours)),
            "shift_type": shift_type,
            "assignments": [{"email": f"{o}@example.test", "locations": [loc]} for o, loc in zip(ops, locs, strict=False)],
        }
        return self.create("shift", payload, user="sup")

    def observation(self, location="loc1", start=None):
        return {
            "location": location,
            "category": "Operations",
            "summary": "Event",
            "details": "Observed",
            "start": iso(start) if start else now(),
            "end": None,
            "assignees": [],
        }


class SiteHistory(Fixtures):
    policy_env = {"SLIOPS_SITE_HISTORY_LOOKBACK_HOURS": "0"}

    def test_site_scope_matches_corrective_rule(self):
        self.published_shift(datetime.now(timezone.utc) - timedelta(hours=1))
        r = self.create("shift_log", self.observation("loc2"), state="submitted", user="op")  # Report outside own site.
        self.req("GET", f"/records/{r['id']}", user="op2")  # Assigned to loc2.
        self.req("GET", f"/records/{r['id']}", user="op3", code=404)  # Assigned elsewhere.
        self.req("GET", f"/records/{r['id']}", user="op")  # Author.
        self.req("GET", f"/records/{r['id']}", user="sup")  # Supervisor oversight.


class ShiftContinuity(Fixtures):
    """New: an incoming operator can read recent history at their own site from before their shift."""

    def test_incoming_operator_reads_recent_site_history(self):
        t = datetime.now(timezone.utc)
        recent = self.create("shift_log", self.observation("loc1", t - timedelta(hours=20)), state="submitted", user="op4")
        old = self.create("shift_log", self.observation("loc1", t - timedelta(hours=100)), state="submitted", user="op4")
        other = self.create("shift_log", self.observation("loc2", t - timedelta(hours=5)), state="submitted", user="op4")
        self.req("GET", f"/records/{recent['id']}", user="op", code=404)  # No assignment yet.
        self.published_shift(t - timedelta(hours=1))  # op takes loc1 now.
        self.req("GET", f"/records/{recent['id']}", user="op")  # 20 h before the shift: within the 72 h default.
        self.req("GET", f"/records/{old['id']}", user="op", code=404)  # Beyond the look-back.
        self.req("GET", f"/records/{other['id']}", user="op", code=404)  # Different site.
        self.published_shift(t + timedelta(days=2), ops=("op4", "op2", "op3"), locs=("loc4", "loc2", "loc3"))
        self.req("GET", f"/records/{recent['id']}", user="op2", code=404)  # Future assignments grant nothing.


class Schedules(Fixtures):
    def csv(self, rows):
        return ",".join(COLUMNS) + "\n" + "\n".join(rows)

    def rows(self, day, ops=("op", "op2", "op3"), start="06:00", end="18:00", category="operator"):
        return [f"{o}@example.test,,loc{i},{day},{start},{end},{category},Day," for i, o in enumerate(ops, 1)]

    def test_import_preview_then_atomic_publish(self):
        day = (datetime.now(timezone.utc) + timedelta(days=4)).date().isoformat()
        raw = self.csv(self.rows(day))
        preview = self.req("POST", "/schedule/import", {"csv": raw}, user="sup").json()
        self.assertEqual(preview["count"], 1)
        self.assertEqual(self.items("/records?kind=shift", user="sup"), [])  # Preview writes nothing.
        self.req("POST", "/schedule/import", {"csv": raw, "publish": True, "fingerprint": "wrong"}, user="sup", code=422)
        self.req("POST", "/schedule/import", {"csv": raw, "publish": True, "fingerprint": preview["fingerprint"]}, user="sup")
        self.req(
            "POST", "/schedule/import", {"csv": raw, "publish": True, "fingerprint": preview["fingerprint"]}, user="sup", code=422
        )
        shifts = self.items("/records?kind=shift", user="sup")
        self.assertEqual(len(shifts), 1)
        self.assertEqual(shifts[0]["state"], "published")
        self.assertEqual(len(self.req("GET", "/notifications", user="op").json()), 1)

    def test_import_rejects_what_it_cannot_map(self):
        day = (datetime.now(timezone.utc) + timedelta(days=4)).date().isoformat()
        self.req("POST", "/schedule/import", {"csv": self.csv(self.rows(day, category="driver"))}, user="sup", code=422)
        self.req(
            "POST", "/schedule/import", {"csv": self.csv(self.rows(day, ops=("op", "op2")))}, user="sup", code=422
        )  # Two operators.
        bad_station = self.csv([r.replace(",loc1,", ",unknown,") for r in self.rows(day)])
        self.req("POST", "/schedule/import", {"csv": bad_station}, user="sup", code=422)
        self.req("POST", "/schedule/import", {"csv": "a,b\n1,2"}, user="sup", code=422)
        # 2027-03-14 02:30 does not exist in Central time (spring forward).
        self.req(
            "POST",
            "/schedule/import",
            {"csv": self.csv(self.rows("2027-03-14", start="02:30", end="14:00"))},
            user="sup",
            code=422,
        )
        self.req("POST", "/schedule/import", {"csv": self.csv(self.rows(day))}, user="op", code=422)  # Supervisors only.

    def test_location_cannot_be_double_covered(self):
        start = datetime.now(timezone.utc) + timedelta(days=3)
        self.published_shift(start)
        payload = {
            "start": iso(start + timedelta(hours=2)),
            "end": iso(start + timedelta(hours=14)),
            "shift_type": "Day",
            "assignments": [
                {"email": "op4@example.test", "locations": ["loc1"]},
                {"email": "admin@example.test", "locations": ["loc4"]},
            ],
        }
        with self.db.tx(True) as q:  # Make a fourth and fifth operator available.
            q.execute(
                "UPDATE users SET roles=? WHERE email=?",
                (encode(["employee", "operator", "high_admin", "admin"]), "admin@example.test"),
            )
            q.execute(
                "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)", ("op5@example.test", "Op5", encode(["operator"]))
            )
        payload["assignments"].append({"email": "op5@example.test", "locations": ["loc2"]})
        self.create("shift", payload, user="sup", code=422)

    def test_started_shift_is_immutable(self):
        s = self.published_shift(datetime.now(timezone.utc) - timedelta(hours=1))
        self.edit(s, {**s["payload"], "shift_type": "Night"}, user="sup", code=422)


class Handovers(Fixtures):
    def test_incoming_acknowledgement_during_later_shift(self):
        t = datetime.now(timezone.utc)
        night = self.published_shift(t - timedelta(hours=13), shift_type="Night")
        self.published_shift(t - timedelta(hours=1), ops=("op2", "op3", "op4"))
        h = self.create("handover", self.handover_payload(night["id"]), state="submitted", user="op")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2", code=422)  # Once.
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op", code=422)  # Not the author.
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="employee", code=403)
        self.assertEqual(len(self.req("GET", "/operations/handover-acks", user="sup").json()), 1)
        self.assertEqual(len(self.req("GET", "/operations/handover-acks", user="op3").json()), 0)

    def test_acknowledgement_requires_a_later_assignment(self):
        night = self.published_shift(datetime.now(timezone.utc) - timedelta(hours=13), shift_type="Night")
        h = self.create("handover", self.handover_payload(night["id"]), state="submitted", user="op")
        self.req("POST", f"/operations/handovers/{h['id']}/ack", {"revision": 1}, user="op2", code=422)


class MaintainX(Fixtures):
    def snapshot(self):
        with self.db.tx(True) as q:
            q.execute("UPDATE locations SET external_ids=? WHERE id=?", (encode({"MaintainX": "mx-root"}), "loc1"))
        persist(
            self.db,
            "default",
            {
                "locations": [{"id": "mx-root", "name": "Site"}, {"id": "mx-child", "parentId": "mx-root", "name": "Unit"}],
                "assets": [
                    {"id": "a", "locationId": "mx-child", "name": "Pump"},
                    {"id": "b", "parentId": "a", "name": "Seal"},
                    {"id": "unmapped", "locationId": "unknown"},
                ],
            },
        )

    def test_assets_inherit_through_parents(self):
        self.snapshot()
        self.assertEqual({a["id"] for a in self.req("GET", "/operations/assets/loc1", user="op").json()["assets"]}, {"a", "b"})
        self.assertEqual(self.req("GET", "/operations/assets/loc2", user="op").json()["assets"], [])
        self.req("GET", "/operations/assets/loc1", user="employee", code=403)
        self.create("shift_log", {**self.observation(), "asset_id": "unmapped"}, state="submitted", user="op", code=422)
        r = self.create("shift_log", {**self.observation(), "asset_id": "b"}, state="submitted", user="op")
        self.assertEqual((r["payload"]["asset_source"], r["payload"]["asset_name"]), ("MaintainX", "Seal"))
        discovery = self.req("GET", "/integrations/maintainx").json()
        self.assertEqual({(x["id"], x["mapped"]) for x in discovery["locations"]}, {("mx-root", True), ("mx-child", False)})

    def test_without_snapshot_reporting_still_works(self):
        self.assertEqual(self.req("GET", "/operations/assets/loc1", user="op").json(), {"snapshot": None, "assets": []})
        self.create("shift_log", self.observation(), state="submitted", user="op")

    def test_pagination_cannot_leave_maintainx(self):
        def respond(req):
            return httpx.Response(200, json={"locations": [{"id": "1"}], "nextPageUrl": "https://untrusted.example/locations"})

        with httpx.Client(transport=httpx.MockTransport(respond)) as client:
            with self.assertRaises(ValueError):
                fetch_resource(client, "locations", pause=lambda _: None)

    def test_rate_limits_are_retried_and_duplicates_rejected(self):
        calls = []

        def respond(req):
            calls.append(1)
            if len(calls) == 1:
                return httpx.Response(429, headers={"retry-after": "1"})
            return httpx.Response(200, json={"assets": [{"id": "1"}, {"id": "1"}]})

        with httpx.Client(transport=httpx.MockTransport(respond)) as client:
            with self.assertRaises(ValueError):
                fetch_resource(client, "assets", pause=lambda _: None)
        self.assertEqual(len(calls), 2)


class EventReceipts(Fixtures):
    def test_per_consumer_at_least_once(self):
        self.create("shift_log", self.observation(), state="submitted", user="op")
        self.req("GET", "/data/outbox?consumer=test", user="employee", code=422)
        events = self.req("GET", "/data/outbox?consumer=test").json()
        self.assertEqual(len(events), 1)
        for _ in range(2):  # Idempotent acknowledgement.
            self.req("POST", "/data/outbox/ack", {"consumer": "test", "event_ids": [events[0]["id"]]})
        self.assertEqual(self.req("GET", "/data/outbox?consumer=test").json(), [])
        self.assertEqual(len(self.req("GET", "/data/outbox?consumer=other").json()), 1)
        self.req("POST", "/data/outbox/ack", {"consumer": "test", "event_ids": ["missing"]}, code=422)

    def test_late_commit_is_not_skipped(self):
        """An event whose timestamp is older than one already consumed is still delivered."""
        self.create("shift_log", self.observation(), state="submitted", user="op")
        first = self.req("GET", "/data/outbox?consumer=uns").json()
        self.req("POST", "/data/outbox/ack", {"consumer": "uns", "event_ids": [e["id"] for e in first]})
        with self.db.tx(True) as q:  # Simulate a transaction that committed late with an earlier timestamp.
            q.execute(
                "INSERT INTO events VALUES (?,?,?,?,?,?)",
                ("late-event", "2000-01-01T00:00:00.000+00:00", "shift_log", "x", 1, "{}"),
            )
        self.assertEqual([e["id"] for e in self.req("GET", "/data/outbox?consumer=uns").json()], ["late-event"])


class Idempotency(Fixtures):
    def test_payload_aware(self):
        body = {"form_type": "general", "fields": {"Subject": "A", "Description": "B", "Requested date": "2026-12-10"}}
        key = {"Idempotency-Key": "payload-key-0123456789"}
        a = self.create("form", body, state="submitted", user="employee", headers=key)
        b = self.create("form", body, state="submitted", user="employee", headers=key)
        self.assertEqual(a["id"], b["id"])
        changed = {**body, "fields": {**body["fields"], "Subject": "Different"}}
        self.create("form", changed, state="submitted", user="employee", headers=key, code=409)
        self.assertEqual(len(self.items("/records?kind=form", user="employee")), 1)


class Reopen(Fixtures):
    def test_audited_reopen_by_authorized_roles(self):
        n = self.create("note", {"type": "Operational note", "body": "Info", "assignees": []}, user="sup")
        n = self.edit(n, state="closed", user="sup")
        self.req(
            "POST", f"/records/{n['id']}/reopen", {"revision": n["revision"], "reason": "Closed in error"}, user="op", code=422
        )
        self.req("POST", f"/records/{n['id']}/reopen", {"revision": n["revision"]}, user="sup", code=422)  # Reason required.
        r = self.req(
            "POST", f"/records/{n['id']}/reopen", {"revision": n["revision"], "reason": "Closed in error"}, user="sup"
        ).json()
        self.assertEqual((r["state"], r["payload"]["reopened"]["reason"]), ("published", "Closed in error"))
        self.req("POST", f"/records/{n['id']}/reopen", {"revision": r["revision"], "reason": "again"}, user="sup", code=422)
        with self.db.tx() as q:
            self.assertTrue(q.one("SELECT id FROM audit WHERE action='record.reopen' AND target=?", (n["id"],)))

    def test_submitted_forms_cannot_be_reopened(self):
        f = self.create(
            "form",
            {"form_type": "general", "fields": {"Subject": "A", "Description": "B", "Requested date": "x"}},
            state="submitted",
            user="employee",
        )
        self.req("POST", f"/records/{f['id']}/reopen", {"revision": 1, "reason": "x"}, user="admin", code=422)


class Coverage(Fixtures):
    def test_stale_coverage_cannot_be_applied_for(self):
        s = self.published_shift(datetime.now(timezone.utc) + timedelta(days=2))
        c = self.req("POST", "/coverage", {"shift_id": s["id"], "revision": 1, "reason": "Appointment"}, user="op").json()
        self.edit(s, {**s["payload"], "shift_type": "Night"}, user="sup")  # Shift changed after the request.
        self.req("POST", f"/coverage/{c['id']}/apply", {"revision": 1}, user="op4", code=422)


class Documents(Fixtures):
    def test_documents_visible_to_participants_only(self):
        raw = base64.b64encode(self.pdf_bytes()).decode()
        signers = [{"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65}]
        r = self.req("POST", "/documents", {"title": "NDA", "pdf": raw, "signers": signers}, user="legal").json()
        self.req("GET", f"/records/{r['id']}", user="op")
        self.req("GET", f"/records/{r['id']}", user="admin")  # High administrator.
        with self.db.tx(True) as q:
            q.execute(
                "INSERT INTO users(email,name,roles,enabled) VALUES (?,?,?,1)",
                ("legal2@example.test", "Legal2", encode(["legal"])),
            )
        self.req("GET", f"/records/{r['id']}", user="legal2", code=404)  # Not a participant.


class NotificationDelivery(Fixtures):
    policy_env = {"SLIOPS_NOTIFY_CHANNELS": "email"}

    def test_delivery_runs_outside_database_transactions(self):
        self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        db, tmp = self.db, self.tmp
        seen = []

        class Probe:
            """While 'sending', prove no write transaction or row lock is held by the worker."""

            def send(self, channel, email, payload):
                if PG:
                    import psycopg

                    with psycopg.connect(db.dsn, autocommit=False) as con:
                        con.execute("SET lock_timeout = '500ms'")
                        con.execute("SELECT id FROM outbox FOR UPDATE NOWAIT").fetchall()
                        con.rollback()
                else:
                    con = sqlite3.connect(tmp.name + "/test.db", timeout=0.5)
                    con.execute("BEGIN IMMEDIATE")
                    con.execute("ROLLBACK")
                    con.close()
                with db.tx() as q:
                    seen.append(q.one("SELECT status FROM outbox")["status"])

        self.assertEqual(deliver_batch(db, Probe()), 1)
        self.assertEqual(seen, ["sending"])  # Claimed and committed before the network call.
        with db.tx() as q:
            row = q.one("SELECT status,claimed_until FROM outbox")
        self.assertEqual((row["status"], row["claimed_until"]), ("delivered", None))

    def test_expired_claim_is_retried(self):
        self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        with self.db.tx(True) as q:  # A worker claimed the row and died.
            q.execute("UPDATE outbox SET status='sending',claimed_until=?", ("2000-01-01T00:00:00.000+00:00",))

        class Ok:
            def send(self, *a):
                pass

        self.assertEqual(deliver_batch(self.db, Ok()), 1)


@unittest.skipUnless(PG, "PostgreSQL concurrency")
class PostgresVendorConcurrency(Fixtures):
    def test_contributors_save_different_sections_concurrently(self):
        rid = self.vendor()["id"]
        codes = []

        def save(index, user):
            r = self.client.post(
                f"/api/vendor/{rid}/section",
                json={"index": index, "section_version": 1, "value": vendor_fixture(index), "submit": False},
                headers={
                    "x-authbridge-secret": "b" * 40,
                    "x-authbridge-email": f"{user}@example.test",
                    "x-sliops-request": "1",
                    "origin": "https://sliops.test",
                },
            )
            codes.append(r.status_code)

        threads = [threading.Thread(target=save, args=a) for a in ((1, "op"), (2, "op2"), (3, "op3"))]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(codes, [200, 200, 200])
        view = self.req("GET", f"/records/{rid}", user="admin").json()
        self.assertEqual([s["version"] for s in view["payload"]["sections"]], [1, 2, 2, 2])
        self.assertEqual(view["revision"], 4)


if __name__ == "__main__":
    unittest.main()
