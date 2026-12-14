"""Deterministic operational discovery and decision evidence. No AI or external dependency."""

from __future__ import annotations

import json
from datetime import datetime, timezone

from fastapi import Request

from app.core.authorization import OP_KINDS, can_manage, present
from app.core.db import now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import page, save
from app.core.validation import need, revision_of, text
from app.maintainx import latest as mx_latest
from app.maintainx import mapped_assets

DECISION_SOURCES = {"shift_log", "working", "task", "note", "handover"}


def summary(r):
    return {k: r[k] for k in ("id", "kind", "title", "state", "revision", "owner", "updated")}


def register(api, ctx, kinds):
    db = ctx.db

    @api.get("/api/discovery/search")
    def search(req: Request, query: str, kind: str = "", cursor: str = "", limit: int = 30):
        query = text(query, "Search", 120).casefold()
        need(1 <= limit <= 100 and (not kind or kind in kinds), "Invalid search filter")
        with db.tx() as q:
            u = ctx.actor(q, req)
            blocked = bool(ctx.pending(q, u))

            def visible(r):
                if not ctx.can_read(q, u, r) or (blocked and r["kind"] in OP_KINDS):
                    return None
                shown = present(u, r)
                # Search only permitted metadata and explicitly selected operational text.
                # Never index tax IDs, signature data, arbitrary form fields or PDF contents.
                fields = [shown["id"], shown["title"], shown["kind"]]
                if shown["kind"] == "shift_log":
                    fields.extend(str(shown["payload"].get(k, "")) for k in ("summary", "details", "asset_name", "category"))
                if query not in " ".join(fields).casefold():
                    return None
                return summary(shown)

            return page(q, kind=kind, cursor=cursor, limit=limit, visible=visible, max_scan=1000)

    @api.get("/api/discovery/sites/{location_id}")
    def site(req: Request, location_id: str, asset: str = "", cursor: str = "", limit: int = 40):
        need(1 <= limit <= 100, "Invalid limit")
        with db.tx() as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            ctx.location(q, location_id)
            loc = q.one("SELECT id,name FROM locations WHERE id=?", (location_id,))
            assets = mapped_assets(q, location_id)

            def visible(r):
                p = r["payload"]
                if r["state"] == "draft" or p.get("location") != location_id or not ctx.can_read(q, u, r):
                    return None
                if asset and p.get("asset_id") != asset:
                    return None
                return {
                    **summary(r),
                    "occurred_at": p.get("start"),
                    "asset_name": p.get("asset_name"),
                    "category": p.get("category"),
                }

            return {
                "site": loc,
                **assets,
                **page(q, kind="shift_log", cursor=cursor, limit=limit, visible=visible, max_scan=1000),
            }

    @api.get("/api/discovery/health")
    def health(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor or administrator required")
            run = mx_latest(q)
            age = None
            if run:
                age = max(0, int((datetime.now(timezone.utc) - datetime.fromisoformat(run["captured_at"])).total_seconds()))
            return {
                "as_of": now(),
                "maintainx": {
                    "status": "snapshot_available" if run else "no_snapshot",
                    "captured_at": run["captured_at"] if run else None,
                    "age_seconds": age,
                    "live_connectivity_verified": False,
                },
                "logistics": "disabled",
                "ignition": "not_integrated",
                "hivemq": "not_integrated",
                "samsara": "not_integrated",
                "snowflake": "not_integrated",
                "business_central": "not_integrated",
                "external_notification_channels": ctx.policy.notify_channels,
                "outbox": q.all("SELECT status,COUNT(*) AS count FROM outbox GROUP BY status ORDER BY status"),
            }

    @api.post("/api/discovery/feedback")
    def feedback(req: Request, b: dict):
        title = text(b.get("title"), "Subject", 200)
        detail = text(b.get("detail"), "Feedback", 4000)
        category = b.get("category")
        need(category in ("Issue", "Suggestion", "Question"), "Invalid feedback category")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], "feedback.create", b)
            if c.replay:
                return c.replay
            r = save(
                q, u["email"], "feedback", title, {"schema_version": 1, "category": category, "detail": detail}, [], "submitted"
            )
            for row in q.all("SELECT email,roles FROM users WHERE enabled=1"):
                if "high_admin" in json.loads(row["roles"]) and row["email"] != u["email"]:
                    notify(q, row["email"], r["id"], "New SLIOps feedback", dedupe=f"feedback:{r['id']}")
            return c.done(r)

    @api.post("/api/discovery/decisions")
    def decision(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            source = ctx.get(q, b.get("source_id"), u, revision_of(b), lock=True)
            need(source["kind"] in DECISION_SOURCES and source["state"] != "draft", "Select a released operational source")
            c = claim(q, req, u["email"], "decision.create", b)
            if c.replay:
                return c.replay
            p = {
                "schema_version": 1,
                "source_id": source["id"],
                "source_revision": source["revision"],
                "observation": text(b.get("observation"), "Observation", 4000),
                "decision": text(b.get("decision"), "Decision", 4000),
                "reason": text(b.get("reason"), "Reason", 4000),
                "expected_outcome": text(b.get("expected_outcome"), "Expected outcome", 4000),
                "decided_at": now(),
                "outcome": None,
            }
            return c.done(save(q, u["email"], "decision_evidence", text(b.get("title"), "Title", 200), p, [], "submitted"))

    @api.post("/api/discovery/decisions/{rid}/outcome")
    def outcome(req: Request, rid: str, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(r["kind"] == "decision_evidence" and r["state"] == "submitted", "Open decision required")
            need(r["owner"] == u["email"] or can_manage(u), "Only decision owner or supervisor may record outcome")
            p = {
                **r["payload"],
                "outcome": {
                    "observed": text(b.get("observed"), "Observed outcome", 4000),
                    "evidence": text(b.get("evidence"), "Evidence / measurement reference", 4000),
                    "by": u["email"],
                    "at": now(),
                },
            }
            return save(q, u["email"], r["kind"], r["title"], p, [], "closed", r)
