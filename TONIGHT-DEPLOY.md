> For the December workspace update start with [WORKSPACE-REPAIR.md](WORKSPACE-REPAIR.md). The earlier patch below is already included. Use matching UI and backend packages with API compatibility version 2.

# SLIOps Next — isolated EC2 install tonight

Source: user-supplied `SLIOps-Final-Inspection-b49375a.zip`, independently inspected and patched. The archive is not a new upstream Git commit; import the accompanying patch into the existing `sliops-next` repository and commit it after review. Do not merge the legacy workspace. The current package is an engineering staging candidate, not approval for an employee pilot.

## 1. Windows verification and manual preview

In the existing Cursor workspace, verify the current revision and clean tree. If you are still on the exact b49375a source, download the accompanying `SLIOps-b49375a-Tonight.patch` and run:

```powershell
cd "$HOME\source\sliops-next"
git status --short
git log -1 --oneline
git apply --check "$HOME\Downloads\SLIOps-b49375a-Tonight.patch"
git apply "$HOME\Downloads\SLIOps-b49375a-Tonight.patch"
git diff --check
```

If the check fails, do not overwrite your workspace; let Cursor reconcile the patch against the actual current commit. The full corrected source archive is a separate fallback, not another competing repository.

```powershell
$py = '.\.venv\Scripts\python.exe'
& $py -m pip install -r requirements-dev.txt
& $py -m playwright install chromium
Remove-Item Env:SLIOPS_TEST_DATABASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
& $py -m unittest discover -s tests -p 'test_*.py' -t .
& $py -m tests.browser_smoke
& $py -m tests.browser_features
& $py -m tests.browser_release
.\deploy\dev.ps1 -Role admin
```

Close preview to stop; use `-Role op`, `sup`, `legal`, `ap`, `review`, or `employee` to inspect those experiences. Preview uses a temporary test fixture, no production credentials, and browser routing to the synthetic test origin. It is not a public localhost web server and is excluded from deployed backend packages. The new preview script compiles but this environment blocked Chromium navigation, so verify it on your workstation.

Rerun PostgreSQL on the **existing disposable local test cluster only**, with the approved test DSN, e.g. if Cursor's documented port 55432 cluster still exists:

```powershell
$env:SLIOPS_TEST_DATABASE_URL = 'postgresql://sliops_test@127.0.0.1:55432/sliops_test'
$env:SLIOPS_ALLOW_TEST_SCHEMA_RESET = '1'
& $py -m unittest discover -s tests -p 'test_*.py' -t .
Remove-Item Env:SLIOPS_TEST_DATABASE_URL
Remove-Item Env:SLIOPS_ALLOW_TEST_SCHEMA_RESET
& .\.venv\Scripts\pip-audit.exe -r requirements.txt
```

Also run Ruff format/lint, frontend lint, npm audit and company-approved secret scan. Commit changes only after review and passing tests. Browser and PG validation of the new patch were not possible in the audit environment.

## 2. Read-only EC2 readiness check

From the approved AWS profile and region (verify the account first):

```powershell
aws sts get-caller-identity
aws ssm describe-instance-information --filters 'Key=InstanceIds,Values=i-06da700356c8a9a84'
aws ssm start-session --target i-06da700356c8a9a84
```

Use only the organization's approved connection if Session Manager is unavailable. On Ubuntu, run these **read-only** checks:

```bash
hostname
free -h
df -h / /opt
sudo ss -ltnp | grep -E ':(3010|3012|4100|4317|5432|5678|80|443)\b' || true
systemctl is-active nginx postgresql || true
command -v python3 psql pdftoppm clamdscan
sudo nginx -t
```

Confirm host identity, port 3012 free, no existing Next install, adequate resources, and approved change window. No claims about current StarMap/EC2 health are made here.

## 3. Prepare isolated prerequisites before running any installer

IT/DBA must provision a fresh PostgreSQL database `sliops_v2_staging` (or `sliops_v2_staging_<suffix>`) with a schema owner and distinct non-owner runtime role, TLS, database access isolation, and no inherited role privileges. Verify the runtime role cannot connect to peer databases except explicitly authorized ones. Provision a separate private encrypted/versioned staging document bucket and appropriately scoped EC2 IAM, approved malware scanner, staging AuthBridge OIDC client and Appgate/DNS/TLS route. Never reuse a legacy environment file. No credentials in command history, repository, artifact, or chat.

On EC2, transfer the complete corrected ZIP or an approved archive of the reviewed commit through the existing approved private artifact bucket/transfer channel. Verify its SHA-256 against the locally computed value before extracting. Extract into a new temporary approved directory, then `cd sliops-next`. Do not extract over `/opt` or the original WOS installation.

Create `/etc/sliops-v2-staging.env` (root:root 0600) from `deploy/.env.example`; edit using the approved secret-handling process. This file must be shell-compatible **and** systemd-compatible (quote values containing shell metacharacters/spaces). Set exact OIDC issuer/endpoints/redirect, runtime DSN, session secret, bucket, scanner, region and independent UI paths. Keep external signing off, notifications empty, and logistics disabled. Leave live MaintainX/BC keys absent until authorized. Do not add schema-owner credentials to this file.

Create `/etc/sliops-v2-staging-owner.env` (root:root 0600) with one protected variable `SCHEMA_OWNER_DSN='...'` for the same new isolated database, distinct owner identity. No production database credentials.

```bash
sudo bash deploy/first-install-staging.sh --approved-isolated-staging
```

The new first-install script checks files, target, database emptiness, owner/runtime distinction, existing install, free port, required tools, and explicit staging flags. It builds verified backend/UI artifacts, installs the pinned requirements from the configured approved package source, migrates under the schema owner, applies least-privilege runtime grants, verifies integrity, installs only new SLIOps Next service units, and starts API + notification worker on loopback. It does **not** alter Nginx, enable timers, connect external integrations, import data or expose employees. The live installation path has not been executed by ChatGPT; have Cursor/IT review and run it under the approved change. If it stops mid-install, preserve the database and directories and investigate; don't rerun by dropping the DB.

```bash
curl -fsS http://127.0.0.1:3012/health
sudo systemctl status sliops-v2-staging sliops-v2-notify --no-pager
sudo bash /opt/sliops-v2-staging/current/deploy/remote/status.sh staging
```

Health must report service `sliops-next`, status `ok`, schema 5 and logistics disabled. Run `manage verify` and `manage preflight` in a protected runtime environment, enroll real verified OIDC subject(s), import approved locations and roster, then test actual employee workflows. No automatic employee release.

## 4. Appgate-protected UI access

IT should review `deploy/nginx-sliops-next.example.conf`, replace `TARGET` with `staging`, and include it **only** in a dedicated approved TLS staging virtual host protected by Appgate. Ensure `nginx -t` succeeds before reloading. Do not modify WOS or peer vhosts. API stays loopback-only. External signing APIs stay disabled until the separate approved boundary and email channel are accepted. Test actual SSO, permissions, S3 upload/read, malware rejection, and worker health.

## 5. Easy frontend updates after initial acceptance

Copy `deploy/deploy-targets.example.json` to gitignored `deploy/deploy-targets.json` and configure the approved private artifact bucket, prefix, instance, and script paths. Verify SSM and scoped IAM. Commit approved changes first. Run local dry runs before remote publish:

```powershell
.\deploy\publish-ui.ps1 -Target staging -LocalDryRun
.\deploy\publish-ui.ps1 -Target staging
.\deploy\status.ps1 -Target staging
```

UI publisher uploads an immutable versioned asset release and switches its symlink; no backend/database/notification worker restart or Nginx reload. Backend-only publish requires the schema already migrated by the owner, and a backup/review. The audit patch disables live production publishing; staging and production example configuration previously shared port 3012, so production must have a separately accepted target. Do not use `-ApproveProduction` to bypass acceptance. SSM/PowerShell live calls were not independently tested here.

## 6. Stop/rollback

Before a first-install failure or security issue becomes an employee incident, stop only the new isolated services:

```bash
sudo systemctl stop sliops-v2-staging sliops-v2-notify sliops-v2-maintainx.timer sliops-v2-workflow-due.timer
```

Remove/disable only the dedicated staging vhost via change control if exposed; retain database and objects for reconciliation. Do not stop PostgreSQL, Nginx, AuthBridge, StarMap, n8n or legacy PM2 globally. No database drops. On later updates use `docs/ROLLBACK.md`, with backups, verified restore, and post-cutover record reconciliation.

## Evidence and limits

- Original ZIP: 146 tests discovered, 141 passed, 5 PostgreSQL-only skips. Corrected source: 149 tests discovered, 144 passed, 5 PostgreSQL-only skips, including Poppler preview. Python 3.13.5; installed dependencies differ from pinned requirements (FastAPI 0.128.2, Starlette 0.50.0, pypdf 5.9.0, etc.).
- Bash syntax, Python compile, JavaScript syntax, locally built backend/UI manifests and safe extraction tested. No live systemd/SSM/PostgreSQL/PowerShell execution. Browser attempted and blocked by `ERR_BLOCKED_BY_ADMINISTRATOR` at synthetic origin; use Cursor's local browser environment.
- Fixed: CRLF Linux scripts; backend rejected its own SQL grant file; missing runtime grants for migrations 4/5; `/health` false HTTP 200; remote script quoting including empty staging args; safe archive extraction/hash verification; no runtime migrations; separate staging-first installation; frontend activation actual running contract and no shared reload; external delivery worker gate; production publish disabled pending independent target acceptance.
- Functional parity is not fully established by this audit. Original roster matrix adapter still explicitly rejects arbitrary matrix layouts; exact approved safety definitions, Legal/Cyber signing boundary, real integrations and native migration acceptance must be tested. External signer delivery payload contains token and code before delivery; do not enable until Cyber reviews queue retention/access and delivery. The archive contains source, not live approvals or live infrastructure verification.
- Engineering staging only, no general employee rollout. All user-mandated functionality remains mandatory; safety publication and external signing remain approval gated, not waived. Do not expose unfinished modules as accepted.
