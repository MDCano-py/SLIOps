#!/usr/bin/env bash
# Build the virtualenv and run the test suite. Optionally against a disposable PostgreSQL:
#   SLIOPS_ALLOW_TEST_SCHEMA_RESET=1 SLIOPS_TEST_DATABASE_URL=postgresql://test_user@localhost/sliops_test deploy/prepare.sh
# WARNING: only on a dedicated LOCAL disposable PostgreSQL instance with restricted test credentials.
# The test harness drops the public schema. Never use staging or production credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m venv .venv
.venv/bin/python -m pip install --disable-pip-version-check -r requirements.txt
.venv/bin/python -m unittest discover -s tests -p 'test_*.py' -t . -v
.venv/bin/python -m compileall -q app
printf '%s\n' 'Source preparation done. No database, service, Nginx or production changes have been made.'
