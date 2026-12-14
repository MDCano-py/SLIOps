"""Isolated external NDA/MSA signer: hashed invitation, one-time code, separate session and evidence.

The employee application never accepts this session. Tokens and codes are stored only as hashes
and are queued for an approved delivery channel. They are not written to the audit log.
The boundary stays closed until SLIOPS_EXTERNAL_SIGNING is enabled.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from fastapi import Request
from fastapi.responses import HTMLResponse, Response

from app.core.authorization import is_admin, roles
from app.core.db import now, uid
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, load, save
from app.core.validation import fail, integer, need, revision_of
from app.pdfs import execute_signature, signature_image
from app.release_info import ui_root

ROOT = Path(__file__).resolve().parents[2]
RESEND_SECONDS = 60
OPEN_STATUSES = ("invited", "verified", "locked")
_REDACT = re.compile(r"(token|otp|code)\s*[:=]\s*\S+", re.I)


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _delivery_secret(secret: str | None = None) -> str:
    value = (secret or os.environ.get("SESSION_SECRET") or "").strip()
    if len(value) < 32:
        raise RuntimeError("SESSION_SECRET >=32 required to seal external delivery payloads")
    return value


def _fernet(secret: str | None = None) -> Fernet:
    digest = hashlib.sha256(b"sliops-external-delivery-v1|" + _delivery_secret(secret).encode()).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def seal_delivery_payload(payload: dict, secret: str | None = None) -> str:
    """Encrypt pending invite/OTP material at rest until delivery or purge."""
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    return _fernet(secret).encrypt(raw).decode()


def open_delivery_payload(blob: str, secret: str | None = None) -> dict:
    """Decrypt a sealed delivery payload. Plaintext legacy rows are rejected."""
    try:
        raw = _fernet(secret).decrypt(blob.encode())
    except (InvalidToken, ValueError, TypeError) as exc:
        raise RuntimeError("External delivery payload is not readable") from exc
    data = json.loads(raw.decode())
    if not isinstance(data, dict):
        raise RuntimeError("External delivery payload is invalid")
    return data


def _purge_delivery_payloads(q, invitation_id: str):
    q.execute(
        "UPDATE external_deliveries SET payload=?, last_error=NULL WHERE invitation_id=?",
        (json.dumps({"purged": True}, separators=(",", ":")), invitation_id),
    )


def _redact_error(exc: Exception) -> str:
    text = _REDACT.sub(r"\1=[redacted]", str(exc))
    return text[:200]


def _later(minutes: int = 0, hours: int = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes, hours=hours)).isoformat(timespec="milliseconds")


def _past(value: str | None) -> bool:
    return not value or datetime.fromisoformat(value) <= datetime.now(timezone.utc)


def _require_boundary(ctx):
    if not ctx.policy.external_signing:
        fail(403, "External signing boundary is not activated")


def _domain(email: str) -> str:
    return email.rsplit("@", 1)[-1]


def _queue(q, invitation_id: str, email: str, token: str, code: str, *, pending: bool, secret: str):
    q.execute(
        "INSERT INTO external_deliveries (id,invitation_id,channel,payload,status,attempts,next_attempt_at,created,delivered_at,last_error) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        (
            uid(),
            invitation_id,
            "email",
            seal_delivery_payload(
                {"invitation_id": invitation_id, "email": email, "token": token, "code": code},
                secret,
            ),
            "pending" if pending else "awaiting_channel",
            0,
            now(),
            now(),
            None,
            None,
        ),
    )


def _invitation_by_token(q, token: str):
    if not isinstance(token, str) or not 20 <= len(token) <= 200:
        fail(422, "Invitation not accepted")
    row = q.one("SELECT * FROM external_invitations WHERE token_hash=?", (_hash(token),))
    if not row or row["status"] in ("revoked", "expired", "locked") or _past(row["token_expires"]):
        fail(422, "Invitation not accepted")
    return row


def _session_invitation(ctx, q, req, *, lock=False):
    data = ctx.identity.read(req.cookies.get("__Host-sliops-external", ""))
    if not data or data.get("purpose") != "external" or not data.get("nonce") or not data.get("inv"):
        fail(401, "Signer session required")
    row = q.one("SELECT * FROM external_invitations WHERE id=?", (data["inv"],), lock=lock)
    if not row or not row["session_hash"] or not hmac.compare_digest(row["session_hash"], _hash(data["nonce"])):
        fail(401, "Signer session required")
    if row["status"] not in ("verified", "signed") or _past(row["session_expires"]):
        fail(401, "Signer session required")
    return row


def _bind_document(body, invitation):
    supplied = body.get("document_id")
    if supplied is not None and supplied != invitation["document_id"]:
        fail(422, "This session is not valid for that document")


def _ordered_fields(fields: list[dict]) -> list[tuple[int, dict]] | None:
    """Return fields sorted by explicit signing order, or None when order is not required."""
    if not fields or not all("order" in field for field in fields):
        return None
    return sorted(enumerate(fields), key=lambda item: item[1]["order"])


def _prior_unsigned(fields: list[dict], index: int) -> bool:
    ordered = _ordered_fields(fields)
    if ordered is None:
        return False
    for field_index, field in ordered:
        if field_index == index:
            return False
        if not field.get("signed_at"):
            return True
    return False


def expire_invitations(db) -> int:
    """Expire open invitations past their token window. Safe for the due worker."""
    count = 0
    at = now()
    with db.tx(True) as q:
        rows = q.all(
            "SELECT id,document_id FROM external_invitations WHERE status IN ('invited','verified') AND token_expires<=?",
            (at,),
        )
        for row in rows:
            q.execute(
                "UPDATE external_invitations SET status='expired', session_hash=NULL, otp_hash=NULL WHERE id=?",
                (row["id"],),
            )
            _purge_delivery_payloads(q, row["id"])
            audit(q, "system", "external.expire", row["document_id"], {"invitation_id": row["id"]})
            count += 1
    return count


def _issue_session(ctx, q, invitation):
    nonce = secrets.token_urlsafe(32)
    expires = _later(minutes=ctx.policy.external_session_minutes)
    q.execute(
        "UPDATE external_invitations SET status='verified', session_hash=?, session_expires=? WHERE id=?",
        (_hash(nonce), expires, invitation["id"]),
    )
    token = ctx.identity.signed(
        {"purpose": "external", "inv": invitation["id"], "nonce": nonce}, ctx.policy.external_session_minutes * 60
    )
    return token


def register(api, ctx):
    db = ctx.db

    @api.get("/external/sign", response_class=HTMLResponse)
    def page():
        path = ui_root() / "external-sign.html"
        if not path.is_file():
            path = ROOT / "web" / "external-sign.html"
        return path.read_text(encoding="utf-8")

    @api.get("/api/external/status")
    def status():
        return {"enabled": bool(ctx.policy.external_signing)}

    @api.post("/api/documents/{rid}/external-invites")
    def invite(req: Request, rid: str, b: dict):
        _require_boundary(ctx)
        rev = revision_of(b)
        index = integer(b.get("field"), "Signature field", 0, 11)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            held = claim(q, req, user["email"], "external.invite", {**b, "id": rid})
            if held.replay:
                return held.replay
            need("legal" in roles(user) or is_admin(user), "Legal or admin required")
            record = ctx.get(q, rid, user, rev, lock=True)
            need(record["kind"] == "document" and record["state"] == "published", "Document is not open for an external signer")
            fields = record["payload"]["fields"]
            need(index < len(fields), "Invalid field")
            field = fields[index]
            need(field.get("party") == "external" and not field.get("signed_at"), "This field is not an open external signature")
            need(not _prior_unsigned(fields, index), "Earlier signature fields must be completed before this invitation")
            q.lock(f"external-field:{rid}:{index}")
            existing = q.one(
                "SELECT id FROM external_invitations WHERE document_id=? AND field_index=? AND status IN ('invited','verified','locked')",
                (rid, index),
            )
            if existing:
                if not b.get("reinvite"):
                    fail(422, "An invitation is already open for this field. Reinvite to replace it.")
                q.execute(
                    "UPDATE external_invitations SET status='revoked', revoked_at=?, session_hash=NULL, otp_hash=NULL WHERE id=?",
                    (now(), existing["id"]),
                )
                _purge_delivery_payloads(q, existing["id"])
            token = secrets.token_urlsafe(32)
            code = f"{secrets.randbelow(1_000_000):06d}"
            invitation_id = uid()
            q.execute(
                "INSERT INTO external_invitations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    invitation_id,
                    rid,
                    index,
                    field["email"],
                    field["name"],
                    "invited",
                    _hash(token),
                    _later(hours=ctx.policy.external_token_hours),
                    _hash(code),
                    _later(minutes=ctx.policy.external_otp_minutes),
                    0,
                    1,
                    now(),
                    None,
                    None,
                    user["email"],
                    now(),
                    None,
                    None,
                    None,
                ),
            )
            pending = "email" in ctx.policy.notify_channels
            _queue(q, invitation_id, field["email"], token, code, pending=pending, secret=ctx.config["secret"])
            audit(
                q,
                user["email"],
                "external.invite",
                rid,
                {"invitation_id": invitation_id, "field": index, "recipient_domain": _domain(field["email"])},
            )
            return held.done(
                {
                    "invitation_id": invitation_id,
                    "expires": _later(hours=ctx.policy.external_token_hours),
                    "delivery_status": "pending" if pending else "awaiting_channel",
                }
            )

    @api.post("/api/documents/{rid}/external-invites/{iid}/revoke")
    def revoke(req: Request, rid: str, iid: str, b: dict):
        _require_boundary(ctx)
        reason = b.get("reason")
        need(isinstance(reason, str) and reason.strip(), "Reason is required")
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            need("legal" in roles(user) or is_admin(user), "Legal or admin required")
            ctx.get(q, rid, user)
            row = q.one("SELECT * FROM external_invitations WHERE id=? AND document_id=?", (iid, rid))
            need(row and row["status"] in OPEN_STATUSES, "Invitation cannot be revoked")
            q.execute(
                "UPDATE external_invitations SET status='revoked', revoked_at=?, session_hash=NULL, otp_hash=NULL WHERE id=?",
                (now(), iid),
            )
            _purge_delivery_payloads(q, iid)
            audit(q, user["email"], "external.revoke", rid, {"invitation_id": iid, "field": row["field_index"]})
            return {"ok": True}

    @api.post("/api/documents/{rid}/external-invites/{iid}/remind")
    def remind(req: Request, rid: str, iid: str, b: dict | None = None):
        _require_boundary(ctx)
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            need("legal" in roles(user) or is_admin(user), "Legal or admin required")
            held = claim(q, req, user["email"], "external.remind", {"id": rid, "invitation_id": iid, **(b or {})})
            if held.replay:
                return held.replay
            ctx.get(q, rid, user)
            row = q.one("SELECT * FROM external_invitations WHERE id=? AND document_id=?", (iid, rid))
            need(row and row["status"] == "invited" and not _past(row["token_expires"]), "Invitation cannot be reminded")
            need(row["otp_sends"] < ctx.policy.external_otp_sends, "Reminder limit reached")
            if row["last_otp_at"] and not _past(_plus(row["last_otp_at"], RESEND_SECONDS)):
                fail(422, "Wait before sending another reminder")
            # Rotate token + OTP so the reminder delivery is usable without retaining plaintext tokens.
            token = secrets.token_urlsafe(32)
            code = f"{secrets.randbelow(1_000_000):06d}"
            q.execute(
                "UPDATE external_invitations SET token_hash=?, token_expires=?, otp_hash=?, otp_expires=?, "
                "otp_sends=otp_sends+1, last_otp_at=?, session_hash=NULL, session_expires=NULL WHERE id=?",
                (
                    _hash(token),
                    _later(hours=ctx.policy.external_token_hours),
                    _hash(code),
                    _later(minutes=ctx.policy.external_otp_minutes),
                    now(),
                    iid,
                ),
            )
            pending = "email" in ctx.policy.notify_channels
            _purge_delivery_payloads(q, iid)
            _queue(q, iid, row["recipient_email"], token, code, pending=pending, secret=ctx.config["secret"])
            audit(q, user["email"], "external.remind", rid, {"invitation_id": iid, "field": row["field_index"]})
            return held.done(
                {
                    "ok": True,
                    "delivery_status": "pending" if pending else "awaiting_channel",
                    "expires": _later(hours=ctx.policy.external_token_hours),
                }
            )

    @api.get("/api/documents/{rid}/external-invites")
    def list_invites(req: Request, rid: str):
        _require_boundary(ctx)
        with db.tx() as q:
            user = ctx.actor(q, req)
            need("legal" in roles(user) or is_admin(user), "Legal or admin required")
            ctx.get(q, rid, user)
            rows = q.all(
                "SELECT id,document_id,field_index,recipient_email,recipient_name,status,token_expires,otp_sends,"
                "created_at,signed_at,revoked_at,evidence_sha256 FROM external_invitations WHERE document_id=? "
                "ORDER BY field_index, created_at DESC",
                (rid,),
            )
            return {"items": rows}

    @api.get("/api/documents/{rid}/external-evidence")
    def evidence(req: Request, rid: str):
        _require_boundary(ctx)
        with db.tx() as q:
            user = ctx.actor(q, req)
            need("legal" in roles(user) or is_admin(user), "Legal or admin required")
            ctx.get(q, rid, user)
            rows = q.all(
                "SELECT id,invitation_id,document_id,at,recipient_email,consent,method,document_sha256,field_index "
                "FROM external_evidence WHERE document_id=? ORDER BY at, field_index",
                (rid,),
            )
            return {"items": rows}

    @api.post("/api/external/otp")
    def resend(req: Request, b: dict):
        _require_boundary(ctx)
        with db.tx(True) as q:
            row = _invitation_by_token(q, b.get("token"))
            need(row["status"] == "invited", "Invitation not accepted")
            need(row["otp_sends"] < ctx.policy.external_otp_sends, "Invitation not accepted")
            if row["last_otp_at"] and not _past(_plus(row["last_otp_at"], RESEND_SECONDS)):
                fail(422, "Wait before requesting another code")
            code = f"{secrets.randbelow(1_000_000):06d}"
            q.execute(
                "UPDATE external_invitations SET otp_hash=?, otp_expires=?, otp_sends=otp_sends+1, last_otp_at=? WHERE id=?",
                (_hash(code), _later(minutes=ctx.policy.external_otp_minutes), now(), row["id"]),
            )
            pending = "email" in ctx.policy.notify_channels
            _purge_delivery_payloads(q, row["id"])
            _queue(q, row["id"], row["recipient_email"], b["token"], code, pending=pending, secret=ctx.config["secret"])
            audit(q, "external-signer", "external.otp_resent", row["document_id"], {"invitation_id": row["id"]})
            return {"ok": True, "delivery_status": "pending" if pending else "awaiting_channel"}

    @api.post("/api/external/session")
    def session(req: Request, b: dict):
        _require_boundary(ctx)
        cookie = None
        with db.tx(True) as q:
            row = _invitation_by_token(q, b.get("token"))
            _bind_document(b, row)
            if row["status"] == "signed":
                fail(422, "This invitation is already complete")
            need(row["status"] in ("invited", "verified"), "Invitation not accepted")
            supplied = b.get("otp")
            need(isinstance(supplied, str) and supplied.isdigit() and len(supplied) == 6, "Code not accepted")
            digest = _hash(supplied)
            matched = bool(row["otp_hash"]) and hmac.compare_digest(row["otp_hash"], digest) and not _past(row["otp_expires"])
            if not matched and row["status"] == "invited":
                attempts = row["otp_attempts"] + 1
                status = "locked" if attempts >= ctx.policy.external_otp_attempts else "invited"
                q.execute("UPDATE external_invitations SET otp_attempts=?, status=? WHERE id=?", (attempts, status, row["id"]))
                audit(q, "external-signer", "external.otp_rejected", row["document_id"], {"invitation_id": row["id"]})
            elif matched:
                cookie = _issue_session(ctx, q, row)
                audit(q, "external-signer", "external.verified", row["document_id"], {"invitation_id": row["id"]})
        if not cookie:
            fail(422, "Code not accepted")
        response = Response(json.dumps({"ok": True}), media_type="application/json")
        response.set_cookie("__Host-sliops-external", cookie, secure=True, httponly=True, samesite="lax", path="/")
        return response

    @api.get("/api/external/brief")
    def brief(req: Request):
        _require_boundary(ctx)
        with db.tx() as q:
            row = _session_invitation(ctx, q, req)
            record = load(q, row["document_id"])
            need(record and record["kind"] == "document", "Document is not available")
            field = record["payload"]["fields"][row["field_index"]]
            return {
                "title": record["title"],
                "recipient_name": row["recipient_name"],
                "field": row["field_index"],
                "page": field["page"],
                "status": row["status"],
                "signed": bool(field.get("signed_at")),
            }

    @api.get("/api/external/pdf")
    def pdf(req: Request):
        _require_boundary(ctx)
        with db.tx(True) as q:
            row = _session_invitation(ctx, q, req)
            record = load(q, row["document_id"])
            need(record and record["kind"] == "document", "Document is not available")
            raw, sha = _bytes_for(ctx, record["payload"])
            audit(q, "external-signer", "external.review", record["id"], {"invitation_id": row["id"], "sha256": sha})
        return Response(raw, media_type="application/pdf", headers={"Content-Disposition": 'inline; filename="document.pdf"'})

    @api.post("/api/external/sign")
    def sign(req: Request, b: dict):
        _require_boundary(ctx)
        with db.tx(True) as q:
            row = _session_invitation(ctx, q, req, lock=True)
            _bind_document(b, row)
            held = claim(
                q, req, f"external:{row['id']}", "external.sign", {"invitation_id": row["id"], "consent": b.get("consent")}
            )
            if held.replay:
                return held.replay
            if row["status"] == "signed":
                return held.done({"ok": True, "sha256": row["evidence_sha256"], "duplicate": True})
            need(b.get("consent") is True, "Explicit signing consent required")
            method = b.get("method") or "electronic"
            need(method in ("electronic", "drawn"), "Invalid signature method")
            record = load(q, row["document_id"], lock=True)
            need(record and record["kind"] == "document" and record["state"] == "published", "Document is not open for signature")
            payload = dict(record["payload"])
            field = payload["fields"][row["field_index"]]
            need(
                field.get("party") == "external" and field["email"] == row["recipient_email"],
                "This session is not valid for that document",
            )
            need(not field.get("signed_at"), "This field is already signed")
            need(not _prior_unsigned(payload["fields"], row["field_index"]), "Earlier signature fields must be completed first")
            image = signature_image(b.get("image", "")) if method == "drawn" else None
            source, _sha = _bytes_for(ctx, payload)
            at = now()
            signed = execute_signature(source, field, row["recipient_name"], at, image)
            digest = hashlib.sha256(signed).hexdigest()
            payload["executed"] = ctx.objects.put(signed, "pdf")
            payload["executed_sha256"] = digest
            field.update(
                signed_at=at, signed_by=row["recipient_email"], signed_name=row["recipient_name"], method=method, party="external"
            )
            complete = all(item.get("signed_at") for item in payload["fields"])
            q.execute(
                "INSERT INTO external_evidence VALUES (?,?,?,?,?,?,?,?,?)",
                (uid(), row["id"], record["id"], at, row["recipient_email"], 1, method, digest, row["field_index"]),
            )
            q.execute(
                "UPDATE external_invitations SET status='signed', signed_at=?, evidence_sha256=? WHERE id=?",
                (at, digest, row["id"]),
            )
            saved = save(
                q,
                "external-signer",
                "document",
                record["title"],
                payload,
                record["audience"],
                "submitted" if complete else "published",
                record,
            )
            audit(
                q,
                "external-signer",
                "external.sign",
                record["id"],
                {"invitation_id": row["id"], "sha256": digest, "consent": True},
            )
            notify(
                q,
                record["owner"],
                record["id"],
                "External signature recorded: " + record["title"],
                kind="signature",
                dedupe=f"external-signed:{row['id']}",
            )
            return held.done({"ok": True, "sha256": digest, "revision": saved["revision"], "duplicate": False})


def _plus(value: str, seconds: int) -> str:
    return (datetime.fromisoformat(value) + timedelta(seconds=seconds)).isoformat(timespec="milliseconds")


def _bytes_for(ctx, payload):
    key = payload["executed"] or payload["original"]
    expected = payload.get("executed_sha256") if payload["executed"] else payload["sha256"]
    raw = ctx.objects.get(key)
    need(hashlib.sha256(raw).hexdigest() == expected, "Document integrity failure")
    return raw, expected


def deliver_external_batch(db, channels, batch: int = 50, secret: str | None = None) -> int:
    """Deliver queued external signing messages outside the database transaction."""
    key = _delivery_secret(secret)
    at = now()
    with db.tx(True) as q:
        skip = "" if q.sqlite else " FOR UPDATE SKIP LOCKED"
        rows = q.all(
            "SELECT * FROM external_deliveries WHERE (status='pending' AND next_attempt_at<=?) "
            "OR (status='sending' AND claimed_until<=?) ORDER BY next_attempt_at LIMIT ?" + skip,
            (at, at, batch),
        )
        lease = _later(minutes=5)
        for row in rows:
            q.execute(
                "UPDATE external_deliveries SET status='sending', claimed_until=?, attempts=attempts+1 WHERE id=?",
                (lease, row["id"]),
            )
    delivered = 0
    for row in rows:
        attempts = row["attempts"] + 1
        try:
            payload = open_delivery_payload(row["payload"], key)
            channels.send_external(row["channel"], payload)
            status, error, done, sealed = "delivered", None, now(), json.dumps({"purged": True}, separators=(",", ":"))
        except Exception as exc:
            status = "failed" if attempts >= 8 else "pending"
            error, done, sealed = _redact_error(exc), None, row["payload"]
        with db.tx(True) as q:
            q.execute(
                "UPDATE external_deliveries SET status=?, payload=?, last_error=?, delivered_at=?, claimed_until=NULL, next_attempt_at=? WHERE id=?",
                (status, sealed, error, done, now(), row["id"]),
            )
        delivered += status == "delivered"
    return delivered
