"""Vendor intake PDF v1. Render only the caller-authorized record projection."""

import io
from html import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from app.vendor_fields import FIELDS


INK = colors.HexColor('#172f35')
TEAL = colors.HexColor('#126e66')
MUTED = colors.HexColor('#52646a')
LINE = colors.HexColor('#dce5e5')


def render_vendor_pdf(record):
    """Readable label/value rows, repeatable page header, restricted fields stay restricted."""
    buf = io.BytesIO()
    styles = {
        'title': ParagraphStyle('VendorTitle', fontName='Helvetica-Bold', fontSize=21, leading=25, textColor=INK, spaceAfter=8),
        'meta': ParagraphStyle('VendorMeta', fontName='Helvetica', fontSize=9, leading=13, textColor=MUTED),
        'section': ParagraphStyle('VendorSection', fontName='Helvetica-Bold', fontSize=11, leading=15, textColor=TEAL, spaceBefore=12, spaceAfter=4, keepWithNext=True),
        'label': ParagraphStyle('VendorLabel', fontName='Helvetica-Bold', fontSize=9, leading=13, textColor=INK),
        'value': ParagraphStyle('VendorValue', fontName='Helvetica', fontSize=10, leading=14, textColor=INK, splitLongWords=True),
    }

    def para(value, style='value'):
        return Paragraph(escape(str(value if value is not None else '')).replace('\n', '<br/>'), styles[style])

    def rows(pairs):
        data = [[para(label, 'label'), para(value if value not in ('', None) else 'Not provided')]
                for label, value in pairs]
        if not data:
            return
        table = Table(data, colWidths=[178, 334], hAlign='LEFT', splitByRow=1, splitInRow=1)
        table.setStyle(TableStyle([
            ('BACKGROUND', (0, 0), (0, -1), colors.HexColor('#f1f6f5')),
            ('VALIGN', (0, 0), (-1, -1), 'TOP'),
            ('LEFTPADDING', (0, 0), (-1, -1), 8),
            ('RIGHTPADDING', (0, 0), (-1, -1), 8),
            ('TOPPADDING', (0, 0), (-1, -1), 5),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
            ('LINEBELOW', (0, 0), (-1, -1), 0.4, LINE),
        ]))
        story.append(table)

    def chrome(c, doc):
        w, h = letter
        c.setFillColor(TEAL)
        c.rect(0, h - 8, w, 8, fill=1, stroke=0)
        c.setFont('Helvetica-Bold', 13)
        c.drawString(44, h - 30, 'SLIOps')
        c.setFont('Helvetica', 9)
        c.setFillColor(MUTED)
        c.drawRightString(w - 44, h - 30, 'VENDOR ONBOARDING')
        c.setStrokeColor(LINE)
        c.line(44, h - 39, w - 44, h - 39)
        c.line(44, 36, w - 44, 36)
        c.setFont('Helvetica', 8)
        c.drawString(44, 23, f"Internal record | Revision {record['revision']} | vendor-intake-v1")
        c.drawRightString(w - 44, 23, f'Page {doc.page}')

    p = record['payload']
    story = [para(record['title'], 'title'), para(f"Record {record['id']} | Revision {record['revision']}", 'meta')]
    metadata = [
        [para('Status', 'label'), para('Prepared by', 'label')],
        [para(p.get('stage', record['state']).replace('_', ' ').title()), para(record['owner'])],
        [para('Updated', 'label'), para('ERP status', 'label')],
        [para(record['updated']), para(p.get('erp_status', 'unverified').replace('_', ' ').title())],
    ]
    table = Table(metadata, colWidths=[256, 256], hAlign='LEFT')
    table.setStyle(TableStyle([
        ('BACKGROUND', (0, 0), (-1, -1), colors.HexColor('#f1f6f5')),
        ('VALIGN', (0, 0), (-1, -1), 'TOP'),
        ('LEFTPADDING', (0, 0), (-1, -1), 10),
        ('RIGHTPADDING', (0, 0), (-1, -1), 10),
        ('TOPPADDING', (0, 0), (-1, -1), 4),
        ('BOTTOMPADDING', (0, 0), (-1, -1), 4),
    ]))
    story.extend([Spacer(1, 9), table])
    if record.get('redacted'):
        story.extend([Spacer(1, 7), para('This export is limited to your authorized view.', 'meta')])
    for i, section in enumerate(p['sections']):
        story.append(para(section['label'], 'section'))
        story.append(para('Assigned to: ' + section['owner'], 'meta'))
        if section.get('restricted'):
            story.append(para('Restricted to authorized participants.', 'meta'))
            continue
        if section.get('submitted_at'):
            story.append(para(f"Submitted by {section.get('submitted_by')} | {section['submitted_at']}", 'meta'))
        story.append(Spacer(1, 3))
        if p.get('schema_version') == 2 and isinstance(section['value'], dict):
            rows((f['label'], section['value'].get(f['key'])) for f in FIELDS[i])
        else:
            story.append(para(section['value']))
    story.append(para('Approval history', 'section'))
    rows([
        ('Reviewer', p.get('reviewer')),
        ('Reviewer approval', p.get('review_approved_at')),
        ('Accounts Payable', p.get('ap')),
        ('AP approval', p.get('ap_approved_at')),
    ])
    if p.get('return_reason'):
        rows([('Return reason', p['return_reason'])])
    if p.get('erp_evidence'):
        story.append(para('ERP evidence', 'section'))
        rows((key.replace('_', ' ').title(), value) for key, value in p['erp_evidence'].items())
    SimpleDocTemplate(buf, pagesize=letter, title=record['title'], leftMargin=44, rightMargin=44,
                      topMargin=53, bottomMargin=48).build(story, onFirstPage=chrome, onLaterPages=chrome)
    return buf.getvalue()
