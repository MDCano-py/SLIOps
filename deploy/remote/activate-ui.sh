#!/usr/bin/env bash
# Activate a versioned UI release. Does NOT restart backend, notify worker, DB or unrelated services.
set -euo pipefail

TARGET="${1:?target staging|production}"
RELEASE_ID="${2:?release_id}"
ARTIFACT_URI="${3:?s3 uri or local zip}"
EXPECTED_SHA="${4:?sha256}"
API_COMPAT_BACKEND="${5:-1}"

[[ "$TARGET" == staging ]] || { echo "Only staging authorized by this patch"; exit 2; }
[[ "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$ && "$EXPECTED_SHA" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "Invalid release or checksum"; exit 2; }
case "$TARGET" in
  staging) DEFAULT_PORT=3012 ;;
  production) DEFAULT_PORT=3013 ;;
  *) echo "invalid target"; exit 2 ;;
esac
BACKEND_PORT="${BACKEND_PORT:-$DEFAULT_PORT}"

UI_ROOT="/opt/sliops-ui-${TARGET}"
RELEASES="${UI_ROOT}/releases"
WORK="${UI_ROOT}/.incoming"
mkdir -p "$RELEASES" "$WORK"
chmod 0755 "$RELEASES"
chmod 0700 "$WORK"

STAGE="${WORK}/${RELEASE_ID}.partial"
FINAL_ZIP="${WORK}/${RELEASE_ID}.zip"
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

python3 "$(dirname "$0")/verify-artifact.py" ui "$RELEASE_ID" "$FINAL_ZIP" "$STAGE"
PKG="${STAGE}/${RELEASE_ID}"

# Read the actual running backend contract, not a client-supplied compatibility claim.
API_COMPAT_BACKEND="$(curl -fsS "http://127.0.0.1:${BACKEND_PORT}/health" | python3 -c 'import json,sys; h=json.load(sys.stdin); assert h["service"]=="sliops-next" and h["status"]=="ok"; print(h["api_compat"])')"
REQUIRED="$(python3 -c "import json;print(json.load(open('${PKG}/release.manifest.json'))['api_compat_required'])")"
if [[ "${REQUIRED%%.*}" != "${API_COMPAT_BACKEND%%.*}" ]]; then
  echo "api_compat incompatible: ui=$REQUIRED backend=$API_COMPAT_BACKEND"
  exit 6
fi

DEST="${RELEASES}/${RELEASE_ID}"
[[ ! -e "$DEST" ]] || { echo "Immutable release already exists"; exit 7; }
mv "$PKG" "$DEST"
chmod -R a+rX "$DEST"
find "$DEST" -type d -exec chmod 0755 {} +
rm -rf "$STAGE"
# Keep zip briefly for interrupted-transfer forensics; replace with verified copy marker.
echo "$ACTUAL" > "${DEST}/.artifact.sha256"

CURRENT="${UI_ROOT}/current"
TMP="${UI_ROOT}/.current-next-$$"
ln -sfn "$DEST" "$TMP"
mv -Tf "$TMP" "$CURRENT"

# Nginx follows the current symlink; no service reload required.

python3 - <<PY
import json
m=json.load(open("${DEST}/release.manifest.json"))
print(json.dumps({"activated": m.get("release_id"), "commit": m.get("commit"), "asset_prefix": m.get("asset_prefix")}, sort_keys=True))
PY
