# Schedule Import — Release Addendum

## Implementation SHA

See `git rev-parse HEAD` after the schedule-import commit. Prior readiness tip: `b50311d…`.

## Deliverables checklist (§45)

| # | Item | Location |
|---|---|---|
| 1 | Schedule import implementation | `api/lib/control-room/schedule-import/*`, routes, UI |
| 2 | CSV / XLSX templates | `docs/schedule-import/templates/`, API `/schedule-import/template` |
| 3 | Source-format docs | `docs/schedule-import/SUPPORTED_FORMATS.md` |
| 4 | Mapping docs | `docs/schedule-import/MAPPING_CONFIGURATION.md` |
| 5 | Employee/station matching | `match.js` + alias tables |
| 6 | Validation tests | `scripts/control-room/schedule-import.test.js` |
| 7 | PG publication harness | `scripts/control-room/schedule-import-pg-harness.js` (**NOT RUN** without disposable DB) |
| 8 | Browser acceptance | Guided UI + harness pending Playwright (**NOT RUN**) |
| 9 | Screenshots | Pending staging capture |
| 10 | Import history / source retrieval | Batches API + UI history panel |
| 11 | Revisions / audit | `cr_schedule_revisions`, assignment `source`/`revision` |
| 12 | Weekly scheduled-hours | `GET /hub/control-room/schedule-hours` |
| 13 | Excel/CSV exports | `GET /hub/control-room/schedule-export` |
| 14 | Additive migration | `migrations/031_schedule_import.sql` |
| 15 | CR + Logistics integration | Same `cr_schedule_assignments`; drivers via `role_context=driver` |

## Definition of done (code complete; env evidence pending)

A supervisor can upload CSV/XLSX → configure mapping → validate → preview (no writes) → publish transactionally into `cr_schedule_assignments`, with original file checksum/object retention, revision history, calendar visibility, and no automatic active-shift creation.

Streamline production workbook: **not yet claimed compatible**.
