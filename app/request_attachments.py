"""Bounded request-photo uploads. Only server-created attachment metadata is trusted."""
from __future__ import annotations

import base64
import binascii
import hashlib
import io
from pathlib import PurePath

from fastapi import Request
from fastapi.responses import Response
from PIL import Image, UnidentifiedImageError

from app.core.db import digest, now
from app.core.records import audit, save
from app.core.validation import fail, need, revision_of, text

PHOTO_FORMS = {"work_order", "parts_request", "equipment_request", "roll_off_swap"}
MAX_PHOTOS = 12
MAX_INPUT = 5_000_000
MAX_PIXELS = 16_000_000


def normalize_photo(encoded):
    need(isinstance(encoded, str) and len(encoded) <= 4 * ((MAX_INPUT + 2) // 3), "Photo must be under 5 MB")
    try:
        raw = base64.b64decode(encoded, validate=True)
        need(0 < len(raw) <= MAX_INPUT, "Photo must be under 5 MB")
        with Image.open(io.BytesIO(raw)) as im:
            need(im.format in {"JPEG", "PNG"} and im.n_frames == 1, "Choose a JPEG or PNG photo")
            need(0 < im.width * im.height <= MAX_PIXELS, "Photo dimensions are too large")
            im.load()
            from PIL import ImageOps

            im = ImageOps.exif_transpose(im).convert("RGB")
            im.thumbnail((2400, 2400))
            buf = io.BytesIO()
            im.save(buf, format="PNG")
            result = buf.getvalue()
        need(len(result) <= 10_000_000, "Photo is too large after normalization")
        return raw, result
    except (ValueError, OSError, binascii.Error, UnidentifiedImageError, Image.DecompressionBombError):
        fail(422, "Choose a valid JPEG or PNG photo")


def register(api, ctx):
    @api.post("/api/records/{rid}/photos")
    def upload(req: Request, rid: str, b: dict):
        rev = revision_of(b)
        # Check authorization before decoding/scanning a large upload.
        with ctx.db.tx() as q:
            user = ctx.actor(q, req)
            r = ctx.get(q, rid, user)
            need(r["kind"] == "form" and r["payload"].get("form_type") in PHOTO_FORMS, "Not a request form")
            need(r["owner"] == user["email"] and r["state"] == "draft", "Only the draft owner may add photos")
        filename = text(b.get("filename"), "Photo filename", 160).replace("\\", "/")
        filename = PurePath(filename).name
        need(filename and not any(ord(c) < 32 for c in filename), "Invalid filename")
        raw, image = normalize_photo(b.get("photo"))
        sha = hashlib.sha256(image).hexdigest()
        ctx.objects.scan(raw)
        # Recheck authorization and revision after the scan. The uploaded image is content-addressed.
        with ctx.db.tx(True) as q:
            user = ctx.actor(q, req)
            r = ctx.get(q, rid, user, lock=True)
            need(r["kind"] == "form" and r["payload"].get("form_type") in PHOTO_FORMS, "Not a request form")
            need(r["owner"] == user["email"] and r["state"] == "draft", "Only the draft owner may add photos")
            p = r["payload"]
            photos = p.setdefault("photos", [])
            # Exact-image retry after a lost response returns the committed revision, not a duplicate.
            if any(item["sha256"] == sha for item in photos):
                return r
            if rev != r["revision"]:
                fail(409, "Record changed. Refresh before retrying the upload.")
            need(len(photos) < MAX_PHOTOS, "Maximum 12 photos per request")
            key = ctx.objects.put(image, "png")
            photos.append({"id": sha, "filename": filename, "object_key": key, "sha256": sha,
                           "bytes": len(image), "uploaded_by": user["email"], "uploaded_at": now()})
            saved = save(q, user["email"], "form", r["title"], p, r["audience"], "draft", r)
            audit(q, user["email"], "request.photo_upload", rid, {"photo_id": sha, "revision": saved["revision"]})
            return saved

    @api.get("/api/records/{rid}/photos/{photo_id}")
    def retrieve(req: Request, rid: str, photo_id: str, revision: int | None = None):
        import json

        with ctx.db.tx(True) as q:
            user = ctx.actor(q, req)
            r = ctx.get(q, rid, user)
            need(r["kind"] == "form", "Not a request form")
            if revision is not None:
                row = q.one("SELECT snapshot,sha256 FROM revisions WHERE id=? AND revision=?", (rid, revision))
                need(row, "Revision not found")
                r = json.loads(row["snapshot"])
                need(digest(r) == row["sha256"] and ctx.can_read(q, user, r), "Revision unavailable")
            photo = next((item for item in r["payload"].get("photos", []) if item["id"] == photo_id), None)
            if not photo:
                fail(404, "Photo not found")
            # A historical or imported client payload alone cannot authorize object access.
            valid = any(json.loads(row["detail"]).get("photo_id") == photo_id for row in q.all(
                "SELECT detail FROM audit WHERE target=? AND action=?", (rid, "request.photo_upload")
            ))
            if not valid or photo["object_key"] != "sliops-v2/sha256/" + photo_id + ".png" or photo["sha256"] != photo_id:
                fail(404, "Photo not found")
            audit(q, user["email"], "request.photo_view", rid, {"photo_id": photo_id, "revision": r["revision"]})
        data = ctx.objects.get(photo["object_key"])
        need(hashlib.sha256(data).hexdigest() == photo["sha256"], "Photo integrity failure")
        return Response(data, media_type="image/png", headers={"Content-Disposition": 'inline; filename="request-photo.png"'})
