"""Regression tests for the targeted functional restoration patch."""
from app.auth import Identity
from tests.harness import Base


class OperationalRestoration(Base):
    def test_note_metadata_round_trip(self):
        payload = {"type": "Pressing point", "body": "Inspect pump", "assignees": ["op@example.test"], "urgency": "Urgent", "pinned": True}
        record = self.create("note", payload)
        actual = self.req("GET", f"/records/{record['id']}").json()["payload"]
        self.assertEqual(actual["urgency"], "Urgent")
        self.assertIs(actual["pinned"], True)
        self.assertEqual(actual["type"], "Pressing point")
        self.create("note", dict(payload, urgency="invented"), code=422)
        self.create("note", dict(payload, pinned="true"), code=422)

    def test_working_metadata_round_trip(self):
        payload = {"body": "Inspect pump", "assignees": ["op@example.test"], "board_kind": "work_order", "priority": "Urgent", "pinned": True, "affected_units": "Pump 1"}
        record = self.create("working", payload, state="submitted")
        actual = self.req("GET", f"/records/{record['id']}").json()["payload"]
        for key, value in payload.items():
            self.assertEqual(actual[key], value)

    def test_task_eta_priority_and_progress(self):
        payload = {"body": "Inspect pump", "assignees": ["op@example.test"], "priority": "Attention", "eta": "2030-01-01T12:00:00Z", "progress": 30}
        record = self.create("task", payload, state="submitted")
        actual = self.req("GET", f"/records/{record['id']}").json()["payload"]
        self.assertEqual(actual["priority"], "Attention")
        self.assertEqual(actual["eta"], "2030-01-01T12:00:00.000+00:00")
        self.assertEqual(actual["progress"], 30)
        self.create("task", dict(payload, progress=101), state="submitted", code=422)

    def test_local_return_routes_only(self):
        self.assertEqual(Identity.return_route("/#/operations/control-room?tab=Handovers"), "/#/operations/control-room?tab=Handovers")
        for value in (None, "//evil.example", "https://evil.example/", "/auth/logout", "/#/a\nb", "/#/a\\b"):
            self.assertEqual(Identity.return_route(value), "/")

    def test_coverage_remains_own_shift_only(self):
        shift = self.shift()
        body = {"shift_id": shift["id"], "revision": shift["revision"], "reason": "Coverage needed"}
        self.req("POST", "/coverage", body, user="op", headers={"Idempotency-Key": "restoration-coverage-op"})
        self.req("POST", "/coverage", body, user="admin", code=422, headers={"Idempotency-Key": "restoration-coverage-admin"})
