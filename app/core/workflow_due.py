"""Periodic opt-in workflow deadline escalation, not a substitute for an approval."""

import json

from app.catalog import Policy
from app.core.db import now
from app.core.notifications import notify
from app.core.records import audit, load, save


def escalate_due(db, policy=None):
    from app.domains.delegation import expire_due
    from app.domains.external_signing import expire_invitations

    expire_due(db)
    expire_invitations(db)
    policy = policy or Policy()
    with db.tx() as q:
        ids = [r["id"] for r in q.all("SELECT id FROM records WHERE kind='workflow_run' AND state='submitted'")]
    escalated = 0
    for rid in ids:
        with db.tx(True) as q:
            r = load(q, rid, lock=True)
            if not r or r["state"] != "submitted":
                continue
            p = r["payload"]
            due = p.get("escalation_due_at")
            if not due or due > now() or p.get("automatic_escalated_at"):
                continue
            admins = [
                u["email"]
                for u in q.all("SELECT email,roles FROM users WHERE enabled=1")
                if "high_admin" in json.loads(u["roles"])
            ]
            if not admins:
                continue
            p["automatic_escalated_at"] = now()
            p.setdefault("escalations", []).append(
                {
                    "step": p["current_step"],
                    "by": "system:workflow_due",
                    "at": now(),
                    "reason": "Configured workflow deadline elapsed",
                }
            )
            out = save(q, "system:workflow_due", r["kind"], r["title"], p, r["audience"], r["state"], r)
            for email in admins:
                notify(
                    q,
                    email,
                    rid,
                    "Overdue workflow assignment: " + r["title"],
                    kind="workflow",
                    dedupe=f"deadline:{rid}:{p['current_step']}:{due}",
                    channels=policy.notify_channels,
                )
            audit(q, "system:workflow_due", "workflow.deadline_escalated", rid, {"revision": out["revision"], "due": due})
            escalated += 1
    return escalated
