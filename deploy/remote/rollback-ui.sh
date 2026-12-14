#!/usr/bin/env bash
# Point UI current symlink at a previous release. Does not restart backend services.
set -euo pipefail

TARGET="${1:?target staging|production}"
RELEASE_ID="${2:?release_id}"

[[ "$TARGET" == staging && "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$ ]] || exit 2
case "$TARGET" in
  staging|production) ;;
  *) echo "invalid target"; exit 2 ;;
esac

UI_ROOT="/opt/sliops-ui-${TARGET}"
DEST="${UI_ROOT}/releases/${RELEASE_ID}"
if [[ ! -f "${DEST}/index.html" || ! -f "${DEST}/release.manifest.json" ]]; then
  echo "UI release not found or incomplete: ${RELEASE_ID}"
  exit 3
fi

TMP="${UI_ROOT}/.current-next-$$"
ln -sfn "$DEST" "$TMP"
mv -Tf "$TMP" "${UI_ROOT}/current"

python3 - <<PY
import json
m=json.load(open("${DEST}/release.manifest.json"))
print(json.dumps({"rolled_back_to": m.get("release_id"), "commit": m.get("commit")}, sort_keys=True))
PY
