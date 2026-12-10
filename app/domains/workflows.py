"""Versioned internal workflow authoring and execution, independent of logistics.

Templates are immutable after publication. Runs pin a template revision. Steps use
forward-only transitions, and a real active user or role is resolved on entry.
This is not an HSE permit or legal-signature engine.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from fastapi import Request

from app.catalog import ROLES
from app.core.authorization import is_admin, roles
from app.core.db import now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, save
from app.core.validation import integer, need, number, revision_of, text


def validate_steps(ctx, q, raw):
    need(isinstance(raw, list) and 1 <= len(raw) <= 30, "Add 1–30 workflow steps")
    steps = []
    for i, item in enumerate(raw):
        need(isinstance(item, dict), "Invalid step")
        label = text(item.get("label"), "Step name", 160)
        kind = item.get("kind")
        need(kind in ("task", "decision"), "Step must be a task or Yes/No decision")
        mode, assignee = item.get("mode"), item.get("assignee")
        need(mode in ("user", "role"), "Choose user or role assignment")
        if mode == "user":
            ctx.users_valid(q, [assignee])
        else:
            need(isinstance(assignee, str) and assignee in ROLES, "Unknown role")
        step = {"label": label, "kind": kind, "mode": mode, "assignee": assignee}
        if mode == "role":
            step.update(role_assignment(ctx, q, item, assignee))
        if item.get("escalation_minutes") not in (None, ""):
            step["escalation_minutes"] = integer(item["escalation_minutes"], "Escalate after minutes", 15, 43200)
        for key in ("yes", "no") if kind == "decision" else ("next",):
            target = item.get(key)
            need(target is None or (type(target) is int and i < target < len(raw)), "Branches must move forward or finish")
            step[key] = target
        steps.append(step)
    reached = {0}
    for i, step in enumerate(steps):
        if i in reached:
            reached.update(step[k] for k in ("yes", "no", "next") if step.get(k) is not None)
    need(len(reached) == len(steps), "Every step must be reachable from the first step")
    return steps


def validate_fields(raw):
    need(isinstance(raw, list) and len(raw) <= 30, "Maximum 30 request fields")
    fields, labels = [], set()
    for i, item in enumerate(raw):
        need(isinstance(item, dict), "Invalid request field")
        label = text(item.get("label"), "Field label", 120)
        need(label.casefold() not in labels, "Field labels must be distinct")
        labels.add(label.casefold())
        kind = item.get("kind")
        need(kind in ("text", "long", "number", "yes_no", "date"), "Unsupported field type")
        need(type(item.get("required")) is bool, "Required must be true or false")
        fields.append({"key": f"field_{i + 1}", "label": label, "kind": kind, "required": item["required"]})
    return fields


def validate_values(fields, raw):
    from datetime import date

    need(isinstance(raw, dict) and set(raw) == {f["key"] for f in fields}, "Request fields must match the published definition")
    out = {}
    for f in fields:
        value = raw[f["key"]]
        if value is None or value == "":
            need(not f["required"], f"{f['label']} is required")
            out[f["key"]] = None
            continue
        if f["kind"] == "number":
            out[f["key"]] = number(value, f["label"])
        elif f["kind"] == "yes_no":
            need(value in ("yes", "no"), f"{f['label']} must be Yes or No")
            out[f["key"]] = value
        elif f["kind"] == "date":
            try:
                need(
                    isinstance(value, str) and date.fromisoformat(value).isoformat() == value, f"{f['label']} must be an ISO date"
                )
            except (ValueError, TypeError):
                need(False, f"{f['label']} must be a valid date")
            out[f["key"]] = value
        else:
            out[f["key"]] = text(value, f["label"], 4000 if f["kind"] == "long" else 300, f["required"])
    return out


ROLE_POLICIES = {
    "first_responder": "First qualified responder: any holder of the role may complete the step",
    "designated": "Designated individual: one named person who holds the role",
    "all_approvers": "All required approvers: every holder of the role at step entry must respond",
}


def role_assignment(ctx, q, item, role) -> dict:
    """Validate how a role-assigned step is resolved. The default comes from SLIOPS_WORKFLOW_ROLE_POLICY."""
    policy = item.get("role_policy") or ctx.policy.workflow_role_policy
    need(policy in ROLE_POLICIES, "Choose how the role assignment is resolved")
    out = {"role_policy": policy}
    if policy == "designated":
        designee = item.get("designee")
        ctx.users_valid(q, [designee], label="Designated person")
        need(role in ctx.user_roles(q, designee), "The designated person must hold the step's role")
        out["designee"] = designee
    return out


def role_holders(ctx, q, role) -> list[str]:
    rows = q.all("SELECT email FROM users WHERE enabled=1 ORDER BY email")
    return [row["email"] for row in rows if role in ctx.user_roles(q, row["email"])]


def assigned(ctx, q, step):
    """Resolve the real people responsible for a step when it begins."""
    if step["mode"] == "user":
        return ctx.users_valid(q, [step["assignee"]])
    # Runs pin their steps; steps published before role policies existed behave as first responder,
    # which is how they were published.
    policy = step.get("role_policy", "first_responder")
    if policy == "designated":
        designee = step["designee"]
        need(
            step["assignee"] in ctx.user_roles(q, designee),
            "The designated person is no longer an active holder of this role; an administrator must publish a replacement definition",
        )
        return [designee]
    emails = role_holders(ctx, q, step["assignee"])
    need(emails, "No active employees hold the next step's role; contact an administrator")
    return emails


def enter_step(ctx, q, p, target):
    """Move a run to ``target`` (None = finished) and resolve its assignees."""
    from app.domains.delegation import resolve_assignees

    p["current_step"] = target
    if target is None:
        p["current_assignees"] = []
        p["delegation_trail"] = []
    else:
        principals = assigned(ctx, q, p["steps"][target])
        emails, trail = resolve_assignees(q, principals)
        p["current_assignees"] = emails
        p["delegation_trail"] = trail
    p["step_responses"] = []  # Responses collected for an all-approvers step.
    set_step_deadline(p)


def set_step_deadline(p):
    p.pop("escalation_due_at", None)
    p.pop("automatic_escalated_at", None)
    target = p["current_step"]
    minutes = p["steps"][target].get("escalation_minutes") if target is not None else None
    if minutes:
        p["escalation_due_at"] = (datetime.fromisoformat(now()) + timedelta(minutes=minutes)).isoformat(timespec="milliseconds")


def notify_step(ctx, q, r):
    for email in r["payload"]["current_assignees"]:
        notify(
            q,
            email,
            r["id"],
            "Workflow assignment: " + r["title"],
            kind="workflow",
            dedupe=f"workflow:{r['id']}:{r['revision']}",
            channels=ctx.policy.notify_channels,
        )


def register(api, ctx):
    db = ctx.db

    @api.post("/api/workflows/templates")
    def template(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_admin(u), "Administrator required to publish workflow definitions")
            c = claim(q, req, u["email"], "workflow.template", b)
            if c.replay:
                return c.replay
            title = text(b.get("title"), "Workflow name", 160)
            description = text(b.get("description", ""), "Description", 2000, False)
            steps = validate_steps(ctx, q, b.get("steps"))
            fields = validate_fields(b.get("fields", []))
            old = None
            if b.get("id"):
                old = ctx.get(q, b["id"], u, revision_of(b), lock=True)
                need(
                    old["kind"] == "workflow_template" and old["state"] == "draft",
                    "Published templates cannot be edited; create a new definition",
                )
            state = "published" if b.get("publish") is True else "draft"
            if state == "published":
                for step in steps:
                    assigned(ctx, q, step)
            out = save(
                q,
                u["email"],
                "workflow_template",
                title,
                {"description": description, "steps": steps, "fields": fields, "schema_version": 1},
                [],
                state,
                old,
            )
            return c.done(out)

    @api.get("/api/workflows/role-holders")
    def holders(req: Request, role: str):
        """Active holders of a role, for choosing a designated individual in the builder (administrators only)."""
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_admin(u), "Administrator required")
            need(role in ROLES, "Unknown role")
            names = {x["email"]: x["name"] for x in q.all("SELECT email,name FROM users WHERE enabled=1")}
            return [{"email": e, "name": names[e]} for e in role_holders(ctx, q, role)]

    @api.get("/api/workflows/role-policies")
    def policies(req: Request):
        with db.tx() as q:
            ctx.actor(q, req)
            return {"default": ctx.policy.workflow_role_policy, "options": ROLE_POLICIES}

    @api.post("/api/workflows/templates/{rid}/retire")
    def retire(req: Request, rid: str, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_admin(u), "Administrator required")
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(r["kind"] == "workflow_template" and r["state"] == "published", "Published definition required")
            reason = text(b.get("reason"), "Reason", 1000)
            out = save(q, u["email"], r["kind"], r["title"], {**r["payload"], "retired_reason": reason}, [], "closed", r)
            audit(q, u["email"], "workflow.retire", rid, {"reason": reason})
            return out

    @api.post("/api/workflows/start")
    def start(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], "workflow.start", b)
            if c.replay:
                return c.replay
            t = ctx.get(q, b.get("template_id"), u, revision_of(b), lock=True)
            need(t["kind"] == "workflow_template" and t["state"] == "published", "Published workflow required")
            details = text(b.get("details"), "Request details", 12000)
            fields = t["payload"].get("fields", [])
            values = validate_values(fields, b.get("values", {}))
            current = assigned(ctx, q, t["payload"]["steps"][0])  # Fails before anything is written.
            payload = {
                "template_id": t["id"],
                "template_revision": t["revision"],
                "steps": t["payload"]["steps"],
                "details": details,
                "fields": fields,
                "step_responses": [],
                "values": values,
                "current_step": 0,
                "current_assignees": current,
                "decisions": [],
            }
            set_step_deadline(payload)
            out = save(q, u["email"], "workflow_run", t["title"], payload, current, "submitted")
            notify_step(ctx, q, out)
            return c.done(out)

    @api.post("/api/workflows/{rid}/advance")
    def advance(req: Request, rid: str, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], f"workflow.advance:{rid}", b)
            if c.replay:
                return c.replay
            r = ctx.get(q, rid, u, revision_of(b), lock=True)
            need(r["kind"] == "workflow_run" and r["state"] == "submitted", "Active workflow required")
            p = r["payload"]
            i = p["current_step"]
            step = p["steps"][i]
            need(u["email"] in p["current_assignees"], "Only a current assignee can complete this step")
            if step["mode"] == "role":
                need(step["assignee"] in roles(u), "Assignment role is no longer active")
            result = b.get("result")
            need(result in (("yes", "no") if step["kind"] == "decision" else ("complete",)), "Invalid decision")
            comment = text(b.get("comment", ""), "Step comment", 4000, step["kind"] == "decision")
            p["decisions"].append({"step": i, "result": result, "by": u["email"], "at": now(), "comment": comment})
            moved = True
            if step.get("role_policy") == "all_approvers" and step["mode"] == "role":
                # Every approver must respond; a single "No" decides the step immediately.
                p.setdefault("step_responses", []).append({"by": u["email"], "result": result})
                p["current_assignees"] = [e for e in p["current_assignees"] if e != u["email"]]
                if result != "no" and p["current_assignees"]:
                    moved = False
            if moved:
                enter_step(ctx, q, p, step[result if step["kind"] == "decision" else "next"])
            target = p["current_step"]
            audience = sorted(set(r["audience"]) | set(p["current_assignees"]))
            out = save(q, u["email"], r["kind"], r["title"], p, audience, "closed" if target is None else "submitted", r)
            # When the step is still waiting for other approvers, nobody new is notified:
            # each approver was notified when the step began.
            if moved and target is None:
                notify(
                    q,
                    r["owner"],
                    rid,
                    "Workflow completed: " + r["title"],
                    kind="workflow",
                    dedupe=f"workflow:complete:{rid}",
                    channels=ctx.policy.notify_channels,
                )
            elif moved:
                notify_step(ctx, q, out)
            audit(q, u["email"], "workflow.advance", rid, {"step": i, "result": result, "next": target, "step_complete": moved})
            return c.done(out)
