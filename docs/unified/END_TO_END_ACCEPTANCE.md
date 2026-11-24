# Unified WOS — Acceptance tests required before production

A PASS requires server-side evidence: authenticated identity, authoritative data, audit events, and a completed user action. Screenshots and mocked responses are not sufficient. Use real provisioned employee/vendor identities, approved configuration, and a segregated staging database. The tester must not invent production accounts or real operating readings.

## 1. Identity and RBAC, including three manager onboarding failures

1. Sign in through actual AuthBridge/Entra as bootstrap administrator; record `/me` effective permissions (excluding private credentials). Assign `management` portal role to three real provisioned managers using Administration.
2. Sign in separately as each manager and verify the Administration tab appears **only if** the role truly includes required portal admin capabilities. A workflow `manager` role alone must not imply global admin.
3. Modify role grants centrally, then reload each account; verify effective API permissions and navigation update without stale snapshots. Attempt unauthorized role escalation and verify HTTP 403, with audit event.
4. Verify supervisor gets schedule management/supervisor analytics but operator cannot grant themselves rights. Verify no staging test login or demo credentials work.

## 2. Control Room bootstrap and operational history

1. On fresh staging schema verify `015` through `024` migrations in `schema_migrations`; `GET /hub/control-room/current` must return `needs_bootstrap=true` without creating a fake station, shift or assignment.
2. Bootstrap actual approved stations/units via Operations setup. A supervisor explicitly starts a shift. Reading current shift must not silently create one.
3. Operator selects an active category, customer and optional unit; records a Normal and Urgent log. Another authorized user acknowledges the Urgent record, preserving actor/time.
4. Create a linked working-board issue, assigned task and MaintainX reference. Complete a task with its audit trail intact. Verify source task remains authoritative.
5. Outgoing operator submits handover; incoming operator acknowledges. Unresolved items persist across shifts. Original author cannot self-acknowledge the incoming handover.
6. Upload a handover PDF or image to private storage. Download must remain blocked until malware scanner explicitly marks `clean`. Verify preservation of SHA-256 and permissions.

## 3. Shared schedule, shift swap and logistics

1. Supervisor schedules a real operator/driver for an approved date and station. Verify Calendar and Logistics reflect the canonical assignment (including station-local day and overnight windows).
2. Operator requests a swap; recipient accepts; supervisor approves. Attempt overlap, stale version, duplicate request and cross-station unauthorized action; reject without partial assignment updates.
3. Import a real authorized Excel-export CSV into Logistics. Validate site/chemical keys, quantity units, freshness and data quality. Ensure N100/S200/S300/PC/Media are distinct without imaginary conversions.
4. Build a weekly plan, compare truck capacity and multi-site loadout totals, detect collisions, publish with approval and produce email/Excel export. Confirm the driver matches the calendar on that date.
5. Verify no direct writes from WOS to Ignition/PLC; telemetry is read-only and never represented as healthy merely because measurements are absent.

## 4. NDA/MSA from onboarding through legal execution

1. Create vendor onboarding request requiring NDA and MSA. Set the actual document version and legal entity. The vendor must not be marked signed based solely on a workflow checkbox.
2. Document creator submits; **different authorized legal reviewer** approves; document's original SHA-256 and signer list are pinned.
3. Invitations and OTP use the encrypted Postgres mail outbox, delivered via approved SMTP/sendmail/WOS relay and retried safely; secrets never enter application logs.
4. External signer opens scoped invitation, verifies email code, reviews the immutable PDF, accepts electronic consent, types legal name, explicitly signs. Internal legal party signs using SSO.
5. Verify signed PDF, evidence certificate, event chain, document and manifest hashes, access controls and retention. Tamper or resend an expired token; signing must fail closed.
6. Verify the onboarding workflow advances **only after** both required agreements have verifiable completed envelopes. Test signer refusal, version changes, revoked invitations, expired OTP, absent mail, absent malware scanning and unavailable private storage.

## 5. Intelligence and integrations

1. Configure approved read-only Ignition data feed; import observations under stable source IDs with data freshness, timestamps, physical units and provenance. Use no synthetic real-time readings.
2. Deploy KIE DMN service with authentication and compatible model. Compare deterministic baseline and KIE results, log engine/model versions and input hashes. Model failure must yield an explicit unavailable/fallback state rather than an invented prediction.
3. Assess a recurring Control Room issue using actual historical logs with source references; reject unsupported claims or cross-station disclosure.
4. Run full browser and API regression, existing NDA/MSA workflow variants, access denial matrices, concurrent database tests, Nginx security checks and rollback rehearsal. Capture tested Git SHA, migrations, build, pass/fail matrix, authorized release approver.

**Release gate:** any missing critical integration or invalid real-identity authorization results in NO-GO. The bundled 72 isolated tests provide development confidence but do not satisfy these live acceptance tests.
