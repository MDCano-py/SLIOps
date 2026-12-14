"""Structured request forms. Safety forms use the versioned safety_forms domain."""

from __future__ import annotations

from app.catalog import FORMS, OPTIONAL_FORM_FIELDS
from app.core.validation import need, text

RELEASED = {k: v for k, v in FORMS.items() if k != "delivery_entry"}


def validate_form(ctx, q, u, p, state, old):
    form = RELEASED.get(p.get("form_type"))
    need(form is not None, "Form is not approved for this release")
    if old:
        need(old["payload"]["form_type"] == p["form_type"], "Cannot change form type")
    fields = p.get("fields")
    need(isinstance(fields, dict), "Form fields are required")
    allowed = set(form["fields"])
    need(set(fields) <= allowed, "Form fields do not match approved schema")
    # Older drafts may omit newly added optional keys; fill them for stable persistence.
    for key in allowed:
        fields.setdefault(key, "")
    for key, value in fields.items():
        text(value, key, 4000, state == "submitted" and key not in OPTIONAL_FORM_FIELDS)
    if p.get("lines") is not None:
        need(isinstance(p["lines"], list) and len(p["lines"]) <= 50, "Invalid part lines")
        for line in p["lines"]:
            need(isinstance(line, dict), "Invalid part line")
            for key in ("part_number", "description", "quantity", "serial_number"):
                text(str(line.get(key, "")), key, 500, False)
    if p.get("location_id"):
        text(p["location_id"], "location_id", 80, False)
    if p.get("asset_id"):
        text(p["asset_id"], "asset_id", 120, False)
    if p.get("external") is not None:
        need(isinstance(p["external"], dict), "Invalid external submission status")
        for key in ("maintainx_status", "maintainx_wo_id"):
            if key in p["external"]:
                text(str(p["external"].get(key) or ""), key, 120, False)
    return []


VALIDATORS = {"form": validate_form}
