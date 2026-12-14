"""Vendor onboarding: structured section contributors, reviewer approval, AP approval, ERP hand-off.

Confirmed workflow (WF-001): sections 1 & 5 together (selectable contributor), 2, 3, 4 by assigned
contributors; an authorized reviewer, then AP. Enforced here:

* one to four contributors across the four section groups; reviewer and AP are distinct
  from each other and all contributors (separation of duties);
* structured, versioned section fields (``app.vendor_fields``, schema_version 2);
* **independent section versions**: each section carries its own ``version``. Contributors
  editing different sections never conflict; the record row is locked for the write so the
  case revision still increments atomically. A stale write to the *same* section returns 409.
* contributors and approvers see only what ``authorization.present`` allows.
"""

from __future__ import annotations

from fastapi import Request

from app.catalog import VENDOR_SECTIONS
from app.core.authorization import present, roles
from app.core.db import now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import save
from app.core.validation import fail, integer, need, revision_of, text
from app.vendor_fields import blank
from app.vendor_fields import validate as validate_section

SCHEMA_VERSION = 2


def section_value(payload, index, value, submit):
    """Validate a section value for this case's schema (legacy free-text cases stay free text)."""
    if payload.get("schema_version") == SCHEMA_VERSION:
        return validate_section(index, value, submit)
    return text(value, "Section", 12000, submit)


def register(api, ctx):
    db = ctx.db
    policy = ctx.policy

    @api.post("/api/vendor")
    def vendor(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], "vendor.create", b)
            if c.replay:
                return c.replay
            title = text(b.get("title"), "Vendor name", 200)
            owners = b.get("owners")
            need(isinstance(owners, list) and len(owners) == len(VENDOR_SECTIONS), "Four section owners required")
            ctx.users_valid(q, owners, label="Section owner")
            # The requester may assign any section to any eligible contributor.
            reviewer, ap = b.get("reviewer"), b.get("ap")
            ctx.users_valid(q, [reviewer], label="Reviewer", role_any={"vendor_reviewer"})
            ctx.users_valid(q, [ap], label="AP approver", role_any={"ap"})
            need(reviewer != ap, "Reviewer and AP approver must be different people")
            need(
                reviewer not in owners and ap not in owners and u["email"] not in (reviewer, ap),
                "Approvers cannot also contribute sections or request the vendor (separation of duties)",
            )
            payload = {
                "schema_version": SCHEMA_VERSION,
                "sections": [
                    {
                        "label": label,
                        "owner": owner,
                        "value": {**blank(i), "company": title} if i == 0 else blank(i),
                        "version": 1,
                        "submitted_by": None,
                        "submitted_at": None,
                        "saved_at": None,
                    }
                    for i, (label, owner) in enumerate(zip(VENDOR_SECTIONS, owners, strict=True))
                ],
                "reviewer": reviewer,
                "ap": ap,
                "stage": "contributors",
                "erp_status": "unverified",
            }
            r = save(q, u["email"], "vendor", title, payload, owners + [reviewer, ap], "draft")
            for email in set(owners) - {u["email"]}:
                notify(
                    q,
                    email,
                    r["id"],
                    "Vendor section assigned: " + title,
                    kind="vendor",
                    dedupe=f"vendor-assign:{r['id']}",
                    channels=policy.notify_channels,
                )
            return c.done(present(u, r))

    def save_sections(q, u, r):
        p = r["payload"]
        if all(x["submitted_at"] for x in p["sections"]):
            p["stage"] = "review"
            notify(
                q, p["reviewer"], r["id"], "Vendor ready for review: " + r["title"],
                kind="vendor", dedupe=f"vendor-review:{r['id']}:{r['revision']}", channels=policy.notify_channels,
            )
        state = "submitted" if p["stage"] != "contributors" else "draft"
        return present(u, save(q, u["email"], "vendor", r["title"], p, r["audience"], state, r))

    @api.post("/api/vendor/{rid}/submit-owned")
    def submit_owned(req: Request, rid: str, b: dict):
        """Atomically submit all of the caller's open sections; other owners remain independent."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, lock=True)
            need(r["kind"] == "vendor", "Not a vendor")
            p = r["payload"]
            owned = [(i, s) for i, s in enumerate(p["sections"]) if s["owner"] == u["email"] and not s["submitted_at"]]
            versions = b.get("versions")
            need(isinstance(versions, dict), "Section versions required")
            need(p["stage"] == "contributors" and owned, "No open sections to submit")
            need(set(versions) == {str(i) for i, _ in owned}, "Refresh your assigned sections")
            checked = []
            for i, section in owned:
                if integer(versions[str(i)], "Section version", 1) != section.get("version", 1):
                    fail(409, "A section changed in another window. Reload before submitting.")
                value = section_value(p, i, section["value"], True)
                if i == 0 and p.get("schema_version") == SCHEMA_VERSION:
                    need(value["company"].casefold() == r["title"].casefold(), "Company name must match the case name")
                checked.append((section, value))
            for section, value in checked:
                section.update(value=value, version=section.get("version", 1) + 1, saved_at=now(),
                               submitted_by=u["email"], submitted_at=now())
            return save_sections(q, u, r)

    @api.post("/api/vendor/{rid}/section")
    def section(req: Request, rid: str, b: dict):
        """Save (autosave) or submit one section, checked against that section's own version."""
        index = integer(b.get("index"), "Section", 0, len(VENDOR_SECTIONS) - 1)
        expected = integer(b.get("section_version"), "Section version", 1)
        submit = b.get("submit") is True
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, lock=True)  # Row lock serializes writers; no case-revision check.
            need(r["kind"] == "vendor" and r["payload"]["stage"] == "contributors", "Not accepting sections")
            p = r["payload"]
            s = p["sections"][index]
            need(s["owner"] == u["email"] and not s["submitted_at"], "Only the assigned contributor can edit an open section")
            value = section_value(p, index, b.get("value"), submit)
            if expected != s.get("version", 1):
                if not submit and expected + 1 == s.get("version", 1) and value == s["value"]:
                    return present(u, r)  # Identical retry after a lost response.
                fail(409, "This section changed in another window. Reload it before saving.")
            if not submit and value == s["value"]:
                return present(u, r)  # Autosave with no change: no new revision.
            if index == 0 and submit and p.get("schema_version") == SCHEMA_VERSION:
                need(value["company"].casefold() == r["title"].casefold(), "Company name must match the case name")
            s.update(value=value, version=s.get("version", 1) + 1, saved_at=now())
            if submit:
                s.update(submitted_by=u["email"], submitted_at=now())
            return save_sections(q, u, r)

    @api.post("/api/vendor/{rid}/transition")
    def transition(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "vendor", "Not a vendor")
            p = r["payload"]
            stage = p["stage"]
            approver, role = ("reviewer", "vendor_reviewer") if stage == "review" else ("ap", "ap")
            need(stage in ("review", "ap") and u["email"] == p[approver] and role in roles(u), "Not your approval")
            action = b.get("action")
            if action == "return":
                i = integer(b.get("index"), "Section to return", 0, len(VENDOR_SECTIONS) - 1)
                p["return_reason"] = text(b.get("reason"), "Reason", 2000)
                for key in ("review_approved_by", "review_approved_at", "ap_approved_by", "ap_approved_at"):
                    p.pop(key, None)  # A returned case is re-approved from the start.
                s = p["sections"][i]
                s.update(submitted_at=None, submitted_by=None, version=s.get("version", 1) + 1)
                p["stage"] = "contributors"
                notify(
                    q, s["owner"], rid, "Vendor section returned: " + r["title"], kind="vendor", channels=policy.notify_channels
                )
                state = "draft"
            else:
                need(action == "approve", "Invalid action")
                p[stage + "_approved_by"] = u["email"]
                p[stage + "_approved_at"] = now()
                p["stage"] = "ap" if stage == "review" else "pending_erp"
                if stage == "review":
                    notify(
                        q,
                        p["ap"],
                        rid,
                        "Vendor pending AP approval: " + r["title"],
                        kind="vendor",
                        channels=policy.notify_channels,
                    )
                state = "submitted"
            return present(u, save(q, u["email"], "vendor", r["title"], p, r["audience"], state, r))
