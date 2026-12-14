"""Readable operational request PDF. No remote resources; use authorized snapshot only."""
import io
from html import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from app.catalog import FORMS


def render_request_pdf(record):
    buf = io.BytesIO()
    ink = colors.HexColor("#172f35")
    teal = colors.HexColor("#126e66")
    line = colors.HexColor("#dce5e5")
    styles = {
        "title": ParagraphStyle("RequestTitle", fontName="Helvetica-Bold", fontSize=21, leading=25, textColor=ink),
        "body": ParagraphStyle("RequestBody", fontName="Helvetica", fontSize=10, leading=14, textColor=ink),
        "label": ParagraphStyle("RequestLabel", fontName="Helvetica-Bold", fontSize=9, leading=13, textColor=ink),
        "section": ParagraphStyle("RequestSection", fontName="Helvetica-Bold", fontSize=12, leading=16, textColor=teal, spaceBefore=10, spaceAfter=5, keepWithNext=True),
    }

    def para(value, style="body"):
        return Paragraph(escape(str(value if value not in (None, "") else "Not provided")).replace("\n", "<br/>"), styles[style])

    def section(title, pairs):
        story.append(para(title, "section"))
        data = [[para(k, "label"), para(v)] for k, v in pairs]
        if not data:
            return
        t = Table(data, colWidths=[170, 342], hAlign="LEFT", splitByRow=1, splitInRow=1)
        t.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f1f6f5")),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("LEFTPADDING", (0, 0), (-1, -1), 7), ("RIGHTPADDING", (0, 0), (-1, -1), 7),
            ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
            ("LINEBELOW", (0, 0), (-1, -1), 0.4, line),
        ]))
        story.append(t)

    def chrome(c, doc):
        w, h = letter
        c.setFillColor(teal)
        c.rect(0, h - 8, w, 8, fill=1, stroke=0)
        c.setFont("Helvetica-Bold", 13)
        c.drawString(44, h - 30, "SLIOps")
        c.setFont("Helvetica", 9)
        c.setFillColor(ink)
        c.drawRightString(w - 44, h - 30, "STREAMLINE INNOVATIONS")
        c.setStrokeColor(line)
        c.line(44, h - 39, w - 44, h - 39)
        c.line(44, 36, w - 44, 36)
        c.setFont("Helvetica", 8)
        c.drawString(44, 23, f"Operational record | Revision {record['revision']} | request-form-v2")
        c.drawRightString(w - 44, 23, f"Page {doc.page}")

    p = record["payload"]
    fields = p.get("fields", {})
    title = FORMS.get(p.get("form_type"), {}).get("title", record["title"])
    story = [para(title, "title"), Spacer(1, 5), para(record["title"])]
    section("Record information", [
        ("Record ID", record["id"]), ("Revision / status", f"{record['revision']} / {record['state'].title()}"),
        ("Prepared by", p.get("prepared_by", {}).get("name", record["owner"])),
        ("Owner", record["owner"]), ("Updated (UTC)", record["updated"]),
        ("Submitted at (UTC)", p.get("submitted_by", {}).get("at")),
    ])
    section("Request details", [(k, v) for k, v in fields.items() if not (p.get("lines") and k in {"Part number", "Description", "Quantity", "Serial number"})])
    for i, row in enumerate(p.get("lines") or [], 1):
        section(f"Part {i:02d}", [("Part number", row.get("part_number")), ("Description", row.get("description")),
                                  ("Quantity", row.get("quantity")), ("Serial number", row.get("serial_number"))])
    if p.get("external"):
        section("External work order", [("Status", p["external"].get("maintainx_status")), ("MaintainX reference", p["external"].get("maintainx_wo_id"))])
    for i, photo in enumerate(p.get("photos") or [], 1):
        section(f"Photograph {i:02d}", [("Filename", photo.get("filename")), ("SHA-256", photo.get("sha256")), ("Uploaded (UTC)", photo.get("uploaded_at"))])
    if p.get("amendment"):
        section("Amendment", [("Reason", p["amendment"].get("reason")), ("Supersedes revision", p["amendment"].get("supersedes")), ("Recorded by", p["amendment"].get("by"))])
    SimpleDocTemplate(buf, pagesize=letter, title=title, leftMargin=44, rightMargin=44, topMargin=53, bottomMargin=48).build(story, onFirstPage=chrome, onLaterPages=chrome)
    return buf.getvalue()
