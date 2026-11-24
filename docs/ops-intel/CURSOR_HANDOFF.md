# CURSOR HANDOFF — WOS Control Room, Logistics, Identity, Legal Signing
Release type: P0 remediation + staged operational expansion
Production status: **NO-GO until verified**
Source: `SLIOps-main (1).zip` is an older main snapshot (migrations 001–014), not the last onboarding candidate. This kit may be used as a patch source; do **not** deploy its entire contents over newer work.

## Merge approach and critical safeguards

1. Use newest canonical `onboarding/2026-10-pre-onboarding` working tree including mandatory NDA/MSA Fill → Review → Sign, security remediation, WOS-100 simplified builder and CR `015` migrations. If absent locally, compare GitHub release lines and find actual trusted live SHA. Never switch production to old `main`.
2. Create a NEW branch `fix/wos-ops-onboarding-control-room-2026-11-23` from the canonical branch and preserve later modifications. Cherry-pick or port just this kit's new `ops-intel` files, additive migration (check existing migration IDs for collision), `ops-logistics*` front end, and RBAC diagnostics. Use three-way reconciliation for changed `hub/routes.js`, `api/maintainx.js`, `index.html`, `package.json`, `rbac/routes.js`. Do not overwrite these files wholesale from this old upload.
3. Preserve production AuthBridge/Entra identity, server-only authorization, WOS PostgreSQL authoritative workflow state, existing MaintainX work order model, `cr_*` data model and user management. Do not add demo mode, seeded fake users/stations, mock API or test-only routes in production.
4. No production deploy/push, schema migration, email send, role elevation, legal execution, or OT write without explicit authorization and captured go/no-go evidence.

## P0-A — Control Room bootstrap, data integrity (must precede all UI changes)

- Confirm actual live code SHA, schema migrations, station and unit records, role grants, and real `HUB_STORE_MODE`/`CONTROL_ROOM_STORE` selection via EC2 SSM, not direct SSH.
- `015_control_room.sql` creates `cr_stations`, `cr_units`, `cr_shifts`, `cr_tasks`, `cr_handovers`, `cr_schedule_assignments`, etc. but **does not insert stations/units**. Use the verified `docs/control-room/control-room-production-bootstrap.md` from the Control Room branch, replacing example station names with real sites under an admin-controlled transaction. Never seed fake `Main Station` / `Unit 1`.
- After `015`, verify real active stations, unit catalog and `GET /hub/control-room/meta`, `GET /hub/control-room/current`, `GET /hub/control-room/tasks` for a real provisioned operator. Distinguish `{needs_bootstrap:true}` from empty tasks.
- Make Current Shift GET read-only. Start shift/assign operator via authorized explicit POST. Eliminate auto-create shift when user merely opens dashboard.
- Make all station mutations fail closed when station missing/inactive; scope by explicit station allowlist when Operations defines the policy. Avoid implicit first-station assignment of unrelated personnel. Preserve server authorization.
- Log bootstrap status in admin UI with a **real** station setup assistant and station-level validation, not a generic blank screen.

## P0-B — RBAC and manager access

- Reproduce with three approved, real manager accounts under their own AuthBridge sessions. Record identity email, `GET /me` permissions, `user_roles` role keys, control-room capability grants, `/hub/rbac/users/:email/access` (this kit), and visible nav/HTTP response for Administration.
- Distinguish **workflow role** `manager` from **portal permission** `admin`/`hub_admin`. No automatic global admin elevation from a workflow role. Implement one canonical effective permission resolver with revocation/refresh semantics for both API routes and navbar, or reconcile the approved explicit portal grants into the authoritative store.
- Define approved scope: operator pack = view/log/ack/handover/task/board/schedule-view; supervisor = operator + schedule-manage/supervisor; manager = supervisor and explicit designated administration capabilities (user/role write ONLY if approved). AuthBridge authenticates identity; WOS authorizes.
- After role save, reload effective grants; invalidate stale cached permission state on affected browser/session. Display the difference between access denied, role grant absent, and station not configured. Save role changes atomically and audit actor/target/old/new values. Prove revocation takes effect without relying on client tab hiding.
- Test each real permission matrix cell server-side: unauthenticated 401, operator forbidden writes 403, supervisor authorized schedule/ops actions, manager approved admin path, revoked user loses access, bootstrap cannot be removed accidentally.

## P1 — Control Room functional parity, using WOS shell styling

Build the seven features *inside the existing Control Room*, retaining WOS Modern Glass and Classic 99 styling. Do not ship the user-provided standalone `window.storage` HTML as production UI.

| Requested screen | Production behavior / acceptance |
| --- | --- |
| Shift Log | Structured station, shift, customer, unit, event time, category, priority, summary, long details, acknowledgements, recent entries, filtering and permission-scoped operator identity from session (not arbitrary Select name). |
| Working Board | Persistent flagged issues with owner, status, priority, related shift log, MaintainX asset and WO crosslinks; acknowledge/resolve audit, pinned priorities. |
| Station Handovers | Draft from open tasks, unresolved issues and important logs, paper handover upload to S3, immutable attachment digest and original filename, preview/download with access checks, signed recipient acknowledgement, carryover actions. |
| Operator Tasks | Assignment, due time, state transitions, recurrence, supervisor reassignment and escalation, unified My Tasks feed via references to cr_tasks (do not duplicate). Distinguish legitimately empty tasks from missing tables. |
| SOPs | Versioned SOP library, access-controlled uploads, categories, effective date, acknowledgement policy, search and retired version visibility. Never represent an unpublished SOP as approved. |
| Ops Calendar | Station-local timezone, shift templates, day/week roster, holidays, coverage gaps, rest/overlap warnings, shift swap request → acceptance → supervisor approval → atomic swap; keep original and final audited state. |
| Supervisor Dashboard | Coverage, shift exceptions, unacknowledged critical logs, overdue tasks, open MaintainX work orders, handover status, repeated issues, aging and exportable weekly hours. |

Match user's shift-log category values: `Ops Preventable`, `Non-Prev SD`, `Field Note`, `Customer Note`, `Work Order`, `Shift Change`. Add `cr_log_categories` stable keys/display names, per-station or global admin configuration, and safe migration/backfill mapping from existing `cr_shift_logs.category` CHECK values. Operators choose category at entry creation; supervisors administer catalog. Do not simply remove DB constraints and accept arbitrary user input.

Use `cr_` tables and existing API resource checks, not an independent Control Room database. Add per-entity audit and replay-safe handover acknowledgements; enforce concurrency by explicit revision or row lock. Use S3 upload path already approved in WOS. Require file size/type checks, malware scan policy, content hash, owner/station scope and retention.

## P1 — Logistics first-class module integration

This kit implements a first usable planning slice. Port it to current branch; wire its roster to the same workforce schedule and expose the panel within Operations. Reconcile `ops_log_assignments` with `cr_schedule_assignments` so there is exactly one approved source for personnel assignments, not two competing calendars.

- Approved ingestion: `Excel/CSV site readings -> schema validation -> PostgreSQL source-versioned observations -> explainable risk -> supervisor-reviewed weekly delivery plan -> driver/operator scheduling -> published export`. Do not read mutable file paths as a live interface.
- The uploaded logistics HTML has no JavaScript; this kit supplies a working importer, plan API and WOS UI instead of copying its inert page.
- Input mapping in this kit recognizes explicit aliases for site, chemical, tank capacity, current volume, daily usage, measurement date, state, lat/long and customer. Actual `all_data.csv` / XLSX schema was NOT supplied: inspect the real approved workbook and add a versioned mapping before enabling automated scheduled ingestion. A missing or invalid data field must fail validation and not be guessed.
- Products: distinct `N100`, `S200`, `S300`, `PC`, `MEDIA`. Quantities in tote, pallet, or gallon with no implied conversion. Confirm approved truck compartment/capacity, compatibility rules and operational loadout sizing with the manager before enabling automatic load limits or route recommendations.
- Driver auto-tagging: use approved service-date `driver` role on the source calendar, verify provisioned directory identity for manual roster edits, and freeze driver roster at publication. There are NO fabricated names/automatic driver guesses. Alert missing driver before publish; support multiple assigned drivers with source indicators.
- Publication: immutable versioned manifest; supervisor review and deliberate action; generated Excel schedule and email **draft only**. Add authorized delivery service with dedupe/outbox, recipient lists and delivery audit after user acceptance; never send silently.
- Add site-to-Ignition/MaintainX ID crosswalk with asset identifiers, location and time zone. If Ignition is used, use a read-only trusted gateway, Named Queries with parameterization, scheduled export, and bounded refresh. Record ingestion provenance, timestamps, errors and stale state. Do not write process setpoints, telemetry or alarms back to OT. Begin with CSV intake while rights/access are formalized.
- Later route/mapping module can use actual coordinates and validated routing services; manual planning remains authoritative until Operations approves optimization.

## P1 — Workflow builder simplification

WOS-100's `hub-workflow-simple-builder.js` is present in this zip but may not be merged into production. Keep it as default when validated. Redesign the designer around a readable ordered sequence:

`Start → Fill (assignee + form) → Review (approver) → Sign (recipient + document) → Notify/Complete`.

Use step cards with plain-language titles, a detail panel with required configuration only, visible assignee and condition branches, drag reorder, published-vs-draft distinction, validation before publishing and an understandable preview of who receives what. Keep the graph canvas optional advanced mode. Preserve existing workflow engine and authorization; never add another engine to solve UI complexity. Test by having a new supervisor create one real nonexecuting draft without technical help.

## P0-C — NDA/MSA legal signature

Legal electronic signing is a launch blocker separate from operational acknowledgements. Verify approved contract document/version and authorized signer sequence. Implement or integrate approved legally binding signing provider, including:

- clear e-sign consent and intent, authenticated/verified party, exact document presented and version reference,
- non-bypassable Fill→Review→Sign transitions and server-side signer/role authorization,
- timestamped final signed PDF (not just HTML or form state), cryptographic hash, tamper-evident audit and certificate evidence,
- replay protection, immutable signed document archive and scoped download, dual-party countersign when needed,
- email/receipt delivery and retention policy, counsel validation and approved signing policies.

Do not label the existing `hub.js` `confirm('electronic signature')` acknowledgement or action-link canvas signature as a completed legal NDA/MSA. Do not enable production NDA/MSA legal signing until counsel/compliance accepts evidence and real-role tests pass.

## P2 — Explainable intelligence and Apache KIE

Start deterministic, cheap and auditable: inventory depletion (reported volume/usage), stale measurement, repeated event matching by station+unit+category over an approved window, task carryover/overdue warnings, shift coverage conflict, missing driver, and maintenance crosswalk. Every alert needs data source, time, calculation, explanation, freshness and accountable follow-up. Never show inferred risk as a SCADA alarm.

Apache KIE is a relevant future integration, particularly Drools/DMN for approved business decisions and possibly OptaPlanner-style constraint optimization. It brings a Java ecosystem and its own deployment/operational burden; *do not replace WOS workflow engine with KIE or deploy a rule engine before baseline records and approvals work*. After rule behavior is stable, create an isolated, read-only pilot for one reviewed DMN: logistics reorder recommendation or shift conflict. Version rule sets; compare outputs against deterministic baseline; use a bounded adapter with explicit approval before task/action dispatch; isolate OT.

## Acceptance gates, in order

1. Source lineage baseline SHA and delta verified.
2. All schema migrations recorded and `cr_stations` active real values, no fake seeds.
3. Role preview and actual sessions for employee, operator, supervisor, three managers and bootstrap admin; both UI and API permissions correct.
4. Seven Control Room tabs correctly accessible; no prompt() driven core workflows; empty/bootstrapped/error states distinct.
5. Operator logs with every approved category; DB persistence, filters, audit and ack.
6. Task creation/assignment/completion, shift swap, calendar, handover upload + acknowledgement and shared My Tasks with concurrency tests.
7. Import real approved CSV; explicit reconciliation to Ignition; detect and quarantine missing data, no OT writes.
8. Day-by-day schedule published with actual driver tags; exported N100/S300/PC/Media totals traceable to source stops and units.
9. NDA/MSA legal-signature final PDF and independent audit verified with counsel.
10. WOS-100 nontechnical workflow designer task-based usability tests.
11. PostgreSQL integration tests + AuthBridge real-session tests + permission negative tests + E2E visual desktop/mobile; host SSM health, audit/rollback plan.
12. Security/legal/Operations signoff, then production release via approved process. Remain **NO-GO** until all mandatory gates pass.

## MSI PowerShell / AWS SSM: read-only discovery

Use user's existing AWS SSO profile on MSI and their already-configured SSM access. Do not invent instance ID or commands requiring direct SSH:

```powershell
aws sso login --profile streamline
aws sts get-caller-identity --profile streamline
aws ec2 describe-instances --profile streamline --region us-east-1 --filters 'Name=instance-state-name,Values=running' --query 'Reservations[].Instances[].[InstanceId,PrivateIpAddress,Tags[?Key==`Name`].Value|[0]]' --output table
# Select the VERIFIED WOS EC2 instance ID from the output above.
aws ssm start-session --profile streamline --region us-east-1 --target <VERIFIED_INSTANCE_ID>
```

Only after confirming region/account/instance, inspect production SHA and run the read-only preflight. Adapt the deployment path to actual host; previous sessions used `/opt/wos/app`, not guaranteed current.

```bash
pwd
cd /opt/wos/app
pwd
git rev-parse HEAD
git status --short
node --version
node scripts/ops/readiness.js   # only after candidate patch files are deployed; read-only
```

For the current production branch *before* copying this kit, safely query the DB using existing approved administration tooling or existing `/hub/control-room/meta` route; do not run `db:migrate` in live without the release approval.
