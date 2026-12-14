#!/usr/bin/env bash
# Read-only release/status snapshot suitable for StarMap collectors (no secrets).
set -euo pipefail

TARGET="${1:-staging}"

case "$TARGET" in
  staging) APP_ROOT="/opt/sliops-v2-staging"; UNIT="sliops-v2-staging"; NOTIFY="sliops-v2-notify"; UI_ROOT="/opt/sliops-ui-staging"; DEFAULT_PORT=3012 ;;
  production) APP_ROOT="/opt/sliops-v2-production"; UNIT="sliops-v2-production"; NOTIFY="sliops-v2-notify-production"; UI_ROOT="/opt/sliops-ui-production"; DEFAULT_PORT=3013 ;;
  *) echo "invalid target"; exit 2 ;;
esac
BACKEND_PORT="${BACKEND_PORT:-$DEFAULT_PORT}"

ui_release=""
ui_commit=""
if [[ -f "${UI_ROOT}/current/release.manifest.json" ]]; then
  ui_release="$(python3 -c "import json;print(json.load(open('${UI_ROOT}/current/release.manifest.json')).get('release_id',''))")"
  ui_commit="$(python3 -c "import json;print(json.load(open('${UI_ROOT}/current/release.manifest.json')).get('commit',''))")"
fi

be_release=""
be_commit=""
if [[ -f "${APP_ROOT}/current/release.manifest.json" ]]; then
  be_release="$(python3 -c "import json;print(json.load(open('${APP_ROOT}/current/release.manifest.json')).get('release_id',''))")"
  be_commit="$(python3 -c "import json;print(json.load(open('${APP_ROOT}/current/release.manifest.json')).get('commit',''))")"
elif [[ -L "${APP_ROOT}/current" ]]; then
  be_release="$(basename "$(readlink -f "${APP_ROOT}/current")")"
fi

health_json="{}"
if curl --fail --silent --show-error "http://127.0.0.1:${BACKEND_PORT}/health" >/tmp/sliops-status-health.json 2>/dev/null; then
  health_json="$(cat /tmp/sliops-status-health.json)"
fi

unit_active="$(systemctl is-active "$UNIT" 2>/dev/null || echo unknown)"
notify_active="$(systemctl is-active "$NOTIFY" 2>/dev/null || echo unknown)"
# Peer services on the shared host — observe only; never mutate.
peer_json="$(python3 - <<'PY'
import json, subprocess
peers = {
  "postgresql": ("systemctl", "is-active", "postgresql"),
  "nginx": ("systemctl", "is-active", "nginx"),
  "starmap": ("systemctl", "is-active", "starmap"),
}
out = {}
for name, cmd in peers.items():
  try:
    out[name] = subprocess.check_output(cmd, text=True).strip()
  except Exception:
    out[name] = "unknown"
print(json.dumps(out))
PY
)"

python3 - <<PY
import json
health = json.loads('''${health_json}''')
peers = json.loads('''${peer_json}''')
print(json.dumps({
  "target": "${TARGET}",
  "frontend": {"release_id": "${ui_release}", "commit": "${ui_commit}", "current": "$(readlink -f "${UI_ROOT}/current" 2>/dev/null || true)"},
  "backend": {"release_id": "${be_release}", "commit": "${be_commit}", "current": "$(readlink -f "${APP_ROOT}/current" 2>/dev/null || true)"},
  "schema_version": health.get("schema_version"),
  "api_compat": health.get("api_compat"),
  "health": health,
  "services": {
    "sliops_api": "${unit_active}",
    "sliops_notify": "${notify_active}",
    **peers,
  },
  "port": int("${BACKEND_PORT}"),
  "logistics": "disabled",
}, indent=2, sort_keys=True))
PY
