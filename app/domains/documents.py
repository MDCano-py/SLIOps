"""Document execution: uploaded PDFs, assigned signature fields, internal electronic signing, revision retrieval."""

from __future__ import annotations

import base64
import hashlib
import json

from fastapi import Request
from fastapi.responses import Response

from app.core.authorization import is_admin, roles
from app.core.db import now
from app.core.idempotency import claim
from app.core.notifications import notify
from app.core.records import audit, save
from app.core.validation import fail, integer, need, number, revision_of, text
from app.pdfs import execute_signature, preview_page, signature_image, validate_pdf

MAX_SIGNERS = 12


def parse_signers(signers) -> list[dict]:
    """Validate the shape of signer field definitions before any PDF work."""
    need(isinstance(signers, list) and 1 <= len(signers) <= MAX_SIGNERS, f"Assign 1–{MAX_SIGNERS} signature fields")
    out = []
    for i, s in enumerate(signers, 1):
        need(isinstance(s, dict), f"Signature field {i} is invalid")
        need(isinstance(s.get("email"), str) and s["email"], f"Signature field {i} needs a signer")
        party = s.get("party") or "internal"
        need(party in ("internal", "external"), f"Signature field {i} party is invalid")
        item = {
            "email": s["email"].strip().lower(),
            "party": party,
            "page": integer(s.get("page"), f"Signature field {i} page", 1, 150),
            **{k: number(s.get(k), f"Signature field {i} {k}") for k in ("x", "y", "w", "h")},
        }
        if "order" in s and s.get("order") is not None:
            item["order"] = integer(s.get("order"), f"Signature field {i} order", 1, MAX_SIGNERS)
        if party == "external":
            item["name"] = text(s.get("name"), f"Signature field {i} name", 200)
        out.append(item)
    orders = [item["order"] for item in out if "order" in item]
    if orders:
        need(len(orders) == len(out), "Provide signing order for every field or omit it for all fields")
        need(len(set(orders)) == len(orders), "Signing order values must be unique")
    return out


def _bytes_for(ctx, payload):
    key = payload["executed"] or payload["original"]
    expected = payload.get("executed_sha256") if payload["executed"] else payload["sha256"]
    raw = ctx.objects.get(key)
    need(hashlib.sha256(raw).hexdigest() == expected, "Document integrity failure")
    return raw, expected


def register(api, ctx):
    db = ctx.db

    @api.post("/api/documents/preview")
    def preview(req: Request, b: dict):
        with db.tx() as q:
            u = ctx.actor(q, req)
            need("legal" in roles(u) or is_admin(u), "Legal or admin required")
        page = integer(b.get("page"), "Page", 1, 150)
        try:
            raw = base64.b64decode(b.get("pdf", ""), validate=True)
        except Exception:
            fail(422, "Invalid PDF encoding")
        # Parsing, malware scanning and rasterization happen outside database transactions.
        result = preview_page(raw, page, ctx.objects.scan, command=ctx.config.get("pdf_preview_command", "/usr/bin/pdftoppm"))
        with db.tx(True) as q:
            actor = ctx.actor(q, req)
            need("legal" in roles(actor) or is_admin(actor), "Legal or admin required")
            audit(q, actor["email"], "document.prepare_preview", hashlib.sha256(raw).hexdigest(), {"page": page})
        return result

    @api.post("/api/documents")
    def create(req: Request, b: dict):
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            c = claim(q, req, u["email"], "document.create", b)
            if c.replay:
                return c.replay
            need("legal" in roles(u) or is_admin(u), "Legal or admin required")
            title = text(b.get("title"), "Title", 200)
            signers = parse_signers(b.get("signers"))
            internal = [s["email"] for s in signers if s["party"] != "external"]
            external = [s for s in signers if s["party"] == "external"]
            if internal:
                ctx.users_valid(q, internal, label="Signer")
            for signer in external:
                need(
                    not q.one("SELECT email FROM users WHERE email=?", (signer["email"],)),
                    "Enrolled employees use an internal signature field",
                )
            emails = sorted(set(internal + [u["email"]]))
            try:
                raw = base64.b64decode(b.get("pdf", ""), validate=True)
            except Exception:
                fail(422, "Invalid PDF encoding")
            fields = validate_pdf(raw, signers)
            ctx.objects.scan(raw)
            key = ctx.objects.put(raw, "pdf")
            payload = {"original": key, "sha256": hashlib.sha256(raw).hexdigest(), "fields": fields, "executed": None}
            r = save(q, u["email"], "document", title, payload, emails, "published")
            for email in internal:
                notify(
                    q,
                    email,
                    r["id"],
                    "Signature required: " + title,
                    kind="signature",
                    dedupe=f"sign:{r['id']}",
                    channels=ctx.policy.notify_channels,
                )
            return c.done(r)

    @api.get("/api/documents/{rid}/pdf")
    def pdf(req: Request, rid: str, revision: int | None = None):
        """Current document, or the exact bytes as they stood at a historical revision."""
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u)
            need(r["kind"] == "document", "Not a document")
            payload, rev = r["payload"], r["revision"]
            if revision is not None and revision != r["revision"]:
                row = q.one("SELECT snapshot FROM revisions WHERE id=? AND revision=?", (rid, revision))
                need(row, "Revision not found")
                snap = json.loads(row["snapshot"])
                need(ctx.can_read(q, u, snap), "Revision access denied")
                payload, rev = snap["payload"], revision
            raw, sha = _bytes_for(ctx, payload)
            audit(q, u["email"], "document.release", rid, {"revision": rev, "sha256": sha})
        name = f"SLIOps-{rid}-r{rev}.pdf"
        return Response(
            raw,
            media_type="application/pdf",
            headers={"Content-Disposition": f'inline; filename="{name}"', "X-Frame-Options": "SAMEORIGIN"},
        )

    @api.get("/api/documents/{rid}/revisions")
    def revisions(req: Request, rid: str):
        with db.tx() as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u)
            need(r["kind"] == "document", "Not a document")
            out = []
            for row in q.all("SELECT revision,actor,at,snapshot FROM revisions WHERE id=? ORDER BY revision DESC", (rid,)):
                snap = json.loads(row["snapshot"])
                p = snap["payload"]
                out.append(
                    {
                        "revision": row["revision"],
                        "actor": row["actor"],
                        "at": row["at"],
                        "state": snap["state"],
                        "sha256": p.get("executed_sha256") or p["sha256"],
                        "signed": [
                            {
                                "email": f["email"],
                                "signed_at": f.get("signed_at"),
                                "method": f.get("method"),
                                "party": f.get("party") or "internal",
                            }
                            for f in p["fields"]
                        ],
                    }
                )
            return out

    @api.post("/api/documents/{rid}/sign")
    def sign(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        index = b.get("field")
        with db.tx(True) as q:
            u = ctx.actor(q, req)
            r = ctx.get(q, rid, u, rev, lock=True)
            need(r["kind"] == "document" and r["state"] == "published", "Document is not open for signature")
            need(b.get("consent") is True, "Explicit signing consent required")
            p = r["payload"]
            need(type(index) is int and 0 <= index < len(p["fields"]), "Invalid field")
            field = p["fields"][index]
            need(field.get("party") != "external", "This field is completed through the external signer portal")
            need(field["email"] == u["email"] and not field.get("signed_at"), "Not your unsigned field")
            reviewed = q.one(
                "SELECT id FROM audit WHERE actor=? AND target=? AND action='document.release' AND detail LIKE ?",
                (u["email"], rid, f'%"revision":{rev},%'),
            )
            need(reviewed, "Open the current document before signing")
            method = b.get("method", "electronic")
            need(method in ("electronic", "drawn", "saved"), "Invalid signature method")
            image = None
            if method == "drawn":
                image = signature_image(b.get("image", ""))
                if b.get("save_template") is True:
                    key = ctx.objects.put(image, "png")
                    q.execute(
                        "INSERT INTO signature_templates VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET "
                        "object_key=excluded.object_key,sha256=excluded.sha256",
                        (u["email"], key, hashlib.sha256(image).hexdigest()),
                    )
            elif method == "saved":
                t = q.one("SELECT * FROM signature_templates WHERE email=?", (u["email"],))
                need(t, "No saved signature")
                image = ctx.objects.get(t["object_key"])
                need(hashlib.sha256(image).hexdigest() == t["sha256"], "Signature integrity failure")
            source, _ = _bytes_for(ctx, p)
            at = now()
            out = execute_signature(source, field, u["name"], at, image)
            p["executed"] = ctx.objects.put(out, "pdf")
            p["executed_sha256"] = hashlib.sha256(out).hexdigest()
            field.update(signed_at=at, signed_by=u["email"], signed_name=u["name"], method=method)
            complete = all(f.get("signed_at") for f in p["fields"])
            audit(q, u["email"], "document.sign", rid, {"field": index, "sha256": p["executed_sha256"], "consent": True})
            saved = save(q, u["email"], "document", r["title"], p, r["audience"], "submitted" if complete else "published", r)
            if complete:
                notify(q, r["owner"], rid, "Fully executed: " + r["title"], kind="signature", dedupe=f"executed:{rid}")
            return saved
