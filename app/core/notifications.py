"""Notification service.

``notify`` is called inside the business transaction. It writes the in-app notification
(visible immediately) and, for every configured external channel, an outbox row. Both
commit or roll back with the business change, so a notification is never sent for work
that did not happen and never lost for work that did.

The worker (``python -m app.manage notify-worker``) delivers outbox rows with retries
and exponential backoff. Mandatory operator acknowledgements are NOT notifications;
they live in the ``notices`` table and are enforced by the Control Room gate.
"""

from __future__ import annotations

import json
import logging
import os
import smtplib
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage

from app.core.db import encode, now, uid

log = logging.getLogger("sliops.notifications")
MAX_ATTEMPTS = 8


def notify(q, email: str, record_id: str, message: str, *, kind: str = "info", dedupe: str | None = None, channels=()):
    """Create one notification. ``dedupe`` makes repeated calls for the same event a no-op."""
    nid = uid()
    key = dedupe and f"{email}:{dedupe}"
    if key:
        inserted = q.insert_ignore(
            "notifications",
            ("id", "email", "record_id", "message", "created", "read_at", "dedupe_key", "kind"),
            (nid, email, record_id, message, now(), None, key, kind),
        )
        if not inserted:
            return None
    else:
        q.execute(
            "INSERT INTO notifications (id,email,record_id,message,created,read_at,dedupe_key,kind) VALUES (?,?,?,?,?,?,?,?)",
            (nid, email, record_id, message, now(), None, None, kind),
        )
    for channel in channels:
        q.execute(
            "INSERT INTO outbox (id,notification_id,email,channel,payload,status,attempts,next_attempt_at,created,delivered_at,last_error) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (
                uid(),
                nid,
                email,
                channel,
                encode({"message": message, "record_id": record_id, "kind": kind}),
                "pending",
                0,
                now(),
                now(),
                None,
                None,
            ),
        )
    return nid


# ------------------------------------------------------------------ delivery
class Channels:
    """External delivery adapters. Each raises on failure so the worker can retry."""

    def __init__(self, env=None):
        self.env = os.environ if env is None else env

    def send(self, channel: str, email: str, payload: dict):
        if channel == "email":
            return self._email(email, payload)
        if channel == "teams":
            return self._teams(email, payload)
        raise ValueError(f"Unknown channel {channel}")

    def send_external(self, channel: str, payload: dict):
        """Deliver an external signer invitation. The message body is not logged."""
        if channel != "email":
            raise RuntimeError("External signing requires the approved email channel")
        host = self.env.get("SLIOPS_SMTP_HOST")
        if not host:
            raise RuntimeError("SMTP not configured")
        msg = EmailMessage()
        msg["From"] = self.env.get("SLIOPS_SMTP_FROM", "sliops@localhost")
        msg["To"] = payload["email"]
        msg["Subject"] = "SLIOps document signing code"
        base = self.env.get("PORTAL_BASE_URL", "")
        msg.set_content(
            "Enter both codes on the SLIOps signer page. They expire soon.\n\n"
            f"Invitation: {payload['token']}\n"
            f"One-time code: {payload['code']}\n\n"
            f"{base}/external/sign"
        )
        with smtplib.SMTP(host, int(self.env.get("SLIOPS_SMTP_PORT", 587)), timeout=15) as smtp:
            smtp.starttls()
            if self.env.get("SLIOPS_SMTP_USER"):
                smtp.login(self.env["SLIOPS_SMTP_USER"], self.env.get("SLIOPS_SMTP_PASSWORD", ""))
            smtp.send_message(msg)

    def _email(self, email, payload):
        host = self.env.get("SLIOPS_SMTP_HOST")
        if not host:
            raise RuntimeError("SMTP not configured")
        msg = EmailMessage()
        msg["From"] = self.env.get("SLIOPS_SMTP_FROM", "sliops@localhost")
        msg["To"] = email
        msg["Subject"] = "SLIOps: " + payload["message"][:120]
        base = self.env.get("PORTAL_BASE_URL", "")
        msg.set_content(f"{payload['message']}\n\nOpen SLIOps: {base}/#record={payload['record_id']}")
        with smtplib.SMTP(host, int(self.env.get("SLIOPS_SMTP_PORT", 587)), timeout=15) as smtp:
            smtp.starttls()
            if self.env.get("SLIOPS_SMTP_USER"):
                smtp.login(self.env["SLIOPS_SMTP_USER"], self.env.get("SLIOPS_SMTP_PASSWORD", ""))
            smtp.send_message(msg)

    def _teams(self, email, payload):
        url = self.env.get("SLIOPS_TEAMS_WEBHOOK_URL")
        if not url:
            raise RuntimeError("Teams webhook not configured")
        import httpx

        httpx.post(url, json={"text": f"**{email}** — {payload['message']}"}, timeout=15).raise_for_status()


CLAIM_SECONDS = 300


def _later(seconds: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat(timespec="milliseconds")


def deliver_batch(db, channels: Channels, batch: int = 50) -> int:
    """Deliver due outbox rows without holding a database transaction during network calls.

    1. Claim: in a short transaction, mark due rows ``sending`` with a lease (``claimed_until``).
       ``FOR UPDATE SKIP LOCKED`` lets several workers run on PostgreSQL.
    2. Send: call the channel adapter with no transaction open.
    3. Record: in a short transaction per row, store delivered / retry / failed.

    If a worker dies after claiming, the lease expires and the row is claimed again
    (at-least-once delivery; adapters must tolerate an occasional duplicate).
    """
    at = now()
    with db.tx(True) as q:
        skip = "" if q.sqlite else " FOR UPDATE SKIP LOCKED"
        rows = q.all(
            "SELECT * FROM outbox WHERE (status='pending' AND next_attempt_at<=?) "
            "OR (status='sending' AND claimed_until<=?) ORDER BY next_attempt_at LIMIT ?" + skip,
            (at, at, batch),
        )
        lease = _later(CLAIM_SECONDS)
        for row in rows:
            q.execute("UPDATE outbox SET status='sending',claimed_until=?,attempts=attempts+1 WHERE id=?", (lease, row["id"]))
    delivered = 0
    for row in rows:
        attempts = row["attempts"] + 1
        try:
            channels.send(row["channel"], row["email"], json.loads(row["payload"]))
            outcome = ("delivered", now(), None, now())
        except Exception as exc:  # noqa: BLE001 - any adapter failure is retried
            status = "failed" if attempts >= MAX_ATTEMPTS else "pending"
            outcome = (status, _later(min(3600, 30 * 2**attempts)), str(exc)[:500], None)
            log.warning("Notification %s via %s failed (attempt %s): %s", row["id"], row["channel"], attempts, exc)
        status, next_at, error, delivered_at = outcome
        with db.tx(True) as q:
            q.execute(
                "UPDATE outbox SET status=?,next_attempt_at=?,last_error=?,delivered_at=?,claimed_until=NULL WHERE id=?",
                (status, next_at, error, delivered_at, row["id"]),
            )
        delivered += status == "delivered"
    return delivered


def run_worker(db, interval: float = 5.0):  # pragma: no cover - long-running loop
    channels = Channels()
    while True:
        try:
            from app.domains.external_signing import deliver_external_batch

            delivered = deliver_batch(db, channels)
            if os.environ.get("SLIOPS_EXTERNAL_SIGNING", "off").strip().lower() in ("1", "true", "on", "yes"):
                delivered += deliver_external_batch(db, channels, secret=os.environ.get("SESSION_SECRET"))
            if not delivered:
                time.sleep(interval)
        except Exception:
            log.exception("Notification worker error")
            time.sleep(interval)
