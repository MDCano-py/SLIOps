"""Safety form engine: versioned BOL, JSA Full, JSA Lite and Safe Work Permit."""

import io
from datetime import datetime, timedelta, timezone

from pypdf import PdfReader

from tests.harness import Base


def bol_definition():
    return {
        "form_key": "bol",
        "title": "Contract Bill of Lading",
        "variant": "full",
        "sections": [
            {
                "key": "parties",
                "title": "Parties",
                "fields": [
                    {"key": "shipper_name", "label": "Shipper", "type": "text", "required": True, "semantic": "shipper"},
                    {"key": "consignee_name", "label": "Consignee", "type": "text", "required": True, "semantic": "consignee"},
                    {"key": "carrier_name", "label": "Carrier", "type": "text", "required": True, "semantic": "carrier"},
                    {"key": "un_number", "label": "UN number", "type": "text", "required": False, "semantic": "un_number"},
                    {
                        "key": "proper_name",
                        "label": "Proper shipping name",
                        "type": "text",
                        "required": False,
                        "semantic": "proper_shipping_name",
                    },
                    {
                        "key": "emergency",
                        "label": "Emergency response",
                        "type": "text",
                        "required": False,
                        "semantic": "emergency_response",
                    },
                ],
            },
            {
                "key": "materials",
                "title": "Materials",
                "repeat": {
                    "min": 1,
                    "max": 5,
                    "columns": [
                        {
                            "key": "description",
                            "label": "Description",
                            "type": "text",
                            "required": True,
                            "semantic": "description",
                        },
                        {"key": "quantity", "label": "Quantity", "type": "number", "required": True, "semantic": "quantity"},
                        {"key": "unit", "label": "Unit", "type": "text", "required": True, "semantic": "unit"},
                        {"key": "container", "label": "Container", "type": "text", "required": True, "semantic": "container"},
                        {"key": "regulated", "label": "Regulated", "type": "yes_no", "required": True, "semantic": "regulated"},
                    ],
                },
            },
        ],
        "signatures": [{"role": "preparer", "label": "Preparer", "required": True}],
        "approvals": [
            {
                "role": "transport_review",
                "label": "Transport review",
                "required": True,
                "eligible_roles": ["supervisor", "admin", "high_admin"],
            }
        ],
    }


def jsa_full():
    return {
        "form_key": "jsa_full",
        "title": "Contract JSA Full",
        "variant": "full",
        "sections": [
            {
                "key": "steps",
                "title": "Job steps",
                "repeat": {
                    "min": 1,
                    "max": 5,
                    "columns": [
                        {"key": "activity", "label": "Activity", "type": "text", "required": True, "semantic": "activity"},
                        {"key": "hazard", "label": "Hazard", "type": "text", "required": True, "semantic": "hazard"},
                        {"key": "control", "label": "Control", "type": "text", "required": True, "semantic": "control"},
                    ],
                },
            },
            {
                "key": "ppe",
                "title": "PPE",
                "fields": [{"key": "ppe_required", "label": "PPE", "type": "text", "required": True, "semantic": "ppe"}],
            },
        ],
        "signatures": [
            {"role": "issuer", "label": "Issuer", "required": True},
            {"role": "worker", "label": "Worker", "required": True},
        ],
        "approvals": [],
    }


def jsa_lite():
    return {
        "form_key": "jsa_lite",
        "title": "Contract JSA Lite",
        "variant": "lite",
        "sections": [
            {
                "key": "brief",
                "title": "Brief",
                "fields": [
                    {"key": "activity", "label": "Activity", "type": "text", "required": True, "semantic": "activity"},
                    {"key": "hazard", "label": "Hazard", "type": "text", "required": True, "semantic": "hazard"},
                    {"key": "control", "label": "Control", "type": "text", "required": True, "semantic": "control"},
                ],
            },
            {
                "key": "ppe",
                "title": "PPE",
                "fields": [{"key": "ppe_required", "label": "PPE", "type": "text", "required": True, "semantic": "ppe"}],
            },
        ],
        "signatures": [
            {"role": "issuer", "label": "Issuer", "required": True},
            {"role": "employee", "label": "Employee", "required": True},
        ],
        "approvals": [],
    }


def swp(issued, expires):
    return (
        {
            "form_key": "swp",
            "title": "Contract Safe Work Permit",
            "sections": [
                {
                    "key": "permit",
                    "title": "Permit",
                    "fields": [
                        {"key": "issued", "label": "Issued", "type": "datetime", "required": True, "semantic": "issued_at"},
                        {"key": "expires", "label": "Expires", "type": "datetime", "required": True, "semantic": "expires_at"},
                        {
                            "key": "work_type",
                            "label": "Work type",
                            "type": "choice",
                            "required": True,
                            "semantic": "work_type",
                            "options": ["general", "hot_work"],
                        },
                    ],
                },
                {
                    "key": "hot_work",
                    "title": "Hot work",
                    "when": {"field": "work_type", "equals": "hot_work"},
                    "fields": [{"key": "fire_watch", "label": "Fire watch", "type": "text", "required": True}],
                },
            ],
            "signatures": [{"role": "person_in_charge", "label": "Person in charge", "required": True}],
            "approvals": [{"role": "permit_approver", "label": "Permit approver", "required": True}],
        },
        issued,
        expires,
    )


class SafetyForms(Base):
    def publish(self, definition, label="contract-test", reference="HSE-TEST-1001", user="admin"):
        schema = self.req(
            "POST",
            "/safety-forms/schemas",
            {"source_label": label, "definition": definition},
            user=user,
            headers={"Idempotency-Key": "schema" + label + reference.replace("-", "")[:12].ljust(16, "a")},
        ).json()
        return self.req(
            "POST",
            f"/safety-forms/schemas/{schema['id']}/publish",
            {"approval_reference": reference},
            user=user,
        ).json()

    def bol_values(self, regulated="no"):
        return {
            "fields": {
                "shipper_name": "Shipper Co",
                "consignee_name": "Consignee Co",
                "carrier_name": "Carrier Co",
                "un_number": "UN1993" if regulated == "yes" else "",
                "proper_name": "Flammable liquid" if regulated == "yes" else "",
                "emergency": "Test response" if regulated == "yes" else "",
            },
            "lines": {
                "materials": [
                    {
                        "description": "Test material",
                        "quantity": 2,
                        "unit": "drum",
                        "container": "steel",
                        "regulated": regulated,
                    }
                ]
            },
            "signers": {"preparer": "op@example.test"},
            "approvers": {"transport_review": "sup@example.test"},
        }

    def test_contract_and_activation_gate(self):
        incomplete = {"form_key": "bol", "title": "Incomplete", "sections": [], "signatures": [], "approvals": []}
        gaps = self.req("POST", "/safety-forms/validate-schema", {"definition": incomplete}).json()
        self.assertFalse(gaps["ok"])
        self.assertTrue(any("material" in gap.lower() or "section" in gap.lower() for gap in gaps["gaps"]))
        self.req(
            "POST",
            "/safety-forms/schemas",
            {"source_label": "contract-test", "definition": bol_definition()},
            user="employee",
            code=403,
        )
        schema = self.req(
            "POST", "/safety-forms/schemas", {"source_label": "contract-test", "definition": bol_definition()}
        ).json()
        self.assertEqual(schema["status"], "draft")
        self.req("POST", f"/safety-forms/schemas/{schema['id']}/publish", {"approval_reference": "short"}, code=422)
        self.req(
            "POST",
            "/safety-forms",
            {"schema_id": schema["id"], "values": {}},
            user="op",
            code=422,
        )
        published = self.publish(bol_definition(), label="inventory", reference="HSE-TEST-1001")
        blocked = self.req(
            "POST",
            "/safety-forms/schemas",
            {"source_label": "recovered-inventory", "definition": bol_definition()},
        ).json()
        self.req(
            "POST",
            f"/safety-forms/schemas/{blocked['id']}/publish",
            {"approval_reference": "HSE-TEST-1002"},
            code=422,
        )
        self.assertEqual(published["status"], "published")
        catalog = self.req("GET", "/catalog", user="op").json()
        self.assertEqual(catalog["safety_schemas"][0]["id"], published["id"])

    def test_bol_lifecycle_history_and_pdf(self):
        schema = self.publish(bol_definition())
        key = "c" * 20
        body = {"schema_id": schema["id"], "title": "Shipment", "values": self.bol_values()}
        created = self.req("POST", "/safety-forms", body, user="op", headers={"Idempotency-Key": key}).json()
        again = self.req("POST", "/safety-forms", body, user="op", headers={"Idempotency-Key": key}).json()
        self.assertEqual(created["id"], again["id"])
        self.req("POST", "/safety-forms", {**body, "title": "Other"}, user="op", headers={"Idempotency-Key": key}, code=409)
        self.req("GET", f"/records/{created['id']}", user="employee2", code=404)
        regulated = self.bol_values("yes")
        regulated["fields"] = {**regulated["fields"], "un_number": "", "proper_name": "", "emergency": ""}
        self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {"revision": created["revision"], "values": regulated},
            user="op",
            code=422,
        )
        submitted = self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {
                "revision": created["revision"],
                "values": self.bol_values(),
                "sign_roles": ["preparer"],
                "consent": True,
                "method": "electronic",
            },
            user="op",
        ).json()
        self.assertEqual(submitted["state"], "pending_approval")
        self.req(
            "POST",
            f"/safety-forms/{created['id']}/decide",
            {"revision": submitted["revision"], "role": "transport_review", "decision": "approve", "comment": ""},
            user="op",
            code=422,
        )
        self.req(
            "POST",
            f"/safety-forms/{created['id']}/decide",
            {"revision": submitted["revision"], "role": "transport_review", "decision": "approve", "comment": ""},
            user="op2",
            code=404,
        )
        approved = self.req(
            "POST",
            f"/safety-forms/{created['id']}/decide",
            {"revision": submitted["revision"], "role": "transport_review", "decision": "approve", "comment": "Reviewed"},
            user="sup",
        ).json()
        self.assertEqual(approved["state"], "approved")
        amended = self.req(
            "POST",
            f"/safety-forms/{created['id']}/amend",
            {
                "revision": approved["revision"],
                "reason": "Correct the shipper",
                "values": {**self.bol_values(), "fields": {**self.bol_values()["fields"], "shipper_name": "Corrected Shipper"}},
                "sign_roles": ["preparer"],
                "consent": True,
            },
            user="op",
        ).json()
        self.assertEqual(amended["revision"], approved["revision"] + 1)
        history = self.req("GET", f"/records/{created['id']}/history", user="op").json()
        original = next(item for item in history if item["revision"] == 1)
        self.assertEqual(original["snapshot"]["payload"]["fields"]["shipper_name"], "Shipper Co")
        self.assertNotIn("amendment", original["snapshot"]["payload"])
        pdf = self.req("POST", f"/records/{created['id']}/export", {"format": "pdf", "revision": 1}, user="op")
        text = PdfReader(io.BytesIO(pdf.content)).pages[0].extract_text()
        self.assertIn("BILL OF LADING", text)
        self.assertIn("bol-v1", text)
        self.assertIn("HSE-TEST-1001", text)
        self.assertIn(schema["source_hash"][:12], text)
        self.req(
            "POST",
            f"/safety-forms/schemas/{schema['id']}/retire",
            {"reason": "Superseded by the next approved revision"},
            user="admin",
        )
        self.req("POST", "/safety-forms", body, user="op", code=422)

    def test_jsa_variants_stay_distinct(self):
        full = self.publish(jsa_full(), label="jsa-full", reference="HSE-FULL-1001")
        lite = self.publish(jsa_lite(), label="jsa-lite", reference="HSE-LITE-1001")
        rejected = dict(jsa_full())
        rejected["variant"] = "lite"
        rejected["title"] = "Contract JSA Lite"
        self.req("POST", "/safety-forms/schemas", {"source_label": "bad-full", "definition": rejected}, code=422)
        values = {
            "fields": {"ppe_required": "Gloves"},
            "lines": {"steps": [{"activity": "Open valve", "hazard": "Pressure", "control": "Isolate"}]},
            "signers": {"issuer": "op@example.test", "worker": "op2@example.test"},
            "approvers": {},
        }
        created = self.req("POST", "/safety-forms", {"schema_id": full["id"], "values": values}, user="op").json()
        submitted = self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {"revision": 1, "values": values, "sign_roles": ["issuer"], "consent": True},
            user="op",
        ).json()
        self.assertEqual(submitted["state"], "pending_signatures")
        finished = self.req(
            "POST",
            f"/safety-forms/{created['id']}/sign",
            {"revision": submitted["revision"], "role": "worker", "consent": True, "method": "electronic"},
            user="op2",
        ).json()
        self.assertEqual(finished["state"], "approved")
        full_pdf = (
            PdfReader(io.BytesIO(self.req("POST", f"/records/{created['id']}/export", {"format": "pdf"}, user="op").content))
            .pages[0]
            .extract_text()
        )
        lite_values = {
            "fields": {"activity": "Gauge check", "hazard": "Pressure", "control": "Stand clear", "ppe_required": "Glasses"},
            "lines": {},
            "signers": {"issuer": "op@example.test", "employee": "op@example.test"},
            "approvers": {},
        }
        lite_row = self.req("POST", "/safety-forms", {"schema_id": lite["id"], "values": lite_values}, user="op").json()
        lite_done = self.req(
            "POST",
            f"/safety-forms/{lite_row['id']}/submit",
            {"revision": 1, "values": lite_values, "sign_roles": ["issuer", "employee"], "consent": True},
            user="op",
        ).json()
        self.assertEqual(lite_done["state"], "approved")
        lite_pdf = (
            PdfReader(io.BytesIO(self.req("POST", f"/records/{lite_row['id']}/export", {"format": "pdf"}, user="op").content))
            .pages[0]
            .extract_text()
        )
        self.assertIn("JOB SAFETY ANALYSIS — FULL", full_pdf)
        self.assertIn("jsa-full-v1", full_pdf)
        self.assertNotIn("jsa-lite-v1", full_pdf)
        self.assertIn("JOB SAFETY ANALYSIS — LITE", lite_pdf)
        self.assertIn("jsa-lite-v1", lite_pdf)
        self.assertNotIn("jsa-full-v1", lite_pdf)

    def test_permit_conditions_and_expiry(self):
        past = datetime.now(timezone.utc) - timedelta(hours=2)
        definition, _issued, _expires = swp(None, None)
        schema = self.publish(definition, label="swp-test", reference="HSE-SWP-1001")
        values = {
            "fields": {
                "issued": past.isoformat(),
                "expires": (past + timedelta(hours=1)).isoformat(),
                "work_type": "general",
            },
            "lines": {},
            "signers": {"person_in_charge": "op@example.test"},
            "approvers": {"permit_approver": "sup@example.test"},
        }
        created = self.req("POST", "/safety-forms", {"schema_id": schema["id"], "values": values}, user="op").json()
        hot = {**values, "fields": {**values["fields"], "work_type": "hot_work"}}
        self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {"revision": 1, "values": hot},
            user="op",
            code=422,
        )
        submitted = self.req(
            "POST",
            f"/safety-forms/{created['id']}/submit",
            {"revision": 1, "values": values, "sign_roles": ["person_in_charge"], "consent": True},
            user="op",
        ).json()
        approved = self.req(
            "POST",
            f"/safety-forms/{created['id']}/decide",
            {"revision": submitted["revision"], "role": "permit_approver", "decision": "approve", "comment": "Issued"},
            user="sup",
        ).json()
        self.assertEqual(approved["state"], "approved")
        self.req("POST", f"/safety-forms/{created['id']}/use", {"revision": approved["revision"]}, user="op", code=422)
        expired = self.req("GET", f"/records/{created['id']}", user="op").json()
        self.assertEqual(expired["state"], "expired")
        self.req("POST", f"/safety-forms/{created['id']}/use", {"revision": expired["revision"]}, user="op", code=422)
