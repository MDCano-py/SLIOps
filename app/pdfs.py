import base64
import hashlib
import io
import math
import shlex
import subprocess
import tempfile
from html import escape
from pathlib import Path

from PIL import Image
from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

from app.core.validation import fail, need

# Bump when the generic layout changes; every export row records the renderer that produced it.
RENDERER_VERSION = "record-v1"


def render_record(s):
    buf = io.BytesIO()
    styles = getSampleStyleSheet()
    story = [
        Paragraph("SLIOps | " + escape(s["title"]), styles["Title"]),
        Paragraph(f"{s['id']} · Revision {s['revision']} · {s['state']}", styles["Normal"]),
        Paragraph("Owner: " + escape(s["owner"]) + " | Updated: " + escape(s["updated"]), styles["Normal"]),
        Spacer(1, 12),
    ]

    def walk(x, prefix=""):
        if isinstance(x, dict):
            for k, v in x.items():
                walk(v, f"{prefix} / {k}" if prefix else k)
        elif isinstance(x, list):
            if not x:
                walk("None", prefix)
            for i, v in enumerate(x):
                walk(v, f"{prefix} [{i + 1}]")
        else:
            story.append(
                Paragraph(
                    "<b>" + escape(prefix) + "</b>: " + escape(str(x if x is not None else "")).replace("\n", "<br/>"),
                    styles["BodyText"],
                )
            )

    walk(s["payload"])
    SimpleDocTemplate(buf, pagesize=letter, title=s["title"]).build(story)
    return buf.getvalue()


class Objects:
    def __init__(self, c, test_dir=None):
        self.c = c
        self.test_dir = Path(test_dir) if test_dir else None

    def scan(self, data):
        if self.test_dir:
            return
        cmd = self.c.get("scanner")
        if not cmd:
            fail(503, "PDF scanning service is not configured")
        with tempfile.NamedTemporaryFile(suffix=".pdf") as f:
            f.write(data)
            f.flush()
            try:
                r = subprocess.run(shlex.split(cmd) + [f.name], timeout=45, capture_output=True)
            except Exception:
                fail(503, "PDF scan unavailable")
            if r.returncode:
                fail(422, "PDF rejected or scan incomplete")

    def client(self):
        if not self.c.get("bucket"):
            fail(503, "Private document storage not configured")
        import boto3

        return boto3.client("s3")

    def put(self, data, ext):
        key = "sliops-v2/sha256/" + hashlib.sha256(data).hexdigest() + "." + ext
        if self.test_dir:
            p = self.test_dir / key
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        else:
            self.client().put_object(
                Bucket=self.c["bucket"],
                Key=key,
                Body=data,
                ServerSideEncryption="AES256",
                ContentType="application/pdf" if ext == "pdf" else "image/png",
            )
        return key

    def get(self, key):
        if not isinstance(key, str) or not key.startswith("sliops-v2/sha256/") or ".." in key:
            fail(422, "Invalid object reference")
        return (
            (self.test_dir / key).read_bytes()
            if self.test_dir
            else self.client().get_object(Bucket=self.c["bucket"], Key=key)["Body"].read()
        )


def validate_pdf(raw, fields):
    if len(raw) > 10_000_000 or not raw.startswith(b"%PDF-"):
        fail(422, "PDF required; maximum 10 MB")
    from fastapi import HTTPException
    from pypdf.generic import ArrayObject, FloatObject, IndirectObject, NullObject, NumberObject

    try:
        r = PdfReader(io.BytesIO(raw), strict=True)
        if r.is_encrypted:
            fail(422, "Remove the password from the PDF before uploading.")
        if not 1 <= len(r.pages) <= 150:
            fail(422, "Choose a PDF with 1 to 150 pages.")
        root = r.root_object
        # Some exporters set a page destination, not an action dictionary.
        # Accept only a local page reference and a strictly shaped numeric view.
        if "/OpenAction" in root:
            dest = root["/OpenAction"]
            lengths = {"/XYZ": 5, "/Fit": 2, "/FitH": 3, "/FitV": 3, "/FitR": 6, "/FitB": 2, "/FitBH": 3, "/FitBV": 3}
            if not (
                isinstance(dest, ArrayObject)
                and len(dest) >= 2
                and isinstance(dest[0], IndirectObject)
                and any(pg.indirect_reference == dest[0] for pg in r.pages)
                and isinstance(dest[1], str)
                and lengths.get(dest[1]) == len(dest)
                and all(
                    isinstance(v, NullObject) or (isinstance(v, (NumberObject, FloatObject)) and math.isfinite(float(v)))
                    for v in dest[2:]
                )
            ):
                fail(422, "This PDF has an unsupported opening action. Export a static PDF and try again.")
        if any(k in root for k in ("/AA", "/AcroForm", "/Names")):
            fail(422, "This PDF contains interactive content, named resources or form fields. Export a static copy first.")
        for i, p in enumerate(r.pages, 1):
            if "/AA" in p or "/Annots" in p:
                fail(422, f"Page {i} has links, annotations or interactive content. Print to PDF and upload the static copy.")
            if (
                p.rotation
                or float(p.mediabox.left) != 0
                or float(p.mediabox.bottom) != 0
                or p.cropbox != p.mediabox
                or p.get("/UserUnit", 1) != 1
                or not (0 < float(p.mediabox.width) <= 14400 and 0 < float(p.mediabox.height) <= 14400)
            ):
                fail(422, f"Page {i} uses unsupported rotation, crop or dimensions. Re-export with standard page settings.")
        out = []
        for i, s in enumerate(fields, 1):
            page = s["page"]
            if type(page) is not int or not 1 <= page <= len(r.pages):
                fail(422, f"Signature {i} needs a page from 1 to {len(r.pages)}.")
            try:
                x, y, w, h = (float(s[k]) for k in ("x", "y", "w", "h"))
                if not all(math.isfinite(v) for v in (x, y, w, h)):
                    raise ValueError()
            except (ValueError, TypeError, KeyError, OverflowError):
                fail(422, f"Choose a position and size for signature {i}.")
            pg = r.pages[page - 1]
            if w < 150 or h < 55:
                fail(422, f"Enlarge signature {i} to at least 150 × 55 points.")
            if x < 0 or y < 0 or x + w > float(pg.mediabox.width) or y + h > float(pg.mediabox.height):
                fail(422, f"Move signature {i} inside page {page}.")
            for j, a in enumerate(out, 1):
                if a["page"] == page and x < a["x"] + a["w"] and a["x"] < x + w and y < a["y"] + a["h"] and a["y"] < y + h:
                    fail(422, f"Signatures {j} and {i} overlap on page {page}. Move one of the boxes.")
            item = {"email": s["email"], "page": page, "x": x, "y": y, "w": w, "h": h, "signed_at": None}
            if s.get("party") == "external":
                item["party"] = "external"
                item["name"] = s.get("name") or ""
            if "order" in s:
                item["order"] = s["order"]
            out.append(item)
        return out
    except HTTPException:
        raise
    except Exception:
        fail(422, "The PDF could not be read. Open the original and export a new static PDF.")


def signature_image(data):
    try:
        if not isinstance(data, str) or len(data) > 1_500_000:
            raise ValueError()
        raw = base64.b64decode(data.split(",")[-1], validate=True)
        im = Image.open(io.BytesIO(raw))
        if im.format != "PNG" or im.width > 1500 or im.height > 600:
            raise ValueError()
        im = im.convert("RGB")
        pix = im.getextrema()
        if all(lo == hi for lo, hi in pix):
            raise ValueError()
        out = io.BytesIO()
        im.save(out, format="PNG")
        return out.getvalue()
    except Exception:
        fail(422, "Draw a non-empty signature")


def execute_signature(raw, field, name, at, image):
    reader = PdfReader(io.BytesIO(raw))
    writer = PdfWriter(clone_from=reader)
    p = writer.pages[field["page"] - 1]
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(float(p.mediabox.width), float(p.mediabox.height)))
    x, y, w, h = (field[k] for k in ("x", "y", "w", "h"))
    c.setFillColorRGB(0.08, 0.22, 0.19)
    c.setFont("Helvetica", 8)
    c.drawString(x + 2, y + 3, at[:23] + " UTC")
    c.setFont("Helvetica", 9)
    c.drawString(x + 2, y + 15, name[: int(w / 5)])
    if image:
        c.drawImage(
            ImageReader(io.BytesIO(image)),
            x + 2,
            y + 27,
            width=w - 4,
            height=h - 29,
            preserveAspectRatio=True,
            anchor="sw",
            mask="auto",
        )
    else:
        c.setFont("Times-Italic", min(17, max(8, w / (max(len(name), 1) * 0.6))))
        c.drawString(x + 2, y + 30, name)
    c.save()
    buf.seek(0)
    p.merge_page(PdfReader(buf).pages[0])
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def preview_page(raw, page, scanner, *, command="/usr/bin/pdftoppm"):
    """Render an approved flattened upload to a bounded PNG in a separate process.

    The caller must already authorize the preparer. Nothing is persisted by this preview.
    """
    validate_pdf(raw, [])
    reader = PdfReader(io.BytesIO(raw), strict=True)
    if type(page) is not int or not 1 <= page <= len(reader.pages):
        fail(422, "Select a valid page")
    box = reader.pages[page - 1].mediabox
    width, height = float(box.width), float(box.height)
    if not (0 < width <= 14400 and 0 < height <= 14400):
        fail(422, "Page geometry is unsupported")
    scanner(raw)
    with tempfile.TemporaryDirectory() as tmp:
        source, target = Path(tmp) / "input.pdf", Path(tmp) / "page"
        source.write_bytes(raw)
        try:
            renderer = command if isinstance(command, tuple) else (command,)
            subprocess.run(
                [
                    *renderer,
                    "-f",
                    str(page),
                    "-l",
                    str(page),
                    "-scale-to",
                    "1200",
                    "-singlefile",
                    "-png",
                    str(source),
                    str(target),
                ],
                timeout=20,
                check=True,
                capture_output=True,
            )
            png = target.with_suffix(".png").read_bytes()
            if len(png) > 5_000_000:
                raise ValueError("Preview too large")
            with Image.open(io.BytesIO(png)) as image:
                if image.format != "PNG" or max(image.size) > 1200:
                    raise ValueError("Invalid preview")
        except (OSError, subprocess.SubprocessError, ValueError):
            fail(503, "Visual preview is unavailable; contact the administrator to configure the PDF renderer")
    return {
        "png": base64.b64encode(png).decode(),
        "width": width,
        "height": height,
        "page": page,
        "page_count": len(reader.pages),
    }


SAFETY_LAYOUTS_V1 = {
    "bol": "bol-v1",
    "jsa_full": "jsa-full-v1",
    "jsa_lite": "jsa-lite-v1",
    "swp": "swp-v1",
}
SAFETY_LAYOUTS = {key: version.removesuffix("-v1") + "-v2" for key, version in SAFETY_LAYOUTS_V1.items()}


def renderer_for(record):
    if record["kind"] == "vendor":
        return "vendor-intake-v1"
    if record["kind"] == "handover":
        return "handover-v1"
    if record["kind"] == "form":
        from app.request_attachments import PHOTO_FORMS

        return "request-form-v2" if record["payload"].get("form_type") in PHOTO_FORMS else "structured-form-v1"
    if record["kind"] == "safety_form":
        key = (record.get("payload") or {}).get("form_key")
        return SAFETY_LAYOUTS.get(key, "safety-form-v1")
    return RENDERER_VERSION


def render_safety_form(record, layout: str | None = None):
    """Pinned form-specific safety layout. Definition snapshot supplies labels; layout id is retained on export."""
    buf = io.BytesIO()
    styles = getSampleStyleSheet()
    payload = record["payload"]
    layout = layout or renderer_for(record)
    modern = layout in SAFETY_LAYOUTS.values()
    display_title = record["title"].removesuffix(" (recovered draft)") if modern else record["title"]
    reference = payload.get("approval_reference") or ("No external template reference" if modern else "not published")
    banners = {
        "bol": "BILL OF LADING",
        "jsa_full": "JOB SAFETY ANALYSIS — FULL",
        "jsa_lite": "JOB SAFETY ANALYSIS — LITE (not a full JSA)",
        "swp": "SAFE WORK PERMIT",
    }

    def para(value):
        return Paragraph(escape(str(value if value is not None else "")).replace("\n", "<br/>"), styles["BodyText"])

    story = [
        Paragraph(escape(banners.get(payload.get("form_key"), "SAFETY FORM")), styles["Title"]),
        Paragraph(escape(display_title), styles["Heading1"]),
        *([Paragraph("COMPLETED RECORD" if record["state"] == "approved" else "CURRENT REVISION - NOT A CURRENT APPROVAL", styles["Heading2"])] if modern else []),
        para(f"SLIOps | {record['id']} | Revision {record['revision']} | {record['state']} | Layout {layout}"),
        *([para(f"Prepared by {payload['prepared_by']['name']} ({record['owner']})")] if payload.get("prepared_by") else []),
        para(
            f"Schema {payload.get('schema_id')} version {payload.get('schema_version')} | "
            f"Hash {payload.get('schema_hash')} | {'Template reference' if modern else 'Approval'} {reference}"
        ),
        Spacer(1, 8),
    ]
    definition = payload.get("definition") or {}
    fields = payload.get("fields") or {}
    lines = payload.get("lines") or {}
    for section in definition.get("sections") or []:
        when = section.get("when")
        active = True if not when else fields.get(when["field"]) == when["equals"]
        story.append(Paragraph(escape(section["title"]), styles["Heading2"]))
        if not active:
            story.append(para("Not applicable"))
            continue
        for field in section.get("fields") or []:
            story.extend([Paragraph(escape(field["label"]), styles["Heading3"]), para(fields.get(field["key"], ""))])
        repeat = section.get("repeat")
        if repeat:
            for index, row in enumerate(lines.get(section["key"]) or [], 1):
                story.append(Paragraph(f"Line {index}", styles["Heading3"]))
                for column in repeat["columns"]:
                    story.extend([para(column["label"]), para(row.get(column["key"], ""))])
    role_labels = {item["role"]: item["label"] for item in [*definition.get("signatures", []), *definition.get("approvals", [])]} if modern else {}
    if payload.get("signed"):
        story.append(Paragraph("Signatures", styles["Heading2"]))
        for role, item in payload["signed"].items():
            story.append(para(f"{role_labels.get(role, role)}: {item.get('name')} at {item.get('at')} ({item.get('method')})"))
    if payload.get("decisions"):
        story.append(Paragraph("Approvals", styles["Heading2"]))
        for role, item in payload["decisions"].items():
            story.append(
                para(f"{role_labels.get(role, role)}: {item.get('decision')} by {item.get('name')} at {item.get('at')} {item.get('comment') or ''}")
            )
    if payload.get("amendment"):
        story.append(Paragraph("Amendment", styles["Heading2"]))
        story.append(para(payload["amendment"].get("reason")))
    SimpleDocTemplate(buf, pagesize=letter, title=record["title"], leftMargin=50, rightMargin=50).build(story)
    return buf.getvalue()


def render_versioned_record(record, version):
    """Render supported immutable layout versions, including published safety-form revisions."""
    if version == RENDERER_VERSION:
        return render_record(record)
    if version == "request-form-v2":
        need(record["kind"] == "form", "Renderer does not match record kind")
        from app.request_pdf import render_request_pdf

        return render_request_pdf(record)
    if version == "vendor-intake-v1":
        need(record["kind"] == "vendor", "Renderer does not match record kind")
        from app.vendor_pdf import render_vendor_pdf

        return render_vendor_pdf(record)
    if version in {"safety-form-v1", *SAFETY_LAYOUTS_V1.values(), *SAFETY_LAYOUTS.values()}:
        need(record["kind"] == "safety_form", "Renderer does not match record kind")
        current = renderer_for(record)
        legacy = SAFETY_LAYOUTS_V1.get(record["payload"].get("form_key"), "safety-form-v1")
        need(version in (current, legacy, "safety-form-v1"), "Renderer does not match record kind")
        return render_safety_form(record, layout=legacy if version == "safety-form-v1" else version)
    if version not in ("handover-v1", "structured-form-v1"):
        fail(422, "Unsupported renderer version")
    if not (record["kind"] == "form" and version == "structured-form-v1") and renderer_for(record) != version:
        fail(422, "Renderer does not match record kind")
    from app.catalog import HANDOVER

    buf = io.BytesIO()
    styles = getSampleStyleSheet()

    def para(value):
        return Paragraph(escape(str(value if value is not None else "")).replace("\n", "<br/>"), styles["BodyText"])

    def section(label, values):
        # Flowable paragraphs may split across pages; long handovers never create an oversized table row.
        items = [Paragraph(escape(str(label)), styles["Heading2"])]
        for key, value in values:
            items.extend([Paragraph(escape(str(key)), styles["Heading3"]), para(value)])
        return items + [Spacer(1, 8)]

    story = [
        Paragraph(escape(record["title"]), styles["Title"]),
        para(f"SLIOps | {record['id']} | Revision {record['revision']} | {record['state']}"),
        para(f"Owner: {record['owner']} | Updated: {record['updated']} | Layout: {version}"),
        Spacer(1, 12),
    ]
    p = record["payload"]
    if p.get("prepared_by"):
        story.append(para(f"Prepared by {p['prepared_by']['name']} ({record['owner']})"))
    if version == "handover-v1":
        story += section("Shift reference", [("Shift ID", p.get("shift_id"))])
        for label in HANDOVER:
            story += section(label, [("Observation", p["sections"].get(label, ""))])
        for label, key in [
            ("Work orders", "work_orders"),
            ("Unit conditions", "unit_conditions"),
            ("Prefill source revisions", "prefill_sources"),
        ]:
            story.append(Paragraph(label, styles["Heading2"]))
            for i, row in enumerate(p.get(key, []), 1):
                story += section(f"Row {i}", list(row.items()))
    else:
        story += section("Form fields", list(p.get("fields", {}).items()))
    if p.get("amendment"):
        story += section("Amendment", list(p["amendment"].items()))
    SimpleDocTemplate(buf, pagesize=letter, title=record["title"], leftMargin=50, rightMargin=50).build(story)
    return buf.getvalue()
