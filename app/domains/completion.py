"""Bounded operational completion services. All mutations use the shared history service."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from fastapi import Request

from app.core.authorization import can_manage, is_high_admin, roles
from app.core.db import digest, now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, load, save, unpack
from app.core.validation import need, revision_of, text, timestamp

DUTY_CATEGORIES = ("Driver", "Supervisor", "Relief", "Observer", "Training", "Coverage", "Field operator", "Office", "Other")


def check_duty_overlap(q, email, start, end, exclude=""):
    for row in q.all("SELECT * FROM records WHERE kind='duty' AND state='published'"):
        r = unpack(row)
        p = r["payload"]
        if r["id"] != exclude and p["email"] == email:
            need(not (start < p["end"] and p["start"] < end), "Employee has overlapping scheduled duty")


def register(api, ctx):
    db = ctx.db

    @api.get("/api/operations/supervisor-report")
    def supervisor_report(req: Request, days: int = 7, location: str = "", shift_type: str = ""):
        need(1 <= days <= 31, "Choose 1–31 days")
        need(not shift_type or shift_type in ("Day", "Night"), "Choose Day or Night")
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor required")
            ctx.opgate(q, u)
            if location:
                ctx.location(q, location)
            cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="milliseconds")
            t = now()
            rows = q.all(
                "SELECT id,title,state,owner,revision,payload,updated FROM records WHERE kind='handover' AND state='submitted' AND updated>=? ORDER BY updated DESC LIMIT 501",
                (cutoff,),
            )
            handovers = []
            import json

            day_night = {"Day": 0, "Night": 0}
            for row in rows[:500]:
                payload = json.loads(row["payload"])
                shift = load(q, payload.get("shift_id"))
                if not shift:
                    continue
                stype = shift["payload"].get("shift_type") or ""
                if shift_type and stype != shift_type:
                    continue
                sites = {loc for a in shift["payload"]["assignments"] if a["email"] == row["owner"] for loc in a["locations"]}
                if not sites:
                    sites = {loc for a in shift["payload"]["assignments"] for loc in a["locations"]}
                if location and location not in sites:
                    continue
                if stype in day_night:
                    day_night[stype] += 1
                receivers = set()
                for a in q.all(
                    "SELECT email,location_id FROM shift_assignments WHERE published=1 AND starts_at>=? AND starts_at<=? AND ends_at>?",
                    (shift["payload"]["end"], t, t),
                ):
                    if a["location_id"] in sites and a["email"] != row["owner"]:
                        receivers.add(a["email"])
                receipts = q.all(
                    "SELECT email,at FROM handover_ack WHERE id=? AND revision=? ORDER BY email", (row["id"], row["revision"])
                )
                acknowledged = {a["email"] for a in receipts}
                handovers.append(
                    {
                        "id": row["id"],
                        "title": row["title"],
                        "revision": row["revision"],
                        "owner": row["owner"],
                        "shift_type": stype,
                        "sites": sorted(sites),
                        "current_receivers": sorted(receivers),
                        "pending_current_receivers": sorted(receivers - acknowledged),
                        "receipts": receipts,
                        "updated": row["updated"],
                    }
                )
            notices = q.all(
                "SELECT n.id,n.revision,r.title,n.email,n.acknowledged FROM notices n JOIN records r ON r.id=n.id AND r.revision=n.revision WHERE r.state='published' ORDER BY n.acknowledged,n.email LIMIT 1001"
            )
            pending_notices = [n for n in notices if not n["acknowledged"]]
            sop_pending = []
            for row in q.all(
                "SELECT id,title,revision,audience,payload FROM records WHERE kind='sop' AND state='published' ORDER BY updated DESC LIMIT 201"
            ):
                audience = json.loads(row["audience"])
                acked = {
                    a["email"] for a in q.all("SELECT email FROM sop_ack WHERE id=? AND revision=?", (row["id"], row["revision"]))
                }
                for email in audience:
                    if email not in acked:
                        sop_pending.append({"id": row["id"], "revision": row["revision"], "title": row["title"], "email": email})
                        if len(sop_pending) >= 1000:
                            break
                if len(sop_pending) >= 1000:
                    break
            tasks = q.all(
                "SELECT id,title,payload FROM records WHERE kind='task' AND state='submitted' ORDER BY updated DESC LIMIT 1001"
            )
            overdue = [
                {"id": r["id"], "title": r["title"], "due": p["due"]}
                for r in tasks[:1000]
                if (p := json.loads(r["payload"])).get("due") and p["due"] < t
            ]
            exceptions = []
            for row in q.all(
                "SELECT id,title,payload,updated FROM records WHERE kind='shift_log' AND state='submitted' AND updated>=? ORDER BY updated DESC LIMIT 501",
                (cutoff,),
            ):
                p = json.loads(row["payload"])
                if location and p.get("location") != location:
                    continue
                if p.get("priority") in ("High", "Critical") or p.get("category") in ("Safety", "Ops Preventable", "Non-Prev SD"):
                    exceptions.append(
                        {
                            "id": row["id"],
                            "title": row["title"],
                            "priority": p.get("priority"),
                            "category": p.get("category"),
                            "location": p.get("location"),
                            "updated": row["updated"],
                        }
                    )
            return {
                "as_of": t,
                "days": days,
                "location": location or None,
                "shift_type": shift_type or None,
                "handovers": handovers,
                "handover_by_shift_type": day_night,
                "notices": notices[:1000],
                "pending_notice_acknowledgements": pending_notices[:1000],
                "pending_sop_acknowledgements": sop_pending[:1000],
                "overdue_tasks": overdue,
                "operational_exceptions": exceptions[:500],
                "truncated": len(rows) > 500 or len(notices) > 1000 or len(tasks) > 1000 or len(sop_pending) > 1000,
            }

    @api.post("/api/schedule/duties")
    def duty(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor required")
            ctx.opgate(q, u)
            c = claim(q, req, u["email"], "duty.create", b)
            if c.replay:
                return c.replay
            email = b.get("email")
            ctx.users_valid(q, [email])
            category = b.get("category")
            need(category in DUTY_CATEGORIES, "Choose a supported duty category")
            start, end = timestamp(b.get("start")), timestamp(b.get("end"))
            need(start < end and start > now(), "Schedule a future duty with a valid time window")
            location = b.get("location") or None
            if location:
                ctx.location(q, location)
            notes = text(b.get("notes", ""), "Notes", 2000, False)
            q.lock("schedule")
            check_duty_overlap(q, email, start, end)
            need(
                not q.one(
                    "SELECT 1 AS ok FROM shift_assignments WHERE email=? AND published=1 AND starts_at<? AND ends_at>? LIMIT 1",
                    (email, end, start),
                ),
                "Employee has overlapping operator coverage",
            )
            p = {"email": email, "category": category, "start": start, "end": end, "location": location, "notes": notes}
            r = save(q, u["email"], "duty", category, p, [email], "published")
            notify(
                q,
                email,
                r["id"],
                "Scheduled duty: " + category,
                kind="schedule",
                dedupe="duty:" + r["id"],
                channels=ctx.policy.notify_channels,
            )
            return c.done(r)

    @api.post("/api/schedule/duties/{rid}/cancel")
    def cancel_duty(req: Request, rid: str, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(can_manage(u), "Supervisor required")
            ctx.opgate(q, u)
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(
                r["kind"] == "duty" and r["state"] == "published" and r["payload"]["start"] > now(),
                "Only future published duties may be cancelled",
            )
            q.lock("schedule")
            p = {
                **r["payload"],
                "cancel_reason": text(b.get("reason"), "Reason", 1000),
                "cancelled_by": u["email"],
                "cancelled_at": now(),
            }
            out = save(q, u["email"], "duty", r["title"], p, r["audience"], "cancelled", r)
            notify(
                q,
                p["email"],
                rid,
                "Scheduled duty cancelled: " + r["title"],
                kind="schedule",
                dedupe=f"duty-cancel:{rid}",
                channels=ctx.policy.notify_channels,
            )
            return out

    @api.post("/api/workflows/{rid}/recover-assignment")
    def recover(req: Request, rid: str, b: dict):
        """High Admin can replace a specific outstanding assignee; not act on their behalf."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            c = claim(q, req, u["email"], f"workflow.recover:{rid}", b)
            if c.replay:
                return c.replay
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(r["kind"] == "workflow_run" and r["state"] == "submitted", "Active workflow required")
            p = r["payload"]
            step = p["steps"][p["current_step"]]
            prior, new = b.get("from_email"), b.get("to_email")
            need(
                prior in p["current_assignees"] and new not in p["current_assignees"],
                "Choose an outstanding assignment and a different person",
            )
            ctx.users_valid(q, [new])
            need(new != r["owner"], "Requester cannot be a replacement approver")
            if step["mode"] == "role":
                need(step["assignee"] in ctx.user_roles(q, new), "Replacement must hold the required role")
            need(new not in {x["by"] for x in p.get("step_responses", [])}, "Replacement already responded to this step")
            reason = text(b.get("reason"), "Reason", 1000)
            p["current_assignees"] = [new if e == prior else e for e in p["current_assignees"]]
            p.setdefault("assignment_recovery", []).append(
                {"step": p["current_step"], "from": prior, "to": new, "by": u["email"], "at": now(), "reason": reason}
            )
            out = save(q, u["email"], r["kind"], r["title"], p, sorted(set(r["audience"]) | {new}), r["state"], r)
            audit(
                q,
                u["email"],
                "workflow.assignment_recovered",
                rid,
                {"from": prior, "to": new, "reason": reason, "revision": out["revision"]},
            )
            notify(
                q,
                new,
                rid,
                "Workflow assignment transferred: " + r["title"],
                kind="workflow",
                dedupe=f"recover:{rid}:{out['revision']}",
                channels=ctx.policy.notify_channels,
            )
            return c.done(out)

    @api.post("/api/workflows/{rid}/escalate")
    def escalate(req: Request, rid: str, b: dict):
        """Explicit escalation to High Administrators; does not grant signing or approval authority."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], f"workflow.escalate:{rid}", b)
            if c.replay:
                return c.replay
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(r["kind"] == "workflow_run" and r["state"] == "submitted", "Active workflow required")
            p = r["payload"]
            need(
                u["email"] == r["owner"] or u["email"] in p["current_assignees"] or is_high_admin(u),
                "Requester, current assignee or High Administrator required",
            )
            reason = text(b.get("reason"), "Reason", 1000)
            from datetime import datetime

            previous = p.get("escalations", [])
            if previous:
                need(
                    datetime.fromisoformat(now()) - datetime.fromisoformat(previous[-1]["at"]) >= timedelta(minutes=15),
                    "An escalation was already sent in the last 15 minutes",
                )
            p.setdefault("escalations", []).append({"step": p["current_step"], "by": u["email"], "at": now(), "reason": reason})
            out = save(q, u["email"], r["kind"], r["title"], p, r["audience"], r["state"], r)
            for row in q.all("SELECT email FROM users WHERE enabled=1"):
                if "high_admin" in ctx.user_roles(q, row["email"]):
                    notify(
                        q,
                        row["email"],
                        rid,
                        "Workflow escalation: " + r["title"],
                        kind="workflow",
                        dedupe=f"escalate:{rid}:{out['revision']}",
                        channels=ctx.policy.notify_channels,
                    )
            audit(q, u["email"], "workflow.escalated", rid, {"revision": out["revision"], "reason": reason})
            return c.done(out)

    @api.get("/api/vendors/registry")
    def registry(req: Request, cursor: str = "", limit: int = 50):
        from app.core.records import page

        need(1 <= limit <= 100, "Invalid limit")
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u) or "ap" in roles(u) or "vendor_reviewer" in roles(u), "Vendor registry access required")
            return page(
                q,
                kind="vendor_registry",
                cursor=cursor,
                limit=limit,
                visible=lambda r: r if ctx.can_read(q, u, r) else None,
                max_scan=1000,
            )

    @api.post("/api/vendors/registry")
    def registry_record(req: Request, b: dict):
        """Register an approved source row. This is not automatic ERP verification or activation."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u) or "ap" in roles(u), "AP or High Administrator required")
            c = claim(q, req, u["email"], "vendor.registry", b)
            if c.replay:
                return c.replay
            name = text(b.get("name"), "Company legal name", 200)
            ref = text(b.get("source_ref"), "Source reference", 200)
            source = b.get("source")
            need(source in ("Jordan inventory", "Business Central"), "Select approved source")
            source_recorded_at = timestamp(b.get("source_recorded_at"))
            need(source_recorded_at <= now(), "Source observation cannot be in the future")
            q.lock("vendor-registry")
            matches = [unpack(row) for row in q.all("SELECT * FROM records WHERE kind='vendor_registry'")]
            old = next((r for r in matches if r["payload"]["source"] == source and r["payload"]["source_ref"] == ref), None)
            if old:
                old = load(q, old["id"], lock=True)
                need(b.get("revision") == old["revision"], "Registry entry exists; supply its current revision")
            evidence = text(b.get("evidence"), "Approved source evidence reference", 1000)
            payload = {
                "source": source,
                "source_ref": ref,
                "source_recorded_at": source_recorded_at,
                "evidence": evidence,
                "recorded_by": u["email"],
                "recorded_at": now(),
            }
            r = save(q, u["email"], "vendor_registry", name, payload, [], "published", old)
            return c.done(r)

    @api.post("/api/vendors/registry/import")
    def registry_import(req: Request, b: dict):
        """Preview or apply a reviewed registry extract. Dedupes on source + source_ref. Never activates vendors."""
        rows = b.get("rows")
        need(isinstance(rows, list) and 1 <= len(rows) <= 500, "Provide 1–500 reviewed registry rows")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u) or "ap" in roles(u), "AP or High Administrator required")
            c = claim(q, req, u["email"], "vendor.registry_import", b)
            if c.replay:
                return c.replay
            q.lock("vendor-registry")
            prepared = []
            keys = set()
            for i, row in enumerate(rows, 1):
                need(isinstance(row, dict), f"Row {i}: invalid")
                name = text(row.get("name"), f"Row {i} company legal name", 200)
                ref = text(row.get("source_ref"), f"Row {i} source reference", 200)
                source = row.get("source")
                need(source in ("Jordan inventory", "Business Central"), f"Row {i}: select approved source")
                source_recorded_at = timestamp(row.get("source_recorded_at"))
                need(source_recorded_at <= now(), f"Row {i}: source observation cannot be in the future")
                evidence = text(row.get("evidence"), f"Row {i} evidence", 1000)
                key = (source, ref)
                need(key not in keys, f"Row {i}: duplicate source reference in batch")
                keys.add(key)
                prepared.append(
                    {
                        "name": name,
                        "source": source,
                        "source_ref": ref,
                        "source_recorded_at": source_recorded_at,
                        "evidence": evidence,
                    }
                )
            existing = {}
            for row in q.all("SELECT * FROM records WHERE kind='vendor_registry'"):
                r = unpack(row)
                existing[(r["payload"]["source"], r["payload"]["source_ref"])] = r
            summary = {
                "rows": len(prepared),
                "new": sum(1 for p in prepared if (p["source"], p["source_ref"]) not in existing),
                "update": sum(1 for p in prepared if (p["source"], p["source_ref"]) in existing),
            }
            fingerprint = digest(prepared)
            if b.get("apply") is not True:
                return c.done({"fingerprint": fingerprint, **summary, "mode": "dry_run"})
            need(b.get("fingerprint") == fingerprint, "Preview the same reviewed batch before import")
            ids = []
            for item in prepared:
                key = (item["source"], item["source_ref"])
                old = existing.get(key)
                if old:
                    old = load(q, old["id"], lock=True)
                payload = {
                    **item,
                    "recorded_by": u["email"],
                    "recorded_at": now(),
                    "import_batch": fingerprint,
                }
                r = save(q, u["email"], "vendor_registry", item["name"], payload, [], "published", old)
                ids.append(r["id"])
            audit(q, u["email"], "vendor.registry_import", "vendor-registry", {"fingerprint": fingerprint, "ids": ids})
            return c.done({"fingerprint": fingerprint, **summary, "mode": "apply", "ids": ids})

    @api.post("/api/vendor/{rid}/erp-evidence")
    def vendor_erp_evidence(req: Request, rid: str, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], f"vendor.erp-evidence:{rid}", b)
            if c.replay:
                return c.replay
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            p = r["payload"]
            need(
                r["kind"] == "vendor" and p["stage"] == "pending_erp" and u["email"] == p["ap"] and "ap" in roles(u),
                "Assigned AP approval required after vendor intake",
            )
            entry = load(q, b.get("registry_id"))
            need(
                entry and entry["kind"] == "vendor_registry" and entry["payload"]["source"] == "Business Central",
                "Choose a recorded Business Central registry entry",
            )
            need(
                entry["title"].casefold() == r["title"].casefold(),
                "Vendor legal name mismatch; reconcile the registry before continuing",
            )
            status = b.get("status")
            need(status in ("present", "not_eligible", "requires_review"), "Select observed ERP status")
            evidence = text(b.get("evidence"), "ERP evidence reference", 1000)
            p["erp_status"] = "manual_" + status
            p["erp_evidence"] = {
                "registry_id": entry["id"],
                "registry_revision": entry["revision"],
                "business_central_ref": entry["payload"]["source_ref"],
                "observed_status": status,
                "evidence": evidence,
                "by": u["email"],
                "at": now(),
            }
            # Route required NDA/MSA work to Legal without activating the vendor.
            company = (p.get("sections") or [{}])[0].get("value") or {}
            if isinstance(company, dict) and status == "present":
                routes = []
                if str(company.get("nda_required", "")).casefold() == "yes":
                    routes.append("NDA")
                if str(company.get("msa_required", "")).casefold() == "yes":
                    routes.append("MSA")
                if routes:
                    p["legal_routing"] = {
                        "agreements": routes,
                        "status": "pending_legal",
                        "routed_by": u["email"],
                        "routed_at": now(),
                        "note": "Prepare internal or external signing packages; vendor remains inactive until Legal completes execution and AP confirms eligibility.",
                    }
                    for row in q.all("SELECT email,roles FROM users WHERE enabled=1"):
                        if "legal" in json.loads(row["roles"]):
                            notify(
                                q,
                                row["email"],
                                rid,
                                f"Vendor {', '.join(routes)} routing required: " + r["title"],
                                kind="vendor",
                                dedupe=f"vendor-legal:{rid}:{','.join(routes)}",
                                channels=ctx.policy.notify_channels,
                            )
            # Do not mark the vendor active. Legal obligations and live ERP eligibility are separate gates.
            out = save(q, u["email"], "vendor", r["title"], p, r["audience"], r["state"], r)
            audit(
                q,
                u["email"],
                "vendor.erp_evidence",
                rid,
                {
                    "registry_id": entry["id"],
                    "status": status,
                    "revision": out["revision"],
                    "legal_routing": p.get("legal_routing"),
                },
            )
            return c.done(out)

    @api.post("/api/vendors/bc-lookup")
    def bc_lookup(req: Request, b: dict):
        """Observe Business Central eligibility without activating a vendor."""
        from app.business_central import BusinessCentralClient, remember

        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u) or "ap" in roles(u), "AP or High Administrator required")
            c = claim(q, req, u["email"], "vendor.bc_lookup", b)
            if c.replay:
                return c.replay
            company = text(b.get("company_name") or b.get("name"), "Company legal name", 200)
            client = BusinessCentralClient()
            result = client.lookup_vendor(company)
            observation_id = remember(q, u["email"], company, result)
            return c.done({"observation_id": observation_id, **result, "activation": "observation only; vendor remains inactive"})

    @api.post("/api/admin/legacy-archive")
    def legacy_archive(req: Request, b: dict):
        """Preview and import immutable, reviewed historical extracts without activating legacy workflows."""
        from app.core.db import digest, encode

        source_tables = {
            "cr_shift_logs",
            "cr_shift_log_revisions",
            "cr_handovers",
            "cr_handover_work_orders",
            "cr_handover_unit_conditions",
            "cr_acknowledgements",
            "cr_board_items",
            "cr_shifts",
            "vendor_master",
        }
        rows = b.get("rows")
        need(isinstance(rows, list) and 1 <= len(rows) <= 100, "Provide 1–100 reviewed legacy rows")
        need(len(encode(rows)) <= 5_000_000, "Legacy batch too large")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            q.lock("legacy-archive-import")
            batch = []
            keys = set()
            for row in rows:
                need(isinstance(row, dict), "Invalid legacy row")
                table = row.get("table")
                need(isinstance(table, str) and table in source_tables, "Unsupported legacy source table")
                key = text(row.get("source_id"), "Legacy source ID", 160)
                need((table, key) not in keys, "Duplicate source ID in batch")
                keys.add((table, key))
                raw = row.get("snapshot")
                need(isinstance(raw, dict) and len(encode(raw)) <= 200_000, "Legacy snapshot missing or too large")
                need(str(raw.get("id")) == key, "Legacy snapshot ID mismatch")
                sha = digest(raw)
                need(row.get("sha256") == sha, "Legacy snapshot hash mismatch")
                batch.append(
                    {
                        "source_system": "WOS December 2 legacy",
                        "source_table": table,
                        "source_id": key,
                        "source_sha256": sha,
                        "snapshot": raw,
                    }
                )
            fingerprint = digest(batch)
            prior = {}
            for r in q.all("SELECT * FROM records WHERE kind='legacy_archive'"):
                payload = unpack(r)["payload"]
                prior[(payload["source_table"], payload["source_id"], payload["source_sha256"])] = r["id"]
            existing = sum((r["source_table"], r["source_id"], r["source_sha256"]) in prior for r in batch)
            if b.get("apply") is not True:
                return {
                    "fingerprint": fingerprint,
                    "rows": len(batch),
                    "already_archived": existing,
                    "new": len(batch) - existing,
                }
            need(b.get("fingerprint") == fingerprint, "Preview the same reviewed batch before import")
            reason = text(b.get("approval_reference"), "Migration approval reference", 500)
            ids = []
            for row in batch:
                key = (row["source_table"], row["source_id"], row["source_sha256"])
                if key in prior:
                    ids.append(prior[key])
                    continue
                payload = {**row, "approval_reference": reason, "imported_by": u["email"], "imported_at": now()}
                r = save(
                    q, u["email"], "legacy_archive", f"Legacy {row['source_table']} · {row['source_id']}", payload, [], "closed"
                )
                ids.append(r["id"])
            audit(
                q,
                u["email"],
                "legacy.archive_import",
                "legacy-archive",
                {"fingerprint": fingerprint, "record_ids": ids, "approval_reference": reason},
            )
            return {"ids": ids, "new": len(batch) - existing}
