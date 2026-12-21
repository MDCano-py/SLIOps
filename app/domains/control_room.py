"""Control Room: Shift Log, handovers, Notes & MOC, Working Board, tasks, SOPs, mandatory notices."""

from __future__ import annotations

import json

from fastapi import Request

from app.catalog import CATEGORIES, HANDOVER, NOTES, OPS
from app.core.authorization import can_manage, roles
from app.core.db import digest, now
from app.core.notifications import notify
from app.core.records import audit, load, save, unpack
from app.core.validation import fail, integer, need, revision_of, text, timestamp
from app.maintainx import mapped_assets, mapped_work_orders


# ------------------------------------------------------------------ validators
def validate_shift_log(ctx, q, u, p, state, old):
    # Operators may report against any active site (CR-010); reading site history is scoped.
    if state != "draft" or p.get("location") or p.get("asset_id"):
        ctx.location(q, p.get("location"))
    if p.get("asset_id"):
        need(isinstance(p["asset_id"], str), "Invalid asset")
        asset = next((a for a in mapped_assets(q, p["location"])["assets"] if a["id"] == p["asset_id"]), None)
        need(asset, "Asset is not mapped to this location in the latest MaintainX snapshot")
        p["asset_source"] = "MaintainX"
        p["asset_snapshot_id"] = asset["snapshot_id"]
        p["asset_name"] = asset["name"]
    else:
        for key in ("asset_id", "asset_source", "asset_snapshot_id", "asset_name"):
            p.pop(key, None)
    need(p.get("category") in CATEGORIES, "Invalid category")
    text(p.get("summary", ""), "Summary", 200, state != "draft")
    text(p.get("details", ""), "Observation", 4000, state != "draft")
    p["start"] = timestamp(p.get("start"))
    p["end"] = timestamp(p["end"]) if p.get("end") else None
    need(not p["end"] or p["end"] >= p["start"], "End precedes start")
    need(p.get("priority", "Normal") in ("Normal", "High", "Critical"), "Invalid priority")
    p["assignees"] = ctx.users_valid(q, p.get("assignees", []), role_any=OPS)
    return p["assignees"]


def validate_handover(ctx, q, u, p, state, old):
    shift = ctx.get(q, p.get("shift_id"), u)
    need(shift["kind"] == "shift" and shift["state"] in ("published", "completed"), "Published or completed shift required")
    need(
        can_manage(u) or any(a["email"] == u["email"] for a in shift["payload"]["assignments"]),
        "Not assigned to this shift",
    )
    if old:
        need(old["payload"]["shift_id"] == p["shift_id"], "Cannot change shift of handover")
    previous = old["payload"] if old else {}
    for key in ("departing_operator", "incoming_operator"):
        p.setdefault(key, previous.get(key))
    departing, incoming = p["departing_operator"], p["incoming_operator"]
    if departing:
        assignment = next((a for a in shift["payload"]["assignments"] if a["email"] == departing), None)
        need(assignment and (can_manage(u) or departing == u["email"]), "Departing operator must be on the source shift")
        if incoming:
            candidates = set()
            for site in assignment["locations"]:
                next_assignment = q.one(
                    "SELECT email FROM shift_assignments WHERE published=1 AND location_id=? AND starts_at>=? ORDER BY starts_at, email LIMIT 1",
                    (site, shift["payload"]["end"]),
                )
                if next_assignment:
                    candidates.add(next_assignment["email"])
            need(incoming in candidates, "Incoming operator must be the next published assignment at a source site")
    else:
        need(not incoming, "Select a departing operator before selecting a receiving operator")
    need(isinstance(p.get("sections"), dict) and set(p["sections"]) == set(HANDOVER), "All handover sections required")
    for value in p["sections"].values():
        text(value, "Section", 12000, False)
    structured = [
        (
            "work_orders",
            {"wo_number", "description", "maintainx_wo_id"},
            {"source", "status", "retrieved_at", "snapshot", "freshness", "source_id"},
        ),
        ("unit_conditions", {"unit_name", "fluffed", "oberlin", "bypasses", "notes"}, set()),
    ]
    for key, required_fields, optional_fields in structured:
        need(isinstance(p.get(key), list) and len(p[key]) <= 100, "Invalid structured rows")
        for row in p[key]:
            need(isinstance(row, dict) and required_fields <= set(row) <= (required_fields | optional_fields), "Invalid row")
            for value in row.values():
                text(value if value is not None else "", "Row value", 2000, False)
    if old and "prefill_sources" in old["payload"]:
        p["prefill_sources"] = old["payload"]["prefill_sources"]
    elif "prefill_sources" in p:
        sources = p["prefill_sources"]
        need(isinstance(sources, list) and len(sources) <= 301, "Invalid prefill references")
        for source in sources:
            need(
                isinstance(source, dict) and source.get("section") in HANDOVER and type(source.get("revision")) is int,
                "Invalid source reference",
            )
            sid = source.get("id")
            if isinstance(sid, str) and sid.startswith("maintainx:"):
                continue
            r = ctx.get(q, sid, u)
            row = q.one("SELECT snapshot,sha256 FROM revisions WHERE id=? AND revision=?", (r["id"], source["revision"]))
            need(row, "Prefill source revision missing")
            snap = json.loads(row["snapshot"])
            need(digest(snap) == row["sha256"] and ctx.can_read(q, u, snap), "Prefill source integrity or access failure")
    if state == "submitted":
        need(
            any(v.strip() for v in p["sections"].values()) or p["work_orders"] or p["unit_conditions"],
            "Enter handover information before submission",
        )
    if not old:
        # One handover per operator per shift. Lock the pair so concurrent first saves cannot both create one.
        q.lock(f"handover:{p['shift_id']}:{u['email']}")
        for row in q.all("SELECT payload FROM records WHERE kind='handover' AND owner=?", (u["email"],)):
            need(
                json.loads(row["payload"]).get("shift_id") != p["shift_id"],
                "A handover already exists for this shift and operator",
            )
    return []


NOTICE_AUDIENCES = ("selected", "all_operators")


def operational_metadata(p, old, defaults):
    # Older clients may omit newly restored fields. Preserve existing values on edit.
    previous = old["payload"] if old else {}
    for key, default in defaults.items():
        p.setdefault(key, previous.get(key, default))
    for key in ("urgency", "priority"):
        if key in defaults:
            need(p[key] in ("Normal", "Attention", "Urgent", "High", "Critical"), f"Invalid {key}")
    if "pinned" in defaults:
        need(type(p["pinned"]) is bool, "Invalid pin value")
    if "board_kind" in defaults:
        need(p["board_kind"] in ("non_routine", "pressing_point", "work_order", "operating_issue"), "Invalid board kind")
        text(p["affected_units"], "Affected units", 2000, False)
    for key in ("eta", "expected_resolution", "event_end", "due"):
        if key in defaults:
            p[key] = timestamp(p[key]) if p[key] else None
    for key, limit in (("actions_taken", 20000), ("procedure_revision", 120), ("purpose", 4000), ("prerequisites", 12000), ("event_category", 200)):
        if key in defaults:
            p[key] = text(p[key], key.replace("_", " ").title(), limit, False)


def operational_location(ctx, q, u, p, old, *, mandatory=False):
    previous = old["payload"].get("location") if old else None
    location = p.get("location", previous)
    if previous and location != previous:
        need(can_manage(u), "Only a supervisor can change the scope of a station record")
    if mandatory:
        need(not location, "Mandatory notices use their explicit operator audience, not a station filter")
    if not location:
        p.pop("location", None)
        p.pop("station_scoped", None)
        return
    if location != previous:
        ctx.location(q, location)
        need(can_manage(u) or q.one(
            "SELECT 1 AS ok FROM shift_assignments WHERE published=1 AND email=? AND location_id=? AND ends_at>? LIMIT 1",
            (u["email"], location, now()),
        ), "Station is not in your published schedule")
    p["location"] = location
    p["station_scoped"] = True


def validate_note(ctx, q, u, p, state, old):
    need(p.get("type") in NOTES, "Invalid note type")
    operational_location(ctx, q, u, p, old, mandatory=p["type"] == "Mandatory notice")
    operational_metadata(p, old, {"urgency": "Normal", "pinned": False})
    if p["type"] in ("Short-term ACT", "Long-term ACT"):
        operational_metadata(p, old, {"due": None})
    else:
        p.pop("due", None)
    need(can_manage(u) or p.get("type") != "Mandatory notice", "Supervisor required to publish mandatory notices")
    text(p.get("body"), "Details", 20000)
    mandatory = p["type"] == "Mandatory notice"
    p["assignees"] = ctx.users_valid(q, p.get("assignees", []), role_any={"operator"} if mandatory else OPS)
    if mandatory:
        validate_notice_audience(u, p, state)
    else:
        for key in ("audience_mode", "all_operators_confirmed_by", "all_operators_confirmed_at"):
            p.pop(key, None)
    p.pop("confirm_all_operators", None)
    return p["assignees"]


def validate_notice_audience(u, p, state):
    """Mandatory notices need an explicit audience: named operators, or all operators with confirmation.

    There is no implicit broadcast. Publishing to all operators records who confirmed it and when.
    """
    mode = p.get("audience_mode")
    if state == "draft" and mode is None:
        return  # Drafts may be saved before the audience is chosen.
    need(mode in NOTICE_AUDIENCES, "Choose the notice audience: selected operators or all operators")
    if mode == "selected":
        need(p["assignees"], "Select at least one operator to receive this mandatory notice")
        p.pop("all_operators_confirmed_by", None)
        p.pop("all_operators_confirmed_at", None)
        return
    need(not p["assignees"], "Clear the selected operators, or choose 'selected operators' instead of all operators")
    if state == "published":
        need(p.get("confirm_all_operators") is True, "Confirm that this mandatory notice goes to every active operator")
        p["all_operators_confirmed_by"] = u["email"]
        p["all_operators_confirmed_at"] = now()


def notice_recipients(ctx, q, p) -> list[str]:
    """Active operators who must acknowledge this notice revision."""
    rows = q.all("SELECT email FROM users WHERE enabled=1 ORDER BY email")
    operators = [x["email"] for x in rows if "operator" in ctx.user_roles(q, x["email"])]
    if p.get("audience_mode") == "selected":
        return [e for e in operators if e in p["assignees"]]
    if p.get("audience_mode") == "all_operators":
        return operators
    # Notices published by earlier builds (no audience_mode) keep the behaviour they were published
    # with: named assignees if any, otherwise every operator. No new notice can take this path.
    return [e for e in operators if not p.get("assignees") or e in p["assignees"]]


def validate_board(kind):
    def validate(ctx, q, u, p, state, old):
        text(p.get("body"), "Details", 20000)
        operational_location(ctx, q, u, p, old)
        p["assignees"] = ctx.users_valid(q, p.get("assignees", []), role_any=OPS)
        if kind == "working":
            operational_metadata(p, old, {"board_kind": "operating_issue", "priority": "Normal", "pinned": False, "affected_units": "", "actions_taken": "", "expected_resolution": None})
        if kind == "sop":
            operational_metadata(p, old, {"procedure_revision": "", "purpose": "", "prerequisites": ""})
        if kind == "calendar":
            operational_metadata(p, old, {"event_category": "", "event_end": None})
        if kind == "task":
            operational_metadata(p, old, {"priority": "Normal", "eta": None})
            p.setdefault("progress", 0)
            integer(p["progress"], "Progress", 0, 100)
            need(p["assignees"], "Task requires an assignee")
            if old:  # Progress changes go through the progress endpoint so they are attributed.
                p["progress"] = old["payload"].get("progress", 0)
        if kind == "calendar" and state == "submitted":
            need(p.get("due"), "Choose an event date and time")
        if p.get("due"):
            p["due"] = timestamp(p["due"])
        if kind == "calendar" and p.get("event_end"):
            need(p.get("due") and p["event_end"] >= p["due"], "Event end precedes its start")
        if kind == "sop":
            need(can_manage(u), "Supervisor required to manage SOPs")
        return p["assignees"]

    return validate


VALIDATORS = {
    "shift_log": validate_shift_log,
    "handover": validate_handover,
    "note": validate_note,
    "working": validate_board("working"),
    "task": validate_board("task"),
    "sop": validate_board("sop"),
    "calendar": validate_board("calendar"),
}


def after_write(ctx, q, u, record, old):
    """Side effects of a Control Room write: mandatory notices and assignment notifications."""
    p = record["payload"]
    if record["kind"] == "note" and p.get("type") == "Mandatory notice" and record["state"] == "published":
        recipients = notice_recipients(ctx, q, p)
        need(recipients, "No active operator matches this notice's audience")
        for email in recipients:
            q.insert_ignore(
                "notices", ("id", "revision", "email", "acknowledged"), (record["id"], record["revision"], email, None)
            )
            notify(
                q,
                email,
                record["id"],
                "Mandatory notice: " + record["title"],
                kind="notice",
                dedupe=f"notice:{record['id']}:{record['revision']}",
                channels=ctx.policy.notify_channels,
            )
        return
    if record["state"] == "draft":
        return
    previous = set(old["audience"]) if old and old["state"] != "draft" else set()
    for email in record["audience"]:
        if email != u["email"] and email not in previous:
            notify(
                q,
                email,
                record["id"],
                "Assignment: " + record["title"],
                kind="assignment",
                dedupe=f"assign:{record['id']}:{email}",
                channels=ctx.policy.notify_channels,
            )


# ------------------------------------------------------------------ routes
def register(api, ctx):
    db = ctx.db

    @api.get("/api/operations/context")
    def operations_context(req: Request):
        from app.domains.scheduling import current_shifts

        with db.tx() as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            mine, active = current_shifts(q, u)
            return {
                "current": mine,
                "active": active if can_manage(u) else [],
                "timezone": "America/Chicago",
                "server_time": now(),
            }

    @api.get("/api/operations/handovers/prefill/{shift_id}")
    def handover_prefill(req: Request, shift_id: str):
        """Suggest only authorized, attributable records; no fabricated equipment or work orders."""
        with db.tx() as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            shift = ctx.get(q, shift_id, u)
            need(shift["kind"] == "shift" and shift["state"] in ("published", "completed"), "Published shift required")
            assigned = [a for a in shift["payload"]["assignments"] if a["email"] == u["email"]]
            need(assigned or can_manage(u), "Not assigned to this shift")
            sites = {loc for a in assigned for loc in a["locations"]}
            sections = {key: "" for key in HANDOVER}
            sources = []
            work_orders = []
            unit_conditions = []
            start, end = shift["payload"]["start"], shift["payload"]["end"]
            retrieved_at = now()
            # Supervisors without a personal assignment still scope to the selected shift's sites.
            if not sites:
                sites = {loc for a in shift["payload"]["assignments"] for loc in a["locations"]}
            sections["Departing / incoming operators"] = "Scheduled: " + ", ".join(
                a["email"] for a in shift["payload"]["assignments"]
            )
            sources.append(
                {
                    "id": shift_id,
                    "revision": shift["revision"],
                    "section": "Departing / incoming operators",
                    "source_updated": shift["updated"],
                    "retrieved_at": retrieved_at,
                    "freshness": "ok",
                }
            )
            note_map = {
                "MOC": "MOCs",
                "Short-term ACT": "Short-term ACT",
                "Long-term ACT": "Long-term ACT",
                "Mandatory notice": "Important information",
                "Known issue": "Important information",
                "Lessons learned": "Important information",
                "Operational note": "Important information",
            }
            for row in q.all(
                "SELECT * FROM records WHERE kind IN ('shift_log','note','working','calendar','task','sop') AND state IN ('submitted','published') ORDER BY updated DESC,id DESC LIMIT 2000"
            ):
                if len(sources) >= 301:
                    break
                r = unpack(row)
                if not ctx.can_read(q, u, r):
                    continue
                p = r["payload"]
                if p.get("location") and sites and p["location"] not in sites:
                    continue
                if r["kind"] == "shift_log":
                    if not (
                        start <= p.get("start", "") <= end
                        or (p.get("start", "") < start and (not p.get("end") or p["end"] >= start))
                    ):
                        continue
                    section = {
                        "Safety": "Safety / spills",
                        "Maintenance": "OOS Equipment and Devices" if p.get("end") is None else "General notes",
                    }.get(p.get("category"), "General notes")
                    value = p.get("summary", r["title"]) + ": " + p.get("details", "")
                    if p.get("category") == "Work Order" and len(work_orders) < 100:
                        work_orders.append(
                            {
                                "wo_number": p.get("wo_number") or "",
                                "description": value[:1800],
                                "maintainx_wo_id": p.get("maintainx_wo_id") or "",
                                "source": "shift_log",
                                "source_id": r["id"],
                                "retrieved_at": retrieved_at,
                            }
                        )
                    if p.get("category") == "Maintenance" and "unit" in (p.get("summary") or "").casefold():
                        unit_conditions.append(
                            {
                                "unit_name": (p.get("summary") or r["title"])[:200],
                                "fluffed": "",
                                "oberlin": "",
                                "bypasses": "",
                                "notes": (p.get("details") or "")[:1000],
                            }
                        )
                elif r["kind"] == "note":
                    section = note_map.get(p.get("type"), "Important information")
                    value = r["title"] + ": " + p.get("body", "")
                elif r["kind"] == "sop":
                    section = "Important information"
                    value = "Published SOP: " + r["title"]
                else:
                    section = "Upcoming activities" if r["kind"] == "calendar" else "Active non-routine items"
                    value = r["title"] + ": " + p.get("body", "")
                line = value[:1000]
                if len(sections[section]) + len(line) + 1 > 11000:
                    continue
                sections[section] += ("\n" if sections[section] else "") + line
                sources.append(
                    {
                        "id": r["id"],
                        "revision": r["revision"],
                        "section": section,
                        "source_updated": r["updated"],
                        "retrieved_at": retrieved_at,
                        "freshness": "ok",
                    }
                )
            mx = mapped_work_orders(q, sites)
            for row in mx["work_orders"]:
                if len(work_orders) >= 100:
                    break
                work_orders.append(
                    {
                        "wo_number": row["wo_number"],
                        "description": row["description"],
                        "maintainx_wo_id": row["maintainx_wo_id"],
                        "source": "MaintainX",
                        "status": row.get("status") or "",
                        "retrieved_at": retrieved_at,
                        "snapshot": mx["snapshot"],
                        "freshness": mx["freshness"],
                    }
                )
            if mx["snapshot"]:
                sources.append(
                    {
                        "id": "maintainx:" + (mx["snapshot"] or "none"),
                        "revision": 0,
                        "section": "Active non-routine items",
                        "source_updated": mx["snapshot"],
                        "retrieved_at": retrieved_at,
                        "freshness": mx["freshness"],
                    }
                )
            return {
                "shift_id": shift_id,
                "sections": sections,
                "work_orders": work_orders,
                "unit_conditions": unit_conditions[:100],
                "prefill_sources": sources,
                "retrieved_at": retrieved_at,
            }

    @api.get("/api/operations/handover-acks")
    def handover_acks(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            if can_manage(u):
                return q.all("SELECT * FROM handover_ack ORDER BY at DESC LIMIT 1000")
            return q.all("SELECT * FROM handover_ack WHERE email=? ORDER BY at DESC LIMIT 1000", (u["email"],))

    @api.post("/api/operations/handovers/{rid}/ack")
    def handover_ack(req: Request, rid: str, b: dict):
        """A receiving operator confirms they read a submitted handover, during a later assigned shift."""
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            r = ctx.get(q, rid, u, rev)
            need(r["kind"] == "handover" and r["state"] == "submitted", "Submitted handover required")
            need(
                "operator" in roles(u) and r["owner"] != u["email"],
                "Only a receiving operator can acknowledge another operator's handover",
            )
            source = load(q, r["payload"]["shift_id"])
            need(source and source["kind"] == "shift", "Source shift missing")
            departing_sites = {
                lid for a in source["payload"]["assignments"] if a["email"] == r["owner"] for lid in a["locations"]
            }
            if not departing_sites:
                # Supervisor-authored handovers may cover the whole source shift.
                departing_sites = {lid for a in source["payload"]["assignments"] for lid in a["locations"]}
            later = q.all(
                "SELECT location_id FROM shift_assignments WHERE published=1 AND email=? AND starts_at>=? AND starts_at<=? AND ends_at>?",
                (u["email"], source["payload"]["end"], now(), now()),
            )
            need(departing_sites & {a["location_id"] for a in later}, "Acknowledge during a later shift covering a source site")
            if not q.insert_ignore("handover_ack", ("id", "revision", "email", "at"), (rid, rev, u["email"], now())):
                fail(422, "Already acknowledged")
            audit(q, u["email"], "handover.acknowledge", rid, {"revision": rev})
            return {"ok": True}

    @api.get("/api/operations/assets/{location_id}")
    def assets(req: Request, location_id: str):
        """MaintainX assets that inherit to a canonical location (read-only snapshot)."""
        with db.tx() as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            ctx.location(q, location_id)
            return mapped_assets(q, location_id)

    @api.get("/api/notices")
    def notices(req: Request):
        with db.tx() as q:
            return ctx.pending(q, ctx.actor(q, req))

    @api.post("/api/notices/{rid}/ack")
    def acknowledge(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need("operator" in roles(u), "Operator role required")
            q.one("SELECT id FROM notices WHERE id=? AND revision=? AND email=?", (rid, rev, u["email"]), lock=True)
            if not any(x["id"] == rid and x["revision"] == rev for x in ctx.pending(q, u)):
                fail(409, "Notice no longer pending")
            q.execute("UPDATE notices SET acknowledged=? WHERE id=? AND revision=? AND email=?", (now(), rid, rev, u["email"]))
            audit(q, u["email"], "notice.acknowledge", rid, {"revision": rev})
            return {"ok": True}

    @api.get("/api/operations/notice-status")
    def notice_status(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor required")
            return q.all(
                "SELECT n.id,n.revision,r.title,n.email,n.acknowledged FROM notices n "
                "JOIN records r ON r.id=n.id AND r.revision=n.revision WHERE r.state='published' ORDER BY r.title,n.email"
            )

    @api.post("/api/tasks/{rid}/progress")
    def task_progress(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        progress = integer(b.get("progress"), "Progress", 0, 100)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "task", "Not a task")
            need(r["state"] == "submitted", "Only active (assigned) tasks can be progressed")
            need(u["email"] in r["audience"] or can_manage(u), "Task assignee required")
            p = {**r["payload"], "progress": progress, "updated_by": u["email"], "progress_at": now()}
            out = save(q, u["email"], "task", r["title"], p, r["audience"], "closed" if progress == 100 else "submitted", r)
            if progress == 100 and r["owner"] != u["email"]:
                notify(q, r["owner"], rid, "Task completed: " + r["title"], kind="task", dedupe=f"task-done:{rid}")
            return out

    @api.get("/api/sop-acknowledgements")
    def sop_acks(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            return q.all("SELECT id,revision,at FROM sop_ack WHERE email=?", (u["email"],))

    @api.post("/api/sop/{rid}/ack")
    def sop_ack(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev)
            need(r["kind"] == "sop" and r["state"] == "published", "Published SOP required")
            if not q.insert_ignore("sop_ack", ("id", "revision", "email", "at"), (rid, rev, u["email"], now())):
                fail(422, "Already acknowledged")
            audit(q, u["email"], "sop.acknowledge", rid, {"revision": rev})
            return {"ok": True}
