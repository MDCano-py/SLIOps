#!/usr/bin/env bash
# Activate a versioned backend release. Restarts only SLIOps Next units for the target.
# Does not touch legacy WOS/PM2, AuthBridge, StarMap, n8n or shared PostgreSQL peer databases.
set -euo pipefail

TARGET="${1:?target staging|production}"
RELEASE_ID="${2:?release_id}"
ARTIFACT_URI="${3:?s3 uri or local zip}"
EXPECTED_SHA="${4:?sha256}"
APPROVED_REVISION="${5:-}"
RUN_MIGRATE="${6:-0}"
[[ "$RUN_MIGRATE" == 0 ]] || { echo "Run approved schema-owner migrations separately; runtime must never migrate"; exit 2; }

[[ "$TARGET" == staging ]] || { echo "Only staging authorized by this patch"; exit 2; }
[[ "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$ && "$EXPECTED_SHA" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "Invalid release or checksum"; exit 2; }
case "$TARGET" in
  staging) APP_ROOT="/opt/sliops-v2-staging"; UNIT="sliops-v2-staging"; NOTIFY="sliops-v2-notify"; ENV_FILE="/etc/sliops-v2-staging.env"; DEFAULT_PORT=3012 ;;
  production) APP_ROOT="/opt/sliops-v2-production"; UNIT="sliops-v2-production"; NOTIFY="sliops-v2-notify-production"; ENV_FILE="/etc/sliops-v2-production.env"; DEFAULT_PORT=3013 ;;
  *) echo "invalid target"; exit 2 ;;
esac
BACKEND_PORT="${BACKEND_PORT:-$DEFAULT_PORT}"

if [[ "$TARGET" == "production" && -z "$APPROVED_REVISION" ]]; then
  echo "production backend publish requires approved revision"
  exit 2
fi

RELEASES="${APP_ROOT}/releases"
WORK="${APP_ROOT}/.incoming"
mkdir -p "$RELEASES" "$WORK"
chmod 0755 "$RELEASES"
chmod 0700 "$WORK"

FINAL_ZIP="${WORK}/${RELEASE_ID}.zip"
STAGE="${WORK}/${RELEASE_ID}.partial"
rm -rf "$STAGE"
mkdir -p "$STAGE"

if [[ "$ARTIFACT_URI" == s3://* ]]; then
  aws s3 cp "$ARTIFACT_URI" "$FINAL_ZIP" --only-show-errors
else
  cp "$ARTIFACT_URI" "$FINAL_ZIP"
fi

ACTUAL="$(sha256sum "$FINAL_ZIP" | awk '{print $1}')"
if [[ "$ACTUAL" != "$EXPECTED_SHA" ]]; then
  echo "checksum mismatch: expected=$EXPECTED_SHA actual=$ACTUAL"
  rm -f "$FINAL_ZIP"
  exit 3
fi

python3 "$(dirname "$0")/verify-artifact.py" backend "$RELEASE_ID" "$FINAL_ZIP" "$STAGE"
PKG="${STAGE}/${RELEASE_ID}"

COMMIT="$(python3 -c "import json;print(json.load(open('${PKG}/release.manifest.json')).get('commit',''))")"
if [[ "$TARGET" == "production" && "$COMMIT" != "$APPROVED_REVISION" ]]; then
  echo "approved revision mismatch: package=$COMMIT approved=$APPROVED_REVISION"
  exit 6
fi

DEST="${RELEASES}/${RELEASE_ID}"
[[ ! -e "$DEST" ]] || { echo "Immutable release already exists"; exit 7; }
mv "$PKG" "$DEST"
chmod -R a+rX "$DEST"
find "$DEST" -type d -exec chmod 0755 {} +
rm -rf "$STAGE"

# Build/refresh venv inside the release directory (immutable after activation).
python3 -m venv "${DEST}/.venv"
"${DEST}/.venv/bin/pip" install --upgrade pip
"${DEST}/.venv/bin/pip" install -r "${DEST}/requirements.txt"

# Verify schema/permissions using runtime DSN before changing the live pointer.
set -a
source "$ENV_FILE"
set +a
(cd "$DEST" && .venv/bin/python -m app.manage verify)
(cd "$DEST" && .venv/bin/python - <<'PYCODE'
import os
from app.core.db import DB
from app.core.schema import MIGRATIONS
with DB(os.environ['DATABASE_URL']).tx() as q:
    assert q.one('SELECT current_database() AS name')['name'].startswith('sliops_v2_staging'), 'Wrong target database'
    assert {r['version'] for r in q.all('SELECT version FROM schema_migrations')} == {v for v, _ in MIGRATIONS}, 'Schema-owner migration required before activation'
PYCODE
)

PREV="$(readlink -f "${APP_ROOT}/current" || true)"
TMP="${APP_ROOT}/.current-next-$$"
ln -sfn "$DEST" "$TMP"
mv -Tf "$TMP" "${APP_ROOT}/current"

# Export release markers for /health without embedding secrets.
printf 'SLIOPS_BACKEND_RELEASE=%s\nSLIOPS_BACKEND_COMMIT=%s\n' "$RELEASE_ID" "$COMMIT" > "${APP_ROOT}/release.env"
# Merge into unit EnvironmentFile is operator-owned; systemd unit may EnvironmentFile= this path.

rollback_failed_activation() {
  if [[ -n "$PREV" && -d "$PREV" ]]; then
    ln -sfn "$PREV" "$TMP"; mv -Tf "$TMP" "${APP_ROOT}/current"
    systemctl restart "$UNIT" "$NOTIFY" || true
  else
    systemctl stop "$UNIT" "$NOTIFY" || true
  fi
}
trap rollback_failed_activation ERR
systemctl restart "$UNIT" "$NOTIFY"

# Health probe (loopback only). Require status=ok — HTTP 2xx alone is not success.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl --fail --silent --show-error "http://127.0.0.1:${BACKEND_PORT}/health" >/tmp/sliops-health.json; then
    if python3 -c 'import json,sys; h=json.load(open("/tmp/sliops-health.json")); sys.exit(0 if h.get("status")=="ok" and h.get("service")=="sliops-next" else 1)'; then
      break
    fi
  fi
  sleep 2
done
curl --fail --silent --show-error "http://127.0.0.1:${BACKEND_PORT}/health" >/tmp/sliops-health.json
python3 -c 'import json,sys; h=json.load(open("/tmp/sliops-health.json"));
assert h.get("status")=="ok" and h.get("service")=="sliops-next", h
commit=h.get("backend",{}).get("commit") or ""
expected="'"${COMMIT}"'"
assert not expected or not commit or commit==expected, (commit, expected)
'

trap - ERR
python3 - <<PY
import json
print(json.dumps({
  "activated": "${RELEASE_ID}",
  "commit": "${COMMIT}",
  "previous": "${PREV}",
  "port": int("${BACKEND_PORT}"),
  "health": json.load(open("/tmp/sliops-health.json")),
}, sort_keys=True))
PY
