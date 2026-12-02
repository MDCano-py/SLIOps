# Control Room Operations Usability Release

**Branch:** `integration/wos-maintainx-operational-intelligence`  
**Baseline deployed:** `11efaf4` (`wos-release-11efaf4`)  
**Migration:** `033_control_room_ops_usability.sql` (additive)

## Implemented

- Continuous Shift Log history (full-width), collapsible filters, occurrence start/end, ongoing events, HQ-Preventable category, Quick Entry Grid removed from UI.
- Mandatory acknowledgement-required notes with server-side Control Room gate (`423 CR_MANDATORY_ACK_REQUIRED`).
- Handover durable drafts (autosave + submit), latest Day/Night submitted visibility, OOS Equipment and Devices consolidation (legacy OOS retained).
- Notes & MOC consolidates ACT (tab removed; records preserved). Tasks rename + multi-assignee patterns. Working Board modal theme + multi assignees.
- Supervisor handover history / note-ack report hooks.

## Tests (local)

| Suite | Result |
|---|---|
| `node --test scripts/control-room/ops-usability.test.js` | PASS (10) |
| `npm run platform:verify` | PASS |
| `npm run security:control-room-test` | PASS (76) |
| `npm run security:rbac-authz-test` | PASS (23) |
| Shift lifecycle + handover structured + MX onboarding | PASS |

Disposable PostgreSQL concurrency / two-user mandatory-ack proof and production screenshots: **not run from Cursor** (no EC2 deploy; no fake production identities).

## Known blockers

- Schedule publication harness prior failure remains unless retested.
- Browser screenshot set and live 033 migrate/smoke require MSI/SSM staging.
- Permission persistence deficiency (if still present in AuthBridge) is unchanged — reuse verified identities; no second auth system.

## MSI / SSM deploy (do not run from Cursor)

```powershell
aws sso login --profile streamline
aws sts get-caller-identity --profile streamline
aws ssm start-session --profile streamline --region us-east-1 --target i-06da700356c8a9a84
```

On host: protect `/opt/wos/releases/wos-release-11efaf4`, stage new worktree for this SHA, `npm ci`, smoke on loopback **3011**, apply migration **033** only after disposable rehearsal, cut over PM2 after acceptance. Do not bulk-approve inventory or enable workers/SES/legal.

## Rollback

Point PM2/nginx back to `/opt/wos/releases/wos-release-11efaf4` / prior release. Leave additive 033 tables in place if already applied (unused columns/tables are safe).
