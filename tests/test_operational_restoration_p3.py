"""P3 backend regression candidates; use disposable fixture databases only."""
from tests.harness import Base


class OperationalRestorationP3(Base):
    def coverage(self):
        s = self.shift()
        r = self.req("POST", "/coverage", {"shift_id": s["id"], "revision": s["revision"], "reason": "Test"}, user="op").json()
        return s, r

    def test_cancel_request_keeps_shift_and_notifies_applicant(self):
        s, r = self.coverage()
        self.assertEqual(r["payload"]["locations"], ["loc1"])
        r = self.req("POST", f"/coverage/{r['id']}/apply", {"revision": r["revision"]}, user="op4").json()
        self.req("POST", f"/coverage/{r['id']}/cancel", {"revision": r["revision"]}, user="op4", code=422)
        out = self.req("POST", f"/coverage/{r['id']}/cancel", {"revision": r["revision"]}, user="op").json()
        self.assertEqual(out["state"], "cancelled")
        self.assertEqual(self.req("GET", f"/records/{s['id']}", user="op").json()["revision"], s["revision"])
        self.req("POST", f"/coverage/{r['id']}/award", {"revision": out["revision"], "email": "op4@example.test"}, user="sup", code=422)

    def test_withdraw_and_award(self):
        s, r = self.coverage()
        r = self.req("POST", f"/coverage/{r['id']}/apply", {"revision": r["revision"]}, user="op4").json()
        self.req("POST", f"/coverage/{r['id']}/withdraw", {"revision": r["revision"]}, user="op2", code=422)
        r = self.req("POST", f"/coverage/{r['id']}/withdraw", {"revision": r["revision"]}, user="op4").json()
        self.assertEqual(r["payload"]["applications"], [])
        r = self.req("POST", f"/coverage/{r['id']}/apply", {"revision": r["revision"]}, user="op4").json()
        out = self.req("POST", f"/coverage/{r['id']}/award", {"revision": r["revision"], "email": "op4@example.test"}, user="sup").json()
        self.assertEqual(out["state"], "closed")
        shift = self.req("GET", f"/records/{s['id']}", user="sup").json()
        self.assertTrue(any(a["email"] == "op4@example.test" for a in shift["payload"]["assignments"]))

    def test_signed_out_requires_explicit_login(self):
        r = self.req("POST", "/logout", {}, user="op")
        self.assertEqual(r.json()["redirect"], "/signed-out")
        self.req("GET", "/me", user="op", code=401)
        self.assertEqual(self.client.get("/signed-out").status_code, 200)
        self.client.get("/auth/login", follow_redirects=False)
        self.req("GET", "/me", user="op")

    def test_catalog_supplies_eligible_independent_reviewer_candidates(self):
        self.req("POST", "/safety-forms/schemas/import-recovered", {"activate": True})
        c = self.req("GET", "/catalog", user="op").json()
        swp = next(x for x in c["safety_schemas"] if x["form_key"] == "swp")
        options = c["safety_assignment_options"][swp["id"]]["approvals"]["permit_approver"]
        self.assertIn("sup@example.test", options)
        self.assertNotIn("op@example.test", options)
