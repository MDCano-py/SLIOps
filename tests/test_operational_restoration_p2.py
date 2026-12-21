"""P2 regression tests for isolated fixture data only."""
from tests.harness import Base


class OperationalRestorationP2(Base):
    def test_activate_all_four_safety_forms_without_external_reference(self):
        result = self.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True}).json()
        self.assertEqual({r["form_key"] for r in result["items"]}, {"bol", "swp", "jsa_full", "jsa_lite"})
        self.assertTrue(all(r["status"] == "published" for r in result["items"]))
        catalog = self.req("GET", "/catalog", user="op").json()
        self.assertEqual(len(catalog["safety_schemas"]), 4)
        again = self.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True}).json()
        self.assertEqual({r["id"] for r in again["items"]}, {r["id"] for r in result["items"]})

    def test_ack_blocks_control_room_until_read(self):
        n = self.create("note", {"type": "Mandatory notice", "body": "Read this", "assignees": ["op@example.test"], "audience_mode": "selected"})
        self.req("GET", "/operations/context", user="op", code=428)
        self.req("GET", "/operations/context", user="op2")
        self.req("POST", f"/notices/{n['id']}/ack", {"revision": n["revision"]}, user="op")
        self.req("GET", "/operations/context", user="op")
        self.assertEqual(self.req("GET", "/notices", user="op").json(), [])

    def test_working_board_and_sop_metadata_persist(self):
        r = self.create("working", {"body": "Inspect pump", "assignees": [], "actions_taken": "Checked seal", "expected_resolution": "2027-01-01T12:00:00Z"}, state="submitted")
        self.assertEqual(r["payload"]["actions_taken"], "Checked seal")
        s = self.create("sop", {"body": "Procedure steps", "assignees": [], "purpose": "Operating scope", "procedure_revision": "2", "prerequisites": "Verify isolation"})
        self.assertEqual(s["payload"]["purpose"], "Operating scope")

    def test_calendar_range_validation(self):
        payload = {"body": "Maintenance window", "assignees": [], "event_category": "Maintenance", "due": "2027-01-01T10:00:00Z", "event_end": "2027-01-02T10:00:00Z"}
        r = self.create("calendar", payload, state="submitted")
        self.assertEqual(r["payload"]["event_category"], "Maintenance")
        self.create("calendar", {**payload, "event_end": "2026-12-30T10:00:00Z"}, state="submitted", code=422)

    def test_station_scope_respects_published_assignment(self):
        self.shift()
        r = self.create("working", {"body": "Station-specific issue", "assignees": [], "location": "loc1"}, state="submitted")
        self.req("GET", f"/records/{r['id']}", user="op")
        self.req("GET", f"/records/{r['id']}", user="op2", code=404)
        self.create("working", {"body": "Wrong station", "assignees": [], "location": "loc2"}, state="submitted", user="op", code=422)

    def test_handover_contacts_use_scheduled_crew(self):
        shift = self.shift(days=-0.25)
        self.shift(days=0.25, ops=("op2", "op", "op3"))
        payload = self.handover_payload(shift["id"])
        payload.update(departing_operator="op@example.test", incoming_operator="op2@example.test")
        r = self.create("handover", payload, state="draft", user="op")
        self.assertEqual(r["payload"]["incoming_operator"], "op2@example.test")
        self.edit(r, {**r["payload"], "incoming_operator": "op4@example.test"}, user="op", code=422)

    def test_only_high_admin_can_activate_templates(self):
        self.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True}, user="op", code=403)
