"""Recovered safety definitions, MaintainX work orders, delegation, BC lookup and native migration."""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from unittest import mock

import httpx

from app.business_central import BusinessCentralClient
from app.core.db import digest, encode
from app.maintainx import mapped_work_orders, persist
from tests.harness import Base
from tests.test_merged import Fixtures


class RecoveredSafety(Base):
    def test_import_recovered_stays_draft_until_approved(self):
        result = self.req("POST", "/safety-forms/schemas/import-recovered", {}, user="admin").json()
        self.assertEqual(len(result["items"]), 4)
        keys = {item["form_key"] for item in result["items"]}
        self.assertEqual(keys, {"bol", "jsa_lite", "jsa_full", "swp"})
        for item in result["items"]:
            self.assertEqual(item["status"], "draft")
            self.assertEqual(item["source_label"], "recovered-wos-index")
        libraries = self.req("GET", "/safety-forms/libraries", user="op").json()
        self.assertTrue(libraries["activities"])
        self.assertTrue(libraries["bol_chemicals"])
        published = self.req(
            "POST",
            f"/safety-forms/schemas/{result['items'][0]['id']}/publish",
            {"approval_reference": "HSE-TEST-OK"},
            user="admin",
        ).json()
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["approval_reference"], "HSE-TEST-OK")


class MaintainXWorkOrders(Fixtures):
    def test_mapped_work_orders_and_prefill(self):
        with self.db.tx(True) as q:
            q.execute(
                "UPDATE locations SET external_ids=? WHERE id='loc1'",
                (encode({"MaintainX": "mx-loc-1"}),),
            )
        persist(
            self.db,
            "default",
            {
                "locations": [{"id": "mx-loc-1", "name": "Site", "parentId": None}],
                "assets": [{"id": "a1", "name": "Pump", "locationId": "mx-loc-1", "parentId": None}],
                "workOrders": [
                    {
                        "id": "wo1",
                        "sequentialId": 42,
                        "title": "Replace gasket",
                        "status": "OPEN",
                        "locationId": "mx-loc-1",
                    },
                    {
                        "id": "wo2",
                        "sequentialId": 43,
                        "title": "Done job",
                        "status": "DONE",
                        "locationId": "mx-loc-1",
                    },
                ],
            },
        )
        with self.db.tx() as q:
            mapped = mapped_work_orders(q, {"loc1"})
        self.assertEqual(len(mapped["work_orders"]), 1)
        self.assertEqual(mapped["work_orders"][0]["wo_number"], "42")
        status = self.req("GET", "/integrations/maintainx", user="admin").json()
        self.assertEqual(status["work_order_count"], 2)
        self.assertEqual(status["sync_status"]["status"], "ok")
        t = datetime.now(timezone.utc)
        shift = self.published_shift(t - timedelta(hours=1))
        pref = self.req("GET", f"/operations/handovers/prefill/{shift['id']}", user="op").json()
        ids = {row["maintainx_wo_id"] for row in pref["work_orders"] if row.get("source") == "MaintainX"}
        self.assertIn("wo1", ids)
        draft = self.create("handover", pref, state="draft", user="op")
        self.assertTrue(any(str(s.get("id", "")).startswith("maintainx:") for s in draft["payload"]["prefill_sources"]))


class Delegation(Base):
    def test_create_overlap_expire_and_resolve(self):
        start = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat(timespec="milliseconds")
        end = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat(timespec="milliseconds")
        first = self.req(
            "POST",
            "/workflows/delegations",
            {"delegate": "op2@example.test", "start": start, "end": end, "reason": "Coverage", "scopes": ["workflow"]},
            user="op",
        ).json()
        self.assertEqual(first["state"], "active")
        self.req(
            "POST",
            "/workflows/delegations",
            {"delegate": "op2@example.test", "start": start, "end": end, "reason": "Dup", "scopes": ["workflow"]},
            user="op",
            code=422,
        )
        from app.domains.delegation import resolve_assignees

        with self.db.tx() as q:
            emails, trail = resolve_assignees(
                q,
                ["op@example.test"],
                at=(datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(timespec="milliseconds"),
            )
        self.assertEqual(emails, ["op2@example.test"])
        self.assertEqual(trail[0]["delegation_id"], first["id"])
        revoked = self.req(
            "POST",
            f"/workflows/delegations/{first['id']}/revoke",
            {"revision": first["revision"], "reason": "Back on shift"},
            user="op",
        ).json()
        self.assertEqual(revoked["state"], "revoked")


class BusinessCentralLookup(Base):
    def test_fixture_lookup_is_observation_only(self):
        transport = httpx.MockTransport(
            lambda request: httpx.Response(
                200,
                json={"value": [{"number": "V-9", "displayName": "Acme Services", "blocked": False}]},
            )
        )
        client = BusinessCentralClient(
            env={"SLIOPS_BC_BASE_URL": "https://api.businesscentral.dynamics.com", "SLIOPS_BC_TOKEN": "test"},
            transport=transport,
        )
        with mock.patch("app.business_central.BusinessCentralClient", return_value=client):
            body = self.req("POST", "/vendors/bc-lookup", {"company_name": "Acme Services"}, user="ap").json()
        self.assertEqual(body["status"], "present")
        self.assertIn("observation only", body["activation"])
        with self.db.tx() as q:
            self.assertTrue(q.one("SELECT id FROM bc_observations WHERE vendor_key=?", ("acme services",)))


class NativeMigration(Base):
    def test_dry_run_and_apply(self):
        snapshot = {"id": "legacy-1", "title": "Historical handover", "body": "note"}
        sha = digest(snapshot)
        rows = [
            {
                "source_table": "cr_handovers",
                "source_id": "legacy-1",
                "source_sha256": sha,
                "snapshot": snapshot,
            }
        ]
        preview = self.req("POST", "/admin/migration/native", {"rows": rows}, user="admin").json()
        self.assertEqual(preview["mode"], "dry_run")
        self.assertEqual(preview["new"], 1)
        applied = self.req(
            "POST",
            "/admin/migration/native",
            {
                "rows": rows,
                "apply": True,
                "fingerprint": preview["fingerprint"],
                "change_reference": "MIG-APPROVED-1",
            },
            user="admin",
        ).json()
        self.assertEqual(applied["mode"], "apply")
        self.assertEqual(len(applied["ids"]), 1)
        again = self.req(
            "POST",
            "/admin/migration/native",
            {
                "rows": rows,
                "apply": True,
                "fingerprint": preview["fingerprint"],
                "change_reference": "MIG-APPROVED-1",
            },
            user="admin",
        ).json()
        self.assertEqual(again["duplicate"], 1)
        self.assertEqual(again["new"], 0)


class SupervisorReport(Fixtures):
    def test_report_includes_sop_and_exceptions(self):
        t = datetime.now(timezone.utc)
        payload = self.observation("loc1", t - timedelta(minutes=10))
        payload["priority"] = "Critical"
        payload["category"] = "Safety"
        self.create("shift_log", payload, state="submitted", user="sup")
        report = self.req("GET", "/operations/supervisor-report?days=7", user="sup").json()
        self.assertIn("pending_sop_acknowledgements", report)
        self.assertIn("operational_exceptions", report)
        self.assertTrue(any(x["priority"] == "Critical" for x in report["operational_exceptions"]))


class ExternalLifecycle(Base):
    policy_env = {"SLIOPS_EXTERNAL_SIGNING": "on"}

    def test_ordered_invite_and_evidence(self):
        raw = self.pdf_bytes()
        signers = [
            {
                "party": "external",
                "email": "first@vendor.test",
                "name": "First",
                "page": 1,
                "x": 72,
                "y": 72,
                "w": 200,
                "h": 60,
                "order": 1,
            },
            {
                "party": "external",
                "email": "second@vendor.test",
                "name": "Second",
                "page": 1,
                "x": 72,
                "y": 200,
                "w": 200,
                "h": 60,
                "order": 2,
            },
        ]
        doc = self.req(
            "POST",
            "/documents",
            {"title": "Ordered MSA", "pdf": base64.b64encode(raw).decode(), "signers": signers},
            user="legal",
        ).json()
        self.req(
            "POST",
            f"/documents/{doc['id']}/external-invites",
            {"field": 1, "revision": doc["revision"]},
            user="legal",
            code=422,
        )
        first = self.req(
            "POST",
            f"/documents/{doc['id']}/external-invites",
            {"field": 0, "revision": doc["revision"]},
            user="legal",
        ).json()
        listed = self.req("GET", f"/documents/{doc['id']}/external-invites", user="legal").json()
        self.assertEqual(len(listed["items"]), 1)
        with self.db.tx(True) as q:
            q.execute(
                "UPDATE external_invitations SET last_otp_at=? WHERE id=?",
                ((datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat(timespec="milliseconds"), first["invitation_id"]),
            )
        reminded = self.req(
            "POST",
            f"/documents/{doc['id']}/external-invites/{first['invitation_id']}/remind",
            {},
            user="legal",
        ).json()
        self.assertIn(reminded["delivery_status"], ("pending", "awaiting_channel"))
        evidence = self.req("GET", f"/documents/{doc['id']}/external-evidence", user="legal").json()
        self.assertEqual(evidence["items"], [])
