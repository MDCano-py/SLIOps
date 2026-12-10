"""Structured request forms. Safety forms stay disabled until the approved originals are restored."""

from __future__ import annotations

from app.catalog import FORMS, OPTIONAL_FORM_FIELDS
from app.core.validation import need, text

RELEASED = {k: v for k, v in FORMS.items() if k != "delivery_entry"}


def validate_form(ctx, q, u, p, state, old):
    form = RELEASED.get(p.get("form_type"))
    need(form is not None, "Form is not approved for this release")
    if old:
        need(old["payload"]["form_type"] == p["form_type"], "Cannot change form type")
    need(
        isinstance(p.get("fields"), dict) and set(p["fields"]) == set(form["fields"]), "Form fields do not match approved schema"
    )
    for key, value in p["fields"].items():
        text(value, key, 4000, state == "submitted" and key not in OPTIONAL_FORM_FIELDS)
    return []


VALIDATORS = {"form": validate_form}
