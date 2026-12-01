# Release Evidence — Canonical Audit Reconciliation

## 1. Branch and SHA ancestry

| Item | Value |
|---|---|
| Branch | `integration/wos-maintainx-operational-intelligence` |
| Prior tip (start of this pass) | `f9ef17583eb53f5492b072be014f32fff865acf4` |
| Stale evidence SHA | `a4020a78ae797adbd36157cedb839984d7195fec` — **not** an ancestor of `f9ef175` (amended/orphaned tip). Treat as stale documentation, not the tested baseline. |
| Implementation commit | `7181b15177e820d8d7ba21e8805b85572f8745fb` |
| Schedule-import commit | `0ce72f40b76a0465023a3f70c1945fa90c23a1b2` |
| Production-unit equipment inheritance | `a4d92c793405622caf799d14b15727518bd2bd1e` |
| Employee-experience RC | `11efaf4adb247f0373f0dc911b8ad86c8ad047ab` |
| Prior tip before schedule import | `b50311d63bf3d6f159964b51fbfa82c0c0801edf` |
| Base lineage | `33fb7ad` → … → `0ce72f4` → `a4d92c7` → `71bd2df` → employee-experience RC |

## 2. Deliverables

1. Final commit SHA — after commit below  
2. Canonical A01–A42 — `docs/maintainx/A01_A42_CANONICAL_DISPOSITION_REGISTER.md`  
3. Supplemental vendor findings — `docs/maintainx/VENDOR_SUPPLEMENTAL_FINDINGS_REGISTER.md` (+ preserved reconstructed register)  
4. Shift Log parity matrix — `docs/control-room/SHIFT_LOG_FEATURE_PARITY_MATRIX.md` (39 capabilities retained)  
5. Changed-file inventory — `git show --stat HEAD`  
6. Pending migrations — table below  
7. PostgreSQL results — section 7  
8. Browser results — section 8  
9. Security regression — section 9  
10. Infrastructure blockers — section 10  
11. Internal deploy/rollback — section 11  
12. Vendor deploy — section 12  

## 3. Pending migrations (not applied live)

| Migration | Purpose | Notes |
|---|---|---|
| 025 | MaintainX inventory | BEGIN/COMMIT removed from file; migrate.js wraps atomically |
| 026–029 | CR parity / vendor submissions / handover structured rows | Additive |
| 030 | Integrity hardening (exclusion, location links, dispatch policy, sync lease cols) | Applied in prior pass (not live) |
| 031 | Schedule import provenance, aliases, shift templates, assignment source columns | **New** — not applied live |
| 032 | `mx_unit_mappings.inherit_descendants` for production-unit equipment inheritance | **New** — not applied live |

## 4. PostgreSQL test results

| Suite | Result |
|---|---|
| `node scripts/integrity/postgres-harness.js` | **NOT RUN** — no disposable `SLIOPS_TEST_DATABASE_URL` in this environment |
| Concurrent shift / schedule / MX sync | **NOT RUN** — harness provided; requires disposable PG |
| Migration ledger-failure rollback | **NOT RUN** |
| Memory-store shift-lifecycle | PASS (not a substitute for PG evidence) |

Runnable:  
`SLIOPS_TEST_DATABASE_URL=postgresql://…@127.0.0.1:5432/wos_integrity_test node scripts/integrity/postgres-harness.js`

## 5. Browser test results

| Suite | Result |
|---|---|
| `node scripts/integrity/browser-harness.mjs` | **NOT RUN** unless Playwright installed |
| Station switch / quick entry / handover / logistics / role / vendor | Harness + manual checklist; no Appgate required for JS stub harness |

## 6. Security / offline offline suites (executed this pass)

| Command | Result |
|---|---|
| `npm run maintainx:test` | PASS 14/14 |
| `npm run platform:verify` | PASS 85/85 + bundle checks_passed |
| `node --test scripts/integrity/p0-harness.test.js` | PASS 4/4 |
| `node scripts/security/vendor-bridge-e2e-test.js` | PASS 15/15 |
| `npm run security:control-room-test` | PASS 76/76 |
| `npm run security:rbac-authz-test` | PASS 23/23 |
| `npm run security:wos100-simplified-workflow-builder-test` | PASS 9/9 |
| `node scripts/integrity/postgres-harness.js` | **NOT RUN** (refused non-disposable DB) |
| `node scripts/integrity/browser-harness.mjs` | **NOT RUN** (Playwright not installed) |

## 7–8. See sections 4–5

## 9. Security regression results

Offline suites above PASS. PostgreSQL concurrency / browser interaction evidence remains NOT RUN — harnesses are runnable locally against disposable fixtures.

## 10. Remaining infrastructure blockers

- No live EC2 / DB / MaintainX / SES / legal signing / Appgate changes in this pass  
- MSAL/uuid advisory (A42) unresolved without supported dep bump  
- Vendor public download transport and uploads remain disabled  
- Vendor IaC not applied  
- Full authenticated role-by-role browser acceptance still required on staging  

## 11. Internal deployment and rollback (MSI / SSM — do not execute here)

1. Protect backup of live `3a9f46e` / port 3010 release.  
2. Rehearse migrations 025–030 on disposable DB; confirm ledger atomicity.  
3. Deploy candidate worktree; smoke on loopback **3011**.  
4. Private inventory discovery → approved mapping only.  
5. Rollback: restore previous release directory + PM2 process; leave DB migrated only if migrations are forward-compatible additive (025–032 are additive). If rollback before migrate, no DB change.  
6. Employee-experience package: `docs/employee-experience/EMPLOYEE_EXPERIENCE_RELEASE.md`.  

## 12. Separate vendor deployment

1. Do **not** apply `deploy/vendor-portal-iac/` until Cyber/infra approval.  
2. Public portal uses `/api/vendor-portal` allowlist only.  
3. Keep uploads, legal signing, and document byte delivery disabled (`VENDOR_*` gates).  
4. Employee Hub remains independent of public vendor infrastructure.

## Production readiness

**Not claimed.** Documentation and offline suites are insufficient for production readiness without disposable PG evidence, browser harness PASS, and staging acceptance gates (legal/SES/dispatch/inventory mapping).
