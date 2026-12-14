#!/usr/bin/env bash
# Full pre-staging verification. Runs in the project virtualenv (.venv) created by prepare.sh.
#   deploy/test-all.sh                 lint + SQLite suite + Chromium browser suites
#   PostgreSQL (disposable, local, named sliops_test*, explicit opt-in):
#   SLIOPS_ALLOW_TEST_SCHEMA_RESET=1 SLIOPS_TEST_DATABASE_URL=postgresql://user@localhost/sliops_test deploy/test-all.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PY=${PYTHON:-.venv/bin/python}
bash deploy/lint.sh
bash deploy/secret-scan.sh
echo "== API, security, migration and concurrency tests (SQLite) =="
SLIOPS_TEST_DATABASE_URL= "$PY" -m unittest discover -s tests -p 'test_*.py' -t .
if [[ -n "${SLIOPS_TEST_DATABASE_URL:-}" ]]; then
  echo "== Same suite on PostgreSQL =="
  "$PY" -m unittest discover -s tests -p 'test_*.py' -t .
fi
echo "== Chromium end-to-end (production CSP) =="
"$PY" -m tests.browser_smoke
"$PY" -m tests.browser_features
"$PY" -m tests.browser_release
"$PY" -m tests.browser_workspace
echo "All pre-staging checks passed. This is not production acceptance."
