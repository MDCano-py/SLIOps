"""Request context shared by all domain routers: identity resolution and common lookups."""

from __future__ import annotations

import json

from fastapi import HTTPException

from app.catalog import OPS, Policy
from app.core.authorization import can_read, roles
from app.core.records import load
from app.core.validation import fail, need


class AccessDenied(HTTPException):
    """A real record the user may not see. Reported as 404 so existence is not disclosed."""

    def __init__(self, actor, target, kind):
        super().__init__(404, "Record not found")
        self.actor, self.target, self.kind = actor, target, kind


class Context:
    def __init__(self, db, config, identity, objects, policy: Policy | None = None):
        self.db = db
        self.config = config
        self.identity = identity
        self.objects = objects
        self.policy = policy or Policy()

    # -------------------------------------------------------------- identity
    def actor(self, q, req):
        ident = self.identity.get(req)
        email = (ident.get("email") or "").strip().lower()
        if not email or email.rsplit("@", 1)[-1] not in self.config["domains"]:
            fail(403, "Organization identity required")
        user = q.one("SELECT * FROM users WHERE email=? AND enabled=1", (email,))
        if not user:
            fail(403, "Account not enrolled. Contact SLIOps administrator.")
        if self.config["mode"] == "oidc" and (not user["subject"] or user["subject"] != ident.get("sub")):
            fail(403, "Identity subject not enrolled or mismatch")
        return {**user, "roles": json.loads(user["roles"])}

    # -------------------------------------------------------------- records
    def get(self, q, rid, user, revision=None, *, lock=False, gate=True):
        """Load a record the user may read. With ``revision`` the caller asserts the version it edited."""
        from app.core.authorization import OP_KINDS

        record = load(q, rid, lock=lock)
        if not record:
            fail(404, "Record not found")
        if not self.can_read(q, user, record):
            # Audited after the transaction rolls back (see main.access_denied).
            raise AccessDenied(user["email"], rid, record["kind"])
        if gate and record["kind"] in OP_KINDS and self.pending(q, user):
            fail(428, "Acknowledge outstanding mandatory notices")
        if revision is not None and (type(revision) is not int or revision != record["revision"]):
            fail(409, "Record changed. Refresh before retrying.")
        return record

    def can_read(self, q, user, record) -> bool:
        return can_read(user, record, q, self.policy.site_history_lookback_hours)

    # -------------------------------------------------------------- notices / ops gate
    def pending(self, q, user):
        if "operator" not in roles(user):
            return []
        rows = q.all(
            "SELECT n.id,n.revision,r.title,r.payload FROM notices n JOIN records r ON r.id=n.id AND r.revision=n.revision "
            "WHERE n.email=? AND n.acknowledged IS NULL AND r.state='published'",
            (user["email"],),
        )
        return [{**r, "payload": json.loads(r["payload"])} for r in rows]

    def opgate(self, q, user):
        if not roles(user) & OPS:
            fail(403, "Operations access required")
        if self.pending(q, user):
            fail(428, "Acknowledge outstanding mandatory notices before using Control Room")

    # -------------------------------------------------------------- reference checks
    def user_roles(self, q, email):
        row = q.one("SELECT roles FROM users WHERE email=? AND enabled=1", (email,))
        return set(json.loads(row["roles"])) if row else set()

    def users_valid(self, q, items, *, label="Assignee", role_any=None):
        need(isinstance(items, list) and len(items) <= 50, f"Invalid {label.lower()} list")
        for email in items:
            need(isinstance(email, str), f"{label} must be an active enrolled user")
            user_roles = self.user_roles(q, email)
            need(user_roles, f"{label} must be an active enrolled user")
            if role_any:
                need(user_roles & set(role_any), f"{label} {email} does not have the required role")
        return sorted(set(items))

    def location(self, q, lid):
        need(
            isinstance(lid, str) and q.one("SELECT id FROM locations WHERE id=? AND active=1", (lid,)),
            "Select an active location",
        )
        return lid
