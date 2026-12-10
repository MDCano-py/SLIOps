"""Vendor intake field contract (schema_version 2).

Transcribed by the 2.0 Corrective build from the December 2 repository's vendor intake
(`sliops_master/index.html`, sections 1–6; sections 1 and 5 combined). The requester's
identity is derived on the server, so there is no free-form "requested by" field.
AP tax identification numbers are sensitive: see ``authorization.present``.
"""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

from app.core.validation import fail

YES_NO = ["yes", "no"]
ENTITY_TYPES = ["LLC", "Corporation", "S-Corp", "Partnership", "Sole Proprietor", "Individual / 1099", "Other"]
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
SENSITIVE_FIELDS = {"tax_id"}


def spec(key, label, required=False, kind="text", choices=None):
    return {"key": key, "label": label, "required": required, "kind": kind, "choices": choices or []}


FIELDS = [
    [  # Section 1 & 5: company and scope
        spec("company", "Company name", True),
        spec("contact_name", "Company contact / title", True),
        spec("contact_email", "Contact email", True, "email"),
        spec("contact_phone", "Contact phone"),
        spec("entity_type", "Entity type", False, "select", ENTITY_TYPES),
        spec("service", "Scope of work / service description", True, "long"),
        spec("physical_locations", "Physical locations"),
        spec("servicing_locations", "Servicing locations / radius"),
        spec("msa_required", "MSA required", True, "select", YES_NO),
        spec("nda_required", "NDA required", True, "select", YES_NO),
    ],
    [  # Section 2: physical address
        spec("street", "Street number and name", True),
        spec("city", "City", True),
        spec("state", "State", True),
        spec("zip", "ZIP", True),
    ],
    [  # Section 3: billing address
        spec("same_as_physical", "Same as physical", True, "select", YES_NO),
        spec("street", "Street number and name"),
        spec("city", "City"),
        spec("state", "State"),
        spec("zip", "ZIP"),
    ],
    [  # Section 4: accounts payable
        spec("ap_name", "A/P contact name", True),
        spec("ap_phone", "A/P contact phone"),
        spec("ap_email", "A/P contact email", True, "email"),
        spec("tax_id", "Tax identification number", True),
        spec("po_required", "Purchase order required", False, "select", YES_NO),
        spec("tax_exempt", "State tax exempt", False, "select", YES_NO),
        spec("veriforce", "Established Veriforce account", False, "select", YES_NO),
        spec("ssq_id", "Veriforce SSQ ID"),
        spec("credit_limit", "Requested credit limit", False, "decimal"),
        spec("credit_notes", "Credit notes"),
    ],
]


def blank(index: int) -> dict:
    return {f["key"]: "" for f in FIELDS[index]}


def validate(index: int, values, submit: bool) -> dict:
    """Validate one section. Drafts accept partial input; submission enforces required fields and formats."""
    if not isinstance(values, dict) or set(values) != set(blank(index)):
        fail(422, "Vendor section fields do not match the versioned schema")
    out = {}
    for f in FIELDS[index]:
        key, value = f["key"], values[f["key"]]
        if not isinstance(value, str) or len(value) > 4000:
            fail(422, f"Invalid {f['label']}")
        value = value.strip()
        if submit and f["required"] and not value:
            fail(422, f"{f['label']} is required")
        if value and submit:
            if f["kind"] == "email" and not EMAIL.fullmatch(value):
                fail(422, f"Invalid {f['label']}")
            if f["kind"] == "select" and value not in f["choices"]:
                fail(422, f"Invalid {f['label']}")
            if f["kind"] == "decimal":
                value = _money(value)
        out[key] = value
    if submit and index == 2:
        if out["same_as_physical"] == "yes":
            for k in ("street", "city", "state", "zip"):
                out[k] = ""
        elif not all(out[k] for k in ("street", "city", "state", "zip")):
            fail(422, "Complete the billing address or select same as physical")
    if submit and index == 3 and out["veriforce"] != "yes":
        out["ssq_id"] = ""
    return out


def _money(value: str) -> str:
    try:
        amount = Decimal(value.replace(",", "").replace("$", ""))
        if not amount.is_finite() or amount < 0 or amount > Decimal("100000000000"):
            raise InvalidOperation()
        return format(amount.quantize(Decimal("0.01")), "f")
    except InvalidOperation:
        fail(422, "Enter a valid non-negative credit limit")
