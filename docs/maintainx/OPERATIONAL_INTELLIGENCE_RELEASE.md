# WOS MaintainX Operational Intelligence — Release Notes

Branch: `integration/wos-maintainx-operational-intelligence`  
Base: `integration/wos-unified-reconciled-2026-11-24` @ `3a9f46e9`

## 1. Source reconciliation

| Item | Finding |
|---|---|
| Requested base branch | Present on `personal` remote (`MDCano-py/SLIOps`) at `3a9f46e9` |
| Local starting branch before work | `onboarding/2026-10-pre-onboarding` @ `4b7eba8` |
| Missing commit `4b7eba8` | **Found locally** on `onboarding/2026-10-pre-onboarding` (and `origin`) |
| Lineage vs unified | Common ancestor `020c22a`. Onboarding has 7 commits not in unified; unified has the reconcile commit not in onboarding |
| Onboarding reconcile | Feature-level: NDA/MSA, vendor identity, legal signing schema, portal-role Station Setup form already present on unified base. No automatic merge of the 7 onboarding-only commits performed (avoids overwriting hardened unified reconcile). Full onboarding remains **NO-GO** until legal signing enabled + live acceptance |
| Working tree before branch create | Clean |

## 2. Architecture summary

- MaintainX remains authoritative for locations, assets, work orders, maintenance history.
- WOS remains authoritative for stations/units as operational responsibilities, schedules, shifts, logs, board, tasks, handovers.
- New mirror tables (`mx_*`) store inventory snapshots and explicit administrator-approved mappings.
- Inventory sync is independent of the hub integration worker and the 349-event backlog.
- GET Control Room never creates shifts or assignments.

## 3. Existing functionality reused

- `api/maintainx.js` proxy allowlist and credentials
- Control Room store/routes/permissions
- `ops_site_identity_links` (extended, not replaced)
- ops-platform Station Setup shell
- ops-platform recurrence/risk decisions
- Hub MaintainX work-order create/retry/status
- Email outbox + legal outbox infrastructure
- Existing 12 log categories

## 4. Changed / added inventory (Phase A–B foundation)

### New
- `migrations/025_maintainx_inventory.sql`
- `api/lib/maintainx-inventory/*`
- `api/lib/hub/integration-backlog.js`
- `scripts/maintainx/*`
- `scripts/control-room/shift-lifecycle.test.js`
- This document

### Modified
- `api/lib/control-room/routes.js` — shift lifecycle defect fix; equipment endpoint
- `api/lib/control-room/store-postgres.js` / `store-memory.js` — explicit shift creation; expire overdue shifts
- `api/lib/hub/email-delivery.js` / `api/lib/email/send-email.js` — disabled delivery no longer audited as sent
- `api/lib/hub/routes.js` — inventory routes mount; backlog assessment; retry guard
- `hub-ops-unified.js`, `hub-control-room-unified.js`, `index.html`
- `package.json` scripts
- `scripts/notifications/email-worker-test.js` expectations

## 5. MaintainX API contract (verified assumptions)

- Base: `https://api.getmaintainx.com/v1`
- Locations/assets envelopes: `{ locations|assets, nextCursor, nextPageUrl }`
- Fields observed live: location `id,name,address,description,parentId,externalId,createdAt,updatedAt`; asset `id,name,description,parentId,criticalityId,locationId,serialNumber,createdAt,updatedAt,creatorId,externalId`
- Pagination: cursor + nextPageUrl; URLs restricted to MaintainX origin
- Incremental: `updatedAt[gte]` documented for assets; locations use full reconciliation
- Asset status may require `expand=status` — stored when present, not invented
- Work orders remain via existing hub integration endpoints

## 6. Operational scripts

| Script | Class |
|---|---|
| `npm run maintainx:discover` | Read-only external |
| `npm run maintainx:discover:records` | Read-only external |
| `npm run maintainx:sync` | Local DB write + external read |
| `npm run maintainx:sync:incremental` | Local DB write + external read |
| `npm run integrations:backlog-assess` | Read-only local DB |
| `npm run maintainx:test` | Local unit tests |

## 7. Deployment (MSI / SSM) — do not run from Cursor against live EC2

1. `aws sso login --profile streamline`
2. SSM to `i-06da700356c8a9a84`
3. `sudo -iu ubuntu` and export Node 24 path
4. Fetch branch into a **new** release worktree under `/opt/wos/releases/`
5. Copy env from current release (never log secrets)
6. `npm ci`
7. Run `npm run maintainx:test` and `npm run platform:verify` (or subset)
8. Protected DB backup
9. Migration rehearsal on restored clone, then apply `025` to live
10. Private loopback smoke on `:3010`
11. Confirm unauthenticated `/hub/*` → 401
12. Controlled PM2 cutover; persist PM2 only after acceptance
13. Do **not** enable hub worker backlog replay without assessment + `confirm_historical=true`

### Rollback

1. Point PM2 / nginx upstream back to `/opt/wos/releases/wos-unified-20261124`
2. Do not roll back migration 025 unless necessary; additive tables can remain unused
3. Restart previous PM2 app name if required

## 8. Status table

| Capability | Status |
|---|---|
| MaintainX discovery/pagination client | Implemented + unit tested |
| Inventory sync + checkpoints | Implemented; **not tested against live MX/PG from Cursor** |
| Station/unit mapping + Station Setup UI | Implemented; live mapping **not tested** |
| GET current shift no-create | Implemented + unit tested |
| Explicit shift start | Implemented + unit tested |
| Email disabled ≠ sent | Implemented + unit expectation updated |
| Integration backlog diagnostics | Implemented; live 349 events **not queried from Cursor** |
| Working Board / WO create hardening | Partial — existing WO create retained; CR equipment select added |
| Scheduling/logistics deep integration | Deferred (existing systems retained; site_identity extended) |
| Ops intelligence Phase C expansion | Deferred beyond existing recurrence/risk endpoints |
| SES v2 transport | Deferred (IAM blocked; keep disabled) |
| Legal signing enablement | Blocked / intentionally disabled |
| Onboarding commit merge | Not merged; feature-level preserved on unified |
| Production deployment | Not performed |

## 9. Remaining blockers

- SES `ses:SendEmail` AccessDenied on EC2 role; account sandbox; DMARC alignment
- Legal signing intentionally disabled → full onboarding NO-GO
- Live inventory sync/mapping acceptance requires MSI deployment + migration 025
- n8n workflow inspection required before any historical event dispatch
- npm advisory `GHSA-w5hq-g745-h8pq` (uuid via `@azure/msal-node`) — recheck at release; do not `npm audit fix --force`
- Public vendor portal DNS/CloudFront/API not provisioned → external vendor acceptance **not claimed**
- Control Room UI screenshots await non-prod session after migrations 026/027

## 10. Control Room feature parity + Vendor Portal (mandatory supplement)

| Deliverable | Location / status |
|---|---|
| Feature-parity matrix vs `shift-log (2).html` | `docs/control-room/SHIFT_LOG_FEATURE_PARITY_MATRIX.md` |
| CR parity migrations | `026`, `027` + `api/lib/control-room/parity.js` + UI wiring |
| Screenshot checklist | `docs/control-room/SCREENSHOTS.md` (capture pending staging) |
| Vendor portal surface | `vendor-portal.html` + `/vendor/workspace/submissions` |
| Vendor Bridge adapter | `api/lib/vendor/bridge/*` (offline tested) |
| Trust boundary + IaC proposal | `docs/vendor-portal/VENDOR_BRIDGE_ARCHITECTURE.md` |
| Acceptance / legal notes | `docs/vendor-portal/ACCEPTANCE_AND_LEGAL.md` |
| Offline bridge tests | `node scripts/security/vendor-bridge-acceptance-test.js` |
| External submissions table | `migrations/028_vendor_external_submissions.sql` |

No AWS, DNS, IAM, Appgate, or live EC2/DB writes were performed for this supplement.
