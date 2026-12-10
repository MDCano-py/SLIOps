#!/usr/bin/env bash
# Runtime verification only. Run destructive test suites on a separate CI test database.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Load the approved staging runtime environment first}"
.venv/bin/python -m app.manage verify
.venv/bin/python -m app.manage preflight
curl --fail --silent --show-error http://127.0.0.1:3012/health
printf '\n'
systemctl is-active sliops-v2-staging sliops-v2-notify
