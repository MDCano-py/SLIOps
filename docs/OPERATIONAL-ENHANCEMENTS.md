# SLIOps 2.3 operational enhancements — release gate

## Disposition
This is a direct extension of the supplied 2.3 Staging Candidate, not a separate application or architectural rewrite. It adds deterministic, record-backed discovery and evidence capture. It is **not approved for production or employee use**. Before using this package on EC2, repeat the pinned-dependency CI checks; then deploy only to isolated staging and complete acceptance. The original 2.3 reports and raw logs describe the upstream archive, not these changes.

## Delivered
| Capability | Scope |
|---|---|
| Workspace briefing | Upcoming assigned shifts and overdue assigned work, derived from the currently loaded authorized records; not a complete enterprise KPI. |
| Search | Server-side, paginated title/ID/type and Shift Log content discovery with existing record authorization and notice gate. Each request scans a bounded page; results are not a full-text index. Private vendor fields, arbitrary form content and PDF contents are not searched. |
| Site/asset history | Existing canonical site registry, latest MaintainX snapshot and authorized non-draft Shift Log records. Asset filter and paging; no inference of live equipment condition, no MaintainX work order integration. |
| Integration status | Supervisor/admin-only snapshot timestamp, data age, configured external notification channels, aggregate outbox state and honest non-integrated status. Not a live connection or worker heartbeat check. |
| Feedback | Persisted record with idempotent creation, author/high-admin access, in-app notification to enrolled high admins. No external message, no arbitrary diagnostic capture. |
| Decisions and outcomes | Explicit observation, decision, reason, expected outcome, pinned operational source ID/revision and timestamp, then a separately historized outcome and evidence reference. Visibility requires current and pinned source access; the operator notice gate remains enforced. Only the decision owner or authorized operations manager can close an outcome. This is a human-authored evidence model, not an AI recommendation or verified sensor reading. |
| Deployment hardening | Runtime grant SQL guarded by staging database name and role constraints, runtime-only verify script, documented first-install rollback and restore ordering correction. SQL requires DBA verification. |

No new migrations or tables: new record kinds reuse the existing records, immutable revisions, audit and event service. The `feedback` and `decision_evidence` record types have dedicated endpoints; the generic record editor does not permit arbitrary creation or modification. Existing database migrations 1–3 are unchanged. No live integration, employee data, external notifications, AI services or logistics capability has been activated.

## Validation (current artifact)
- Original 2.3 local baseline: 98 tests, 93 passed, 5 PostgreSQL-only skipped.
- Expanded local suite: 104 tests, 99 passed, 5 PostgreSQL-only skipped; six new discovery/evidence tests passed.
- New tests cover unauthorized site history, private feedback, idempotency, high-admin feedback notification, decision source revision and outcome history, mandatory notice gate, tax-ID exclusion and truthful integration status.
- Python compilation, JavaScript syntax (`node --check`), and shell syntax for runtime verification passed.
- Two browser probes added to `tests/browser_features.py` (feedback/search, site/health). The existing smoke suite could not navigate to its test origin: Chromium `net::ERR_BLOCKED_BY_ADMINISTRATOR`. Neither new probe nor the full post-change browser suite is verified here.
- Local Python 3.13 with installed FastAPI 0.128.2, Starlette 0.50.0, pypdf 5.9.0, PyJWT 2.13.0 differs from the pinned 2.3 dependencies; no dependency changes were made. PostgreSQL/psycopg, Ruff, Prettier and ESLint were not available in this environment. Formatting/lint, pinned dependency security scan, PostgreSQL and browser gates are outstanding. The upstream zero-vulnerability claim is historical, not a current scan result.
- No real AuthBridge, Appgate, EC2, S3, malware scanner, MaintainX or employee workflows were accessed.

Expected CI after this change: 104 API tests (99 pass + 5 PG-only skip on SQLite; 104 expected on PostgreSQL, not verified); 11 smoke and 10 feature browser checks (expected, not verified). Run `npm ci`, install the pinned dev dependencies, format/lint the touched files and run `deploy/test-all.sh` on a dedicated disposable local test database; run `deploy/security-scan.sh` on the deployment date. Review every failure and do not promote unless gates pass.

## Operational finish line (do not confuse with staging)
| Area | Remaining work / acceptance |
|---|---|
| BOL / JSA Full / JSA Lite / Safe Work Permit | Original definition recovery is incomplete; HSE and transport approved layout, hazard/conditional logic, signatures and record/export lifecycle required. Remain disabled. |
| External NDA/MSA | Legal-approved external identity verification, signature invitation, evidence and lifecycle. Internal PDF signing exists. |
| Vendor registry | Real Jordan registry, BC verification and legal routing. No automatic activation. |
| Scheduling | Real production roster validation and non-operator categories including drivers; Excel is row-per-assignment only. |
| Control Room | Live MaintainX sync, approved site mappings, work orders, comprehensive supervisor reporting, validate handover prefill and shift coverage in real usage. |
| Workflow/notifications | Shared delegation/escalation, recovery from departed or revoked assignee, actual delivery approval. |
| Historical data | Selective import with mapping and reconciliation; no legacy database migration supplied. |
| Records | Approved layout/version registry beyond generic PDF renderer, retention and document integrity acceptance. |
| User experience | Mobile/accessibility and all new UI tests; existing workspace still loads up to 20,000 records per refresh. Discovery reduces reliance on the archive filter but does not remove that legacy-in-clean-build performance concern. |
| Intelligence | Basic briefing/overdue work only; complete exception aggregation, decision evidence links beyond one operational source, data quality monitoring, KPI definitions and scalable query plans remain. No RAG/ML/NN or live UNS publication; service identities and governance remain to be implemented. |
| Logistics | Explicitly deferred; not a prerequisite for operations. |

## EC2 plan
1. Freeze this branch/ZIP in the single private repository. Verify checksum, dependencies, lint, PostgreSQL and Chromium in CI. Do not run destructive test suites on the EC2 runtime database.
2. In parallel provision the approved isolated staging infrastructure from STAGING-DEPLOYMENT.md. Use a new database and S3 boundary, approved staging hostname, AuthBridge client, verified subjects and Appgate policy. Keep existing WOS intact. No production credentials in test scripts.
3. Install only after CI gates pass. Apply schema with schema owner, review and execute guarded runtime-grant script, verify actual runtime-role restrictions and run runtime preflight. Keep logistics and unapproved channels off.
4. Complete original acceptance checklist plus search/feedback/evidence negative paths, actual schedule and authorized asset checks. Correct defects on the same repository. No employee rollout until the agreed operational scope and HSE/Legal/Cyber gates are satisfied. A staging installation is not an employee release.

## Independent implementation choices
Search excludes all private structured form content and documents; asset timeline is Shift Log-only; feedback visibility is author/high-admin and notifications are in-app only; decision evidence inherits current and historical source access and requires explicit text evidence; decisions are closed rather than silently edited. No new AI models or control-plane actions. These defaults require Operations and Cyber review. Existing policy choices in the upstream unresolved register remain unchanged.
