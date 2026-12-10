#!/usr/bin/env bash
# Dependency vulnerability scan (requires network access to the package advisory databases).
set -euo pipefail
cd "$(dirname "$0")/.."
pip-audit -r requirements.txt --progress-spinner off
npm audit --audit-level=low
