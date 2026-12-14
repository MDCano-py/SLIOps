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
