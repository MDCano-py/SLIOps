"""Native historical migration with dry-run, dedupe and reconciliation.

Uses reviewed extract rows only. Never connects to a live legacy database.
"""

from __future__ import annotations

import json

from fastapi import Request

from app.core.authorization import is_high_admin
from app.core.db import digest, encode, now, uid
from app.core.idempotency import claim
from app.core.records import audit, save
from app.core.validation import need, text

SUPPORTED = {
    "cr_shift_logs": "shift_log",
    "cr_handovers": "handover",
    "cr_board_items": "working",
    "cr_shifts": "shift",
    "vendor_master": "vendor",
}


def register(api, ctx):
    db = ctx.db

    @api.post("/api/admin/migration/native")
    def native(req: Request, b: dict):
        rows = b.get("rows")
        need(isinstance(rows, list) and 1 <= len(rows) <= 100, "Provide 1–100 reviewed migration rows")
        need(len(encode(rows)) <= 5_000_000, "Migration batch too large")
        mode = "apply" if b.get("apply") is True else "dry_run"
        with db.tx(True) as q:
            user = ctx.actor(q, req)
            need(is_high_admin(user), "High Administrator required")
            held = claim(q, req, user["email"], "migration.native", b)
            if held.replay:
                return held.replay
            q.lock("native-migration")
            change_reference = text(
                b.get("change_reference") or b.get("approval_reference") or "preview", "Change reference", 500
            )
            prepared = []
            keys = set()
            for row in rows:
                need(isinstance(row, dict), "Invalid migration row")
                table = row.get("source_table") or row.get("table")
                need(isinstance(table, str) and table in SUPPORTED, "Unsupported source table")
                source_id = text(row.get("source_id"), "Source ID", 160)
                need((table, source_id) not in keys, "Duplicate source ID in batch")
                keys.add((table, source_id))
                snapshot = row.get("snapshot")
                need(isinstance(snapshot, dict) and len(encode(snapshot)) <= 200_000, "Snapshot missing or too large")
                sha = digest(snapshot)
                need(row.get("source_sha256") == sha or row.get("sha256") == sha, "Source snapshot hash mismatch")
                prepared.append(
                    {
                        "source_table": table,
                        "source_id": source_id,
                        "source_sha256": sha,
                        "snapshot": snapshot,
                        "native_kind": SUPPORTED[table],
                    }
                )
            fingerprint = digest(prepared)
            prior = {}
            for row in q.all("SELECT * FROM migration_rows"):
                prior[(row["source_table"], row["source_id"], row["source_sha256"])] = row
            dispositions = []
            for item in prepared:
                key = (item["source_table"], item["source_id"], item["source_sha256"])
                if key in prior:
                    dispositions.append(
                        {**item, "disposition": "duplicate", "native_id": prior[key]["native_id"], "detail": "already imported"}
                    )
                else:
                    dispositions.append({**item, "disposition": "new", "native_id": None, "detail": "ready"})
            summary = {
                "fingerprint": fingerprint,
                "rows": len(prepared),
                "new": sum(1 for d in dispositions if d["disposition"] == "new"),
                "duplicate": sum(1 for d in dispositions if d["disposition"] == "duplicate"),
                "mode": mode,
            }
            if mode == "dry_run":
                return held.done({**summary, "items": dispositions})
            need(b.get("fingerprint") == fingerprint, "Preview the same reviewed batch before import")
            need(change_reference != "preview" and len(change_reference) >= 8, "Migration approval reference required")
            batch_id = uid()
            created = []
            prepared_rows = []
            for item in dispositions:
                if item["disposition"] == "duplicate":
                    prepared_rows.append(
                        (
                            batch_id,
                            item["source_table"],
                            item["source_id"],
                            item["source_sha256"],
                            "duplicate",
                            item["native_id"],
                            item["detail"],
                        )
                    )
                    continue
                snap = item["snapshot"]
                title = str(snap.get("title") or f"Migrated {item['source_table']} · {item['source_id']}")[:200]
                payload = {
                    "migrated": True,
                    "source_table": item["source_table"],
                    "source_id": item["source_id"],
                    "source_sha256": item["source_sha256"],
                    "change_reference": change_reference,
                    "body": snap,
                }
                # Historical rows stay closed and non-activating.
                record = save(q, user["email"], "legacy_archive", title, payload, [], "closed")
                created.append(record["id"])
                prepared_rows.append(
                    (
                        batch_id,
                        item["source_table"],
                        item["source_id"],
                        item["source_sha256"],
                        "imported",
                        record["id"],
                        "native archive record",
                    )
                )
            q.execute(
                "INSERT INTO migration_batches VALUES (?,?,?,?,?,?,?)",
                (
                    batch_id,
                    change_reference,
                    mode,
                    "completed",
                    user["email"],
                    now(),
                    encode({**summary, "created": len(created)}),
                ),
            )
            for values in prepared_rows:
                q.execute("INSERT INTO migration_rows VALUES (?,?,?,?,?,?,?)", values)
            audit(
                q,
                user["email"],
                "migration.native_import",
                batch_id,
                {"fingerprint": fingerprint, "created": created, "change_reference": change_reference},
            )
            return held.done({**summary, "batch_id": batch_id, "ids": created})

    @api.get("/api/admin/migration/batches")
    def batches(req: Request):
        with db.tx() as q:
            user = ctx.actor(q, req)
            need(is_high_admin(user), "High Administrator required")
            rows = q.all("SELECT * FROM migration_batches ORDER BY created_at DESC LIMIT 100")
            return {
                "items": [
                    {
                        **row,
                        "summary": json.loads(row["summary"]) if isinstance(row["summary"], str) else row["summary"],
                    }
                    for row in rows
                ]
            }
