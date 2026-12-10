# Historical upstream test report: SLIOps 2.3 (staging candidate)

**Scope:** Results in this document belong to the original 2.3 ZIP supplied before the operational enhancements. For current evidence and outstanding checks see `OPERATIONAL-ENHANCEMENTS.md`.

**Run date:** 2026-12-09 (America/Chicago). The raw logs are in this folder:
- `TEST-RESULTS-SQLITE.txt`
- `TEST-RESULTS-POSTGRESQL.txt`
- `TEST-RESULTS-BROWSER-SMOKE.txt`
- `TEST-RESULTS-BROWSER-FEATURES.txt`
- `LINT-RESULTS.txt`
- `DEPENDENCY-AUDIT-PYTHON.json`
- `DEPENDENCY-AUDIT-NPM.json`

These results show automated behaviour in an isolated authoring environment. They are **not** production or staging acceptance; see `ACCEPTANCE-CHECKLIST.md`.

## Environment

| Component | Version |
|---|---|
| Python | 3.13 in a clean virtualenv with the pinned `requirements.txt` |
| FastAPI / Starlette / Uvicorn | 0.166.0 / 1.10.0 / 0.56.0 (upgraded in 2.3; see Security scan) |
| pypdf / PyJWT / reportlab / openpyxl | 6.21.4 / 2.15.1 / 4.4.9 / 3.1.5 |
| psycopg / psycopg-pool | 3.2.10 / 3.2.6 |
| PostgreSQL | 16.15, local disposable cluster, database `sliops_test` |
| Browser | Chromium (Chrome for Testing 158) through Playwright 1.63, time zone Asia/Tokyo |
| Poppler | `pdftoppm` present (visual PDF preview) |

## Results

| Suite | Tests | SQLite | PostgreSQL 16 |
|---|---|---|---|
| `test_core.py`: original seven workflows | 7 | 7 pass | 7 pass |
| `test_findings.py`: 2.0 review findings, data layer, concurrency | 28 | 24 pass, 4 PostgreSQL-only skipped | 28 pass |
| `test_merged.py`: Corrective features and merge regressions | 22 | 21 pass, 1 PostgreSQL-only skipped | 22 pass |
| `test_migration.py`: upgrades from 2.0, 2.1 and Corrective | 3 | 3 pass | 3 pass |
| `test_security.py`: security regressions | 8 | 8 pass | 8 pass |
| `test_final_operational.py`: Unified Operational features | 11 | 11 pass | 11 pass |
| **`test_prestaging.py`: 2.3 corrections and negative paths** | **19** | **19 pass** | **19 pass** |
| **Total** | **98** | **93 pass, 5 skipped** | **98 / 98 pass** |
| `browser_smoke.py`: Chromium, production CSP | 11 checks | — | 11 / 11 pass |
| **`browser_features.py`: Chromium, production CSP** | **8 checks** | — | **8 / 8 pass** |
| `deploy/lint.sh`: Ruff format + lint, Prettier, ESLint | — | — | Clean |
| `deploy/security-scan.sh`: pip-audit (37 packages), npm audit | — | — | 0 known vulnerabilities |

### New browser checks (`browser_features.py`)

The five operational-feature checks written during the review of the Unified build, now part of the suite:
1. **Workflow builder:** build and publish a workflow; start it with a typed field; a role decision closes it.
2. **Handover:** suggestions from site records, then an amendment that preserves the original.
3. **Shift lifecycle:** complete an elapsed shift.
4. **PDF preview:** preview the page and place a signature field by clicking.
5. **Excel import:** preview and publish an `.xlsx` schedule.

Three checks added in 2.3:

6. **Mandatory notice audience:** publishing to all operators is refused, and nothing is sent, until the confirmation is ticked. After confirmation, exactly the three operators are gated.
7. **Designated individual:** a role step's designee options load and save from the builder.
8. **Interrupted autosave:** the first save commits on the server but its response is lost. The badge shows "Not saved"; the retry reuses the idempotency key; exactly one record exists with the text.

### Negative-path coverage added in 2.3 (`test_prestaging.py`)

| Area | Tests | Highlights |
|---|---|---|
| Notification targeting | 5 | No implicit broadcast. Selected notices reach only the selected operators, never supervisors or employees. Confirmation is required again on every revision. Enrollment inherits only all-operator notices. Legacy notices keep their published behaviour and are reported. |
| Workflow role assignment | 7 | First responder, designated individual (including fail-closed when the designee loses the role) and all approvers (including immediate "No"). Environment default and invalid value. Pinned legacy runs. Admin-only role-holder lookup. |
| Unauthorized workflow actions | 1 (14 assertions) | Non-admin publish and retire, requester or non-participant advance, wrong result type, missing comment, stale revision, role revoked mid-step, closed run, retired or draft definitions |
| Duplicate submissions | 2 | Workflow start and advance replay, key reuse with different content (409), vendor and document creation, one signature notification |
| Interrupted saves | 2 | Lost response after commit is retried without a duplicate. A failure mid-transaction leaves no revision, event, audit or notification, and the record stays editable. |
| Handover acknowledgements | 1 | Stale-revision acknowledgement refused; original receipt kept; new revision acknowledged separately; receipts append-only |
| Historical shift states | 1 | Completed and cancelled states preserved. Legacy `closed` is reported, never reclassified (the lifecycle action refuses it), and is unchanged by re-running migrations. |

## Defects found and fixed in 2.3

| # | Defect | Origin | Fix | Regression test |
|---|---|---|---|---|
| P-1 | Enrolling an operator gave them **every** published mandatory notice, including notices targeted at other operators | Unified Operational | Enrollment uses the same `notice_recipients` rule as publication | `test_new_operator_inherits_only_all_operator_notices` |
| P-2 | Publishing a mandatory notice with no recipients silently broadcast to all operators | Unified Operational (by design) | Explicit audience plus a recorded confirmation for all operators | NoticeAudience tests; browser check 6 |
| P-3 | A failed background autosave raised an unhandled promise rejection (a page error) on network loss | 2.2 and Unified | `Autosaver.report()`; the badge shows the state; validation and conflict errors go to the dialog | Browser check 8 (no page errors) |
| P-4 | 128 known vulnerabilities in pinned dependencies (pypdf 103, PyJWT 15, Starlette 10) | All earlier builds | Upgraded and re-pinned; the full suite was re-run on the new versions | `DEPENDENCY-AUDIT-PYTHON.json` |
| P-5 | Lint findings (an empty catch, ambiguous names, a type comparison, an unpinned `zip`) and inconsistent frontend formatting | 2.2 and Unified | Fixed; lint and format gates added | `LINT-RESULTS.txt` |

## Limits: what was **not** tested

- Real AuthBridge OIDC, Appgate, directory role mapping and session revocation (checklist A3–A5).
- Real S3 storage and the malware scanner. Tests use a local object directory with scanning bypassed.
- The live MaintainX API (simulated with recorded snapshots), and SMTP/Teams delivery (simulated adapters).
- Production-scale volume and load (U-21). The amd64 EC2 image and its OS packages.
- Accessibility audit, mobile layouts and print layouts.
- Acceptance by real employees in each role.

**Disposition: isolated staging candidate.** Passing these tests is necessary but not sufficient for a pilot.
