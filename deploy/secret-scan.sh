#!/usr/bin/env bash
# Automated secret/sensitive-data scan of the working tree before package/commit.
# Heuristic patterns only — not a substitute for authorized scanner tooling.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -n "${PYTHON:-}" ]]; then
  PY="$PYTHON"
elif [[ -x .venv/Scripts/python.exe ]]; then
  PY=".venv/Scripts/python.exe"
elif [[ -x .venv/bin/python ]]; then
  PY=".venv/bin/python"
else
  PY="python3"
fi
"$PY" - <<'PY'
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(".").resolve()
SKIP_DIRS = {".git", ".venv", "node_modules", "deploy/artifacts", "__pycache__", ".local-dry-run"}
SKIP_SUFFIX = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".xlsx", ".ico", ".woff", ".woff2"}
PATTERNS = [
    ("aws_access_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("private_key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")),
    ("generic_secret_assign", re.compile(r"(?i)(api[_-]?key|secret|password|token)\s*[:=]\s*['\"][^'\"]{16,}")),
    ("jwt_like", re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
]
ALLOW = {
    "tests/harness.py",  # synthetic fixture secrets
    "deploy/secret-scan.sh",
    ".env.example",
}

hits = []
for path in ROOT.rglob("*"):
    if not path.is_file():
        continue
    rel = path.relative_to(ROOT).as_posix()
    if any(part in SKIP_DIRS for part in path.parts):
        continue
    if path.suffix.lower() in SKIP_SUFFIX:
        continue
    if rel in ALLOW or rel.startswith("docs/handoff/"):
        continue
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        continue
    for name, pattern in PATTERNS:
        if pattern.search(text):
            hits.append(f"{rel}: {name}")

if hits:
    print("Secret scan failed:")
    for hit in hits[:50]:
        print(" ", hit)
    sys.exit(1)
print("Secret scan passed (heuristic).")
PY
