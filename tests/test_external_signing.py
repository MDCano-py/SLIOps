"""External signer invitation, one-time code, separate session and execution evidence."""

import base64
import json

from app.domains.external_signing import deliver_external_batch, open_delivery_payload
from tests.harness import Base, C


class ExternalOff(Base):
    def test_boundary_closed(self):
        self.assertFalse(self.req("GET", "/external/status").json()["enabled"])
        self.req("POST", "/documents/missing/external-invites", {"field": 0, "revision": 1}, user="legal", code=403)


class ExternalSigning(Base):
    policy_env = {"SLIOPS_EXTERNAL_SIGNING": "on"}

    def document(self):
        raw = self.pdf_bytes()
        signers = [
            {"email": "op@example.test", "page": 1, "x": 72, "y": 72, "w": 220, "h": 65},
            {
                "party": "external",
                "email": "signer@vendor.test",
                "name": "External Signer",
                "page": 1,
                "x": 72,
                "y": 200,
                "w": 220,
                "h": 65,
            },
        ]
        return self.req(
            "POST",
            "/documents",
            {"title": "External agreement", "pdf": base64.b64encode(raw).decode(), "signers": signers},
            user="legal",
        ).json()

    def delivery(self):
        with self.db.tx() as q:
            row = q.one("SELECT payload FROM external_deliveries ORDER BY created DESC LIMIT 1")
        self.assertFalse(row["payload"].startswith("{"), "delivery payload must be sealed at rest")
        return open_delivery_payload(row["payload"], C["secret"])

    def test_invite_otp_sign_and_secrets(self):
        record = self.document()
        self.req(
            "POST",
            f"/documents/{record['id']}/external-invites",
            {"field": 1, "revision": record["revision"]},
            user="employee",
            code=422,
        )
        self.req(
            "POST",
            f"/documents/{record['id']}/sign",
            {"revision": record["revision"], "field": 1, "consent": True},
            user="legal",
            code=422,
        )
        invited = self.req(
            "POST",
            f"/documents/{record['id']}/external-invites",
            {"field": 1, "revision": record["revision"]},
            user="legal",
        ).json()
        self.assertNotIn("token", invited)
        self.assertNotIn("code", invited)
        self.assertEqual(invited["delivery_status"], "awaiting_channel")
        payload = self.delivery()
        with self.db.tx() as q:
            stored = q.one("SELECT token_hash, otp_hash FROM external_invitations WHERE id=?", (invited["invitation_id"],))
            audit_blob = " ".join(row["detail"] for row in q.all("SELECT detail FROM audit"))
        self.assertNotEqual(stored["token_hash"], payload["token"])
        self.assertNotIn(payload["token"], audit_blob)
        self.assertNotIn(payload["code"], audit_blob)
        self.req("POST", "/external/otp", {"token": payload["token"]}, code=422)
        self.req("POST", "/external/session", {"token": payload["token"], "otp": "000000", "document_id": "other"}, code=422)
        for _ in range(5):
            self.req("POST", "/external/session", {"token": payload["token"], "otp": "000000"}, code=422)
        self.req("POST", "/external/session", {"token": payload["token"], "otp": payload["code"]}, code=422)

    def test_session_duplicate_revoke_and_delivery(self):
        record = self.document()
        invited = self.req(
            "POST",
            f"/documents/{record['id']}/external-invites",
            {"field": 1, "revision": record["revision"]},
            user="legal",
            headers={"Idempotency-Key": "d" * 20},
        ).json()
        replay = self.req(
            "POST",
            f"/documents/{record['id']}/external-invites",
            {"field": 1, "revision": record["revision"]},
            user="legal",
            headers={"Idempotency-Key": "d" * 20},
        ).json()
        self.assertEqual(invited["invitation_id"], replay["invitation_id"])
        payload = self.delivery()

        class Channel:
            def __init__(self):
                self.sent = []

            def send_external(self, channel, body):
                self.sent.append((channel, body))

        channel = Channel()
        with self.db.tx(True) as q:
            q.execute("UPDATE external_deliveries SET status='pending'")
        self.assertEqual(deliver_external_batch(self.db, channel, secret=C["secret"]), 1)
        with self.db.tx() as q:
            stored = q.one("SELECT payload, status FROM external_deliveries ORDER BY created DESC LIMIT 1")
        self.assertEqual(stored["status"], "delivered")
        self.assertEqual(json.loads(stored["payload"]), {"purged": True})
        self.assertEqual(channel.sent[0][1]["code"], payload["code"])
        first = self.client.post(
            "/api/external/session",
            json={"token": payload["token"], "otp": payload["code"]},
            headers={"origin": "https://sliops.test", "x-sliops-request": "1"},
        )
        self.assertEqual(first.status_code, 200, first.text)
        second = self.client.post(
            "/api/external/session",
            json={"token": payload["token"], "otp": payload["code"], "document_id": record["id"]},
            headers={"origin": "https://sliops.test", "x-sliops-request": "1"},
        )
        self.assertEqual(second.status_code, 200, second.text)
        wrong = self.client.post(
            "/api/external/sign",
            json={"consent": True, "document_id": "not-this-document"},
            headers={"origin": "https://sliops.test", "x-sliops-request": "1"},
        )
        self.assertEqual(wrong.status_code, 422, wrong.text)
        signed = self.client.post(
            "/api/external/sign",
            json={"consent": True, "method": "electronic"},
            headers={"origin": "https://sliops.test", "x-sliops-request": "1", "Idempotency-Key": "e" * 20},
        )
        self.assertEqual(signed.status_code, 200, signed.text)
        duplicate = self.client.post(
            "/api/external/sign",
            json={"consent": True, "method": "electronic"},
            headers={"origin": "https://sliops.test", "x-sliops-request": "1", "Idempotency-Key": "f" * 20},
        )
        self.assertEqual(duplicate.status_code, 200, duplicate.text)
        self.assertTrue(duplicate.json()["duplicate"])
        self.assertEqual(signed.json()["sha256"], duplicate.json()["sha256"])
        with self.db.tx() as q:
            self.assertEqual(q.one("SELECT COUNT(*) AS n FROM external_evidence")["n"], 1)
            detail = " ".join(row["detail"] for row in q.all("SELECT detail FROM audit"))
        self.assertNotIn(payload["token"], detail)
        self.assertNotIn(payload["code"], detail)
        self.req(
            "POST",
            f"/documents/{record['id']}/external-invites/{invited['invitation_id']}/revoke",
            {"reason": "Signer replaced"},
            user="legal",
            code=422,
        )

    def test_revoke_blocks_the_invitation(self):
        record = self.document()
        invited = self.req(
            "POST",
            f"/documents/{record['id']}/external-invites",
            {"field": 1, "revision": record["revision"]},
            user="legal",
        ).json()
        payload = self.delivery()
        self.req(
            "POST",
            f"/documents/{record['id']}/external-invites/{invited['invitation_id']}/revoke",
            {"reason": "Wrong recipient"},
            user="legal",
        )
        self.req("POST", "/external/session", {"token": payload["token"], "otp": payload["code"]}, code=422)
