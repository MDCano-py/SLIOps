# MaintainX inventory onboarding into Control Room

## Purpose

Administrators map synced MaintainX locations/assets into operational
`cr_stations` / `cr_units` through Station Setup — not browser console or SQL.

## Live acceptance case (do not mutate production from this task)

| Field | Value |
|---|---|
| Station | Colorado 2 |
| station_id | `42756cbe-c71b-4202-b051-97e390b5c40f` |
| Approved MX location | `4572622` |
| Production asset | Colorado 2 • GS290020 |
| mx_asset_id | `15833795` |
| Direct children | 147 (remain equipment via inheritance) |

UI path: **Operations → Station Setup** → select Colorado 2 → search asset
`GS290020` (roots only) → Review → Preview equipment → Approve unit mapping
(or queue then Approve queued mappings).

## API surface (extended)

| Method | Path | Notes |
|---|---|---|
| GET | `/hub/maintainx-inventory/assets?roots_only=true&include_child_count=true` | Production-unit candidates |
| GET | `/hub/maintainx-inventory/mappings/review` | Flags; never auto-approves |
| GET | `/hub/maintainx-inventory/stations/:id/mappings` | Approved vs synced distinction |
| POST | `/hub/maintainx-inventory/mappings/units` | Reuses `approveUnitMapping`; idempotent reuse |
| POST | `/hub/maintainx-inventory/mappings/batch` | Per-item outcomes; `ok=false` if any fail |

## Classification rules

- Root asset ≠ automatic production unit.
- Location ≠ automatic operating station.
- Child assets cannot be approved as `production_unit` (unless explicit override).
- Warehouse / training / fleet / inactive name patterns → review flags only.
- Childless roots remain valid candidates.
- Nothing auto-activates.

## Migration

None required for this pass (uses 025 + 032 `inherit_descendants` when present).

## MSI PowerShell / SSM (do not run here)

```powershell
# 1) Confirm identity (adapt profile/region/instance)
aws sts get-caller-identity
aws ssm start-session --target i-INSTANCEID

# 2) On host: protect live release, stage candidate SHA
# Live example observed: /opt/wos/releases/wos-release-b50311d
# Deploy candidate worktree beside it; smoke on loopback 3011 first.

# 3) Apply pending migrations only after disposable rehearsal (031–032 if not applied)
# node scripts/db/migrate.js

# 4) Rollback: point PM2/nginx back to previous release directory; keep additive migrations.
```

Do **not** bulk-approve production inventory from Cursor.
