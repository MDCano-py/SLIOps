#!/usr/bin/env bash
# Formatting and lint gate. Fails on any finding. Requires dev tools:
#   pip install ruff==0.16.9   and   npm ci   (dev-only; nothing here is deployed)
set -euo pipefail
cd "$(dirname "$0")/.."
ruff format --check app tests
ruff check app tests
npx --no-install prettier --check "web/js/**/*.js" web/style.css
npx --no-install eslint web/js
echo "Formatting and lint checks passed."
