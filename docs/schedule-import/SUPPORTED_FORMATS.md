# Schedule import — supported source formats

**Compatibility notice:** The actual Streamline Excel scheduling workbook has **not** been supplied or tested. This release ships a **configurable import adapter**. Do not claim compatibility with the Streamline production workbook until it is inspected and validated.

## Supported inputs

| Format | Support |
|---|---|
| CSV (UTF-8, RFC4180 quotes) | Yes |
| XLSX (OOXML) | Yes — multiple worksheets |
| Legacy `.xls` | No — save as XLSX/CSV |
| Macro-enabled / ActiveX workbooks | Rejected |
| Formula evaluation / external links | Never evaluated |

## Layouts

### Row-based

One assignment per row. Map columns for employee email/name/id, station, date, start/end (or shift code), category, notes.

### Calendar / matrix

Employee in a column; date headers across columns; cell values are shift codes (`Day`, `Night`, `Off`, `PTO`, `Driver`, `Training`, or explicit times). Unknown codes are **not** silently converted — they block until mapped to an approved shift template.

## Dates and times

- ISO `YYYY-MM-DD`
- `M/D/YYYY` (default MDY)
- Optional DMY via mapping `date_formats: ["DMY"]`
- Excel serial dates and fractional times

## Templates

Download standardized CSV/XLSX shells from `GET /hub/control-room/schedule-import/template`.

Save reusable column mappings as named import templates after a successful configure step.

## Operational truth

Published rows land in `cr_schedule_assignments` only. No parallel schedule engine. Import provenance is in `cr_schedule_import_*` (migration 031).
