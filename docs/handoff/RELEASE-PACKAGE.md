# Engineering release package — isolated EC2 staging candidate

This package describes the software completion state for isolated staging. It is **not** authorization to touch production or to start an employee pilot.

## Pinned commits

| Commit | Summary |
|---|---|
| `a0a730b` | Operational core + safety-form / external-signing engines |
| `903d524` | FORM-01 / DOC-02 evidence |
| `5b0e2ae` | Operational parity: recovered definitions, MaintainX WOs, delegation, BC, migration |
| `651a840` | Evidence for operational parity |
| _(next)_ | Release gates: form-specific PDFs, registry import, NDA routing, bounded workspace, disposable PG |

Record the final HEAD SHA after the release-gate commit in `IMPLEMENTATION-STATUS.md`.

## Reproducible local verification

Disposable PostgreSQL (never staging/production):

```powershell
# Cluster created under %LOCALAPPDATA%\sliops-pg-test on port 55432, role/db sliops_test (trust on localhost only).
$env:SLIOPS_TEST_DATABASE_URL = "postgresql://sliops_test@127.0.0.1:55432/sliops_test"
$env:SLIOPS_ALLOW_TEST_SCHEMA_RESET = "1"
$env:Path = [System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User')

.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -q
.\.venv\Scripts\python.exe -m tests.browser_smoke
.\.venv\Scripts\python.exe -m tests.browser_features
.\.venv\Scripts\python.exe -m tests.browser_release
.\.venv\Scripts\ruff.exe check app tests
.\.venv\Scripts\ruff.exe format --check app tests
.\.venv\Scripts\pip-audit.exe -r requirements.txt
```

SQLite runs automatically when `SLIOPS_TEST_DATABASE_URL` is unset. Poppler (`pdftoppm`) and Playwright Chromium are required for preview/browser suites.

## Deployment artifacts (inspect before use)

- `docs/STAGING-DEPLOYMENT.md` — host layout, systemd, nginx loopback, timers
- `docs/ROLLBACK.md` — first-install and upgrade rollback
- `docs/handoff/DEPLOYMENT-BOUNDARY.md` — isolation rules; do not touch legacy production
- `deploy/runtime-grants.sql` — restricted runtime role grants after schema owner migrations

## Environment (staging only — store secrets outside Git)

Required: AuthBridge OIDC client for staging hostname, `DATABASE_URL` for `sliops_v2_staging` (or approved name), private S3/scanner, Poppler path, `SLIOPS_EXTERNAL_SIGNING=off` until Legal/Cyber accept, MaintainX/BC credentials only when IT approves, logistics disabled.

## Activation gates (software complete; live use blocked)

| Gate | Owner |
|---|---|
| HSE/transport approval references for BOL/JSA Full/Lite/SWP publication | HSE / Transport |
| External signing boundary + email channel | Legal / Cyber |
| Live MaintainX org/key and site crosswalk acceptance | IT / Ops |
| Live Business Central read-only credentials | AP / ERP |
| Approved historical export for native migration apply | DBA / Records |
| Employee pilot / production cutover | Explicit separate authorization |

## Employee acceptance criteria

Expand staging walkthrough to cover: mandatory notices (selected + all-operator), SOP and handover acknowledgements, schedule import with duties, handover prefill including MaintainX WOs, supervisor report, temporary delegation, vendor registry/BC evidence without activation, safety form draft against published schema, internal/external document signing when boundary enabled, three themes, mobile layout, draft recovery.

Logistics remains disabled. No automatic production deployment.
