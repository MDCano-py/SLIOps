"""Operational discovery: authorization, data provenance and persistent feedback."""

from datetime import datetime, timedelta, timezone

from tests.harness import Base, vendor_fixture


class Intelligence(Base):
    def log(self, location="loc1", user="op", title="Recurring pump observation"):
        occurred = (datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat()
        return self.create(
            "shift_log",
            {
                "location": location,
                "category": "Maintenance",
                "summary": title,
                "details": "Pump vibration observed",
                "start": occurred,
                "assignees": [],
            },
            title=title,
            state="submitted",
            user=user,
        )

    def test_search_and_site_are_authorized(self):
        a = self.log()
        self.log("loc2", "op2", "Private other site observation")
        self.assertEqual([r["id"] for r in self.items("/discovery/search?query=pump", "op")], [a["id"]])
        self.assertEqual(self.items("/discovery/search?query=private", "op"), [])
        self.assertEqual(self.items("/discovery/search?query=pump", "employee"), [])
        self.assertEqual(self.items("/discovery/sites/loc1", "op")[0]["id"], a["id"])
        self.assertEqual(self.items("/discovery/sites/loc2", "op"), [])
        self.req("GET", "/discovery/sites/loc1", user="employee", code=403)
        self.assertEqual(len(self.items("/discovery/search?query=pump", "sup")), 2)

    def test_feedback_is_private_and_idempotent(self):
        body = {"category": "Issue", "title": "Print issue", "detail": "Preview does not load"}
        headers = {"Idempotency-Key": "test-feedback-0001"}
        first = self.req("POST", "/discovery/feedback", body, "employee", headers=headers).json()
        second = self.req("POST", "/discovery/feedback", body, "employee", headers=headers).json()
        self.assertEqual(first, second)
        self.assertEqual(self.items("/records?kind=feedback", "employee2"), [])
        self.assertEqual(len(self.items("/records?kind=feedback", "admin")), 1)
        self.assertEqual(len(self.req("GET", "/notifications", user="admin").json()), 1)
        self.req("GET", "/records/" + first["id"], user="employee2", code=404)

    def test_decision_and_outcome_keep_source_and_revision(self):
        source = self.log()
        body = {
            "source_id": source["id"],
            "revision": source["revision"],
            "title": "Inspect pump",
            "observation": "Vibration",
            "decision": "Inspect",
            "reason": "Abnormal observation",
            "expected_outcome": "Confirm cause",
        }
        r = self.req("POST", "/discovery/decisions", body, "op").json()
        self.assertEqual(r["payload"]["source_revision"], source["revision"])
        self.req("GET", "/records/" + r["id"], user="op2", code=404)
        self.req("POST", "/discovery/decisions", body, "op2", code=404)
        observed = {"revision": r["revision"], "observed": "Inspection completed", "evidence": "Maintenance record reference"}
        result = self.req("POST", "/discovery/decisions/" + r["id"] + "/outcome", observed, "sup").json()
        self.assertEqual(result["state"], "closed")
        self.assertEqual(result["payload"]["outcome"]["by"], "sup@example.test")
        history = self.req("GET", "/records/" + r["id"] + "/history", user="op").json()
        self.assertIsNone(history[-1]["snapshot"]["payload"]["outcome"])
        self.req("POST", "/discovery/decisions/" + r["id"] + "/outcome", observed, "sup", code=409)

    def test_health_does_not_claim_live_connection(self):
        x = self.req("GET", "/discovery/health", user="sup").json()
        self.assertFalse(x["maintainx"]["live_connectivity_verified"])
        self.assertEqual(x["maintainx"]["status"], "no_snapshot")
        self.assertEqual(x["logistics"], "disabled")
        self.req("GET", "/discovery/health", user="employee", code=422)

    def test_discovery_does_not_bypass_mandatory_notice_gate(self):
        source = self.log()
        self.create(
            "note",
            {
                "type": "Mandatory notice",
                "body": "Read before shift",
                "audience_mode": "selected",
                "assignees": ["op@example.test"],
            },
            user="sup",
        )
        self.assertEqual(self.items("/discovery/search?query=pump", "op"), [])
        self.req("GET", "/discovery/sites/loc1", user="op", code=428)
        self.req("POST", "/discovery/decisions", {"source_id": source["id"], "revision": source["revision"]}, "op", code=428)

    def test_search_does_not_match_restricted_vendor_fields(self):
        r = self.vendor()
        self.section(r["id"], 3, {**vendor_fixture(3), "tax_id": "99-7654321"}, "op3", submit=False)
        self.assertEqual(self.items("/discovery/search?query=99-7654321", "employee"), [])
        self.assertEqual(self.items("/discovery/search?query=99-7654321", "admin"), [])
