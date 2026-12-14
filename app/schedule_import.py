"""Validated schedule import using the original WOS row-based CSV contract (ported from 2.0 Corrective).

Rows are grouped into shifts by (start, end, label). Unknown station keys, non-operator rows,
duplicate assignments and ambiguous or nonexistent Central times (DST) block the whole import;
nothing is guessed. Preview is read-only and returns a fingerprint; publishing requires the same
fingerprint and is atomic.
"""

from __future__ import annotations

import csv
import io
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from app.core.validation import fail

COLUMNS = [
    "employee_email",
    "employee_name",
    "station_key",
    "work_date",
    "shift_start",
    "shift_end",
    "assignment_category",
    "shift_label",
    "notes",
]
CT = ZoneInfo("America/Chicago")
MAX_ROWS = 10_000
MAX_BYTES = 2_000_000


def wall(value: datetime) -> str:
    """Central wall time -> UTC ISO. Rejects times that do not exist or repeat at DST changes."""
    first, second = value.replace(tzinfo=CT, fold=0), value.replace(tzinfo=CT, fold=1)
    round_trip = first.astimezone(timezone.utc).astimezone(CT).replace(tzinfo=None)
    if first.utcoffset() != second.utcoffset() or round_trip != value:
        fail(422, "Schedule import contains an ambiguous or nonexistent Central time")
    return first.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def station_index(q) -> dict[str, set[str]]:
    """Every active location by id, name and approved station_key (case-insensitive)."""
    index: dict[str, set[str]] = {}
    for loc in q.all("SELECT id,name,external_ids FROM locations WHERE active=1"):
        for key in {loc["id"], loc["name"], json.loads(loc["external_ids"]).get("station_key", "")}:
            if key:
                index.setdefault(key.casefold(), set()).add(loc["id"])
    return index


def employee_index(q) -> tuple[dict[str, str], dict[str, set[str]]]:
    """Enabled users by email and by unique display name (case-insensitive)."""
    by_email: dict[str, str] = {}
    by_name: dict[str, set[str]] = {}
    for row in q.all("SELECT email,name FROM users WHERE enabled=1"):
        email = row["email"].casefold()
        by_email[email] = row["email"]
        by_name.setdefault(row["name"].casefold(), set()).add(row["email"])
    return by_email, by_name


def match_employee(by_email, by_name, names_by_email, email_value: str, name_value: str, *, line: int) -> str:
    email = (email_value or "").strip().lower()
    name = (name_value or "").strip()
    if email:
        if email not in by_email:
            fail(422, f"Row {line}: employee_email is not an enrolled user")
        # Enrolled email is authoritative. Name-only matching is used when email is blank.
        return by_email[email]
    if not name:
        fail(422, f"Row {line}: employee_email or a unique employee_name is required")
    matches = by_name.get(name.casefold(), set())
    if len(matches) != 1:
        fail(422, f"Row {line}: employee_name is unknown or ambiguous; supply employee_email")
    return next(iter(matches))


def parse(q, raw) -> list[dict]:
    if not isinstance(raw, str) or not raw.strip() or len(raw) > MAX_BYTES:
        fail(422, "Choose a CSV under 2 MB")
    reader = csv.DictReader(io.StringIO(raw.lstrip("﻿"), newline=""))
    if reader.fieldnames != COLUMNS:
        fail(422, "Use the original WOS row-based schedule CSV header: " + ",".join(COLUMNS))
    stations = station_index(q)
    by_email, by_name = employee_index(q)
    names_by_email = {row["email"]: row["name"] for row in q.all("SELECT email,name FROM users WHERE enabled=1")}
    groups: dict[tuple, dict[str, list[str]]] = {}
    for line, row in enumerate(reader, 2):
        if line > MAX_ROWS + 1:
            fail(422, f"Maximum {MAX_ROWS:,} assignment rows")
        if None in row or any(v is None for v in row.values()):
            fail(422, f"Row {line}: malformed CSV")
        if not any(v.strip() for v in row.values()):
            continue
        if row["assignment_category"].strip().lower() != "operator":
            fail(422, f"Row {line}: only operator rows are supported; driver/other categories must be imported separately")
        email = match_employee(by_email, by_name, names_by_email, row["employee_email"], row["employee_name"], line=line)
        matches = stations.get(row["station_key"].strip().casefold(), set())
        if len(matches) != 1:
            fail(422, f"Row {line}: station_key is unknown or ambiguous")
        label = row["shift_label"].strip().title()
        if label not in ("Day", "Night"):
            fail(422, f"Row {line}: shift_label must be Day or Night")
        try:
            day = date.fromisoformat(row["work_date"].strip())
            start = datetime.combine(day, datetime.strptime(row["shift_start"].strip(), "%H:%M").time())
            end = datetime.combine(day, datetime.strptime(row["shift_end"].strip(), "%H:%M").time())
        except ValueError:
            fail(422, f"Row {line}: date/time must be ISO date and HH:MM")
        if end <= start:
            end += timedelta(days=1)  # Overnight shift.
        location = next(iter(matches))
        assigned = groups.setdefault((wall(start), wall(end), label), {}).setdefault(email, [])
        if location in assigned:
            fail(422, f"Row {line}: duplicate assignment")
        assigned.append(location)
    if not groups:
        fail(422, "No operator assignments found")
    return [
        {
            "start": start,
            "end": end,
            "shift_type": label,
            "assignments": [{"email": e, "locations": locs} for e, locs in sorted(people.items())],
        }
        for (start, end, label), people in sorted(groups.items())
    ]


def workbook_csv(encoded):
    """Read one unambiguous row-based WOS worksheet, without formulas or external links.

    This deliberately does not infer employee/date mappings from arbitrary matrix workbooks.
    Bounds apply to both the compressed input and its declared expanded ZIP members.
    """
    import base64
    import zipfile
    from datetime import time

    from fastapi import HTTPException
    from openpyxl import load_workbook
    from openpyxl.utils.datetime import from_excel

    if not isinstance(encoded, str) or len(encoded) > 2_700_000:
        fail(422, "Choose an XLSX under 2 MB")
    wb = None
    try:
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) > MAX_BYTES:
            fail(422, "Choose an XLSX under 2 MB")
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            entries = z.infolist()
            if len(entries) > 500 or sum(x.file_size for x in entries) > 32_000_000:
                fail(422, "Workbook exceeds expanded size limit")
            if any(x.filename.lower().endswith("vbaproject.bin") or x.filename.startswith("xl/externalLinks/") for x in entries):
                fail(422, "Macros and external links are not supported")
        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        matches = []
        for ws in wb.worksheets:
            if ws.max_column and ws.max_column > 128:
                fail(422, "Workbook contains too many columns")
            if ws.max_row and ws.max_row > MAX_ROWS + 1:
                fail(422, "Workbook contains too many rows")
            rows = ws.iter_rows(max_col=len(COLUMNS))
            first = next(rows, ())
            if [str(c.value or "").strip() for c in first] == COLUMNS:
                matches.append(ws)
        if len(matches) != 1:
            fail(422, "Use one worksheet with the original WOS row-based header; ambiguous workbooks are rejected")
        out = io.StringIO()
        writer = csv.writer(out)
        writer.writerow(COLUMNS)
        for i, row in enumerate(matches[0].iter_rows(min_row=2, max_col=len(COLUMNS)), 2):
            if i > MAX_ROWS + 1:
                fail(422, "Workbook exceeds row limit")
            values = []
            for j, cell in enumerate(row):
                v = cell.value
                if cell.data_type == "f":
                    fail(422, f"Row {i}: replace formulas with verified values")
                key = COLUMNS[j]
                if v is None:
                    values.append("")
                    continue
                if key == "work_date":
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        v = from_excel(v, wb.epoch)
                    if isinstance(v, datetime):
                        v = v.date()
                    if isinstance(v, date):
                        v = v.isoformat()
                if key in ("shift_start", "shift_end"):
                    if isinstance(v, (int, float)) and 0 <= v < 1:
                        v = from_excel(v, wb.epoch)
                    if isinstance(v, datetime):
                        v = v.time()
                    if isinstance(v, time):
                        if v.second or v.microsecond:
                            fail(422, f"Row {i}: shift times must use minute precision")
                        v = v.strftime("%H:%M")
                values.append(str(v))
            writer.writerow(values)
            if out.tell() > MAX_BYTES:
                fail(422, "Expanded schedule exceeds size limit")
        return out.getvalue()
    except HTTPException:
        raise
    except Exception:
        fail(422, "Invalid XLSX schedule workbook")
    finally:
        if wb is not None:
            wb.close()


def split_roster(q, raw):
    """Parse explicit mixed WOS rows without turning duty categories into Control Room assignments."""
    if not isinstance(raw, str) or not raw.strip() or len(raw) > MAX_BYTES:
        fail(422, "Choose a CSV under 2 MB")
    reader = csv.DictReader(io.StringIO(raw.lstrip("\ufeff"), newline=""))
    if reader.fieldnames != COLUMNS:
        fail(422, "Use the original WOS row-based schedule header")
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=COLUMNS)
    writer.writeheader()
    operators = 0
    duties = []
    from app.domains.completion import DUTY_CATEGORIES

    categories = {x.casefold(): x for x in DUTY_CATEGORIES}
    stations = station_index(q)
    by_email, by_name = employee_index(q)
    names_by_email = {row["email"]: row["name"] for row in q.all("SELECT email,name FROM users WHERE enabled=1")}
    for i, row in enumerate(reader, 2):
        if i > MAX_ROWS + 1 or None in row or any(v is None for v in row.values()):
            fail(422, f"Row {i}: malformed or oversized roster")
        if not any(v.strip() for v in row.values()):
            continue
        category = row["assignment_category"].strip().casefold()
        if category == "operator":
            writer.writerow(row)
            operators += 1
            continue
        if category not in categories:
            fail(422, f"Row {i}: unknown duty category")
        key = row["station_key"].strip().casefold()
        matches = stations.get(key, set())
        if key and len(matches) != 1:
            fail(422, f"Row {i}: unknown or ambiguous station")
        try:
            day = date.fromisoformat(row["work_date"].strip())
            start = datetime.combine(day, datetime.strptime(row["shift_start"].strip(), "%H:%M").time())
            end = datetime.combine(day, datetime.strptime(row["shift_end"].strip(), "%H:%M").time())
        except ValueError:
            fail(422, f"Row {i}: date/time must be ISO date and HH:MM")
        if end <= start:
            end += timedelta(days=1)
        email = match_employee(by_email, by_name, names_by_email, row["employee_email"], row["employee_name"], line=i)
        duties.append(
            {
                "email": email,
                "category": categories[category],
                "start": wall(start),
                "end": wall(end),
                "location": next(iter(matches)) if key else None,
                "notes": row["notes"].strip(),
            }
        )
    if not operators and not duties:
        fail(422, "No assignments found")
    return (parse(q, buffer.getvalue()) if operators else []), duties


def schedule_template(q, slots):
    """Use the same headers and active lookup values that the importer validates."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.workbook.defined_name import DefinedName
    from openpyxl.worksheet.datavalidation import DataValidation

    from app.domains.completion import DUTY_CATEGORIES

    wb = Workbook()
    ws = wb.active
    ws.title = "Schedule"
    ws.freeze_panes = "D2"
    ws.append(COLUMNS)
    ws.sheet_view.showGridLines = False
    guide = wb.create_sheet("Instructions")
    guide.sheet_view.showGridLines = False
    guide.column_dimensions["A"].width = 108
    for i, line in enumerate(
        [
            "Operations schedule    /    Central time",
            "Use the Schedule tab. Keep row 1 unchanged. Each row assigns one person to one site.",
            "Choose an enrolled email from the list. Leave employee_name blank unless using a unique name instead.",
            "For operators choose a site and Operator. Repeat an operator on another row for each additional site.",
            f"Give exactly {slots} distinct operators the same date, start, end and Day or Night label. Assign each site once.",
            "Use the starting date (YYYY-MM-DD) and 24-hour times (HH:MM). An earlier end time means the next day.",
            "For other duties choose a category such as Driver. Sites are optional for duties. Notes apply to duties only.",
            "Leave unused rows empty. Use values only. Save as XLSX and select Validate and preview before publishing.",
            "The Directory tab shows current employees, operator eligibility and site keys. Keep this file internal.",
        ],
        1,
    ):
        c = guide.cell(i, 1, line)
        c.alignment = Alignment(vertical="center", wrap_text=True, indent=1)
        guide.row_dimensions[i].height = 40
        c.fill = PatternFill("solid", fgColor="ECF5F2" if i % 2 else "F6F9F8")
    lookup = wb.create_sheet("Directory")
    lookup.freeze_panes = "A2"
    lookup.append(["Employee email", "Employee name", "Operator eligible", "Site key", "Site name", "Category", "Shift"])
    staff = q.all("SELECT email,name,roles FROM users WHERE enabled=1 ORDER BY name,email")
    sites = q.all("SELECT id,name,external_ids FROM locations WHERE active=1 ORDER BY name,id")
    idx = station_index(q)

    def plain(row, col, value):
        cell = lookup.cell(row, col, str(value))
        cell.data_type = "s"

    for i, person in enumerate(staff, 2):
        plain(i, 1, person["email"])
        plain(i, 2, person["name"])
        plain(i, 3, "Yes" if "operator" in json.loads(person["roles"]) else "No")
    for i, site in enumerate(sites, 2):
        keys = [json.loads(site["external_ids"]).get("station_key"), site["name"], site["id"]]
        selected = next((k for k in keys if k and idx.get(k.casefold()) == {site["id"]}), None)
        if selected:
            plain(i, 4, selected)
        plain(i, 5, site["name"])
    for i, category in enumerate(("Operator", *DUTY_CATEGORIES), 2):
        plain(i, 6, category)
    plain(2, 7, "Day")
    plain(3, 7, "Night")
    for sheet, widths in [(ws, (37, 27, 33, 18, 17, 17, 27, 17, 38)), (lookup, (38, 30, 21, 35, 35, 22, 15)), (guide, ())]:
        for i, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(i)].width = width
        sheet.row_dimensions[1].height = 31
        for c in sheet[1]:
            c.fill = PatternFill("solid", fgColor="124A45")
            c.font = Font(name="Calibri", size=12, bold=True, color="FFFFFF")
            c.alignment = Alignment(vertical="center", indent=1)
    for col, source, n in [("A", "A", len(staff)), ("C", "D", len(sites)), ("G", "F", len(DUTY_CATEGORIES) + 1), ("H", "G", 2)]:
        if n:
            name = {"A": "EmployeeEmails", "C": "SiteKeys", "G": "JobCategories", "H": "ShiftTypes"}[col]
            wb.defined_names.add(DefinedName(name, attr_text=f"'Directory'!${source}$2:${source}${n + 1}"))
            dv = DataValidation(
                type="list",
                formula1=name,
                allow_blank=True,
                showErrorMessage=True,
                error="Choose a value from the list on the Directory tab.",
            )
            ws.add_data_validation(dv)
            dv.add(f"{col}2:{col}{MAX_ROWS + 1}")
    for i in range(2, 302):
        for j in range(1, 10):
            c = ws.cell(i, j)
            c.fill = PatternFill("solid", fgColor="ECF5F2" if ((i - 2) // max(1, slots)) % 2 == 0 else "F6F9F8")
            c.number_format = "yyyy-mm-dd" if j == 4 else ("hh:mm" if j in (5, 6) else "@")
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
