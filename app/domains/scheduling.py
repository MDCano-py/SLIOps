"""Scheduling: published shifts, current assignment, Job Board coverage requests and awards."""

from __future__ import annotations

from datetime import datetime

from fastapi import Request

from app.catalog import OPS
from app.core.authorization import can_manage, roles
from app.core.db import digest, now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, load, save, unpack
from app.core.validation import need, revision_of, text, timestamp
from app.schedule_import import CT, split_roster, workbook_csv
from app.schedule_import import parse as parse_schedule


def validate_shift(ctx, q, u, p, state, old):
    need(can_manage(u), "Supervisor required")
    p["start"] = timestamp(p.get("start"))
    p["end"] = timestamp(p.get("end"))
    need(p["start"] < p["end"], "Invalid shift window")
    need(p.get("shift_type") in ("Day", "Night"), "Select shift type")
    assignments = p.get("assignments")
    required = ctx.policy.shift_operators
    need(isinstance(assignments, list) and 1 <= len(assignments) <= required, f"A shift has 1–{required} operator assignments")
    if state == "published":
        need(len(assignments) == required, f"Published shifts require exactly {required} operators (save as draft until staffed)")
    emails, locations = [], set()
    for a in assignments:
        need(isinstance(a, dict), "Invalid assignment")
        email = a.get("email")
        ctx.users_valid(q, [email], label="Assigned person", role_any={"operator"})
        need(email not in emails, "Duplicate operator")
        emails.append(email)
        need(isinstance(a.get("locations"), list) and a["locations"], "Assign at least one location")
        for lid in a["locations"]:
            ctx.location(q, lid)
            need(lid not in locations, "Location assigned twice in shift")
            locations.add(lid)
    if state == "published":
        # Overlap is a cross-record invariant: serialize schedule publication only.
        q.lock("schedule")
        from app.domains.completion import check_duty_overlap

        for email in emails:
            check_duty_overlap(q, email, p["start"], p["end"])
        overlap = "starts_at < ? AND ? < ends_at AND shift_id <> ? AND published=1"
        window = (p["end"], p["start"], old["id"] if old else "")
        marks = ",".join("?" for _ in emails)
        clash = q.one(f"SELECT email FROM shift_assignments WHERE email IN ({marks}) AND {overlap} LIMIT 1", (*emails, *window))
        need(not clash, f"{clash['email'] if clash else ''} has an overlapping published shift")
        marks = ",".join("?" for _ in locations)
        clash = q.one(
            f"SELECT location_id FROM shift_assignments WHERE location_id IN ({marks}) AND {overlap} LIMIT 1",
            (*sorted(locations), *window),
        )
        need(not clash, "Location has overlapping published coverage")
    return emails


VALIDATORS = {"shift": validate_shift}


def current_shifts(q, u):
    t = now()
    ids = [
        r["shift_id"]
        for r in q.all("SELECT DISTINCT shift_id FROM shift_assignments WHERE published=1 AND starts_at<=? AND ?<ends_at", (t, t))
    ]
    items = [unpack(q.one("SELECT * FROM records WHERE id=?", (i,))) for i in ids]
    mine = [{**r, "assignment": a} for r in items for a in r["payload"]["assignments"] if a["email"] == u["email"]]
    return mine, items


def register(api, ctx):
    db = ctx.db

    @api.post("/api/schedule/{rid}/lifecycle")
    def lifecycle(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        target = b.get("state")
        need(target in ("completed", "cancelled"), "Invalid shift lifecycle action")
        reason = text(b.get("reason"), "Reason", 1000)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            need(can_manage(u), "Supervisor required")
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "shift" and r["state"] == "published", "Published shift required")
            q.lock("schedule")
            if target == "completed":
                need(r["payload"]["end"] <= now(), "Shift has not ended")
            else:
                need(r["payload"]["start"] > now(), "Started shifts cannot be cancelled")
            p = {**r["payload"], "lifecycle": {"by": u["email"], "at": now(), "reason": reason}}
            out = save(q, u["email"], "shift", r["title"], p, r["audience"], target, r)
            audit(q, u["email"], "shift." + target, rid, {"reason": reason, "revision": out["revision"]})
            return out

    @api.get("/api/schedule/template")
    def template(req: Request, format: str = "xlsx"):
        from fastapi.responses import Response

        from app.schedule_import import COLUMNS, schedule_template

        need(format in ("xlsx", "csv"), "Choose CSV or Excel")
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            ctx.opgate(q, user)
            need(can_manage(user), "Supervisor required")
            data = schedule_template(q, ctx.policy.shift_operators) if format == "xlsx" else (",".join(COLUMNS) + "\r\n").encode()
            audit(q, user["email"], "schedule.template", "schedule", {"format": format})
        return Response(
            data,
            media_type="text/csv" if format == "csv" else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="SLIOps-Schedule.{format}"'},
        )

    @api.post("/api/schedule/import")
    def schedule_import(req: Request, b: dict):
        """Preview (default) or atomically publish a WOS schedule CSV. Publishing needs the preview fingerprint."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor required")
            ctx.opgate(q, u)
            q.lock("schedule")
            need(("csv" in b) != ("xlsx" in b), "Supply one CSV or XLSX file")
            raw = workbook_csv(b["xlsx"]) if "xlsx" in b else b.get("csv")
            mixed = b.get("include_duties") is True
            groups, duties = split_roster(q, raw) if mixed else (parse_schedule(q, raw), [])
            for i, shift in enumerate(groups):
                validate_shift(ctx, q, u, shift, "published", None)
                for other in groups[:i]:
                    if shift["start"] < other["end"] and other["start"] < shift["end"]:
                        need(
                            not {a["email"] for a in shift["assignments"]} & {a["email"] for a in other["assignments"]},
                            "CSV contains overlapping operator shifts",
                        )
                        need(
                            not {loc for a in shift["assignments"] for loc in a["locations"]}
                            & {loc for a in other["assignments"] for loc in a["locations"]},
                            "CSV contains overlapping location coverage",
                        )
            from app.domains.completion import check_duty_overlap

            for i, duty in enumerate(duties):
                ctx.users_valid(q, [duty["email"]])
                text(duty["notes"], "Duty notes", 2000, False)
                need(duty["start"] > now(), "Imported duties must be future assignments")
                check_duty_overlap(q, duty["email"], duty["start"], duty["end"])
                need(
                    not q.one(
                        "SELECT 1 AS ok FROM shift_assignments WHERE email=? AND published=1 AND starts_at<? AND ends_at>? LIMIT 1",
                        (duty["email"], duty["end"], duty["start"]),
                    ),
                    "Duty overlaps existing operator coverage",
                )
                for other in duties[:i]:
                    need(
                        not (duty["email"] == other["email"] and duty["start"] < other["end"] and other["start"] < duty["end"]),
                        "Overlapping duties in roster",
                    )
                for shift in groups:
                    need(
                        not (
                            duty["email"] in {a["email"] for a in shift["assignments"]}
                            and duty["start"] < shift["end"]
                            and shift["start"] < duty["end"]
                        ),
                        "Duty overlaps imported operator coverage",
                    )
            fingerprint = digest({"shifts": groups, "duties": duties}) if mixed else digest(groups)
            if b.get("publish") is not True:
                return {"count": len(groups) + len(duties), "fingerprint": fingerprint, "shifts": groups, "duties": duties}
            need(b.get("fingerprint") == fingerprint, "Preview the same file before publishing")
            ids = []
            for shift in groups:
                day = datetime.fromisoformat(shift["start"]).astimezone(CT).date().isoformat()
                title = f"{shift['shift_type']} shift · {day}"
                audience = [a["email"] for a in shift["assignments"]]
                r = save(q, u["email"], "shift", title, shift, audience, "published")
                ids.append(r["id"])
                for email in audience:
                    notify(
                        q,
                        email,
                        r["id"],
                        "Schedule published: " + title,
                        kind="schedule",
                        dedupe=f"schedule:{r['id']}",
                        channels=ctx.policy.notify_channels,
                    )
            for duty in duties:
                r = save(q, u["email"], "duty", duty["category"], duty, [duty["email"]], "published")
                ids.append(r["id"])
                notify(
                    q,
                    duty["email"],
                    r["id"],
                    "Scheduled duty: " + duty["category"],
                    kind="schedule",
                    dedupe="duty:" + r["id"],
                    channels=ctx.policy.notify_channels,
                )
            audit(q, u["email"], "schedule.import", "schedule", {"fingerprint": fingerprint, "record_ids": ids})
            return {"count": len(ids), "ids": ids}

    @api.post("/api/coverage")
    def coverage(req: Request, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], "coverage.create", b)
            if c.replay:
                return c.replay
            ctx.opgate(q, u)
            shift = ctx.get(q, b.get("shift_id"), u, rev)
            need(
                shift["kind"] == "shift" and shift["state"] == "published" and shift["payload"]["start"] > now(),
                "Future published shift required",
            )
            need(any(a["email"] == u["email"] for a in shift["payload"]["assignments"]), "Only request your own shift")
            q.lock(f"coverage:{shift['id']}")
            for row in q.all("SELECT * FROM records WHERE kind='coverage' AND state='published' AND owner=?", (u["email"],)):
                need(unpack(row)["payload"]["shift_id"] != shift["id"], "Coverage already open")
            payload = {
                "shift_id": shift["id"],
                "shift_revision": shift["revision"],
                "requester": u["email"],
                "shift_start": shift["payload"]["start"],
                "shift_end": shift["payload"]["end"],
                "shift_type": shift["payload"]["shift_type"],
                "locations": next(a["locations"] for a in shift["payload"]["assignments"] if a["email"] == u["email"]),
                "reason": text(b.get("reason"), "Reason", 1000),
                "applications": [],
            }
            return c.done(save(q, u["email"], "coverage", "Coverage: " + shift["title"], payload, [], "published"))

    @api.post("/api/coverage/{rid}/apply")
    def apply(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            if roles(u) & OPS:
                ctx.opgate(q, u)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "coverage" and r["state"] == "published" and r["owner"] != u["email"], "Coverage not available")
            allowed_roles = ctx.policy.coverage_applicant_roles
            need(not allowed_roles or allowed_roles & set(u["roles"]), "Your role cannot apply for coverage")
            p = r["payload"]
            shift = load(q, p["shift_id"])
            need(
                shift
                and shift["state"] == "published"
                and shift["revision"] == p["shift_revision"]
                and shift["payload"]["start"] > now(),
                "Coverage is stale or the shift has started",
            )
            need(u["email"] not in p["applications"], "Already applied")
            p["applications"].append(u["email"])
            out = save(q, u["email"], "coverage", r["title"], p, p["applications"], "published", r)
            notify(q, r["owner"], rid, "Coverage application received", kind="coverage")
            return out

    @api.post("/api/coverage/{rid}/cancel")
    def cancel_coverage(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            ctx.opgate(q, u)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "coverage" and r["state"] == "published", "Coverage is not open")
            need(r["owner"] == u["email"], "Only the requester can cancel their coverage request")
            p = {**r["payload"], "cancelled_by": u["email"], "cancelled_at": now(),
                 "cancel_reason": text(b.get("reason", ""), "Cancellation reason", 1000, False)}
            out = save(q, u["email"], "coverage", r["title"], p, r["audience"], "cancelled", r)
            audit(q, u["email"], "coverage.cancel", rid, {"revision": out["revision"]})
            for email in p["applications"]:
                notify(q, email, rid, "Coverage request cancelled", kind="coverage")
            return out

    @api.post("/api/coverage/{rid}/withdraw")
    def withdraw_coverage(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            if roles(u) & OPS:
                ctx.opgate(q, u)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "coverage" and r["state"] == "published", "Coverage is not open")
            p = dict(r["payload"])
            need(u["email"] in p["applications"], "You have no application to withdraw")
            p["applications"] = [email for email in p["applications"] if email != u["email"]]
            out = save(q, u["email"], "coverage", r["title"], p, p["applications"], "published", r)
            audit(q, u["email"], "coverage.withdraw", rid, {"revision": out["revision"]})
            notify(q, r["owner"], rid, "Coverage application withdrawn", kind="coverage")
            return out

    @api.post("/api/coverage/{rid}/award")
    def award(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor approval required")
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "coverage" and r["state"] == "published", "Not open")
            p = r["payload"]
            email = b.get("email")
            need(email in p["applications"], "Choose an applicant")
            shift = load(q, p["shift_id"], lock=True)
            need(shift and shift["revision"] == p["shift_revision"], "Shift changed since coverage was requested")
            need(shift["payload"]["start"] > now(), "Shift has started")
            slot = next((a for a in shift["payload"]["assignments"] if a["email"] == r["owner"]), None)
            need(slot, "Assignment changed")
            slot["email"] = email
            audience = validate_shift(ctx, q, u, shift["payload"], "published", shift)
            save(q, u["email"], "shift", shift["title"], shift["payload"], audience, "published", shift)
            p["awarded_to"] = email
            out = save(q, u["email"], "coverage", r["title"], p, r["audience"], "closed", r)
            notify(q, email, rid, "Coverage approved", kind="coverage")
            notify(q, r["owner"], rid, "Coverage awarded", kind="coverage")
            return out
