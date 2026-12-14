# Workspace repair following the audited Tonight package

See [WORKSPACE-REPAIR.md](../../WORKSPACE-REPAIR.md) for the current changes, Windows preview, test evidence and remaining live acceptance steps. Base b49375a plus Tonight changes. This source update has no new repository commit or deployment.

| Scope | Changes | Evidence |
| --- | --- | --- |
| IAM/UI, VEN-01 | Multiple roles and verified account linking, grouped Sections 1 and 5 reassignment, separate reviewer and AP | app/domains/identity.py, app/domains/vendors.py, tests/test_workspace_repair.py |
| FORM-01, REC-01, DOC-01 | Recovered form catalog, draft recovery and server attribution, PDF view validation and placement | web/js/safety.js, web/js/recovery.js, app/core/records.py, app/pdfs.py, tests/browser_workspace.py |
| CR-01/03, SCH-01/02, INT-01 | Shared work calendar, handover launch, validated import templates, site approval, parent equipment paths and REST collection route | web/js/workspace.js, app/schedule_import.py, app/maintainx.py, tests/browser_workspace.py, tests/test_workspace_repair.py |

The earlier handoff below records the starting point. It does not describe the current build.

# Starting status — update as code is completed

Baseline: exact source from SLIOps-Core-Requirements-Corrective.zip; latest bundled local report documents 113 tests, 108 runnable passing, 5 PostgreSQL-only skipped. Upstream Claude 2.3 reported 98/98 PostgreSQL, 19/19 Chromium and clean lint/audit for its earlier commit only. No latest post-change real PG/browser/lint/dependency result claimed. No live infrastructure touched. Inspect source and rerun baseline before marking anything verified.

| IDs | Starting state (not acceptance) | Work remaining |
|---|---|---|
| IAM/UI | Existing AuthBridge adapter, role mapping, V3 three themes, briefing/search | Actual SSO/Appgate/role/session testing, bounded workspace data loading (previous refresh up to 20k records), accessibility/mobile |
| CR-01/02, ACK-01 | Shift log, working/notes/task/SOP, targeted notice gate, incoming handover and revision receipts; supervisor report partial | Preserve; validate all paths and dual-role/operator scope; full supervisor and continuity checks |
| CR-03 | Handover autosave/amend and suggestions; work-order category observations | Real work orders, unit conditions, full structured prefill and reports |
| SCH-01/02 | Operator schedule, Job Board, mixed row CSV/XLSX, nonoperator duties | Real workbook/matrix adapter, driver/qualification, corrections and acceptance |
| WF-01/02 | Builder/runtime modes, admin recovery, manual/deadline escalation | Temporary delegation, scope/expiry/revocation, eligibility, absence and complete escalation policies |
| VEN-01/02 | Structured independent section revisions, manual registry/ERP evidence | Registry import/BC adapter, actual routing and verification; no false activation |
| FORM-01 | Versioned BOL/JSA Full/Lite/SWP engines + recovered WOS draft packages | HSE/transport approval before publish; live activation |
| DOC-01 | Internal PDF preparation and multi-signature with optional signing order | Exact agreement routing and Legal acceptance |
| DOC-02 | External invite/OTP/remind/revoke/expire/evidence lifecycle implemented; boundary gated | Legal/Cyber acceptance and channel before `SLIOPS_EXTERNAL_SIGNING` |
| REC-01/AUD | Shared revisions/export/audit; handover and structured-form renderer | Exact approved version-specific layouts pending HSE artifacts |
| REC-02 | Legacy archive + native migration dry-run/apply with batch reconciliation | Approved export credentials and change references |
| INT-01 | MaintainX locations/assets/workOrders sync status + mapped WO prefill | Live MaintainX credentials and org acceptance |
| INT-02 | In-app/outbox and delivery adapters; external delivery queue | Approved external delivery and failure monitoring, Graph if approved |
| DATA-01/02 | Search, decision/outcome, feedback, integration health; expanded supervisor report | Scoped consumers, performance and data quality |
| Release | Docs and guarded grants/rollback | Repeatable pinned tests, staging validation, real approvals |

For each completed workstream append: date | requirement ID | commit | implementation paths | test names/results (with environment) | acceptance evidence reference | remaining external input/owner. Keep private evidence outside repository. Do not change scope or mark done just to reach 100%.

## Evidence log

### 2026-12-10 — FORM-01 and DOC-02 engines

Safety forms and external signing are implemented as real workflows. They are not activated as approved HSE or Legal content.

- FORM-01: High Administrators import a definition for BOL, JSA Full, JSA Lite, or Safe Work Permit. Publish requires an approval reference of at least 8 characters and retires the previous published revision of that form. A source labeled `recovered-inventory` cannot be published. Operators draft, submit, sign, approve, amend, archive, and export against the pinned schema. JSA Lite and JSA Full are separate keys and PDF banners. Safe Work Permit conditional sections are enforced, and an expired permit cannot be used. The PDF layout id is `safety-form-v1`.
- DOC-02: Legal or an administrator can place an external signature field and issue a hashed invitation plus a one-time code. The code is queued for delivery and is not returned or audited. The signer uses `/external/sign` with a separate cookie. Wrong document, replay after revoke, attempt lockout, duplicate finalization, and employee signing of an external field are rejected. `SLIOPS_EXTERNAL_SIGNING` stays off until Cyber enables the boundary.

Commit: `a0a730b`. Paths: `app/domains/safety_forms.py`, `app/domains/external_signing.py`, `app/domains/documents.py`, `app/pdfs.py`, `app/core/schema.py` migration 4, `web/js/safety.js`, `web/js/external-sign.js`, `web/external-sign.html`.

Tests on Python 3.12, SQLite, no PostgreSQL URL set: `tests.test_safety_forms` (4) and `tests.test_external_signing` (4) passed. Full `tests/test_*.py` discovery: 121 tests, 115 passed, 6 skipped. Five skips are PostgreSQL-only. One skip is the Poppler preview test because `pdftoppm` is not installed on this machine. Chromium was not run in this session.

Remaining external input: HSE/transport must supply the approved BOL, JSA Full, JSA Lite, and Safe Work Permit definitions and approval references before those forms are published. Legal and Cyber must accept the external signer boundary, identity evidence, and email channel before `SLIOPS_EXTERNAL_SIGNING` is turned on. No live SMTP delivery was claimed.

### 2026-12-10 — Operational parity recovery (Workstreams 1–4)

Preserved FORM-01/DOC-02 engines. Recovered and adapted remaining operational paths from the reviewed legacy reference without inheriting Git history, secrets or deployment config.

- FORM-01 recovered packages: `app/safety_definitions/` (BOL, JSA Lite, JSA Full draft from SWP Section 1, SWP) plus activity/chemical/container/destination libraries (`SOURCE_SHA256=e9984565…`). `POST /api/safety-forms/schemas/import-recovered` imports drafts; `recovered-inventory` remains unpublishable; recovered-wos-index publishes only with an approval reference.
- DOC-02 gaps closed: ordered multi-signer fields, invite list, remind (token rotation), expire worker hook, evidence retrieval. Activation still gated.
- INT-01: MaintainX `workOrders` resource, `mx_sync_status`, mapped work-order crosswalk, handover prefill provenance including MaintainX freshness.
- WF temporary delegation: create/list/revoke/expire, overlap rejection, assignee resolution in workflow runtime, UI actions.
- VEN/BC: read-only Business Central adapter + `/api/vendors/bc-lookup` observations (`bc_observations`); never auto-activates vendors.
- REC-02: `/api/admin/migration/native` dry-run/apply with `migration_batches` / `migration_rows`.
- Supervisor report: day/night counts, site/shift filters, pending SOP acknowledgements, operational exceptions.
- Acknowledgements: existing notice/SOP/handover paths preserved; prefill validation accepts MaintainX provenance without dropping revision-specific receipts.

Schema migration 5 applied for `mx_sync_status`, `bc_observations`, `migration_*`.

Commit: `5b0e2ae`. Paths include `app/safety_definitions/`, `app/maintainx.py`, `app/domains/delegation.py`, `app/domains/migration.py`, `app/business_central.py`, `app/domains/external_signing.py`, `app/domains/completion.py`, `app/domains/control_room.py`, schema migration 5, `web/js/actions.js`, `web/js/views.js`, `tests/test_operational_parity.py`.

Tests on Python 3.12 / SQLite (no `SLIOPS_TEST_DATABASE_URL`): `tests.test_operational_parity` (7), prior safety/external suites, and full `tests/test_*.py` discovery: **128 tests, 122 passed, 6 skipped**. Skips: 5 PostgreSQL-only (local Postgres service running but disposable `sliops_test` credentials not configured in this session), 1 Poppler preview (`pdftoppm` absent). Chromium browser suite not re-run in this wave.

Remaining external input: disposable Postgres test role URL + `SLIOPS_ALLOW_TEST_SCHEMA_RESET=1`; Poppler; Chromium for browser acceptance; live MaintainX/BC credentials; HSE/Legal/Cyber activation approvals. Logistics remains disabled. Production untouched.

### 2026-12-10 — Release verification wave

Engineering release gates advanced on disposable local infrastructure. Production untouched.

- Disposable PostgreSQL: user-local cluster `%LOCALAPPDATA%\sliops-pg-test` on `127.0.0.1:55432`, database/role `sliops_test`, `SLIOPS_ALLOW_TEST_SCHEMA_RESET=1`. Full `tests/test_*.py`: **140 passed** on PostgreSQL.
- SQLite full suite: **140 passed, 5 skipped** (PostgreSQL-only).
- Poppler installed (winget); harness uses `shutil.which("pdftoppm")` for preview. Playwright Chromium installed; `tests.browser_release` passed (safety UI, documents, themes, recovered import, delegation, supervisor report, MX WO prefill, registry import, migration dry-run, external status).
- Form-specific PDF layouts: `bol-v1`, `jsa-full-v1`, `jsa-lite-v1`, `swp-v1` (historical `safety-form-v1` still readable).
- Vendor registry bulk import dry-run/apply; NDA/MSA Legal routing after ERP evidence `present` (no activation).
- Schedule import employee matching by enrolled email or unique name; mixed duty import preserved.
- Bounded workspace load: 20 pages × 200 records with truncation notice.
- Release package notes: `docs/handoff/RELEASE-PACKAGE.md`.
- Commit: `8763530`. Dependency audit: `pip_audit -r requirements.txt` → no known vulnerabilities.

Activation gates unchanged: HSE publication, Legal/Cyber external signing, live MX/BC credentials, approved migration export, explicit staging/pilot authorization. Logistics disabled.

### 2026-12-13 — Independent UI/backend deployment (EC2 coexistence)

Refit for frontend-only, backend-only and full releases without redesigning the application. Live EC2 not modified.

- PowerShell: `deploy/publish-ui.ps1`, `publish-backend.ps1`, `publish-release.ps1`, `rollback-ui.ps1`, `status.ps1` + `deploy/lib/DeployCommon.ps1`
- Remote SSM helpers: `deploy/remote/activate-ui.sh`, `activate-backend.sh`, `rollback-ui.sh`, `status.sh`
- Packaging: `app/deploy_packaging.py` (versioned zips, checksums, manifests, asset URL rewrite, contamination reject, atomic activate/rollback)
- Metadata: `app/release_info.py`; `/health` and `/api/release` for StarMap collectors (frontend release, backend commit, schema version, service health)
- FastAPI: `SLIOPS_UI_ROOT` / `SLIOPS_UI_RELEASES`; immutable Cache-Control for `/assets/releases/`; external sign HTML from UI root
- Nginx example: `deploy/nginx-sliops-next.example.conf` (static UI + API proxy 3012); targets example `deploy/deploy-targets.example.json`
- Docs: `docs/DEPLOY-INDEPENDENT-RELEASES.md`
- Tests: `tests.test_deploy_packaging`
- Production publish requires `-ApproveProduction` + `-ApprovedRevision`. Transport: private S3 + SSM. Port 3012 proposed — verify on host before go-live. Peer services preserved. Logistics disabled.
