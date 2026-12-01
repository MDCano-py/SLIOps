# Import mapping configuration

Configure via `POST /hub/control-room/schedule-import/batches/:id/configure`.

```json
{
  "worksheet_name": "Roster",
  "header_row": 1,
  "schedule_format": "row",
  "mode": "append",
  "timezone": "America/Chicago",
  "mapping": {
    "employee_email": "employee_email",
    "employee_name": "employee_name",
    "station": "station_key",
    "work_date": "work_date",
    "shift_start": "shift_start",
    "shift_end": "shift_end",
    "assignment_category": "assignment_category",
    "default_station_id": null,
    "shift_code_map": {
      "Day": "day",
      "Night": "night",
      "Driver": "driver",
      "OFF": "off",
      "PTO": "pto"
    }
  },
  "save_template_name": "streamline-weekly-v1"
}
```

## Modes

| Mode | Behavior |
|---|---|
| `append` | Insert only; conflicts with existing published rows block |
| `update` | Update matching natural keys; show overlaps as warnings |
| `replace_scope` | Supersede in-scope assignments missing from workbook (never hard-delete) |
| `historical` | Insert with `status=historical`; no active shift / notifications |

## Identity matching order

1. Employee identifier  
2. Exact email  
3. Approved alias (`cr_employee_aliases`)  
4. Exact unique normalized name  
5. Manual review (ambiguous → block)

Stations: id → key → approved alias → unique name. Never auto-create stations or users.

## Shift templates

`cr_shift_templates` keys (`day`, `night`, `driver`, …) supply local start/end. Published assignments store resolved timestamps so later template edits do not rewrite history.
