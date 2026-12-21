"""Central authorization policy: who may read which records, and which parts of them.

Every endpoint goes through ``can_read`` / ``present`` so resource-level rules live in one
place. Rules merge the 2.1 draft/release model with the 2.0 Corrective resource scopes:

* Drafts are private to their author; supervisors also see operational drafts.
* Documents and vendor cases are visible only to their participants and High Administrators.
* Shift Log history is site-scoped: an operator reads events at the sites they are (or were)
  assigned to, including a configurable look-back before their assignment for shift continuity.
* Targeted Notes, Working Board, SOP and calendar items are visible to their audience only.
* Vendor sections are redacted per contributor; AP tax IDs are restricted further.
"""

from __future__ import annotations

import json
from copy import deepcopy
from datetime import datetime, timedelta, timezone

from app.catalog import ASSIGNABLE_ROLES, MANAGE, OPS

OP_KINDS = {"shift_log", "handover", "note", "working", "task", "sop", "calendar", "shift", "coverage", "decision_evidence"}
OPS_SHARED = {"shift", "handover", "note", "working", "sop", "calendar"}
TARGETABLE = {"note", "working", "sop", "calendar"}


def roles(user) -> set[str]:
    return set(user["roles"])


def is_admin(user) -> bool:
    return bool(roles(user) & {"admin", "high_admin"})


def is_high_admin(user) -> bool:
    return "high_admin" in roles(user)


def can_manage(user) -> bool:
    return bool(roles(user) & MANAGE)


def is_ops(user) -> bool:
    return bool(roles(user) & OPS)


def can_read(user, record, q=None, lookback_hours: int = 0) -> bool:
    email = user["email"]
    kind, state = record["kind"], record["state"]
    participant = email == record["owner"] or email in record["audience"]

    if kind == "safety_form":
        if state == "draft":
            return email == record["owner"] or can_manage(user)
        return participant or can_manage(user) or is_admin(user)
    if kind == "delegation":
        return participant or is_high_admin(user)
    if kind == "legacy_archive":
        return is_high_admin(user)
    if kind == "vendor_registry":
        return is_high_admin(user) or bool(roles(user) & {"ap", "vendor_reviewer"})
    if kind == "duty":
        return participant or can_manage(user)
    if kind == "feedback":
        return email == record["owner"] or is_high_admin(user)
    if kind == "decision_evidence":
        # Inherit the current source access policy; never disclose evidence from an inaccessible source.
        from app.core.records import load

        source = load(q, record["payload"].get("source_id")) if q is not None else None
        if not source or source["kind"] not in {"shift_log", "working", "task", "note", "handover"}:
            return False
        if source["state"] == "draft" or not can_read(user, source, q, lookback_hours):
            return False
        row = q.one(
            "SELECT snapshot FROM revisions WHERE id=? AND revision=?", (source["id"], record["payload"].get("source_revision"))
        )
        return bool(row and can_read(user, json.loads(row["snapshot"]), q, lookback_hours))
    if kind == "workflow_template":
        return state == "published" or is_admin(user)
    if kind == "workflow_run":
        return participant or is_high_admin(user)
    if kind in ("document", "vendor"):
        return participant or is_high_admin(user)
    if state == "draft":
        return email == record["owner"] or (kind in OP_KINDS and can_manage(user))
    if participant:
        return True
    if is_admin(user) or (kind in OP_KINDS and can_manage(user)):
        return True
    if kind == "coverage":
        return state == "published"  # Any employee may view and apply; award requires eligibility.
    if not is_ops(user) or kind == "task":
        return False
    if kind == "shift_log":
        return q is not None and site_history_allowed(q, email, record, lookback_hours)
    if kind in TARGETABLE and record["audience"]:
        return False
    if kind in TARGETABLE and record["payload"].get("station_scoped") is True and record["payload"].get("location"):
        from app.core.db import now

        # Named recipients/owners and managers are handled above. Shared station records
        # are limited to operators assigned to the site now/future or when created.
        return q is not None and bool(q.one(
            "SELECT 1 AS ok FROM shift_assignments WHERE published=1 AND email=? AND location_id=? "
            "AND (ends_at>? OR (starts_at<=? AND ends_at>?)) LIMIT 1",
            (email, record["payload"]["location"], now(), record["created"], record["created"]),
        ))
    return kind in OPS_SHARED


def site_history_allowed(q, email: str, record, lookback_hours: int) -> bool:
    """True if the operator holds, or held, a started, published assignment at the event's site
    that ended after the event and began no more than ``lookback_hours`` after it.

    lookback 0 reproduces the 2.0 Corrective rule (event inside the assignment window); a positive
    look-back lets an incoming operator read recent site history from before their shift.
    """
    from app.core.db import now

    p = record["payload"]
    occurred = p.get("start")
    if not occurred or not p.get("location"):
        return False
    began_by = datetime.fromisoformat(occurred).astimezone(timezone.utc) + timedelta(hours=lookback_hours)
    return bool(
        q.one(
            "SELECT 1 AS ok FROM shift_assignments WHERE published=1 AND email=? AND location_id=? "
            "AND starts_at<=? AND starts_at<=? AND ends_at>? LIMIT 1",
            (email, p["location"], now(), began_by.isoformat(timespec="milliseconds"), occurred),
        )
    )


# ------------------------------------------------------------------ projections
def vendor_full_view(user, record) -> bool:
    p = record["payload"]
    if is_high_admin(user):
        return True
    reviewer = user["email"] == p.get("reviewer") and "vendor_reviewer" in roles(user)
    ap = user["email"] == p.get("ap") and "ap" in roles(user)
    return (reviewer and p["stage"] in ("review", "ap", "pending_erp")) or (ap and p["stage"] in ("ap", "pending_erp"))


def present(user, record):
    """Shape a record for this user, redacting what they may not see. Never mutates the input."""
    if record["kind"] != "vendor":
        return record
    out = deepcopy(record)
    p = out["payload"]
    email = user["email"]
    if not (is_high_admin(user) or (email == p.get("ap") and "ap" in roles(user))):
        if p.pop("erp_evidence", None) is not None:
            out["redacted"] = True
    if vendor_full_view(user, record):
        may_see_tax_id = is_high_admin(user) or (email == p.get("ap") and "ap" in roles(user))
        hidden = False
        for s in p["sections"]:
            if isinstance(s["value"], dict) and s["value"].get("tax_id") and not (may_see_tax_id or s["owner"] == email):
                s["value"]["tax_id"] = "[restricted]"
                hidden = True
        if not hidden and not out.get("redacted"):
            return record  # Nothing withheld: callers can tell by identity.
        out["redacted"] = True
        return out
    for s in p["sections"]:
        if s["owner"] != email:
            s["value"] = "" if not isinstance(s["value"], dict) else {k: "" for k in s["value"]}
            s["restricted"] = True
    if not any(s["owner"] == email for s in p["sections"]):
        p.pop("return_reason", None)
    out["redacted"] = True
    return out


def directory_entry(user_row, viewer) -> dict:
    """Employee directory entry. Privileged roles are only visible to High Administrators."""
    user_roles = json.loads(user_row["roles"]) if isinstance(user_row["roles"], str) else user_row["roles"]
    entry = {
        "email": user_row["email"],
        "name": user_row["name"],
        "assignable_as": sorted(set(user_roles) & ASSIGNABLE_ROLES),
    }
    if is_high_admin(viewer):
        entry["roles"] = user_roles
    return entry
