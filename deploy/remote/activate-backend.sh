#!/usr/bin/env bash
# Activate a versioned backend release. Restarts only SLIOps Next units for the target.
# Does not touch legacy WOS/PM2, AuthBridge, StarMap, n8n or shared PostgreSQL peer databases.
set -euo pipefail

TARGET="${1:?target staging|production}"
RELEASE_ID="${2:?release_id}"
ARTIFACT_URI="${3:?s3 uri or local zip}"
EXPECTED_SHA="${4:?sha256}"
APPROVED_REVISION="${5:-}"
RUN_MIGRATE="${6:-1}"

case "$TARGET" in
  staging) APP_ROOT="/opt/sliops-v2-staging"; UNIT="sliops-v2-staging"; NOTIFY="sliops-v2-notify"; ENV_FILE="/etc/sliops-v2-staging.env" ;;
  production) APP_ROOT="/opt/sliops-v2-production"; UNIT="sliops-v2-production"; NOTIFY="sliops-v2-notify-production"; ENV_FILE="/etc/sliops-v2-production.env" ;;
  *) echo "invalid target"; exit 2 ;;
esac

if [[ "$TARGET" == "production" && -z "$APPROVED_REVISION" ]]; then
  echo "production backend publish requires approved revision"
  exit 2
fi

RELEASES="${APP_ROOT}/releases"
WORK="${APP_ROOT}/.incoming"
mkdir -p "$RELEASES" "$WORK"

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

unzip -q "$FINAL_ZIP" -d "$STAGE"
PKG="${STAGE}/${RELEASE_ID}"
if [[ ! -f "${PKG}/release.manifest.json" || ! -d "${PKG}/app" ]]; then
  echo "backend package incomplete"
  exit 4
fi

# Reject credentials / dumps inside the artifact.
if find "$PKG" -type f \( -name '.env' -o -name '*.pem' -o -name '*.key' -o -name '*.dump' -o -name '*.sql' \) | grep -q .; then
  echo "forbidden credential/dump file in backend package"
  exit 5
fi

COMMIT="$(python3 -c "import json;print(json.load(open('${PKG}/release.manifest.json')).get('commit',''))")"
if [[ "$TARGET" == "production" && "$COMMIT" != "$APPROVED_REVISION" ]]; then
  echo "approved revision mismatch: package=$COMMIT approved=$APPROVED_REVISION"
  exit 6
fi

DEST="${RELEASES}/${RELEASE_ID}"
rm -rf "$DEST"
mv "$PKG" "$DEST"
rm -rf "$STAGE"

# Build/refresh venv inside the release directory (immutable after activation).
python3 -m venv "${DEST}/.venv"
"${DEST}/.venv/bin/pip" install --upgrade pip
"${DEST}/.venv/bin/pip" install -r "${DEST}/requirements.txt"

if [[ "$RUN_MIGRATE" == "1" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  (cd "$DEST" && .venv/bin/python -m app.manage migrate)
fi

PREV="$(readlink -f "${APP_ROOT}/current" || true)"
TMP="${APP_ROOT}/.current-next-$$"
ln -sfn "$DEST" "$TMP"
mv -Tf "$TMP" "${APP_ROOT}/current"

# Export release markers for /health without embedding secrets.
printf 'SLIOPS_BACKEND_RELEASE=%s\nSLIOPS_BACKEND_COMMIT=%s\n' "$RELEASE_ID" "$COMMIT" > "${APP_ROOT}/release.env"
# Merge into unit EnvironmentFile is operator-owned; systemd unit may EnvironmentFile= this path.

systemctl restart "$UNIT"
systemctl restart "$NOTIFY" 2>/dev/null || true

# Health probe (loopback only).
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl --fail --silent --show-error "http://127.0.0.1:3012/health" >/tmp/sliops-health.json; then
    break
  fi
  sleep 2
done
curl --fail --silent --show-error "http://127.0.0.1:3012/health" >/tmp/sliops-health.json

python3 - <<PY
import json
print(json.dumps({
  "activated": "${RELEASE_ID}",
  "commit": "${COMMIT}",
  "previous": "${PREV}",
  "health": json.load(open("/tmp/sliops-health.json")),
}, sort_keys=True))
PY
