"""Unified record service: current state, append-only revisions, events and relational projections.

Every write goes through ``save``. In one transaction it updates the current record,
appends an immutable hashed revision, writes the actor audit entry and the outbound
business event, and refreshes the relational projection tables.
"""

from __future__ import annotations

import base64
import json

from app.core.db import digest, encode, now, uid

EVENT_SCHEMA_VERSION = 1


def unpack(row):
    if not row:
        return None
    return {**row, "payload": json.loads(row["payload"]), "audience": json.loads(row["audience"])}


def audit(q, actor: str, action: str, target: str, detail=None):
    q.execute("INSERT INTO audit VALUES (?,?,?,?,?,?)", (uid(), now(), actor, action, target, encode(detail or {})))


def load(q, rid, *, lock: bool = False):
    if not isinstance(rid, str) or not rid:
        return None
    return unpack(q.one("SELECT * FROM records WHERE id=?", (rid,), lock=lock))


def save(q, actor: str, kind: str, title: str, payload: dict, audience, state: str = "draft", old=None):
    at = now()
    rid = old["id"] if old else uid()
    rev = old["revision"] + 1 if old else 1
    owner = old["owner"] if old else actor
    # Freeze attribution on first save. Never take names or identity from form fields.
    if kind in {
        "form",
        "handover",
        "shift_log",
        "document",
        "safety_form",
        "calendar",
        "working",
        "task",
        "note",
        "sop",
        "shift",
    }:
        previous = old["payload"] if old else {}
        author = q.one("SELECT name FROM users WHERE email=?", (owner,))
        prepared = previous.get("prepared_by") if old and old.get("revision") else None
        payload = dict(payload)
        payload["prepared_by"] = (
            prepared
            if isinstance(prepared, dict) and prepared.get("email") == owner and isinstance(prepared.get("name"), str)
            else {"email": owner, "name": author["name"] if author else owner}
        )
        payload.pop("submitted_by", None)
        if previous.get("submitted_by") and old["state"] != "draft":
            payload["submitted_by"] = previous["submitted_by"]
        elif state in {"submitted", "published", "pending_signatures", "pending_approval", "approved"} and (
            not old or old["state"] == "draft"
        ):
            person = q.one("SELECT name FROM users WHERE email=?", (actor,))
            payload["submitted_by"] = {"email": actor, "name": person["name"] if person else actor, "at": at}
    record = dict(
        id=rid,
        kind=kind,
        title=title,
        owner=owner,
        revision=rev,
        state=state,
        payload=payload,
        audience=sorted(set(audience)),
        created=old["created"] if old else at,
        updated=at,
    )
    if old:
        cur = q.execute(
            "UPDATE records SET title=?,revision=?,state=?,payload=?,audience=?,updated=? WHERE id=? AND revision=?",
            (title, rev, state, encode(payload), encode(record["audience"]), at, rid, old["revision"]),
        )
        if cur.rowcount != 1:  # Defence in depth behind the row lock.
            from app.core.validation import fail

            fail(409, "Record changed. Refresh before retrying.")
    else:
        q.execute(
            "INSERT INTO records VALUES (?,?,?,?,?,?,?,?,?,?)",
            (rid, kind, title, owner, rev, state, encode(payload), encode(record["audience"]), at, at),
        )
    q.execute("INSERT INTO revisions VALUES (?,?,?,?,?,?)", (rid, rev, actor, at, encode(record), digest(record)))
    audit(q, actor, "record." + ("revise" if old else "create"), rid, {"kind": kind, "revision": rev, "state": state})
    q.execute(
        "INSERT INTO events VALUES (?,?,?,?,?,?)",
        (
            uid(),
            at,
            kind,
            rid,
            rev,
            encode(
                {
                    "schema_version": EVENT_SCHEMA_VERSION,
                    "actor": actor,
                    "state": state,
                    "source_system": "sliops",
                    "record_id": rid,
                    "revision": rev,
                    "occurred_at": at,
                    "previous_state": old["state"] if old else None,
                }
            ),
        ),
    )
    project(q, record)
    return record


def project(q, r):
    """Refresh relational projections for one record (current state only; history stays in revisions)."""
    rid, p = r["id"], r["payload"]
    q.execute("DELETE FROM record_assignees WHERE record_id=?", (rid,))
    for email in r["audience"]:
        if q.one("SELECT email FROM users WHERE email=?", (email,)):
            q.execute("INSERT INTO record_assignees VALUES (?,?)", (rid, email))
    if r["kind"] == "shift":
        q.execute("DELETE FROM shift_assignments WHERE shift_id=?", (rid,))
        for a in p.get("assignments", []):
            for loc in a.get("locations", []):
                q.execute(
                    "INSERT INTO shift_assignments VALUES (?,?,?,?,?,?,?)",
                    (
                        rid,
                        a["email"],
                        loc,
                        p["start"],
                        p["end"],
                        p.get("shift_type", ""),
                        int(r["state"] in ("published", "completed")),
                    ),
                )
    elif r["kind"] == "vendor":
        q.execute("DELETE FROM vendor_sections WHERE record_id=?", (rid,))
        for i, s in enumerate(p.get("sections", [])):
            q.execute("INSERT INTO vendor_sections VALUES (?,?,?,?,?)", (rid, i, s["label"], s["owner"], s.get("submitted_at")))
    elif r["kind"] == "document":
        q.execute("DELETE FROM document_signers WHERE record_id=?", (rid,))
        for i, f in enumerate(p.get("fields", [])):
            if f.get("party") == "external":
                continue
            q.execute(
                "INSERT INTO document_signers VALUES (?,?,?,?,?)", (rid, i, f["email"], f.get("signed_at"), f.get("method"))
            )


# ------------------------------------------------------------------ pagination
def encode_cursor(updated: str, rid: str) -> str:
    return base64.urlsafe_b64encode(f"{updated}|{rid}".encode()).decode()


def decode_cursor(cursor: str):
    from app.core.validation import fail

    try:
        updated, rid = base64.urlsafe_b64decode(cursor.encode()).decode().split("|", 1)
        return updated, rid
    except Exception:
        fail(422, "Invalid cursor")


def page(q, *, kind: str = "", state: str = "", cursor: str = "", limit: int = 100, visible, max_scan: int = 5000):
    """Keyset pagination (newest first) with permission filtering.

    ``visible(record)`` returns the presented record or None. Scans at most ``max_scan``
    rows per request; the returned cursor continues where the scan stopped.
    """
    where, args = [], []
    if kind:
        where.append("kind=?")
        args.append(kind)
    if state:
        where.append("state=?")
        args.append(state)
    position = decode_cursor(cursor) if cursor else None
    items, scanned, last = [], 0, None
    batch = max(limit * 2, 50)
    while len(items) < limit and scanned < max_scan:
        clauses = list(where)
        params = list(args)
        if position:
            clauses.append("(updated < ? OR (updated = ? AND id < ?))")
            params += [position[0], position[0], position[1]]
        sql = "SELECT * FROM records" + (" WHERE " + " AND ".join(clauses) if clauses else "")
        rows = q.all(sql + " ORDER BY updated DESC, id DESC LIMIT ?", (*params, batch))
        if not rows:
            last = None
            break
        for row in rows:
            scanned += 1
            position = (row["updated"], row["id"])
            last = position
            shown = visible(unpack(row))
            if shown is not None:
                items.append(shown)
                if len(items) == limit:
                    break
        if len(rows) < batch and len(items) < limit:
            last = None
            break
    next_cursor = encode_cursor(*last) if last and (len(items) == limit or scanned >= max_scan) else None
    return {"items": items, "next_cursor": next_cursor}


def verify_integrity(q) -> list[dict]:
    """Compare every record's current state with its latest immutable revision and re-check every
    revision hash. Returns a list of problems (empty when consistent). Used by ``manage verify``."""
    problems = []
    for row in q.all("SELECT * FROM records"):
        current = unpack(row)
        latest = q.one("SELECT snapshot,sha256 FROM revisions WHERE id=? AND revision=?", (current["id"], current["revision"]))
        if not latest:
            problems.append({"record": current["id"], "problem": "missing latest revision"})
        elif digest(current) != latest["sha256"]:
            problems.append({"record": current["id"], "problem": "current state differs from its latest revision"})
    for row in q.all("SELECT id,revision,snapshot,sha256 FROM revisions"):
        if digest(json.loads(row["snapshot"])) != row["sha256"]:
            problems.append({"record": row["id"], "revision": row["revision"], "problem": "revision hash mismatch"})
    return problems


def legacy_review(q) -> dict[str, list[str]]:
    """Records whose meaning predates current rules and need a human decision. Nothing is changed here.

    * shifts in the legacy ``closed`` state: earlier builds did not distinguish completed from cancelled,
      so they are reported for review instead of being reclassified automatically;
    * published mandatory notices without an explicit audience (published before audience selection).
    """
    closed = [r["id"] for r in q.all("SELECT id FROM records WHERE kind='shift' AND state='closed' ORDER BY id")]
    notices = [
        row["id"]
        for row in q.all("SELECT id,payload FROM records WHERE kind='note' AND state='published' ORDER BY id")
        if (p := json.loads(row["payload"])).get("type") == "Mandatory notice" and not p.get("audience_mode")
    ]
    return {"legacy_closed_shifts": closed, "notices_without_explicit_audience": notices}
