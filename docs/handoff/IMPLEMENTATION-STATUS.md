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
| FORM-01 | BOL/JSA/SWP disabled; field inventory | Build complete schema/lifecycle/PDF for all 4; recover approved artifacts and HSE acceptance |
| DOC-01 | Internal PDF preparation and multi-signature | Exact agreement routing and Legal acceptance |
| DOC-02 | External invite/OTP signing not implemented | Complete secure external signer lifecycle, evidence, approved boundary |
| REC-01/AUD | Shared revisions/export/audit; handover and structured-form renderer | Exact approved version-specific layouts, history integrity and permissions, retained legal bytes |
| REC-02 | Restricted archive import, source hashes, batch tool | Native mappings, binary migration, preview/reconciliation, actual approved export |
| INT-01 | Read-only MaintainX discovery/timer | Live API/work-order sync and mappings, actual credentials |
| INT-02 | In-app/outbox and delivery adapters | Approved external delivery and failure monitoring, Graph if approved |
| DATA-01/02 | Search, decision/outcome, feedback, integration health, event receipts, basic supervisor report | Scoped consumers, complete reports, performance and data quality |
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
