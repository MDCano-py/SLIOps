# Windows PowerShell — clean Cursor workspace

Download `SLIOps-Cursor-Handoff.zip` into Downloads. The archive contains one top-level `sliops-next` folder. Run these commands in a NEW PowerShell window, not the old workspace. Choose another company-approved local path if necessary. Do not use a synced personal folder or a public repo. Nothing here connects to EC2 or production. Company approval for AI processing and secret scanning is a prerequisite.

```powershell
$ErrorActionPreference = 'Stop'
$zip = Join-Path $HOME 'Downloads\SLIOps-Cursor-Handoff.zip'
$parent = Join-Path $HOME 'source'
$repo = Join-Path $parent 'sliops-next'
if (-not (Test-Path -LiteralPath $zip -PathType Leaf)) { throw "Download the handoff ZIP first: $zip" }
if (Test-Path -LiteralPath $repo) { throw "Destination already exists; choose a NEW empty location: $repo" }
New-Item -ItemType Directory -Path $parent -Force | Out-Null
Get-FileHash -LiteralPath $zip -Algorithm SHA256
Expand-Archive -LiteralPath $zip -DestinationPath $parent
Set-Location -LiteralPath $repo
if (-not (Test-Path AGENTS.md) -or -not (Test-Path app/main.py)) { throw 'Unexpected archive layout' }
if (Test-Path .git) { throw 'Unexpected inherited Git history' }
git init -b main
if ($LASTEXITCODE -ne 0) { throw 'Git initialization failed' }
git status --short
Get-Content START-HERE.md
# Open only this folder in Cursor. If CLI isn't installed, File > Open Folder in Cursor.
if (Get-Command cursor -ErrorAction SilentlyContinue) { cursor $repo } else { Write-Host "Open only this folder in Cursor: $repo" }
```

Paste `CURSOR-PROMPT.md` into Cursor Agent (or run `Get-Content -Raw CURSOR-PROMPT.md | Set-Clipboard`). Review approvals and data privacy settings. Do not open legacy workspace alongside this one, do not add remote/push until the approved private repo is provisioned and scan/review is complete. Avoid any auto-approval of destructive or live commands. `.gitignore` is defense in depth only, not DLP.

## Optional local baseline checks (can be delegated to Cursor)
Only synthetic tests, not real data. Use approved Python 3.12/3.13 and Node/npm; shell scripts under deploy are Bash (WSL or approved Linux CI preferred for full suite). This PowerShell sequence uses Windows native commands for SQLite and lint. Dependencies must be available from approved package mirrors; if install fails, do not bypass pins or integrity without review. The runtime tests import local test app, not production app. Ensure no inherited deployment configuration; do not set DATABASE_URL. No live API calls.

```powershell
Set-Location $repo
# Remove only environment variables in THIS shell, not persisted system settings.
Get-ChildItem Env: | Where-Object Name -Match '^(SLIOPS_|AUTHBRIDGE_|MAINTAINX_|DATABASE_URL$|SESSION_SECRET$|PORTAL_BASE_URL$|ALLOWED_EMAIL_DOMAINS$|AWS_)' | ForEach-Object { Remove-Item "Env:$($_.Name)" }
py -3.13 -m venv .venv  # use py -3.12 if 3.13 is unavailable
if ($LASTEXITCODE -ne 0) { throw 'Create an approved Python 3.12/3.13 environment first' }
$python = Join-Path $repo '.venv\Scripts\python.exe'
& $python -m pip install -r requirements-dev.txt
if ($LASTEXITCODE -ne 0) { throw 'Pinned dependency installation failed' }
npm ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
& $python -m unittest discover -s tests -p 'test_*.py' -t .
# Record actual test result; five PG-only tests skipped in prior suite.
& $python -m ruff format --check app tests
& $python -m ruff check app tests
npm run format:check
npm run lint
& $python -m pip_audit -r requirements.txt --progress-spinner off
npm audit --audit-level=low
# Browser tests require approved Chromium installation and Poppler on PATH.
& $python -m playwright install chromium
& $python -m tests.browser_smoke
& $python -m tests.browser_features
```

The native browser scripts may depend on Unix utilities/Poppler; if needed use approved WSL/Linux CI. Full PostgreSQL tests must run on a disposable LOCAL PostgreSQL instance with strict `sliops_test[_suffix]` name and dedicated test role, explicit opt-in; never against EC2, stage, prod or tunneled remote. See `tests/harness.py`, `deploy/test-all.sh` and `docs/STAGING-DEPLOYMENT.md`. Do not give this shell a staging `DATABASE_URL`.

## Git baseline (after approved secret/data scan and review)
```powershell
git status --short
git add --all
git diff --cached --stat
# Review staged paths and approved scanner result before committing; never paste secrets in chat.
git commit -m "Import unified SLIOps corrective baseline and Cursor handoff"
git switch -c feature/core-completion
```

Create a NEW approved private company Git repository through your normal IT process, set remote only after verification (do not use old origin). Push only after review/approval. No automatic production deployment. Commit each coherent workstream, keep one authoritative main and reviewed pull requests.
