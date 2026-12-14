"""Generic record endpoints: create/edit with workflow state enforcement, audited reopening,
paginated listing, history, exports and the browser change-sync endpoint."""

from __future__ import annotations

import hashlib
import json

from fastapi import HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel

from app.core.authorization import OP_KINDS, can_manage, present, roles
from app.core.db import digest, encode, now, uid
from app.core.idempotency import claim
from app.core.records import audit, page, save
from app.core.validation import need, revision_of, text
from app.domains import control_room, forms, scheduling
from app.pdfs import RENDERER_VERSION, render_versioned_record, renderer_for

VALIDATORS = {**control_room.VALIDATORS, **scheduling.VALIDATORS, **forms.VALIDATORS}
DEDICATED = {
    "coverage",
    "vendor",
    "document",
    "workflow_template",
    "workflow_run",
    "feedback",
    "decision_evidence",
    "duty",
    "vendor_registry",
    "legacy_archive",
    "safety_form",
    "delegation",
}
KINDS = set(VALIDATORS) | DEDICATED

# Allowed states written through the generic editor, per kind.
STATES = {
    "shift_log": {"draft", "submitted", "closed"},
    "handover": {"draft", "submitted"},
    "form": {"draft", "submitted"},
    "note": {"draft", "published", "closed"},
    "sop": {"draft", "published", "closed"},
    "shift": {"draft", "published"},
    "working": {"draft", "submitted", "closed"},
    "calendar": {"draft", "submitted", "closed"},
    "task": {"draft", "submitted", "closed"},
}
# Records that become immutable once submitted (corrections are a separate, unresolved workflow).
LOCK_ON_SUBMIT = {"form", "handover"}
# State a reopened record returns to.
REOPEN_TO = {"note": "published", "sop": "published", "shift": "published"}


def check_transition(kind: str, old_state: str | None, new_state: str):
    need(new_state in STATES[kind], f"'{new_state}' is not a valid state for {kind.replace('_', ' ')}")
    if old_state is None or old_state == "draft":
        return
    need(old_state != "closed", "Closed records must be reopened by an authorized user before editing")
    need(not (old_state == "submitted" and kind in LOCK_ON_SUBMIT), "Submitted record is immutable")
    need(new_state != "draft", "A released record cannot be returned to draft")
    need(new_state in (old_state, "closed"), f"Cannot move from {old_state} to {new_state}")


class RecordInput(BaseModel):
    kind: str
    title: str
    payload: dict
    state: str = "draft"
    revision: int | None = None


def register(api, ctx):
    db = ctx.db

    def write(req, body: RecordInput, rid: str | None):
        need(body.kind in VALIDATORS, "Use the dedicated workflow for this record type")
        title = text(body.title, "Title", 200)
        try:
            size = len(encode(body.payload))
        except (ValueError, TypeError):
            size = None
        need(size is not None and size <= 250_000, "Record payload is invalid or too large")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = None
            if not rid:
                c = claim(q, req, u["email"], "record.create", body.model_dump())
                if c.replay:
                    return c.replay
            old = None
            if rid:
                need(body.revision is not None, "Revision required")
                old = ctx.get(q, rid, u, body.revision, lock=True)
                need(old["kind"] == body.kind, "Cannot change record type")
                need(
                    old["owner"] == u["email"] or (can_manage(u) and body.kind in OP_KINDS),
                    "Only the owner or a supervisor can edit",
                )
                if old["kind"] == "shift" and old["state"] == "published":
                    need(
                        old["payload"]["start"] > now(),
                        "Started shifts cannot be rewritten; historical assignments are preserved",
                    )
            if body.kind in OP_KINDS:
                ctx.opgate(q, u)
            check_transition(body.kind, old["state"] if old else None, body.state)
            payload = dict(body.payload)
            audience = VALIDATORS[body.kind](ctx, q, u, payload, body.state, old)
            record = save(q, u["email"], body.kind, title, payload, audience, body.state, old)
            if body.kind in control_room.VALIDATORS or body.kind == "shift":
                control_room.after_write(ctx, q, u, record, old)
            return c.done(record) if c else record

    @api.post("/api/records")
    def create(req: Request, b: RecordInput):
        return write(req, b, None)

    @api.put("/api/records/{rid}")
    def update(req: Request, b: RecordInput, rid: str):
        return write(req, b, rid)

    @api.post("/api/records/{rid}/reopen")
    def reopen(req: Request, rid: str, b: dict):
        """Reopen a closed record. Audited with a reason; restricted by policy.reopen_roles."""
        rev = revision_of(b)
        reason = text(b.get("reason"), "Reason", 1000)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(roles(u) & ctx.policy.reopen_roles, "You are not authorized to reopen records")
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["state"] == "closed", "Only closed records can be reopened")
            need(r["kind"] in VALIDATORS, "Use the dedicated workflow for this record type")
            if r["kind"] == "shift":
                need(r["payload"]["start"] > now(), "Started shifts cannot be reopened")
                need(r["state"] == "closed", "Use the schedule lifecycle")
            target = REOPEN_TO.get(r["kind"], "submitted")
            payload = {**r["payload"], "reopened": {"by": u["email"], "at": now(), "reason": reason}}
            if r["kind"] == "shift":
                scheduling.validate_shift(ctx, q, u, payload, target, r)
            out = save(q, u["email"], r["kind"], r["title"], payload, r["audience"], target, r)
            audit(q, u["email"], "record.reopen", rid, {"revision": out["revision"], "reason": reason})
            return out

    @api.post("/api/records/{rid}/amend")
    def amend(req: Request, rid: str, b: dict):
        """Append a corrected submitted form/handover revision; never edit the original revision."""
        rev = revision_of(b)
        reason = text(b.get("reason"), "Amendment reason", 1000)
        need(isinstance(b.get("payload"), dict), "Corrected fields required")
        need(len(encode(b["payload"])) <= 250_000, "Payload too large")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] in LOCK_ON_SUBMIT and r["state"] == "submitted", "Only submitted forms or handovers can be amended")
            need(r["owner"] == u["email"] or (r["kind"] == "handover" and can_manage(u)), "Amendment access denied")
            payload = dict(b["payload"])
            VALIDATORS[r["kind"]](ctx, q, u, payload, "submitted", r)
            payload["amendment"] = {"reason": reason, "by": u["email"], "at": now(), "supersedes": rev}
            if r["kind"] == "handover":
                # Preserve the submitted source shift and original prefill provenance.
                if "prefill_sources" in r["payload"]:
                    payload["prefill_sources"] = r["payload"]["prefill_sources"]
            out = save(q, u["email"], r["kind"], r["title"], payload, r["audience"], "submitted", r)
            audit(q, u["email"], "record.amend", rid, {"reason": reason, "supersedes": rev, "revision": out["revision"]})
            return out

    @api.get("/api/records")
    def records(req: Request, kind: str = "", state: str = "", cursor: str = "", limit: int = 100):
        need(1 <= limit <= 500, "Invalid limit")
        need(not kind or kind in KINDS, "Unknown record type")
        with db.tx() as q:
            u = ctx.actor(q, req)
            blocked = bool(ctx.pending(q, u))

            def visible(r):
                if not ctx.can_read(q, u, r) or (blocked and r["kind"] in OP_KINDS):
                    return None
                return present(u, r)

            return page(q, kind=kind, state=state, cursor=cursor, limit=limit, visible=visible)

    @api.get("/api/records/{rid}")
    def record(req: Request, rid: str):
        with db.tx() as q:
            u = ctx.actor(q, req)
            return present(u, ctx.get(q, rid, u))

    @api.get("/api/records/{rid}/history")
    def history(req: Request, rid: str):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.get(q, rid, u)
            out = []
            for row in q.all("SELECT * FROM revisions WHERE id=? ORDER BY revision DESC", (rid,)):
                snap = json.loads(row["snapshot"])
                need(digest(snap) == row["sha256"], "History integrity failure")
                if ctx.can_read(q, u, snap):
                    shown = present(u, snap)
                    redacted = shown is not snap
                    out.append(
                        {
                            **row,
                            "snapshot": shown,
                            "redacted": redacted,
                            "sha256": digest(shown) if redacted else row["sha256"],
                            "source_sha256": row["sha256"],
                        }
                    )
            audit(q, u["email"], "record.history_view", rid)
            return out

    @api.post("/api/records/{rid}/export")
    def export(req: Request, rid: str, b: dict):
        fmt = b.get("format")
        need(fmt in ("pdf", "json"), "Invalid format")
        eid = uid()
        try:
            with db.tx(True) as q:
                u = ctx.actor(q, req)
                r = ctx.get(q, rid, u)
                rev = b.get("revision", r["revision"])
                need(type(rev) is int, "Invalid revision")
                row = q.one("SELECT * FROM revisions WHERE id=? AND revision=?", (rid, rev))
                need(row, "Revision not found")
                snap = json.loads(row["snapshot"])
                need(ctx.can_read(q, u, snap), "Revision access denied")
                need(digest(snap) == row["sha256"], "History integrity failure")
                need(snap["kind"] != "document", "Use the document viewer to retrieve signed PDFs")
                shown = present(u, snap)  # Exports never contain more than the user may see.
                renderer = renderer_for(shown) if fmt == "pdf" else RENDERER_VERSION
                q.execute(
                    "INSERT INTO exports VALUES (?,?,?,?,?,?,?,?,?)",
                    (eid, rid, rev, u["email"], now(), encode(shown), digest(shown), renderer, fmt),
                )
                audit(
                    q,
                    u["email"],
                    "export.authorize",
                    rid,
                    {"export_id": eid, "revision": rev, "format": fmt, "redacted": shown is not snap},
                )
                data = encode(shown).encode() if fmt == "json" else render_versioned_record(shown, renderer)
                q.execute(
                    "INSERT INTO export_outcomes VALUES (?,?,?,?,?,?)",
                    (eid, now(), "delivered", hashlib.sha256(data).hexdigest(), len(data), None),
                )
        except Exception as exc:
            if not isinstance(exc, HTTPException):
                with db.tx(True) as q:
                    audit(q, "system", "export.failed", rid, {"export_id": eid, "error": type(exc).__name__})
            raise
        return Response(
            data,
            media_type="application/json" if fmt == "json" else "application/pdf",
            headers={"Content-Disposition": f'attachment; filename="SLIOps-{rid}-r{rev}.{fmt}"', "X-SLIOps-Export": eid},
        )

    @api.get("/api/sync")
    def sync(req: Request):
        """Cheap poll: tells the browser whether anything changed so it can refresh its workspace."""
        with db.tx() as q:
            u = ctx.actor(q, req)
            latest = q.one("SELECT MAX(updated) AS v FROM records")["v"] or ""
            acks = q.one("SELECT MAX(at) AS v FROM handover_ack")["v"] or ""
            unread = q.one("SELECT COUNT(*) AS n FROM notifications WHERE email=? AND read_at IS NULL", (u["email"],))["n"]
            changed = (
                q.one(
                    "SELECT MAX(at) AS v FROM audit WHERE action IN ('location.link','location.create','location.import','maintainx.snapshot','user.configure','safety_schema.publish','safety_schema.retire')"
                )["v"]
                or ""
            )
            return {
                "version": latest + "|" + acks + "|" + changed,
                "unread": unread,
                "notices": len(ctx.pending(q, u)),
                "server_time": now(),
            }
