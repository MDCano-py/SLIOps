"""Identity, preferences, directory, enrollment, locations and the Audit Explorer."""

from __future__ import annotations

import json

from fastapi import Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.catalog import CATEGORIES, FORMS, HANDOVER, NOTES, PENDING_FORMS, ROLES
from app.core.authorization import directory_entry, is_admin, is_high_admin
from app.core.db import encode, uid
from app.core.notifications import notify
from app.core.records import audit, unpack
from app.core.validation import need, text
from app.domains.safety_forms import published_catalog
from app.maintainx import inventory as mx_inventory
from app.vendor_fields import FIELDS as VENDOR_FIELDS


class LocationInput(BaseModel):
    name: str
    external_ids: dict = Field(default_factory=dict)


def register(api, ctx):
    db, config = ctx.db, ctx.config

    @api.get("/health")
    def health():
        db_ok = False
        applied_list: list[int] = []
        try:
            with db.tx() as q:
                q.one("SELECT COUNT(*) AS n FROM users")
                from app.core.schema import MIGRATIONS

                applied = {int(row["version"]) for row in q.all("SELECT version FROM schema_migrations")}
                applied_list = sorted(applied)
                db_ok = applied == {version for version, _ in MIGRATIONS}
        except Exception:
            db_ok = False
            applied_list = []
        from fastapi.responses import JSONResponse

        from app.release_info import public_release_status

        return JSONResponse(
            public_release_status(
                db_ok=db_ok,
                applied_schema=applied_list,
                services={"api": "up" if db_ok else "degraded", "logistics": "disabled"},
            ),
            status_code=200 if db_ok else 503,
        )

    @api.get("/api/release")
    def release_metadata():
        """Unauthenticated non-sensitive release metadata for StarMap collectors."""
        from app.release_info import public_release_status

        db_ok = True
        try:
            with db.tx() as q:
                q.one("SELECT 1 AS n")
        except Exception:
            db_ok = False
        return public_release_status(db_ok=db_ok)

    @api.get("/auth/login")
    def login(return_to: str = "/"):
        return ctx.identity.login(return_to)

    @api.get("/auth/callback")
    def callback(req: Request, code: str, state: str):
        return ctx.identity.callback(req, code, state)

    @api.post("/api/logout")
    def logout(req: Request):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            audit(q, u["email"], "auth.logout", u["email"])
        res = JSONResponse({"redirect": "/signed-out"})
        res.delete_cookie("__Host-sliops-session", path="/", secure=True, httponly=True, samesite="lax")
        res.delete_cookie("__Host-sliops-state", path="/", secure=True, httponly=True, samesite="lax")
        res.set_cookie("__Host-sliops-signed-out", "1", secure=True, httponly=True, samesite="lax", path="/")
        res.headers["Cache-Control"] = "no-store"
        return res

    @api.get("/auth/company-logout")
    def company_logout():
        from fastapi.responses import RedirectResponse

        target = config.get("logout") or ""
        if not target.startswith("https://"):
            return RedirectResponse("/signed-out")
        return RedirectResponse(target)

    @api.get("/api/me")
    def me(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            return {k: u[k] for k in ("email", "name", "roles", "theme")}

    @api.post("/api/preferences")
    def preferences(req: Request, body: dict):
        need(body.get("theme") in ("light", "dark", "classic"), "Invalid theme")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            q.execute("UPDATE users SET theme=? WHERE email=?", (body["theme"], u["email"]))
            audit(q, u["email"], "preference.theme", u["email"], {"theme": body["theme"]})
        return {"ok": True}

    @api.get("/api/safety-forms/reference")
    def safety_reference(req: Request):
        from app.safety_definitions import recovered_definitions

        with db.tx() as q:
            ctx.actor(q, req)
            return {item["form_key"]: item["definition"] for item in recovered_definitions()}

    @api.get("/api/catalog")
    def catalog(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            schemas = published_catalog(q)
            employees = q.all("SELECT email,roles FROM users WHERE enabled=1")
            safety_choices = {}
            for schema in schemas:
                definition = schema["definition"]
                safety_choices[schema["id"]] = {
                    group: {
                        item["role"]: [row["email"] for row in employees
                                       if not item["eligible_roles"] or set(json.loads(row["roles"])) & set(item["eligible_roles"])]
                        for item in definition[group]
                    } for group in ("signatures", "approvals")
                }
            return {
                "safety_assignment_options": safety_choices,
                "categories": CATEGORIES,
                "directory_link_required": config["mode"] == "oidc",
                "notes": NOTES,
                "handover": HANDOVER,
                "forms": {k: v for k, v in FORMS.items() if k != "delivery_entry"},
                "pending_forms": PENDING_FORMS,
                "locations": [
                    dict(x, external_ids=json.loads(x["external_ids"]))
                    for x in q.all("SELECT * FROM locations WHERE active=1 ORDER BY name")
                ],
                "users": [
                    directory_entry(x, u) for x in q.all("SELECT email,name,roles FROM users WHERE enabled=1 ORDER BY name")
                ],
                "vendor_fields": VENDOR_FIELDS,
                "policy": {
                    "shift_operators": ctx.policy.shift_operators,
                    "coverage_applicant_roles": sorted(ctx.policy.coverage_applicant_roles),
                    "vendor_distinct_contributors": ctx.policy.vendor_distinct_contributors,
                    "site_history_lookback_hours": ctx.policy.site_history_lookback_hours,
                    "reopen_roles": sorted(ctx.policy.reopen_roles),
                    "workflow_role_policy": ctx.policy.workflow_role_policy,
                    "external_signing": ctx.policy.external_signing,
                },
                "safety_schemas": schemas,
                "timezone": "America/Chicago",
                "logistics_enabled": False,
            }

    @api.get("/api/notifications")
    def notifications(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            return q.all(
                "SELECT id,email,record_id,message,created,read_at,kind FROM notifications WHERE email=? ORDER BY created DESC LIMIT 200",
                (u["email"],),
            )

    @api.post("/api/notifications/{nid}/read")
    def read_notification(req: Request, nid: str):
        from app.core.db import now

        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(q.one("SELECT id FROM notifications WHERE id=? AND email=?", (nid, u["email"])), "Notification not found")
            q.execute("UPDATE notifications SET read_at=? WHERE id=? AND email=? AND read_at IS NULL", (now(), nid, u["email"]))
            return {"ok": True}

    # -------------------------------------------------------------- administration
    @api.get("/api/admin/users")
    def users(req: Request):
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            return [
                {
                    "email": x["email"],
                    "name": x["name"],
                    "roles": json.loads(x["roles"]),
                    "enabled": bool(x["enabled"]),
                    "linked": config["mode"] != "oidc" or bool(x["subject"]),
                }
                for x in q.all("SELECT email,name,roles,enabled,subject FROM users ORDER BY name")
            ]

    @api.post("/api/admin/users")
    def user_save(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            email = text(b.get("email"), "Email", 254).lower()
            need(email.rsplit("@", 1)[-1] in config["domains"], "Invalid organization domain")
            new_roles = b.get("roles")
            need(isinstance(new_roles, list) and new_roles and set(new_roles) <= ROLES, "Invalid roles")
            name = text(b.get("name"), "Name", 200)
            # Directory bindings are maintained independently of ordinary role updates.
            enabled = b.get("enabled", True) is True
            need(email != u["email"] or (enabled and "high_admin" in new_roles), "Cannot remove own high-admin access")
            q.lock(f"user:{email}")
            old = q.one("SELECT * FROM users WHERE email=?", (email,))
            subject = (old or {}).get("subject")
            if b.get("subject"):
                verified = text(b["subject"], "Verified account", 255)
                need(not subject or subject == verified, "An existing sign-in cannot be replaced here.")
                subject = verified
            if config["mode"] == "oidc" and not subject:
                enabled = False
            need(email != u["email"] or enabled, "Cannot disable yourself")
            q.execute(
                "INSERT INTO users(email,name,roles,enabled,subject) VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET "
                "name=excluded.name,roles=excluded.roles,enabled=excluded.enabled,subject=excluded.subject",
                (email, name, encode(sorted(set(new_roles))), int(enabled), subject),
            )
            audit(
                q,
                u["email"],
                "user.configure",
                email,
                {"previous_roles": json.loads(old["roles"]) if old else [], "roles": new_roles, "enabled": enabled},
            )
            if enabled and "operator" in new_roles:
                # Newly enrolled operators inherit only notices addressed to all operators,
                # never notices targeted at named operators.
                from app.domains.control_room import notice_recipients

                for row in q.all("SELECT * FROM records WHERE kind='note' AND state='published'"):
                    n = unpack(row)
                    if n["payload"].get("type") == "Mandatory notice" and email in notice_recipients(ctx, q, n["payload"]):
                        if q.insert_ignore(
                            "notices", ("id", "revision", "email", "acknowledged"), (n["id"], n["revision"], email, None)
                        ):
                            notify(
                                q,
                                email,
                                n["id"],
                                "Mandatory notice: " + n["title"],
                                kind="notice",
                                dedupe=f"notice:{n['id']}:{n['revision']}",
                            )
            return {"ok": True, "pending_link": config["mode"] == "oidc" and not subject}

    @api.post("/api/admin/locations")
    def location_save(req: Request, b: LocationInput):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_admin(u), "Administrator required")
            name = text(b.name, "Location name", 200)
            need(
                all(isinstance(k, str) and isinstance(v, str) for k, v in b.external_ids.items()), "External IDs must be strings"
            )
            q.lock("location-registry")
            for x in q.all("SELECT * FROM locations"):
                need(x["name"].casefold() != name.casefold(), "Location already exists")
                need(
                    not any(v and json.loads(x["external_ids"]).get(k) == v for k, v in b.external_ids.items()),
                    "External ID already mapped",
                )
            rid = uid()
            q.execute("INSERT INTO locations VALUES (?,?,?,1)", (rid, name, encode(b.external_ids)))
            audit(q, u["email"], "location.create", rid, {"name": name, "external_ids": b.external_ids})
            return {"id": rid}

    @api.post("/api/admin/locations/link-maintainx")
    def link_location(req: Request, b: dict):
        """Approve a discovered site. Never infer site boundaries from a matching name."""
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            need(is_admin(user), "Administrator required")
            q.lock("maintainx-snapshot")
            q.lock("location-registry")
            run, locations, _, _orders = mx_inventory(q)
            need(run and run["id"] == b.get("snapshot"), "Site list changed. Open MaintainX discovery again.")
            mx_id = text(b.get("maintainx_id"), "Location", 255)
            need(mx_id in locations, "Select a discovered location")
            need(b.get("approve") is True, "Confirm this site mapping")
            current = q.all("SELECT * FROM locations")
            need(
                not any(str(json.loads(s["external_ids"]).get("MaintainX", "")) == mx_id for s in current),
                "This location already has a site mapping",
            )
            site = b.get("site_id")
            if site:
                match = next((s for s in current if s["id"] == site and s["active"]), None)
                need(match, "Select an active site")
                ext = json.loads(match["external_ids"])
                need(not ext.get("MaintainX"), "Site is already linked")
                ext["MaintainX"] = mx_id
                q.execute("UPDATE locations SET external_ids=? WHERE id=?", (encode(ext), site))
            else:
                name = text(locations[mx_id].get("name"), "Site name", 200)
                need(not any(s["name"].casefold() == name.casefold() for s in current), "Select the existing site with that name")
                site = uid()
                q.execute("INSERT INTO locations VALUES (?,?,?,1)", (site, name, encode({"MaintainX": mx_id})))
            audit(q, user["email"], "location.link", site, {"snapshot": run["id"], "maintainx_id": mx_id})
            return {"id": site}

    @api.get("/api/integrations/maintainx")
    def maintainx_status(req: Request):
        """Latest MaintainX snapshot and which MaintainX locations are mapped to canonical sites."""
        with db.tx() as q:
            u = ctx.actor(q, req)
            need(is_admin(u), "Administrator required")
            from app.maintainx import sync_status

            run, locations, _assets, work_orders = mx_inventory(q)
            mapped = {
                str(json.loads(x["external_ids"]).get("MaintainX", ""))
                for x in q.all("SELECT external_ids FROM locations WHERE active=1")
            }
            status = sync_status(q)
            import os

            return {
                "snapshot": run,
                "sync_status": status,
                "api_process_credentials_present": bool(os.environ.get("MAINTAINX_API_KEY", "").strip()),
                "live_work_order_write_implemented": False,
                "mapped_site_count": len(mapped - {""}),
                "work_order_count": len(work_orders),
                "locations": [
                    {
                        "id": mx_id,
                        "name": str(row.get("name") or mx_id),
                        "parent_id": str(row.get("parentId") or ""),
                        "mapped": mx_id in mapped,
                    }
                    for mx_id, row in sorted(locations.items())
                ],
            }

    @api.get("/api/admin/audit")
    def audit_list(
        req: Request, actor: str = "", action: str = "", target: str = "", before: str = "", before_id: str = "", limit: int = 100
    ):
        """Audit Explorer with filters and keyset pagination (newest first)."""
        need(1 <= limit <= 500, "Invalid limit")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            need(is_high_admin(u), "High Administrator required")
            where, args = [], []
            for col, value in (("actor", actor), ("target", target)):
                if value:
                    where.append(f"{col}=?")
                    args.append(value)
            if action:
                where.append("action LIKE ?")
                args.append(action.replace("%", "") + "%")
            if before:
                where.append("(at < ? OR (at = ? AND id < ?))")
                args += [before, before, before_id]
            sql = "SELECT * FROM audit" + (" WHERE " + " AND ".join(where) if where else "")
            rows = q.all(sql + " ORDER BY at DESC, id DESC LIMIT ?", (*args, limit))
            audit(q, u["email"], "audit.view", "audit", {"actor": actor, "action": action, "target": target})
            last = rows[-1] if len(rows) == limit else None
            return {"items": rows, "next": {"before": last["at"], "before_id": last["id"]} if last else None}
