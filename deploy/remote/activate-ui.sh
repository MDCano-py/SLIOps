#!/usr/bin/env bash
# Activate a versioned UI release. Does NOT restart backend, notify worker, DB or unrelated services.
set -euo pipefail

TARGET="${1:?target staging|production}"
RELEASE_ID="${2:?release_id}"
ARTIFACT_URI="${3:?s3 uri or local zip}"
EXPECTED_SHA="${4:?sha256}"
API_COMPAT_BACKEND="${5:-1}"

case "$TARGET" in
  staging|production) ;;
  *) echo "invalid target"; exit 2 ;;
esac

UI_ROOT="/opt/sliops-ui-${TARGET}"
RELEASES="${UI_ROOT}/releases"
WORK="${UI_ROOT}/.incoming"
mkdir -p "$RELEASES" "$WORK"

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

unzip -q "$FINAL_ZIP" -d "$STAGE"
PKG="${STAGE}/${RELEASE_ID}"
if [[ ! -f "${PKG}/index.html" || ! -f "${PKG}/release.manifest.json" ]]; then
  echo "UI package missing index.html or release.manifest.json"
  rm -rf "$STAGE" "$FINAL_ZIP"
  exit 4
fi

# Reject backend/secrets/dumps smuggled into a UI package.
while IFS= read -r -d '' f; do
  base="$(basename "$f")"
  ext="${base##*.}"
  case "$base" in
    .env|requirements.txt|requirements-dev.txt|pyproject.toml|Dockerfile|docker-compose.yml)
      echo "forbidden file in UI package: $f"; exit 5 ;;
  esac
  case ".$ext" in
    .py|.pyc|.pyo|.env|.pem|.key|.p12|.pfx|.sql|.dump|.sqlite|.db|.ps1|.sh)
      echo "forbidden suffix in UI package: $f"; exit 5 ;;
  esac
done < <(find "$PKG" -type f -print0)

REQUIRED="$(python3 -c "import json;print(json.load(open('${PKG}/release.manifest.json'))['api_compat_required'])")"
if [[ "${REQUIRED%%.*}" != "${API_COMPAT_BACKEND%%.*}" ]]; then
  echo "api_compat incompatible: ui=$REQUIRED backend=$API_COMPAT_BACKEND"
  exit 6
fi

DEST="${RELEASES}/${RELEASE_ID}"
rm -rf "$DEST"
mv "$PKG" "$DEST"
rm -rf "$STAGE"
# Keep zip briefly for interrupted-transfer forensics; replace with verified copy marker.
echo "$ACTUAL" > "${DEST}/.artifact.sha256"

CURRENT="${UI_ROOT}/current"
TMP="${UI_ROOT}/.current-next-$$"
ln -sfn "$DEST" "$TMP"
mv -Tf "$TMP" "$CURRENT"

# Frontend-only: reload Nginx config; never restart sliops backend units.
if command -v nginx >/dev/null 2>&1; then
  nginx -t
  systemctl reload nginx
fi

python3 - <<PY
import json
m=json.load(open("${DEST}/release.manifest.json"))
print(json.dumps({"activated": m.get("release_id"), "commit": m.get("commit"), "asset_prefix": m.get("asset_prefix")}, sort_keys=True))
PY
