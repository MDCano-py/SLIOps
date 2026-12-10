"""Temporary workflow delegation with scoped windows, revocation and non-delegable signatures."""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import Request

from app.core.authorization import is_high_admin, roles
from app.core.db import now, uid
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, save
from app.core.validation import need, revision_of, text, timestamp


def active_delegations(q, email: str, at: str | None = None):
    at = at or now()
    out = []
    for row in q.all("SELECT * FROM records WHERE kind='delegation' AND state='active'"):
        from app.core.records import unpack

        r = unpack(row)
        p = r["payload"]
        if p["delegate"] == email and p["start"] <= at < p["end"] and not p.get("revoked_at"):
            out.append(r)
    return out


def resolve_assignees(q, emails: list[str], *, at: str | None = None) -> tuple[list[str], list[dict]]:
    """Expand assignees through active temporary delegations. Returns (emails, audit trail)."""
    from app.core.records import unpack

    at = at or now()
    resolved, trail = [], []
    for email in emails:
        granted = []
        for row in q.all("SELECT * FROM records WHERE kind='delegation' AND state='active'"):
            r = unpack(row)
            p = r["payload"]
            if p["delegator"] == email and p["start"] <= at < p["end"] and not p.get("revoked_at"):
                if "workflow" in p.get("scopes", []) or "all" in p.get("scopes", []):
                    granted.append(r)
        if granted:
            chosen = max(granted, key=lambda r: r["payload"]["start"])
            resolved.append(chosen["payload"]["delegate"])
            trail.append(
                {
                    "delegator": email,
                    "delegate": chosen["payload"]["delegate"],
                    "delegation_id": chosen["id"],
                    "delegation_revision": chosen["revision"],
                }
            )
        else:
            resolved.append(email)
    return sorted(set(resolved)), trail


def register(api, ctx):
    db = ctx.db

    @api.get("/api/workflows/delegations")
    def list_delegations(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            from app.core.records import page

            def visible(r):
                if not ctx.can_read(q, u, r):
                    return None
                return r

            return page(q, kind="delegation", limit=100, visible=visible, max_scan=1000)

    @api.post("/api/workflows/delegations")
    def create_delegation(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            held = claim(q, req, u["email"], "delegation.create", b)
            if held.replay:
                return held.replay
            delegate = text(b.get("delegate"), "Delegate", 200).lower()
            ctx.users_valid(q, [delegate])
            need(delegate != u["email"], "Cannot delegate to yourself")
            start, end = timestamp(b.get("start")), timestamp(b.get("end"))
            need(start < end, "Delegation window is invalid")
            need(end > now(), "Delegation must end in the future")
            scopes = b.get("scopes") or ["workflow"]
            need(isinstance(scopes, list) and scopes, "Choose at least one scope")
            allowed = {"workflow", "all"}
            need(set(scopes) <= allowed, "Unsupported delegation scope")
            need("signature" not in scopes and "document" not in scopes, "Signatures cannot be delegated")
            reason = text(b.get("reason"), "Reason", 1000)
            q.lock(f"delegation:{u['email']}")
            # Reject overlapping active windows for the same delegator/delegate/scope.
            for row in q.all("SELECT * FROM records WHERE kind='delegation' AND state='active'"):
                from app.core.records import unpack

                r = unpack(row)
                p = r["payload"]
                if p["delegator"] != u["email"] or p.get("revoked_at"):
                    continue
                if p["delegate"] == delegate and set(p.get("scopes", [])) & set(scopes):
                    need(not (start < p["end"] and p["start"] < end), "Overlapping delegation already exists")
            payload = {
                "delegator": u["email"],
                "delegate": delegate,
                "start": start,
                "end": end,
                "scopes": sorted(set(scopes)),
                "reason": reason,
                "revoked_at": None,
            }
            record = save(q, u["email"], "delegation", f"Delegation to {delegate}", payload, [u["email"], delegate], "active")
            notify(
                q,
                delegate,
                record["id"],
                "Temporary workflow delegation assigned",
                kind="workflow",
                dedupe=f"delegation:{record['id']}",
                channels=ctx.policy.notify_channels,
            )
            audit(q, u["email"], "delegation.create", record["id"], {"delegate": delegate, "scopes": payload["scopes"]})
            return held.done(record)

    @api.post("/api/workflows/delegations/{rid}/revoke")
    def revoke(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        reason = text(b.get("reason"), "Reason", 1000)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "delegation" and r["state"] == "active", "Delegation is not active")
            need(r["payload"]["delegator"] == u["email"] or is_high_admin(u), "Only the delegator or High Admin can revoke")
            payload = dict(r["payload"])
            payload["revoked_at"] = now()
            payload["revoked_by"] = u["email"]
            payload["revoke_reason"] = reason
            out = save(q, u["email"], "delegation", r["title"], payload, r["audience"], "revoked", r)
            notify(
                q,
                payload["delegate"],
                rid,
                "Temporary workflow delegation revoked",
                kind="workflow",
                dedupe=f"delegation-revoke:{rid}:{out['revision']}",
                channels=ctx.policy.notify_channels,
            )
            audit(q, u["email"], "delegation.revoke", rid, {"reason": reason, "revision": out["revision"]})
            return out


def expire_due(db) -> int:
    """Mark expired active delegations. Safe for the due worker."""
    count = 0
    at = now()
    with db.tx(True) as q:
        from app.core.records import unpack

        for row in q.all("SELECT * FROM records WHERE kind='delegation' AND state='active'"):
            r = unpack(row)
            if r["payload"]["end"] <= at and not r["payload"].get("revoked_at"):
                payload = dict(r["payload"])
                payload["expired_at"] = at
                save(q, "system", "delegation", r["title"], payload, r["audience"], "expired", r)
                audit(q, "system", "delegation.expire", r["id"], {"revision": r["revision"] + 1})
                count += 1
    return count
