# Isolated EC2 staging deployment: SLIOps 2.3

**Scope.** This guide covers a new, isolated staging service only. It does **not** change the live SLIOps EC2 deployment, its Nginx virtual host, its PM2 processes, its database (`operations_workflow_automation`) or its storage. Logistics stays disabled. No users or operational data are seeded.

Use your organization's normal change controls. Wherever this guide says "approved" (for example the transfer method, mirror, DBA process or Appgate policy), use the existing Streamline process; nothing here replaces it.

## 0. Prerequisites

| Item | Requirement |
|---|---|
| Host | A separate EC2 instance or an isolated service account on an approved instance. Never the live SLIOps process. |
| OS packages | Python 3.12 or 3.13 with venv, `poppler-utils` (`pdftoppm`, for visual PDF placement), the approved CA bundle, curl |
| Database | A **new** PostgreSQL 16 database (for example `sliops_v2_staging`) with TLS. Two roles: a schema owner (DDL) and a runtime role (DML only). |
| Storage | A private, encrypted S3 bucket or prefix for staging, with versioning on. A malware scanner command (for example `clamdscan`). |
| Identity | A staging AuthBridge OIDC client registered with callback `https://<staging-host>/auth/callback`. An Appgate policy for the staging hostname. |
| DNS/TLS | A dedicated staging hostname and certificate. Port 3012 must stay bound to loopback. |
| Network | Outbound HTTPS to AuthBridge, and to S3 and MaintainX if approved. No inbound route except through Nginx behind Appgate. |

## 1. Verify the package before it touches the host

On an authoring or CI machine, not the staging host:

```bash
unzip SLIOps-2.3-Operational-Enhancements.zip && cd SLIOps-2.3
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && npm ci
.venv/bin/python -m playwright install chromium        # or set CHROMIUM_PATH
deploy/security-scan.sh                                # pip-audit + npm audit: must report 0
# Disposable LOCAL PostgreSQL named sliops_test* (the harness drops its schema):
SLIOPS_ALLOW_TEST_SCHEMA_RESET=1 SLIOPS_TEST_DATABASE_URL=postgresql://test@localhost/sliops_test PYTHON=.venv/bin/python deploy/test-all.sh
```

Expected results:
- lint clean
- 104 tests on SQLite (99 pass, 5 PostgreSQL-only skipped)
- 104/104 on PostgreSQL (required; not yet verified after enhancements)
- 11/11 browser smoke checks
- 10/10 browser feature checks (required; not yet verified after enhancements)

Record the results with the change request. **Never** point `SLIOPS_TEST_DATABASE_URL` at staging or production.

## 2. Lay out the host (release directories make rollback a symlink switch)

```bash
sudo useradd --system --home /opt/sliops-v2-staging --shell /usr/sbin/nologin sliops   # once
sudo install -d -o sliops -g sliops -m 0750 /opt/sliops-v2-staging/releases
sudo -u sliops unzip -q SLIOps-2.3-Operational-Enhancements.zip -d /tmp/sliops-2.3
sudo mv /tmp/sliops-2.3/SLIOps-2.3 /opt/sliops-v2-staging/releases/2.3-operational
cd /opt/sliops-v2-staging/releases/2.3-operational
sudo -u sliops python3 -m venv .venv
sudo -u sliops .venv/bin/pip install --require-virtualenv -r requirements.txt     # from the approved mirror
sudo -u sliops ln -sfn /opt/sliops-v2-staging/releases/2.3-operational /opt/sliops-v2-staging/current
```

Do not install `requirements-dev.txt`, Node or Playwright on the staging host.

## 3. Configure

1. Copy `deploy/.env.example` to `/etc/sliops-v2-staging.env` (owner root, mode 0600). Fill every `REPLACE` value from protected storage:
   - `DATABASE_URL`: runtime role, `sslmode=verify-full`
   - `PORTAL_BASE_URL`
   - `ALLOWED_EMAIL_DOMAINS`
   - a new `SESSION_SECRET` of 32 or more random characters
   - the AuthBridge OIDC endpoints, client ID and secret, and the exact callback
   - `SLIOPS_DOCUMENT_BUCKET`
   - `SLIOPS_SCAN_COMMAND`
   - `AWS_DEFAULT_REGION`
2. Keep the **confirmed** policies as shipped: `SLIOPS_SHIFT_OPERATORS=3` and `SLIOPS_VENDOR_DISTINCT_CONTRIBUTORS=4`.
3. Set the **unresolved** policies to the values Operations, Legal and IT agree for the trial, and record them in the change request: `SLIOPS_SITE_HISTORY_LOOKBACK_HOURS`, `SLIOPS_COVERAGE_APPLICANT_ROLES`, `SLIOPS_REOPEN_ROLES`, `SLIOPS_WORKFLOW_ROLE_POLICY`. See `UNRESOLVED-REQUIREMENTS.md`.
4. Leave `SLIOPS_NOTIFY_CHANNELS` empty until a channel is approved. In-app notifications work regardless.
5. Leave `MAINTAINX_API_KEY` unset unless read-only discovery is approved for staging.
6. `AUTHBRIDGE_MODE=header` is only for a Cyber-approved gateway that strips client identity headers. The Nginx example supports **OIDC mode only**.

## 4. Database

As the schema owner, in a protected shell:

```bash
set -a; . /etc/sliops-v2-staging.env; set +a
DATABASE_URL='<schema-owner URL>' /opt/sliops-v2-staging/current/.venv/bin/python -m app.manage migrate
```

This applies migrations 1–3, which create the tables and the immutability triggers. 2.3 adds no DDL beyond 2.2. Then grant the runtime role:

- `SELECT, INSERT, UPDATE` on `users`, `locations`, `records`, `notices`, `notifications`, `outbox`, `idempotency`, `signature_templates`
- `SELECT, INSERT, UPDATE, DELETE` on the projections `record_assignees`, `shift_assignments`, `vendor_sections`, `document_signers`
- `SELECT, INSERT` only on the append-only tables `revisions`, `audit`, `events`, `exports`, `export_outcomes`, `sop_ack`, `handover_ack`, `event_receipts`, `mx_runs`, `mx_entities`
- **No** schema ownership, `TRUNCATE` or `DELETE` on history tables

Upgrading an existing 2.0, 2.1, 2.2 or Unified staging database? Follow `MIGRATION.md`, and take the backup in `ROLLBACK.md` §1 first.

## 5. Real people and places only

```bash
cd /opt/sliops-v2-staging/current
.venv/bin/python -m app.manage bootstrap --email '<approved email>' --name '<real name>' --subject '<verified AuthBridge sub>'
.venv/bin/python -m app.manage import-locations reviewed-locations.json          # dry run
.venv/bin/python -m app.manage import-locations reviewed-locations.json --apply  # after approval
```

- Enroll the real operators, supervisors, reviewer, AP and Legal users under **Administration** with their verified subjects.
- Give administrators the operator role only if they actually work shifts.
- Import the approved roster with **Schedule › Import schedule** (preview first, then publish).

## 6. Services and Nginx

1. Install `deploy/sliops-v2-staging.service` and `deploy/sliops-v2-notify.service` into `/etc/systemd/system/`. Both run from `/opt/sliops-v2-staging/current`.
2. Run `sudo systemctl daemon-reload && sudo systemctl enable --now sliops-v2-staging sliops-v2-notify`.
3. Add `deploy/nginx-location.example.conf` to the **staging** virtual host only, behind the Appgate perimeter, then reload Nginx. Do not touch the production virtual host.

## 7. Post-deployment verification

```bash
curl --fail http://127.0.0.1:3012/health
cd /opt/sliops-v2-staging/current
.venv/bin/python -m app.manage verify      # history and current-state integrity
.venv/bin/python -m app.manage preflight   # admins, operators, locations, bucket, scanner, PDF preview
```

`preflight` prints **REVIEW** lines for:
- legacy `closed` shifts that need a human classification
- mandatory notices that have no explicit audience

It never changes them. Then complete `ACCEPTANCE-CHECKLIST.md` with named testers.

## 8. Rollback

See `ROLLBACK.md`.

## Additional pre-deployment hardening

- Use `deploy/runtime-grants.sql` under the approved schema owner on an isolated `sliops_v2_staging*` database; it checks the target database, role attributes and effective history-table permissions. Verify ownership, inherited role memberships, database access to other databases, IAM scope and all workflows with the actual runtime role. The SQL is not a substitute for DBA acceptance and has not been executed against PostgreSQL in the enhancement authoring environment.
- Source the protected staging environment as an authorized account before running management commands. Run `deploy/verify.sh` against staging only; test suites and dependency/lint tools belong on a separate authoring/CI system.
- Monitor both service units with journald, disk capacity and database connection saturation with existing approved host monitoring. The integration-health view displays snapshot and outbox status, not live probes or worker heartbeats.
- The first-install rollback procedure in `ROLLBACK.md` applies when no prior release exists. Confirm restore into a new database before repointing runtime services.
