# WOS Unified Platform — Source Reconciliation Report

**Worktree:** `C:\Users\MDCan\Desktop\SLIOps-unified-reconciled`  
**Baseline:** security commit `020c22afa9cd853ec5000b26e34634bee2d20318`  
**Reference (read-only):** `C:\Users\MDCan\Desktop\SLIOps-unified-integration`  
**Date:** 2026-11-24  
**Deploy / push:** none

## Verdict

Source-level reconciliation of legal signing, Unified Operations, logistics, KIE, Ignition ingestion, and Control Room UI is complete on the hardened `020c22a` baseline. New modules were mounted surgically. The integration tree was not wholesale-copied over tracked security code.

## Files preserved (security baseline)

Kept and not replaced by the integration rewrite:

- AuthBridge / Entra / session auth (`api/lib/auth.js`, `authbridge.js`, `entra.js`, `logout.js`, SSO routes)
- Hardened Control Room store + permissions (`api/lib/control-room/{store,store-postgres,store-memory,permissions}.js`)
- Existing CR route surface under `/hub/control-room/*` (extended, not rewritten)
- Configurable platform Fill → Review → Sign NDA/MSA workflow
- Migrations `001`–`019` (including session revocation)
- Gated staging test login and production-gated demo seed APIs

## Changes applied

### New modules added (previously untracked)

| Area | Paths |
| --- | --- |
| Legal signing | `api/lib/legal-signing/*`, `legal-console.*`, `legal-sign.*`, migrations `022`, `024` |
| Ops logistics | `api/lib/ops-intel/*`, `ops-logistics.*`, migration `020` |
| Unified ops | `api/lib/ops-platform/*`, `hub-ops-unified.*`, `hub-control-room-unified.js`, migration `021`, `023` |
| Access diagnostics | `api/lib/rbac/access-diagnostics.js`, `ops-access-audit.*` |
| KIE | `kie/decision-models/chemical-risk.dmn` |
| Tests / tooling | `scripts/{unified,legal-signing,ops,platform,control-room}/*` |

### Surgical wiring into existing services

| File | Change |
| --- | --- |
| `api/lib/hub/routes.js` | Mount legal → Control Room → ops-platform → ops-intel → existing RBAC/config/templates |
| `api/maintainx.js` | `ops_logistics.*` + `control_room_setup_manage` permissions; `assertSignedVendorEvidence` on contract completion; pass `lookupUserPermissions` / `bootstrap` into hub ctx |
| `api/lib/rbac/routes.js` | `GET /hub/rbac/access` and `GET /hub/rbac/users/:email/access` (read-only) |
| `api/lib/control-room/routes.js` | `POST /shifts/start`, `POST /logs/:id/ack`, meta `categories`, supervisor `summary` for unified UI |
| `api/lib/control-room/store-*.js` | Optional `customer_name` / `location_label`; `listCategories` |
| `index.html` / `hub.js` / `rbac-client.js` | Unified Operations shell replaces standalone CR nav page |
| `package.json` / lock | `pdf-lib@1.17.1` + platform/ops/legal scripts |
| `.env.example` / `.env.staging.example` | Legal, KIE, Ignition configuration comments |

## API compatibility

| Client | Backend |
| --- | --- |
| `hub-control-room-unified.js` | Existing `/hub/control-room/*` (+ start/ack aliases) |
| `hub-ops-unified.js` | `/hub/ops-platform/*` over `cr_*` + ops tables |
| `ops-logistics.js` | `/hub/ops-intel/*` |
| `legal-console.js` / `legal-sign.js` | `/hub/legal/*` and `/hub/action/legal/*` |
| Vendor workflow complete | Requires signed legal evidence when NDA/MSA required |

No second task, permission, or document authority was introduced. Logistics roster conflicts are detected against Control Room schedule. Ignition remains read-only. KIE is advisory with deterministic fallback unless `KIE_REQUIRED=on`.

## Migration safety

| ID | Status |
| --- | --- |
| `001`–`019` | Unchanged; already applied on local Postgres |
| `020`–`024` | Additive; applied successfully to local `127.0.0.1` developer DB during reconciliation |
| RDS / staging EC2 | **Not migrated.** Requires explicit authorization |

`019` is present (session revocation). There is no numbering gap before `020`.

## Test results (locally executable)

| Suite | Result |
| --- | --- |
| `platform:check` / `platform:verify` | PASS |
| `security:control-room-test` | 74/0 PASS |
| `scripts/control-room/unified.test.js` | 12/0 PASS |
| `ops:logic-test` / `ops:platform-test` | 16 + 34 PASS |
| `legal:test` | 24/0 PASS |
| `security:rbac-authz-test` | 23/0 PASS |
| `security:configurable-platform-test` | 41/0 PASS |
| `security:wos98-config-vendor-nda-e2e-test` | 22/0 PASS |
| `security:wos98-nav-documents-bridge-test` | 25/0 PASS |
| `security:legacy-route-rbac-test` | 22/0 PASS |
| `security:workflow-step-authz-test` | 12/0 PASS |
| `security:unified-builders-runtime-ux-test` | 22/0 PASS |

## Remaining blockers / infrastructure prerequisites

1. **RDS / staging Postgres:** apply `020`–`024` only after backup and explicit authorization. Do not rewrite `001`–`019`.
2. **Legal signing runtime:** `WOS_LEGAL_SIGNING_ENABLED=true`, OTP pepper, Ed25519 key + trust dir, outbox AES key, mail transport, ClamAV (or approved AV mode).
3. **Object storage:** private S3 (or approved local driver) for executed PDFs and handover attachments.
4. **KIE service:** optional until `KIE_REQUIRED=on`; DMN model is in-repo.
5. **Ignition:** read-only export URL + token; `IGNITION_SYNC_ENABLED=on` only after validated mapping.
6. **AuthBridge / Nginx:** confirm `/hub/action/legal/*` remains SSO-public at the edge; employee SSO for `/hub/legal/*` and ops routes.
7. **Browser E2E against live staging:** blocked until staging host, AuthBridge, and RDS migrations are available. Not executed in this pass.
8. **Node engine:** package requires `>=24.22.1 <25`; local runner was `v24.18.0` (EBADENGINE warning only).

## Explicit non-actions

- No push to `origin` or `personal`
- No EC2 / production deploy
- No rewrite of previously applied RDS migrations
- No demo accounts, fake stations, or mock production data introduced
