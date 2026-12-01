# Schedule import acceptance

## Offline unit results (executed)

| Suite | Result |
|---|---|
| `node --test scripts/control-room/schedule-import.test.js` | **PASS 11/11** |
| `npm run platform:verify` | **PASS** (bundle includes 031 + hub-schedule-import.js) |
| `npm run security:control-room-test` | **PASS 76/76** |

## PostgreSQL publication / concurrency

**Harness:** extend `scripts/integrity/postgres-harness.js` or run:

```
SLIOPS_TEST_DATABASE_URL=postgresql://…@127.0.0.1:5432/wos_integrity_test \
  node scripts/control-room/schedule-import-pg-harness.js
```

Status: **NOT RUN** until disposable DB available. Required scenarios: append/update/replace, duplicate file, transactional rollback, concurrent change fingerprint.

## Browser acceptance

**Harness:** Playwright flow against stubbed `/hub/control-room/schedule-import/*`.

Status: **NOT RUN** without Playwright. Required: upload → map → validate → preview → publish → history → export hours.

## Screenshots

Capture after staging smoke: upload, configure, validate errors, calendar preview, publish summary, import history. Store under `docs/schedule-import/screenshots/` (not committed until captured).

## Integration evidence

| Surface | Evidence |
|---|---|
| Control Room schedule | Published rows in `cr_schedule_assignments` with `source` / `import_batch_id` |
| Operations Calendar | Loads CR schedule list; Import Schedule button |
| Chemical Logistics | Driver `role_context` on same assignments; no second calendar |
| Active shifts | Import never auto-starts `cr_shifts` |
