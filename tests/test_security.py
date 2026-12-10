"""Security regression checks: request integrity, headers, identity, cross-user access (IDOR)
and privileged endpoints. These complement, and do not replace, a Cyber review."""

import base64
import unittest

from app.core.db import encode
from app.core.records import verify_integrity
from tests.harness import Base, C


class Security(Base):
    def raw(self, method, path, headers, body=None):
        return self.client.request(method, "/api" + path, json=body, headers=headers)

    def test_gateway_identity_and_enrollment_required(self):
        base = {"x-sliops-request": "1", "origin": C["origin"]}
        self.assertEqual(self.raw("GET", "/me", base).status_code, 401)
        self.assertEqual(
            self.raw(
                "GET", "/me", {**base, "x-authbridge-secret": "wrong" * 8, "x-authbridge-email": "admin@example.test"}
            ).status_code,
            401,
        )
        self.req("GET", "/me", user="outsider", code=403)
        with self.db.tx(True) as q:
            q.execute("UPDATE users SET enabled=0 WHERE email=?", ("op@example.test",))
        self.req("GET", "/me", user="op", code=403)

    def test_cross_site_writes_rejected(self):
        ident = {"x-authbridge-secret": C["bridge_secret"], "x-authbridge-email": "admin@example.test"}
        self.assertEqual(
            self.raw(
                "POST", "/preferences", {**ident, "origin": "https://evil.test", "x-sliops-request": "1"}, {"theme": "dark"}
            ).status_code,
            403,
        )
        self.assertEqual(self.raw("POST", "/preferences", {**ident, "origin": C["origin"]}, {"theme": "dark"}).status_code, 403)
        big = {**ident, "origin": C["origin"], "x-sliops-request": "1", "content-length": "20000000"}
        self.assertEqual(self.client.post("/api/preferences", content=b"{}", headers=big).status_code, 413)

    def test_security_headers(self):
        r = self.req("GET", "/me")
        csp = r.headers["content-security-policy"]
        self.assertIn("script-src 'self'", csp)
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertEqual(r.headers["x-content-type-options"], "nosniff")
        self.assertEqual(r.headers["x-frame-options"], "DENY")
        self.assertEqual(r.headers["cache-control"], "no-store")
        self.assertTrue(r.headers["x-request-id"])

    def test_cross_user_record_access(self):
        form = self.create(
            "form",
            {"form_type": "general", "fields": {"Subject": "Private", "Description": "x", "Requested date": "x"}},
            state="submitted",
            user="employee",
        )
        self.req("GET", f"/records/{form['id']}", user="employee2", code=404)
        self.req("GET", f"/records/{form['id']}/history", user="employee2", code=404)
        self.req("POST", f"/records/{form['id']}/export", {"format": "json"}, user="employee2", code=404)
        self.edit(form, user="employee2", code=404)
        draft = self.create(
            "form",
            {"form_type": "general", "fields": {"Subject": "Draft", "Description": "", "Requested date": ""}},
            state="draft",
            user="employee",
        )
        self.req("GET", f"/records/{draft['id']}", user="admin", code=404)  # Drafts are private, even from admins.
        raw = base64.b64encode(self.pdf_bytes()).decode()
        doc = self.req(
            "POST",
            "/documents",
            {
                "title": "NDA",
                "pdf": raw,
                "signers": [{"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65}],
            },
            user="legal",
        ).json()
        self.req("GET", f"/documents/{doc['id']}/pdf", user="op2", code=404)
        self.req("POST", f"/documents/{doc['id']}/sign", {"revision": 1, "field": 0, "consent": True}, user="op2", code=404)

    def test_privileged_endpoints(self):
        for path in ("/admin/users", "/admin/audit", "/data/events", "/data/outbox?consumer=x", "/integrations/maintainx"):
            self.req("GET", path, user="employee", code=422)
        self.req("POST", "/admin/users", {"email": "x@example.test", "name": "X", "roles": ["high_admin"]}, user="sup", code=422)
        self.req(
            "POST", "/admin/users", {"email": "admin@example.test", "name": "Admin", "roles": ["employee"]}, code=422
        )  # No self-demotion.
        self.req("POST", "/admin/users", {"email": "x@evil.test", "name": "X", "roles": ["employee"]}, code=422)
        self.req("POST", "/schedule/import", {"csv": "x"}, user="op", code=422)

    def test_notifications_belong_to_their_recipient(self):
        self.create("task", {"body": "x", "assignees": ["op@example.test"]}, state="submitted", user="sup")
        nid = self.req("GET", "/notifications", user="op").json()[0]["id"]
        self.req("POST", f"/notifications/{nid}/read", {}, user="op2", code=422)
        self.req("POST", f"/notifications/{nid}/read", {}, user="op")

    def test_history_tampering_is_detected(self):
        r = self.create("note", {"type": "Operational note", "body": "Original", "assignees": []}, user="sup")
        with self.db.tx() as q:
            self.assertEqual(verify_integrity(q), [])
        with self.db.tx(True) as q:  # Direct database edit of the mutable current-state table.
            q.execute(
                "UPDATE records SET payload=? WHERE id=?",
                (encode({"type": "Operational note", "body": "Edited", "assignees": []}), r["id"]),
            )
        history = self.req("GET", f"/records/{r['id']}/history", user="sup").json()
        self.assertEqual(history[0]["snapshot"]["payload"]["body"], "Original")  # Revisions keep what was released.
        with self.db.tx() as q:  # `python -m app.manage verify` reports the drift.
            self.assertEqual(verify_integrity(q)[0]["problem"], "current state differs from its latest revision")
        with self.assertRaises(Exception):
            with self.db.tx(True) as q:
                q.execute("UPDATE revisions SET snapshot=? WHERE id=?", ("{}", r["id"]))

    def test_errors_do_not_leak_internals(self):
        r = self.req(
            "POST",
            "/records",
            {"kind": "form", "title": "t", "payload": {"form_type": "general", "fields": "nope"}},
            user="employee",
            code=422,
        )
        self.assertNotIn("Traceback", r.text)
        self.req("GET", "/records/../../etc/passwd", code=404)


if __name__ == "__main__":
    unittest.main()
