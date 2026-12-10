# Requirements traceability matrix: SLIOps unified build (2.2)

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
| CR-007b | Handover prefill from operational context | CONFIRMED | — | — | Deferred (U-09) |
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
| WF-001 | Vendor sections 1&5, 2, 3, 4; reviewer then AP | CONFIRMED | `vendors.py` | core › test_vendor_sections | Implemented |
| WF-001a | Structured vendor fields from the original intake | MERGE / Corrective | `vendor_fields.py` (schema_version 2) | findings › test_vendor_structured_fields_validated_on_submit; Browser › vendor autosave | Implemented |
| WF-001b | Independent section versions: contributors don't conflict | MERGE / COMPARE | `section_version` per section, row lock | findings › test_vendor_contributors_edit_different_sections_without_conflict; merged › PostgresVendorConcurrency | Implemented |
| WF-001c | Four distinct contributors; reviewer ≠ AP; approvers don't contribute | CONFIRMED | `SLIOPS_VENDOR_DISTINCT_CONTRIBUTORS=4` | findings › test_vendor_workflow_policy | Implemented |
| WF-001d | Section-level redaction; tax ID restricted to AP | Corrective / COMPARE | `authorization.present` | findings › test_vendor_sections_are_redacted_per_contributor, test_tax_id_restricted_to_ap | Implemented |
| WF-001e | Vendor section autosave | REVIEW | `views.vendorView` + `Autosaver` | findings › test_vendor_autosave_skips_unchanged_values; Browser | Implemented |
| WF-002 | Jordan inventory for discovery; Business Central for eligibility | CONFIRMED | `erp_status: unverified` placeholder | — | Deferred (U-12) |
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
| FORM-001 | BOL, JSA Full/Lite and Safe Work Permit only from approved forms | CONFIRMED | `PENDING_FORMS`; `SOURCE-FORM-INVENTORY.md` | core › test_theme_and_form (rejection) | Deferred (U-13) |
| FORM-002 | Request forms autosave drafts | Corrective | `forms.attachForms` (kind form) | findings › test_idempotent_create | Implemented |

## Engineering requirements

| ID | Requirement | Source | Implementation | Evidence | Status |
|---|---|---|---|---|---|
| ENG-01 | Shared core plus domain modules | MERGE (2.1) | `app/core`, `app/domains` | All suites | Implemented |
| ENG-02 | Versioned, forward-only migrations; in-place upgrade from 2.0, 2.1 and Corrective | MERGE | `core/schema.py` (migrations 1–3) | migration › 2 tests, both engines | Implemented |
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
