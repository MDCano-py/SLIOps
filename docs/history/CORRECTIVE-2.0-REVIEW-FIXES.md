# SLIOps 2.0 — corrective engineering release

**Disposition: isolated EC2 staging only. Not authorized for employee rollout.**

This release replaces the previous *clean operational build* as the development baseline. It is not RC2, a patch-only distribution, a legacy frontend or a mockup. No production data, credentials or test accounts are included. No remote infrastructure was changed.

## Review findings addressed

| Original finding | Corrective implementation | Evidence |
|---|---|---|
| One operator could publish a shift | Exactly three distinct active operators, unique location assignments, overlap checks, immutable started-shift assignments | API regression tests |
| Assignees could read unpublished drafts | Draft ACL precedes audience membership; owner and authorized administrators/supervisors only | API regression tests |
| Unpublished tasks could be completed | Progress requires a published/submitted task | API regression tests |
| Malformed signer fields caused exceptions | Strict signer object shape and PDF geometry validation | API regression tests |
| Full privileged role directory exposed | Only high admins receive full role membership; employee pickers expose limited role eligibility | API regression tests |
| All vendor sections could belong to one employee | Four distinct contributors, separately versioned sections and distinct reviewer/AP | API regression tests |
| Other vendor sections leaked | Server-side section projection applied to record listing, detail, history, export and mutation responses; tax ID restricted from non-AP reviewer | API regression tests (section redaction) |
| Inconsistent site record access | Site-history read policy uses assigned location/time; cross-location submission remains allowed | API regression tests |
| Global PostgreSQL write lock | Connection pool, row locks, optimistic revisions and narrower schedule/notice/location/idempotency locks | Source inspection; PostgreSQL execution pending |
| Generic records as only domain model | Transactional relational indexes for assignments, locations, vendor sections and signature fields, with keys and referential constraints | SQLite integration tests; current payloads remain JSON; full normalization outstanding |
| Handover autosave skipped busy writes | Serialized autosave, retry/error states, flush on close and submit, unsaved-change warning | Form autosave Chromium smoke; interrupted handover network tests outstanding |
| Vendor draft autosave absent | Per-section versioning and serialized autosave, source-grounded structured field contract | API section-version tests; browser multi-user acceptance pending |
| Duplicate submissions | Actor-scoped request keys for generic record creation, revision checks for edits | API regression tests; dedicated create endpoints not universally idempotent |
| Inconsistent browser/Central timezone | Central wall-time entry and calendar boundaries; ambiguous/nonexistent local times rejected | Calendar browser smoke; DST boundary acceptance pending |
| Unpaged list and audit | Keyset cursors, audit actor/action filters, frontend paged retrieval | API regression tests; large-history UI virtualization not implemented |
| Historical PDFs inaccessible | Authorized revision-specific PDF retrieval and recorded original/derived hashes | API regression tests |
| Export lacked outcome | Authorization committed before rendering; rendered or failed events recorded before release | API successful export outcome test; no claim of client delivery |
| Missing incoming acknowledgement | Versioned receiving-operator acknowledgement during a later assigned shift | API regression tests; full coverage-area and handover prefilling policy outstanding |
| No schedule import | Original WOS CSV header, read-only preview fingerprint, atomic publishing, no guessing of categories/mappings | API regression tests; actual production workbook and non-operator rows not supported yet |
| MaintainX disconnected | Explicit read-only snapshot command, fixed API origin and pagination validation, approved location crosswalk and inherited asset picker | Mock transport + local snapshot regression tests; real API not called |
| Weak future event handoff | Append-only event receipts with per-consumer at-least-once retrieval (not cursor-only); historical source references | API regression tests; no actual UNS/Snowflake worker |
| Monolithic code | Seven API domain route modules, shared validation/policy, five frontend scripts, formatted code | Source, syntax and smoke tests |

## Design decisions requiring acceptance

- Keep the clean Python/FastAPI deployment and plain JavaScript, rather than reintroduce the legacy Node/PM2 runtime. Modules run as one application; no new cloud infrastructure.
- Four distinct contributors and three published operator assignments are enforced per current requirements. Any exceptions need explicit business policy, not silent bypasses.
- A published shift cannot be rewritten after start. Correction workflows for historical schedule errors remain to be designed.
- Operators may report against any active site, but unrelated site history is not granted automatically. Published schedules, handovers and shared operational notes remain visible to the operational audience; managers can oversee all operational records. Review these scopes with Operations and Cyber.
- Vendor intake fields were recovered from `sliops_master/index.html`, original December 2 ZIP, sections 1–6. Section 1 and 5 are combined, requester identity is server-derived, AP tax IDs are sensitive, and MSA/NDA flags are captured but do not automatically launch an external signing workflow. Do not use these records for unrestricted AI training.
- MaintainX snapshots preserve raw source observations in the restricted transactional database; no automatic canonical mapping or writeback. Configure the existing protected key; run the sync command on staging. No invented equipment or API results.
- Existing ordinary generated reports still use generic `record-v1` rendering. The exact BOL/JSA/SWP formats require their own approved renderers and signing workflows. They remain unavailable; no approximated safety forms are presented as valid paperwork.
- The outbox endpoint exposes event metadata, not unrestricted source contents. A consumer must acknowledge only after its own durable commit and deduplicate by event ID. An authorized service identity and actual Snowflake/HiveMQ connector are still required.

## Validation and outstanding blockers

23/23 local backend scenarios passed, including the original seven and 16 targeted regressions. Chromium smoke passed all primary navigation destinations, all three themes, Shift Log submission, month grid, Audit Explorer, and persistent general-form autosave. See the exact logs in this directory. Tests use temporary SQLite and test object storage; the browser uses a fetch bridge. The actual PostgreSQL driver/server and live EC2, SSO, S3, Appgate and MaintainX connections were unavailable in this environment. Dependency vulnerability verification is outstanding. No assertion that every UI flow is bug-free.

Outstanding non-logistics work: exact approved BOL/JSA/SWP and document layouts; fully configurable workflow/form authoring; external vendor signing and sealed legal evidence; vendor ERP/registry reconciliation and legal branch routing; delegation, escalation, durable external notification delivery and SSE; complete supervisor reporting, prefilled handover and richer operational calendar; full relational domain normalization and source/schema governance; legacy record/mapping migration; performance and concurrency testing on actual PostgreSQL; real role and permission acceptance. Logistics remains disabled and independent. Do not mistake unfinished scope for a mere credential issue.

## Deployment

Use the included isolated staging service and new database. Do not overwrite the existing SLIOps deployment. See `DEPLOYMENT.md` for prerequisites, grants, commands and rollback. Do not use RC2 as the active development baseline for this clean build. The revised source ZIP is the single package for this stage.
