# Requirements traceability matrix: SLIOps 2.3 (staging candidate)

Each row links a requirement to where it is implemented and the automated evidence. Test names are in `tests/` (`file › Class › test`). "Browser" refers to `tests/browser_smoke.py` (Chromium, production CSP).

**Sources**
- **CONFIRMED**: December 2–3 design decisions (`docs/DECISIONS.md`) or decisions recorded by the 2.0 Corrective build.
- **REVIEW**: SLIOps 2.0 self-review findings.
- **COMPARE**: comparison of 2.0 Corrective with 2.1.
- **MERGE**: the merge instructions.

**Status**
- **Implemented**: built and covered by automated tests.
- **Partial**: some scope remains; see the Unresolved Register.
- **Deferred**: needs inputs, systems or decisions not available here.

Automated tests are evidence for the behaviour they exercise. They are not production acceptance.

## Operational requirements

| ID | Requirement | Source | Implementation | Evidence | Status |
|---|---|---|---|---|---|
| CR-001 | ACT folded into Notes & MOC, no separate ACT tab | CONFIRMED | `catalog.NOTES`, Control Room tabs | Browser navigation | Implemented |
| CR-002 | Quick Entry Grid retired | CONFIRMED | Not present in UI | Browser navigation | Implemented |
| CR-003 | Continuous Shift Log: filters, full-width entry, history below | CONFIRMED | `views.controlRoom` | Browser › Shift Log | Implemented |
| CR-004 | Occurrence start/end, submitted by/at, HQ-Preventable, multiple assignees | CONFIRMED | `control_room.validate_shift_log` | core › test_shift_log_history_export | Implemented |
| CR-005 | OOS Equipment and Devices section consolidated | CONFIRMED | `catalog.HANDOVER` | core › test_schedule_handover | Implemented (legacy migration deferred) |
| CR-006 | Mandatory notices gate Control Room per operator | CONFIRMED | `context.pending/opgate`, `notices` table | core › test_auth_roles_and_notices; Browser › inline notice | Implemented |
| CR-006a | Operator-only mandatory acknowledgement; admins never gated | CONFIRMED / MERGE | `control_room.after_write` (operator recipients only) | core › test_auth_roles_and_notices | Implemented |
| CR-006b | New notice shown inside an open editor without losing work | Corrective | `views.inlineNotices`, `main.sync` | Browser › inline notice | Implemented |
| CR-007 | Handover editable and autosaved until submit; latest day/night visible to supervisors | CONFIRMED | `forms.Autosaver`, `views.latestHandovers` | Browser › handover autosave; core › test_schedule_handover | Implemented |
| CR-007a | Incoming handover acknowledgement by receiving operator during a later shift | MERGE / Corrective | `POST /api/operations/handovers/{id}/ack`, `handover_ack` | merged › Handovers (2); Browser › incoming acknowledgement | Implemented |
| CR-007b | Handover prefill from operational context | CONFIRMED | `control_room.handover_prefill` (shift logs, notes, SOP, tasks, calendar, MaintainX WOs, provenance) | final_operational › test_prefill_filters_sites; operational_parity › MaintainXWorkOrders | Implemented (live MX credentials deferred) |
| CR-008 | Tasks with multiple assignees, ETA and progress | CONFIRMED | `validate_board`, `/api/tasks/{id}/progress` | findings › test_cannot_progress_unpublished_task | Implemented |
| CR-009 | One schedule and Job Board; awarded coverage updates the assignment | CONFIRMED | `scheduling.coverage/apply/award` | core › test_coverage_award | Implemented |
| CR-009a | Any employee may apply on the Job Board, subject to approval and eligibility | COMPARE / MERGE | `apply` (policy `coverage_applicant_roles`), award requires operator role | core › test_coverage_award | Implemented (policy U-03) |
| CR-009b | Exactly three operators per published shift | CONFIRMED | `scheduling.validate_shift` (`SLIOPS_SHIFT_OPERATORS=3`) | findings › test_published_shift_requires_three_operators; merged › test_import_rejects_what_it_cannot_map | Implemented |
| CR-009c | No operator or location double-booked across overlapping published shifts | Corrective | `validate_shift` against `shift_assignments` | merged › test_location_cannot_be_double_covered; findings › PostgresConcurrency › test_concurrent_overlapping_shift_publications | Implemented |
| CR-009d | Started shifts cannot be rewritten | Corrective | `records_api.write` | merged › test_started_shift_is_immutable | Implemented (correction workflow U-08) |
| CR-009e | Schedule import from the original WOS CSV, with read-only preview and atomic publish | MERGE / Corrective | `schedule_import.py`, `POST /api/schedule/import` | merged › Schedules (2); Browser › schedule CSV | Implemented (operator rows only, U-07) |
| CR-009f | Calendar and all entry fields in Central time, DST-safe | REVIEW | `core.js` Central helpers, `schedule_import.wall` | Browser (Tokyo browser); merged › DST rejection | Implemented |
| CR-010 | Report against any active site; keep original categories | CONFIRMED | `validate_shift_log` | merged › test_site_scope_matches_corrective_rule | Implemented |
| CR-010a | Shift Log history scoped to assigned sites and times | MERGE / Corrective | `authorization.site_history_allowed` | merged › SiteHistory | Implemented |
| CR-010b | Shift continuity: incoming operator sees recent history at their site | MERGE | Look-back `SLIOPS_SITE_HISTORY_LOOKBACK_HOURS` | merged › ShiftContinuity | Implemented (window U-01) |
| CR-011 | Working Board, MOCs, SOPs, known issues, lessons learned, important dates | CONFIRMED | Board kinds, SOP acknowledgement | Browser navigation; core | Implemented (detailed boards partial) |
| CR-012 | MaintainX discovery, approved site crosswalk, inherited equipment picker | MERGE / Corrective | `maintainx.py`, `/api/operations/assets/{loc}`, `/api/integrations/maintainx`, `manage maintainx-sync` | merged › MaintainX (4); Browser › asset picker and discovery | Implemented (live API not called, U-11) |
| CR-012a | MaintainX work-order sync, freshness and mapped prefill | MERGE | `RESOURCES+=workOrders`, `mapped_work_orders`, `mx_sync_status` | operational_parity › MaintainXWorkOrders | Implemented (live credentials deferred) |
| WF-003 | Temporary workflow delegation with expiry, overlap rejection and revocation | MERGE | `domains/delegation.py`, workflow assignee resolution | operational_parity › Delegation | Implemented |
| WF-001 | Vendor sections 1&5, 2, 3, 4; reviewer then AP | CONFIRMED | `vendors.py` | core › test_vendor_sections | Implemented |
| WF-001a | Structured vendor fields from the original intake | MERGE / Corrective | `vendor_fields.py` (schema_version 2) | findings › test_vendor_structured_fields_validated_on_submit; Browser › vendor autosave | Implemented |
| WF-001b | Independent section versions: contributors don't conflict | MERGE / COMPARE | `section_version` per section, row lock | findings › test_vendor_contributors_edit_different_sections_without_conflict; merged › PostgresVendorConcurrency | Implemented |
| WF-001c | Four distinct contributors; reviewer ≠ AP; approvers don't contribute | CONFIRMED | `SLIOPS_VENDOR_DISTINCT_CONTRIBUTORS=4` | findings › test_vendor_workflow_policy | Implemented |
| WF-001d | Section-level redaction; tax ID restricted to AP | Corrective / COMPARE | `authorization.present` | findings › test_vendor_sections_are_redacted_per_contributor, test_tax_id_restricted_to_ap | Implemented |
| WF-001e | Vendor section autosave | REVIEW | `views.vendorView` + `Autosaver` | findings › test_vendor_autosave_skips_unchanged_values; Browser | Implemented |
| WF-002 | Jordan inventory for discovery; Business Central for eligibility | CONFIRMED | registry + `/api/vendors/bc-lookup` observation adapter (`business_central.py`); no auto-activation | operational_parity › BusinessCentralLookup; completion › registry/erp-evidence | Implemented (live BC credentials deferred, U-12) |
| DOC-001 | Actual PDFs, multiple identity-bound signatures, drawn or saved signature, time stamp | CONFIRMED | `documents.py`, `pdfs.py` | core › test_pdf_multi_signature | Implemented (legal acceptance U-14) |
| DOC-001a | Every historical PDF revision retrievable | REVIEW | `/api/documents/{id}/revisions`, `?revision=` | findings › test_document_revisions_are_retrievable | Implemented |
| DOC-001b | Documents visible to participants and High Admin only | Corrective | `can_read` | merged › test_documents_visible_to_participants_only | Implemented (Legal-wide access U-05) |
| REC-001 | Versioned, searchable Records & Archive | CONFIRMED | `records_api`, keyset pagination | findings › test_records_are_paginated | Implemented |
| REC-002 | Persist before export; hybrid JSON + original/executed PDFs; export outcome | CONFIRMED / REVIEW | `exports`, `export_outcomes` | findings › test_export_outcome_is_recorded | Implemented |
| REC-003 | Closed records can be corrected through an audited reopen | COMPARE / MERGE | `POST /api/records/{id}/reopen` | merged › Reopen (2) | Implemented (roles U-04) |
| AUD-001 | Historized actor actions; High-Admin-only Audit Explorer with filters | CONFIRMED / REVIEW | `audit`, `/api/admin/audit` | findings › test_audit_explorer_filters_and_pages, test_access_denials_are_audited | Implemented |
| IAM-001 | Start Center for all; server-side roles; separate High Admin | CONFIRMED | `context.actor`, `authorization` | security › Security (8) | Implemented (real SSO U-15) |
| IAM-002 | Named managers; vendor isolation; Appgate boundary | CONFIRMED | Enrollment via Administration | — | Deferred to staging configuration |
| UI-001 | SLIOps logo; Modern Light, Dark and Classic Microsoft themes | CONFIRMED | `style.css`, `/api/preferences` | Browser › three appearance modes; core › test_theme_and_form | Implemented |
| LOG-001 | Logistics independent and disabled | CONFIRMED / MERGE | `logistics_enabled: false`; no dependency | — | Implemented (feature deferred) |
| FORM-001 | BOL, JSA Full/Lite and Safe Work Permit only from approved forms | CONFIRMED | `safety_forms.py`, recovered packages in `app/safety_definitions/`, import-recovered drafts; form-specific PDF layouts `bol-v1`/`jsa-full-v1`/`jsa-lite-v1`/`swp-v1` | safety_forms; release_gates › FormSpecificPdf; operational_parity › RecoveredSafety | Implemented (HSE publication gate remains, U-13) |
| VEN-002a | Reviewed registry extract import with dry-run/dedupe | MERGE | `POST /api/vendors/registry/import` | release_gates › RegistryImport; browser_release | Implemented (live extract deferred) |
| DOC-002 | External NDA/MSA signing lifecycle | CONFIRMED | `external_signing.py` invite/OTP/session/remind/revoke/expire/evidence | external_signing; operational_parity › ExternalLifecycle | Implemented (boundary gated) |
| REC-004 | Native historical migration dry-run/apply with reconciliation | MERGE | `domains/migration.py`, `migration_batches`/`migration_rows` | operational_parity › NativeMigration | Implemented (approved export deferred) |
| FORM-002 | Request forms autosave drafts | Corrective | `forms.attachForms` (kind form) | findings › test_idempotent_create | Implemented |

## Engineering requirements

| ID | Requirement | Source | Implementation | Evidence | Status |
|---|---|---|---|---|---|
| ENG-01 | Shared core plus domain modules | MERGE (2.1) | `app/core`, `app/domains` | All suites | Implemented |
| ENG-02 | Versioned, forward-only migrations; in-place upgrade from 2.0, 2.1 and Corrective | MERGE | `core/schema.py` (migrations 1–5) | migration › 3 tests (SQLite; PG when URL set) | Implemented |
| ENG-03 | PostgreSQL connection pool and row-level locking (no global lock) | MERGE (2.1) | `core/db.py` | findings › PostgresConcurrency (4) | Implemented |
| ENG-04 | Notification outbox written with the business change | MERGE (2.1) | `core/notifications.notify` | findings › Notifications (3) | Implemented |
| ENG-05 | Delivery happens outside database transactions, with leases and retry | COMPARE / MERGE | `deliver_batch` claim → send → record | merged › test_delivery_runs_outside_database_transactions, test_expired_claim_is_retried | Implemented |
| ENG-06 | Payload-aware idempotency | COMPARE / MERGE | `core/idempotency.py` | merged › test_payload_aware; findings › test_concurrent_duplicate_submission | Implemented |
| ENG-07 | Per-consumer event receipts, safe against out-of-order commits | MERGE / Corrective | `/api/data/outbox`, `event_receipts` | merged › EventReceipts (2) | Implemented |
| ENG-08 | Tighter resource-level permissions | MERGE / Corrective | `core/authorization.py` | security › test_cross_user_record_access; merged; findings | Implemented |
| ENG-09 | Production CSP browser testing | MERGE (2.1) | `tests/browser_smoke.py` | Browser › no CSP violations | Implemented |
| ENG-10 | Readable, maintainable source | MERGE | black/isort (Python); prettier plus wrapped templates (JS); one-column DDL | Source | Implemented |
| ENG-11 | Errors never surface as tracebacks or blank screens | REVIEW | `main.py` handlers; `showError` | findings › test_malformed_bodies_return_json_errors; security › test_errors_do_not_leak_internals | Implemented |
| ENG-12 | Integrity verification of current state against history | New (merge) | `records.verify_integrity`, `manage verify` | security › test_history_tampering_is_detected | Implemented |
| ENG-13 | Configurable, documented business policies | MERGE | `catalog.Policy`, `.env.example`, Unresolved Register | merged › SiteHistory (policy override) | Implemented |
| ENG-14 | No mock users or fabricated data in production | MERGE | No seed; `bootstrap` only before enrollment; `preflight` | Source review | Implemented |

## Operational completion addendum (this package)

This addendum supersedes conflicting upstream status rows; the original matrix is preserved in `history/upstream-2.2/`.

| Requirement | Current disposition | Evidence |
|---|---|---|
| CR-006a | Superseded in 2.3: an explicit audience is required (see PS-01) | `test_targeted_notice_includes_dual_role_operator_not_unassigned` |
| CR-007b / U-09 | Partial: authorized suggestions and revision references; work orders and unit conditions still manual; acknowledgement requires site intersection | `test_prefill_filters_sites_and_preserves_source_revision`, `test_handover_amendment_after_completion_requires_new_ack_revision` |
| CR-009 / U-10 | Completed vs cancelled shifts; preserves completed historical coverage | `test_completed_shift_retains_historical_site_access`, `test_cancel_future_shift_releases_overlap_but_preserves_history` |
| CR-009e / U-07 | CSV and row-based XLSX operator import; other categories and matrix layouts remain open | `test_xlsx_schedule_preview_and_atomic_publication` |
| REC-003 / U-08 | Immutable original, audited submitted form/handover amendment | `test_form_amendment_preserves_original_and_rejects_unrelated_user` |
| DOC-001 / U-14 | Visual PDF page preview and click placement; live S3/scanner and external signing still open | `test_pdf_preview_authorization_and_dimensions` |
| U-17 | Internal structured request and workflow builder with persistent execution; delegation, escalation, SSE still open | `test_template_permissions_and_branching_run`, `test_workflow_draft_publish_retire_and_invalid_branch`, `test_structured_request_fields_are_validated_and_versioned` |

All new evidence is from SQLite API tests and static JS checks; PostgreSQL and browser acceptance must be rerun for this package.


## 2.3 pre-staging corrections

All 2.3 rows were verified on SQLite and PostgreSQL 16 (98/98), and where marked, in Chromium with the production CSP. Browser evidence names refer to checks in `tests/browser_features.py`.

| ID | Requirement | Implementation | Evidence | Status |
|---|---|---|---|---|
| PS-01 | Mandatory notices require an explicit audience: selected operators, or all operators | `control_room.validate_notice_audience`, `notice_recipients`; note editor audience controls | prestaging › NoticeAudience (5); browser › notice audience | Implemented |
| PS-02 | Explicit, recorded confirmation before publishing to all operators | `confirm_all_operators` required at each publication; `all_operators_confirmed_by/at` stored | prestaging › test_all_operators_requires_confirmation; browser › notice audience | Implemented |
| PS-03 | New operators inherit only all-operator notices (targeting defect fixed) | `identity.user_save` uses `notice_recipients` | prestaging › test_new_operator_inherits_only_all_operator_notices | Implemented |
| PS-04 | Configurable role assignment: first qualified responder, designated individual, all required approvers | `workflows.role_assignment`, `assigned`, `advance`; builder controls; `SLIOPS_WORKFLOW_ROLE_POLICY` | prestaging › WorkflowAssignment (7); browser › designated individual | Implemented |
| PS-05 | Unauthorized workflow actions rejected | Assignee, role, revision, state and visibility checks | prestaging › UnauthorizedWorkflowActions | Implemented |
| PS-06 | Duplicate submissions (workflow start/advance, vendor, documents) | Payload-aware idempotency keys | prestaging › DuplicateSubmissions (2) | Implemented |
| PS-07 | Interrupted saves: lost response after commit, mid-transaction failure | Idempotent retry; atomic transactions; autosave reports instead of throwing | prestaging › InterruptedSaves (2); browser › interrupted autosave | Implemented (defect fixed) |
| PS-08 | Revision-specific handover acknowledgements preserved | `handover_ack` append-only per revision | prestaging › test_acknowledgements_stay_revision_specific | Implemented |
| PS-09 | Historical shift states kept; no unsupported reclassification | `legacy_review`, preflight REVIEW lines; lifecycle only from published | prestaging › HistoricalShiftStates | Implemented |
| PS-10 | Browser regression tests for the operational features in the automated suite | `tests/browser_features.py` (8 checks) | `TEST-RESULTS-BROWSER-FEATURES.txt` | Implemented |
| PS-11 | Consistent formatting and lint gates | Ruff (Python), Prettier + ESLint (JS), `deploy/lint.sh` | `LINT-RESULTS.txt` | Implemented |
| PS-12 | Dependency security scanning; vulnerable pins upgraded | `deploy/security-scan.sh`; FastAPI 0.166, Starlette 1.10, pypdf 6.21.4, PyJWT 2.15.1, Uvicorn 0.56 | `DEPENDENCY-AUDIT-*.json` (0 findings) | Implemented |
| PS-13 | Isolated staging guide, environment, acceptance checklist, rollback | `STAGING-DEPLOYMENT.md`, `deploy/.env.example`, `ACCEPTANCE-CHECKLIST.md`, `ROLLBACK.md` | Document review | Implemented |
| PS-14 | Logistics disabled; live EC2 untouched | No logistics code paths enabled; no remote access performed | Checklist F2 | Implemented |
