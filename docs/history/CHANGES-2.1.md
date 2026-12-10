# SLIOps 2.1: corrective engineering release

This release responds point by point to the SLIOps 2.0 self-review. It keeps everything that review said to keep: the V3 design, the three appearance modes, unified record history, hybrid storage, separate logistics, operator-only acknowledgements and a single deployed application. It rebuilds the implementation underneath.

**Disposition: still isolated staging only.** It is a stronger foundation, not an employee rollout. The open items at the bottom need inputs that only Streamline can supply.

## Verification

| Check | Result |
|---|---|
| Automated tests, SQLite | 33 run, 29 pass, 4 PostgreSQL-only tests skipped |
| Automated tests, **real PostgreSQL 16** | **33 / 33 pass**, including 4 concurrency tests |
| Upgrade of a database created by the 2.0 build | Passes on both engines (`tests/test_migration.py`) |
| Chromium end-to-end (`tests/browser_smoke.py`) | 10 / 10 checks pass with the **production CSP** served, browser set to Asia/Tokyo |
| Real AuthBridge / SSO, Appgate, S3, ClamAV | Not available here; still required on staging |

Run them with `deploy/prepare.sh`. Set `SLIOPS_TEST_DATABASE_URL` to also run against a disposable PostgreSQL database.

## The six reproduced defects

| Finding in 2.0 | 2.1 behaviour | Test |
|---|---|---|
| Publishing a shift with only one operator was accepted | A shift can't be published with fewer than `SLIOPS_MIN_SHIFT_OPERATORS` operators (default 3). Drafts can be partial, so schedules can be built up. | `test_published_shift_requires_three_operators` |
| Assignees could open another employee's unpublished draft | Drafts are private to their author, plus supervisors for operational drafts. Assignees see a record from the moment it is released. Earlier draft revisions stay hidden in history. No notification is sent for a draft. | `test_assignee_cannot_read_unpublished_draft` |
| A task that was never published could be completed | Tasks follow draft → active → closed. Progress is accepted only on active tasks, and a closed task is final. | `test_cannot_progress_unpublished_task` |
| Malformed signer data crashed the backend | Signer fields are type-checked before any PDF work, so bad input returns a clear 422. A global handler means no request ever returns a traceback or a blank page; unexpected errors carry a reference ID. | `test_malformed_signers_are_rejected_cleanly`, `test_malformed_bodies_return_json_errors` |
| The employee directory exposed everyone's privileged roles | The directory shows name, email and `assignable_as`, which is limited to operator, vendor reviewer and AP. Full roles are only returned by `/api/admin/users`, which requires High Administrator. | `test_directory_does_not_expose_privileged_roles` |
| One person could be assigned every vendor section | The vendor policy is enforced: reviewer ≠ AP, approvers can't request the vendor or contribute sections, and the sections need at least `SLIOPS_VENDOR_MIN_CONTRIBUTORS` people (default 2). | `test_vendor_workflow_policy` |

## Other review findings

| Finding | Resolution |
|---|---|
| Vendor contributors could read the whole case | `authorization.present()` redacts other contributors' sections in the record view, the record list and history. Only the requester, the approvers and administrators can export a vendor case. |
| Record permissions too broad or inconsistent | All read rules now live in `app/core/authorization.py`. Task and Shift Log assignees must have operations access. Coverage is visible to operations staff only. Denied access to a real record returns 404 and is written to the audit log as `access.denied`. |
| Handover autosave silently skipped while another save ran | New `Autosaver` component that queues edits: typing during a save triggers another save, and nothing is dropped. Submitting flushes the pending save first. Closing the dialog or leaving the page also flushes or warns. The browser test types during a save and checks the server copy. |
| Vendor drafts needed manual saving | Vendor sections autosave the same way. A save with no change creates no new revision. |
| Calendar used the browser's time zone | Everything shown or entered is Central, including DST handling (`fromCentralInput` / `toCentralInput`). This is checked from a browser set to Tokyo. |
| Polling updated only the notification counters | `/api/sync` returns a change marker. The workspace refreshes itself. If a dialog is open, a "Refresh now" banner appears instead, so the screen never re-renders under someone who is typing. |
| Records capped at 1,000 without pagination | `/api/records` uses keyset (cursor) pagination with permission filtering. The browser loads page by page. |
| Historical PDF revisions not retrievable | `/api/documents/{id}/revisions` lists every revision with signer state and SHA-256. `/api/documents/{id}/pdf?revision=n` returns those exact bytes, verified by hash, and each download is audited. |
| One global PostgreSQL write lock | Removed. Records being changed are locked with `SELECT … FOR UPDATE`. Rules that span records take narrowly named locks: the schedule, one handover per operator per shift, coverage per shift, the location registry, and each user. Connections come from a `psycopg_pool` pool. A test proves that a write to one record finishes while another record is locked. |
| Everything stored as JSON in one `records` table | `records` remains the system of record for history. Relational projection tables with real foreign keys are maintained in the same transaction: `shift_assignments`, `record_assignees`, `vendor_sections`, `document_signers`. Schedule overlap and "who is on shift now" are plain SQL against `shift_assignments`. |
| No duplicate-submission protection | `Idempotency-Key` on creates and submits. A retry or double submit returns the first response. Concurrent duplicates on PostgreSQL resolve to one record (tested). |
| Notifications only polled, with no delivery service | Transactional outbox: notification and outbox rows commit or roll back with the business change. `sliops-v2-notify.service` delivers email or Teams with exponential backoff and retry limits, recording status and errors per attempt. Deduplication keys stop repeat notifications. Mandatory notices stay separate and operator-only. |
| Export outcomes not tracked | `export_outcomes` (append-only) stores the rendered bytes' SHA-256 and size for each authorized export. Failures are written to the audit log. |
| Audit Explorer lacked filters and pagination | Filters for actor, action prefix and target, with "Load more" keyset paging. Access denials and export failures are now audited. |
| Schema changes had no versioning | `schema_migrations` with forward-only steps. A 2.0 database upgrades in place. |
| Monolithic, compressed code (lines over 1,400 characters) | See the structure below. All Python is formatted normally. The frontend went from one 84-line file to six ES modules. |

## New structure

```
app/
  main.py            composition, security headers, error handling
  catalog.py         reference data + Policy (env-configurable workflow rules)
  core/              shared platform services
    db.py            pool, transactions, row/named locks
    schema.py        versioned migrations
    records.py       record service, revisions, events, projections, pagination
    authorization.py read rules, redaction, directory
    notifications.py notify(), outbox, delivery worker
    idempotency.py   duplicate-submission protection
    context.py       identity resolution, shared lookups
    validation.py    input validators
  domains/           one module per business area
    control_room.py  scheduling.py  vendors.py  documents.py
    forms.py  identity.py  data.py  records_api.py (state machine)
web/js/
  core.js            state, API client, Central-time helpers
  components.js      table, badges, fields, dialog, Autosaver, feedback
  forms.js           record editor + shared payload collection
  views.js           one function per page + record views
  actions.js         action handlers keyed by data-act
  main.js            boot, sync, global controls
```

The review's full component library (record editor, user and location selectors, and so on as standalone components) is only partly done. `components.js` and `forms.js` hold the shared primitives, but pages are still template functions rather than framework components. Converting them is straightforward but not urgent.

## Deliberate behaviour changes to review

- Only operators can apply for coverage. In 2.0 any employee could apply.
- Job Board moved under Operations in the navigation, since it's for operations staff only.
- Task, Working Board and Ops Calendar assignees must have an operations role.
- A released record can't go back to draft, and closed records are final. Ask if supervisors need a "reopen" action.
- `/api/records` and `/api/admin/audit` now return `{items, next_cursor}` / `{items, next}` instead of a bare list.

## Still open (needs Streamline input or systems)

| Item | What's needed |
|---|---|
| BOL, JSA Full/Lite, Safe Work Permits | The exact approved forms. They remain deliberately disabled. |
| Versioned document template registry | The approved layouts (handover report, BOL…). Exports already record `renderer` and data revision. |
| MaintainX sync and equipment inheritance | API credentials and the approved asset hierarchy |
| Vendor registry and section fields | Jordan's registry, the exact section fields, and confirmation of the default vendor policy from Rebekah and AP |
| Schedule import | The current rota export |
| Handover incoming acknowledgement and prefill | Confirm the rules: who acknowledges, and which records prefill |
| Workflow builder, delegation | Product decision on scope |
| NDA/MSA external signing | Legal decision on external signers and OTP |
| Real SSO, Appgate, S3, ClamAV, Cyber review | Staging environment access |
| Semantic/knowledge/predictive layers (UNS, RAG, features) | After the operational core is accepted. Projections and the versioned event feed are the base. |

## Node vs Python

The review questioned the earlier switch from Node/PM2 to Python/FastAPI. 2.1 stays on Python because the backend is now tested in depth (including PostgreSQL concurrency), and rewriting it would discard that. The service runs under its own systemd unit alongside PM2 without touching it. If keeping a single Node runtime on the EC2 host is a hard requirement, decide that before more features are built: the module boundaries above would carry over directly to a Fastify port.
