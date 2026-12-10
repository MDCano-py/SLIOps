"""Governed data access: dataset catalog, ordered event feed for integration consumers, UI activity telemetry."""

from __future__ import annotations

import re

from fastapi import Request

from app.core.authorization import is_high_admin
from app.core.db import now
from app.core.records import EVENT_SCHEMA_VERSION, audit
from app.core.validation import need, text
from app.maintainx import latest as mx_latest

CONSUMER = re.compile(r"[A-Za-z0-9_-]{1,60}")
INTEGRATIONS = ["Ignition 8.3", "HiveMQ", "Samsara", "MaintainX", "Snowflake", "Business Central"]


def register(api, ctx, kinds):
    db = ctx.db

    @api.get("/api/data/catalog")
    def data_catalog(req: Request):
        with db.tx() as q:
            ctx.actor(q, req)
            return {
                "schema_version": 1,
                "event_schema_version": EVENT_SCHEMA_VERSION,
                "datasets": [
                    {"name": k, "record_type": k, "endpoint": "/api/records?kind=" + k, "access": "record-scoped"}
                    for k in sorted(kinds)
                ],
                "relational_projections": ["record_assignees", "shift_assignments", "vendor_sections", "document_signers"],
                "event_delivery": "/api/data/outbox?consumer=<name> then POST /api/data/outbox/ack",
                "classification": "access-scoped; no blanket AI training access",
                "integrations": {
                    **{name: "not connected" for name in INTEGRATIONS},
                    "MaintainX": "snapshot available; verify freshness" if mx_latest(q) else "not synchronized",
                },
            }

    @api.get("/api/data/events")
    def events(  # Ad-hoc inspection only: timestamp cursors can skip late commits. Consumers use /api/data/outbox.
        req: Request, after: str = "", after_id: str = "", limit: int = 200
    ):
        need(1 <= limit <= 1000, "Invalid limit")
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            return q.all(
                "SELECT * FROM events WHERE at>? OR (at=? AND id>?) ORDER BY at,id LIMIT ?", (after, after, after_id, limit)
            )

    @api.get("/api/data/outbox")
    def event_outbox(req: Request, consumer: str, limit: int = 200):
        """Events this consumer has not yet acknowledged (at-least-once, commit-order safe).

        Consumers must acknowledge only after their own durable commit and deduplicate by event id.
        """
        need(1 <= limit <= 1000 and CONSUMER.fullmatch(consumer or ""), "Invalid consumer or limit")
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator (or approved service identity) required")
            return q.all(
                "SELECT e.* FROM events e WHERE NOT EXISTS (SELECT 1 FROM event_receipts r WHERE r.consumer=? AND r.event_id=e.id) "
                "ORDER BY e.at, e.id LIMIT ?",
                (consumer, limit),
            )

    @api.post("/api/data/outbox/ack")
    def event_outbox_ack(req: Request, b: dict):
        consumer, ids = b.get("consumer"), b.get("event_ids")
        need(
            isinstance(consumer, str)
            and CONSUMER.fullmatch(consumer)
            and isinstance(ids, list)
            and 1 <= len(ids) <= 1000
            and all(isinstance(x, str) for x in ids),
            "Invalid receipt",
        )
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator (or approved service identity) required")
            for event_id in set(ids):
                need(q.one("SELECT id FROM events WHERE id=?", (event_id,)), "Unknown event ID")
                q.insert_ignore("event_receipts", ("consumer", "event_id", "acknowledged_at"), (consumer, event_id, now()))
            audit(q, u["email"], "outbox.ack", consumer, {"count": len(set(ids))})
            return {"ok": True}

    @api.post("/api/activity")
    def activity(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            action = text(b.get("action"), "Action", 60)
            need(action in ("page_view", "record_open", "control_click"), "Unsupported activity")
            target = text(b.get("target"), "Target", 100)
            audit(q, u["email"], "ui." + action, target, {"source": "client_reported"})
            return {"ok": True}
