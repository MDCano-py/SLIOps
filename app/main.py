"""Application composition: configuration, security middleware, error handling and domain routers."""

from __future__ import annotations

import logging
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.auth import Identity
from app.catalog import Policy
from app.core.context import AccessDenied, Context
from app.core.db import DB, uid
from app.core.records import audit
from app.domains import control_room, data, documents, identity, intelligence, records_api, scheduling, vendors, workflows
from app.pdfs import Objects
from app.release_info import ui_root

ROOT = Path(__file__).resolve().parent.parent
log = logging.getLogger("sliops")

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
    "object-src 'none'; frame-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)


def config_env():
    env = os.environ
    mode = env.get("AUTHBRIDGE_MODE", "oidc")
    origin = env.get("PORTAL_BASE_URL", "").rstrip("/")
    c = {
        "mode": mode,
        "origin": origin,
        "secret": env.get("SESSION_SECRET", ""),
        "bridge_secret": env.get("AUTHBRIDGE_SHARED_SECRET", ""),
        "domains": [d.strip() for d in env.get("ALLOWED_EMAIL_DOMAINS", "").lower().split(",") if d.strip()],
        "authorize": env.get("AUTHBRIDGE_AUTHORIZE_URL", ""),
        "token": env.get("AUTHBRIDGE_TOKEN_URL", ""),
        "jwks": env.get("AUTHBRIDGE_JWKS_URL", ""),
        "issuer": env.get("AUTHBRIDGE_ISSUER", ""),
        "client": env.get("AUTHBRIDGE_CLIENT_ID", ""),
        "client_secret": env.get("AUTHBRIDGE_CLIENT_SECRET", ""),
        "redirect": env.get("AUTHBRIDGE_REDIRECT_URI", ""),
        "logout": env.get("AUTHBRIDGE_LOGOUT_URL", ""),
        "bucket": env.get("SLIOPS_DOCUMENT_BUCKET", ""),
        "scanner": env.get("SLIOPS_SCAN_COMMAND", ""),
        "pdf_preview_command": env.get("SLIOPS_PDF_PREVIEW_COMMAND", "/usr/bin/pdftoppm"),
    }
    if mode not in ("header", "oidc"):
        raise RuntimeError("Unsupported AuthBridge mode")
    if not origin.startswith("https://") or len(c["secret"]) < 32 or not c["domains"]:
        raise RuntimeError("HTTPS PORTAL_BASE_URL, SESSION_SECRET >=32, ALLOWED_EMAIL_DOMAINS required")
    if mode == "header" and len(c["bridge_secret"]) < 32:
        raise RuntimeError("header mode requires trusted proxy secret >=32")
    oidc = ("authorize", "token", "jwks", "issuer", "client", "client_secret", "redirect")
    https = ("authorize", "token", "jwks", "issuer", "redirect")
    if mode == "oidc" and (
        not all(c[k] for k in oidc)
        or not all(c[k].startswith("https://") for k in https)
        or c["redirect"] != origin + "/auth/callback"
    ):
        raise RuntimeError("Valid HTTPS OIDC endpoints and exact callback required")
    return c


def create_app(db, config, objects=None, policy: Policy | None = None):
    api = FastAPI(title="SLIOps Operational Core", docs_url=None, redoc_url=None, openapi_url=None)
    ctx = Context(db, config, Identity(config), objects or Objects(config), policy)

    @api.middleware("http")
    async def security(req: Request, call_next):
        request_id = uid()
        req.state.request_id = request_id
        if req.method not in ("GET", "HEAD", "OPTIONS") and req.url.path.startswith("/api/"):
            if req.headers.get("origin") != config["origin"] or req.headers.get("x-sliops-request") != "1":
                return JSONResponse({"detail": "Invalid request origin"}, 403)
            try:
                if int(req.headers.get("content-length", "0")) > 15_000_000:
                    return JSONResponse({"detail": "Request too large"}, 413)
            except ValueError:
                return JSONResponse({"detail": "Invalid length"}, 400)
        try:
            res = await call_next(req)
        except Exception:  # Last-resort guard: never leak a traceback or a blank response.
            log.exception("Unhandled error %s %s [%s]", req.method, req.url.path, request_id)
            res = JSONResponse({"detail": f"Unexpected server error. Reference {request_id[:8]}.", "reference": request_id}, 500)
        # Versioned UI assets are content-addressed by release id; allow immutable caching.
        cache = "public, max-age=31536000, immutable" if req.url.path.startswith("/assets/releases/") else "no-store"
        res.headers.update(
            {
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Cache-Control": cache,
                "Content-Security-Policy": CSP,
                "X-Request-ID": request_id,
            }
        )
        res.headers.setdefault("X-Frame-Options", "DENY")
        return res

    @api.exception_handler(RequestValidationError)
    async def invalid_body(req: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        field = ".".join(str(x) for x in first.get("loc", [])[1:]) or "request"
        return JSONResponse({"detail": f"Invalid {field}: {first.get('msg', 'malformed request')}"}, 422)

    @api.exception_handler(AccessDenied)
    async def access_denied(req: Request, exc: AccessDenied):
        try:
            with db.tx(True) as q:
                audit(q, exc.actor, "access.denied", exc.target, {"kind": exc.kind, "path": req.url.path, "method": req.method})
        except Exception:
            log.exception("Could not audit access denial")
        return JSONResponse({"detail": exc.detail}, 404)

    @api.exception_handler(Exception)
    async def unexpected(req: Request, exc: Exception):
        if isinstance(exc, HTTPException):
            raise exc
        rid = getattr(req.state, "request_id", uid())
        log.exception("Unhandled error %s %s [%s]", req.method, req.url.path, rid)
        return JSONResponse({"detail": f"Unexpected server error. Reference {rid[:8]}.", "reference": rid}, 500)

    identity.register(api, ctx)
    records_api.register(api, ctx)
    from app import request_attachments

    request_attachments.register(api, ctx)
    control_room.register(api, ctx)
    scheduling.register(api, ctx)
    vendors.register(api, ctx)
    documents.register(api, ctx)
    workflows.register(api, ctx)
    data.register(api, ctx, records_api.KINDS)
    intelligence.register(api, ctx, records_api.KINDS)
    from app.domains import completion, delegation, external_signing, migration, safety_forms

    completion.register(api, ctx)
    delegation.register(api, ctx)
    migration.register(api, ctx)
    safety_forms.register(api, ctx)
    external_signing.register(api, ctx)

    # Prefer live UI root (symlink-friendly). Fallback keeps local/dev working without Nginx split.
    assets_dir = ui_root()
    if not assets_dir.is_dir():
        assets_dir = ROOT / "web"
    releases_env = os.environ.get("SLIOPS_UI_RELEASES", "").strip()
    if releases_env:
        releases_dir = Path(releases_env).expanduser()
        if releases_dir.is_dir():
            # Immutable /assets/releases/{id}/... — new release dirs appear without API restart.
            api.mount("/assets/releases", StaticFiles(directory=str(releases_dir)), name="ui_releases")
    api.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @api.get("/signed-out", response_class=HTMLResponse)
    def signed_out():
        page = ui_root() / "signed-out.html"
        if not page.is_file():
            page = ROOT / "web" / "signed-out.html"
        return HTMLResponse(page.read_text(encoding="utf-8"), headers={"Cache-Control": "no-store"})

    @api.get("/", response_class=HTMLResponse)
    def home():
        index = ui_root() / "index.html"
        if not index.is_file():
            index = ROOT / "web" / "index.html"
        return index.read_text(encoding="utf-8")

    return api


def production():
    db = DB(os.environ.get("DATABASE_URL"), pool_size=int(os.environ.get("SLIOPS_DB_POOL", 10)))
    return create_app(db, config_env())
