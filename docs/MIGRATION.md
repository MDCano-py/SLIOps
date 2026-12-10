# Migration instructions: SLIOps 2.3

> **2.3 notes.** 2.3 adds **no schema migration**; the database stays at migration 3. Upgrading from 2.2 or from the Unified Operational package needs only the new code, the environment setting `SLIOPS_WORKFLOW_ROLE_POLICY`, and a backup (see `ROLLBACK.md` §1).
>
> Behaviour changes to communicate:
> - Mandatory notices now require an explicit audience, and publishing to all operators requires a confirmation.
> - Newly enrolled operators no longer inherit notices that were targeted at other operators.
> - Workflow role steps can be first responder, designated individual or all approvers.
>
> Existing records are not rewritten. `manage preflight` lists legacy `closed` shifts and notices without an explicit audience for human review. The steps below still apply to 2.0, 2.0 Corrective and 2.1 databases.

These steps upgrade an **isolated staging** database created by any of the three earlier builds. They do not touch the existing production SLIOps/EC2 deployment or its database, and they import no legacy SLIOps records (U-18). Nothing in this package seeds users or operational data.

## 1. Which database do you have?

| Created by | How to recognize it | What migration does |
|---|---|---|
| 2.0 clean build | No `schema_migrations` table; no `outbox` table | Records migration 1 (no-op), then runs 2 and 3 |
| 2.0 Corrective | No `schema_migrations`; has `event_receipts`, `mx_runs`, `handover_ack`, `request_keys` | Migrations 1–3. Existing receipts, MaintainX snapshots, handover acknowledgements and vendor section versions are kept. |
| 2.1 | `schema_migrations` with versions 1 and 2 | Runs migration 3 only |

All three paths are covered by `tests/test_migration.py` on SQLite and PostgreSQL 16.

## 2. Before you start

1. Confirm you are pointing at the **staging** database (`sliops_v2_staging` or equivalent), never the legacy `operations_workflow_automation` database.
2. Take a full backup and **test that it restores**: `pg_dump -Fc` of the staging database, plus the staging S3 prefix `sliops-v2/`.
3. Schedule a short maintenance window. Migrations run in one transaction under a named lock, but the old application code must not be writing during the switch.
4. Install the new package in a new directory, e.g. `/opt/sliops-v2-staging-2.2`. Keep the previous directory for rollback.
5. Run `deploy/prepare.sh` in the new directory. It builds the virtualenv and runs the test suite on SQLite. To repeat the PostgreSQL run, use a dedicated local disposable PostgreSQL instance with restricted test credentials and a database named `sliops_test` or `sliops_test_SUFFIX`. Set `SLIOPS_TEST_DATABASE_URL` with an explicit local host and `SLIOPS_ALLOW_TEST_SCHEMA_RESET=1`. The harness drops that database's public schema. Never use staging or production credentials.

## 3. Configuration changes

Merge the new settings from `deploy/.env.example` into `/etc/sliops-v2-staging.env` (mode 0600):

| Setting | Notes |
|---|---|
| `SLIOPS_SHIFT_OPERATORS=3`, `SLIOPS_VENDOR_DISTINCT_CONTRIBUTORS=4` | Confirmed policy. Replaces 2.1's `SLIOPS_MIN_SHIFT_OPERATORS` and `SLIOPS_VENDOR_MIN_CONTRIBUTORS`; remove those. |
| `SLIOPS_SITE_HISTORY_LOOKBACK_HOURS`, `SLIOPS_COVERAGE_APPLICANT_ROLES`, `SLIOPS_REOPEN_ROLES` | Interim defaults for unresolved policies (see `UNRESOLVED-REQUIREMENTS.md`) |
| `SLIOPS_NOTIFY_CHANNELS` (+ SMTP/Teams) | Leave empty until a channel is approved |
| `MAINTAINX_API_KEY`, `MAINTAINX_ORG_ID` | Optional; from approved secret storage only |

## 4. Run the migration

```bash
cd /opt/sliops-v2-staging-2.2
set -a; . /etc/sliops-v2-staging.env; set +a          # protected shell only
sudo systemctl stop sliops-v2-staging sliops-v2-notify 2>/dev/null || true
.venv/bin/python -m app.manage migrate                 # applies pending migrations atomically
.venv/bin/python -m app.manage verify                  # current state vs. history; exits 1 on any problem
.venv/bin/python -m app.manage preflight               # admins, operators, locations, bucket, scanner
```

Database grants for the runtime role, in addition to 2.1:
- `SELECT, INSERT` on `event_receipts`, `mx_runs`, `mx_entities`, `handover_ack`. They are append-only and protected by triggers.
- `UPDATE` on the new `idempotency.request_hash` and `outbox.claimed_until` columns, which are covered by the existing table grants.
- No `DELETE` or `TRUNCATE` on history tables.

## 5. Switch services

1. Point the `sliops-v2-staging` unit's `WorkingDirectory` and `ExecStart` at the new directory, then start it.
2. Install and start `deploy/sliops-v2-notify.service`. It only sends externally if `SLIOPS_NOTIFY_CHANNELS` is set.
3. Run `curl --fail http://127.0.0.1:3012/health`, then do the browser checks with real staging identities.
4. Optional: run `.venv/bin/python -m app.manage maintainx-sync`. It is a read-only fetch that stores a snapshot. Then review site mappings under Administration › Locations › MaintainX discovery.

## 6. Behaviour and API changes to communicate

| Area | Change |
|---|---|
| Vendor requests (from 2.1) | New cases use the structured intake fields. Cases created in 2.1 keep free-text sections; nothing is converted. Section saves send `section_version`, not the case `revision`. |
| Vendor visibility | The requester sees only their own sections. The reviewer sees the case from the review stage on; AP from the AP stage. Tax IDs are restricted to AP. |
| Shift Log visibility | Operators see history for their assigned sites, plus the 72 h look-back. Supervisors see everything. |
| Job Board | Visible to all employees; anyone may apply; only operators can be awarded. |
| Shifts | Publishing requires exactly 3 operators. Started shifts can't be edited. Location double-booking is rejected. |
| Closed records | Can be reopened with an audited reason by the configured roles. |
| Integrations (from Corrective) | `request_key` in the body is replaced by the `Idempotency-Key` header. `/api/records` returns `{items, next_cursor}` (cursor pagination, not `before`/`before_id`). `/api/admin/audit` uses `actor`, `action` (prefix) and returns `{items, next}`. The directory field `eligibility` is now `assignable_as`. `/api/data/outbox` and `/api/data/outbox/ack` are unchanged. |

## 7. Leftover tables (Corrective databases only)

`request_keys`, `shift_assignment_locations`, `vendor_section_index` and `document_field_index` are no longer used. They are left in place so the upgrade is non-destructive. A DBA may drop them after the staging acceptance sign-off.

## 8. Rollback

Migrations are forward-only. Earlier code cannot run safely against migration 3. For example, 2.1's notification insert does not name the new `claimed_until` column. To roll back:

1. Stop the 2.2 services.
2. Restore the database backup from step 2.
3. Point the services back at the previous package directory and start them.
4. Keep the 2.2 database snapshot and S3 objects for reconciliation. Never drop either database to roll back.
