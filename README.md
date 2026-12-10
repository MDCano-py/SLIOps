# SLIOps Next — engineering handoff

**Start with [START-HERE.md](START-HERE.md) and [AGENTS.md](AGENTS.md).** This repository is not a production release. The original release README follows as historical baseline context.

---

# SLIOps 2.3 — core requirements corrective work

**Read `docs/CORE-REQUIREMENTS-CLOSURE.md` first. This is a partial corrective implementation, not a finished production release.** The non-negotiable release gates in that document supersede the older status tables below.


**Current changes and release gates:** read `docs/OPERATIONAL-ENHANCEMENTS.md` first. Upstream 2.3 test and audit reports are historical evidence only; the new code requires pinned-dependency CI, PostgreSQL and browser validation.

This is the single authoritative SLIOps codebase. It is built from:
- the **Unified Operational** package (itself built on the 2.2 merge of 2.1 and the 2.0 Corrective build)
- the **2.3 pre-staging corrections**:
  - explicit mandatory-notice audiences with confirmation
  - configurable workflow role assignment (first qualified responder, designated individual, all required approvers)
  - negative-path and browser regression tests
  - formatting and lint gates
  - upgraded dependencies with zero known vulnerabilities
  - an isolated EC2 staging package

All existing operational features are preserved. Logistics stays disabled and independent.

**Disposition: isolated staging candidate.** It is not production-ready and has not been accepted by employees, Operations, Legal, HSE or Cyber. Do not install it over the live SLIOps EC2 deployment.

## Start here

| Document | Purpose |
|---|---|
| `docs/STAGING-DEPLOYMENT.md` | Isolated EC2 staging deployment, step by step |
| `deploy/.env.example` | Environment configuration: confirmed versus unresolved policies |
| `docs/ACCEPTANCE-CHECKLIST.md` | Role-based staging acceptance, including stop conditions |
| `docs/ROLLBACK.md` | Backups, application-only rollback, full rollback |
| `docs/MIGRATION.md` | Upgrading a 2.0, Corrective, 2.1, 2.2 or Unified staging database |
| `docs/TEST-REPORT.md` | SQLite, PostgreSQL 16, Chromium, lint and dependency-scan results; defects fixed |
| `docs/TRACEABILITY-MATRIX.md` | Requirement → implementation → evidence |
| `docs/UNRESOLVED-REQUIREMENTS.md` | Decisions still open, with configurable interim defaults |
| `docs/SOURCE-FORM-INVENTORY.md` | Recovered BOL/JSA/SWP fields (disabled until approved) |
| `docs/history/` | Earlier release notes and test evidence (2.1, Corrective, 2.2, Unified Operational) |

## Layout

- `app/core/`: shared services:
  - database, pool and locking
  - migrations
  - records and projections
  - authorization
  - notifications outbox
  - idempotency
- `app/domains/`: Control Room, scheduling, vendors, documents, forms, workflows, identity, data
- `app/`: composition, policy (`catalog.py`), vendor fields, MaintainX adapter, schedule import, auth adapter, PDFs
- `web/`: V3 design, three appearance modes, ES modules in `web/js/`
- `tests/`: 104 API, security, migration and concurrency tests (SQLite and PostgreSQL), plus two Chromium suites
- `deploy/`:
  - `prepare.sh`, `test-all.sh`, `lint.sh`, `security-scan.sh`, `verify.sh`
  - systemd units
  - Nginx example
  - `.env.example`

## Developer checks

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && npm ci
deploy/lint.sh && deploy/security-scan.sh
PYTHON=.venv/bin/python deploy/test-all.sh   # add the PostgreSQL variables from STAGING-DEPLOYMENT.md §1
```

Runtime stack: Python/FastAPI, vanilla JavaScript (ES modules) and PostgreSQL, on AuthBridge, EC2, Nginx, systemd, private S3, an approved malware scanner and Poppler. There is no production SQLite fallback. The dev tools (Node, Ruff, Playwright) are never installed on the staging host.
