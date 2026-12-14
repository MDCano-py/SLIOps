#!/usr/bin/env bash
# Fresh isolated installation only. Does NOT change shared Nginx, legacy WOS, peer services or existing databases.
set -euo pipefail
umask 077
[[ "$EUID" == 0 ]] || { echo 'Run as approved root administrator'; exit 2; }
[[ "${1:-}" == '--approved-isolated-staging' ]] || { echo 'Explicit staging change approval required'; exit 2; }
cd "$(dirname "$0")/.."
SRC="$PWD"
ROOT=/opt/sliops-v2-staging
UI=/opt/sliops-ui-staging
ENV=/etc/sliops-v2-staging.env
OWNER=/etc/sliops-v2-staging-owner.env
for f in "$ENV" "$OWNER"; do
  [[ -f "$f" && ! -L "$f" && "$(stat -c %u:%a "$f")" == 0:600 ]] || { echo "Protected root-owned mode 600 file required: $f"; exit 2; }
done
[[ ! -e "$ROOT/current" && ! -L "$ROOT/current" && ! -e "$UI/current" && ! -L "$UI/current" ]] || { echo 'Not a fresh install; use upgrade/rollback procedure'; exit 2; }
for unit in sliops-v2-staging sliops-v2-notify sliops-v2-maintainx sliops-v2-workflow-due; do
  [[ ! -e "/etc/systemd/system/$unit.service" ]] || { echo "Existing unit $unit: stop and review"; exit 2; }
done
for cmd in python3 psql ss curl pdftoppm systemctl; do command -v "$cmd" >/dev/null || { echo "Missing $cmd"; exit 2; }; done
if ss -H -ltn 'sport = :3012' | grep -q .; then echo 'Port 3012 occupied; no changes made'; exit 2; fi
if grep -Eq 'REPLACE|<[^>]+>' "$ENV" "$OWNER"; then echo 'Replace config placeholders through protected process'; exit 2; fi
set -a
source "$ENV"
source "$OWNER"
set +a
: "${DATABASE_URL:?Runtime DSN required}"
: "${SCHEMA_OWNER_DSN:?Schema-owner DSN required in owner env}"
[[ "${AUTHBRIDGE_MODE:-}" == oidc && "${SLIOPS_EXTERNAL_SIGNING:-off}" == off && -z "${SLIOPS_NOTIFY_CHANNELS:-}" ]] || { echo 'Initial stage requires OIDC, external signing off and external notifications off'; exit 2; }
[[ "${SLIOPS_UI_ROOT:-}" == "$UI/current" && "${SLIOPS_UI_RELEASES:-}" == "$UI/releases" ]] || { echo 'Set both UI paths in runtime env'; exit 2; }
: "${SLIOPS_DOCUMENT_BUCKET:?Private staging bucket required}"
: "${SLIOPS_SCAN_COMMAND:?Approved scanner required}"
# Owner env is not installed in systemd. Never log either DSN.
# Confirm isolated database name and independent unprivileged runtime role before DDL.
owner_name=$(PGDATABASE="$SCHEMA_OWNER_DSN" psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT current_database()')
app_name=$(PGDATABASE="$DATABASE_URL" psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT current_database()')
[[ "$owner_name" =~ ^sliops_v2_staging(_[a-zA-Z0-9]+)?$ && "$owner_name" == "$app_name" ]] || { echo 'Wrong database target'; exit 2; }
owner_role=$(PGDATABASE="$SCHEMA_OWNER_DSN" psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT current_user')
app_role=$(PGDATABASE="$DATABASE_URL" psql -XAt -v ON_ERROR_STOP=1 -c 'SELECT current_user')
[[ "$owner_role" != "$app_role" ]] || { echo 'Runtime cannot be schema owner'; exit 2; }
[[ $(PGDATABASE="$SCHEMA_OWNER_DSN" psql -XAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == 0 ]] || { echo 'Database not empty; use reviewed upgrade procedure'; exit 2; }
# Check caller has configured the same database server for both roles; DBA must verify TLS/host/IAM isolation.
python3 - <<'PY'
import os
from urllib.parse import urlsplit
owner=urlsplit(os.environ['SCHEMA_OWNER_DSN']); app=urlsplit(os.environ['DATABASE_URL'])
assert owner.scheme in ('postgresql','postgres') and app.scheme in ('postgresql','postgres')
assert (owner.hostname,owner.port or 5432,owner.path)==(app.hostname,app.port or 5432,app.path), 'Owner/runtime target mismatch'
PY
ID="initial-$(date -u +%Y%m%dT%H%M%SZ)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# Build both artifacts from this exact reviewed source. No credentials included.
OUT="$WORK" RELEASE_ID="$ID" python3 - <<'PY'
import os
from pathlib import Path
from app.deploy_packaging import build_backend_package, build_ui_package
for build in (build_backend_package,build_ui_package):
    build(release_id=os.environ['RELEASE_ID'],commit='b49375a-audit-patch',out_dir=Path(os.environ['OUT']))
PY
install -d -m 0755 "$ROOT" "$ROOT/releases" "$UI" "$UI/releases"
python3 deploy/remote/verify-artifact.py backend "$ID" "$WORK/sliops-backend-$ID.zip" "$ROOT/releases"
python3 deploy/remote/verify-artifact.py ui "$ID" "$WORK/sliops-ui-$ID.zip" "$UI/releases"
DEST="$ROOT/releases/$ID"
# Extraction under restrictive umask; make source readable but not writable by service user.
chmod -R a+rX "$DEST" "$UI/releases/$ID"
find "$DEST" "$UI/releases/$ID" -type d -exec chmod 0755 {} +
python3 -m venv "$DEST/.venv"
"$DEST/.venv/bin/pip" install --require-virtualenv -r "$DEST/requirements.txt"
(cd "$DEST" && .venv/bin/python -c 'from app.main import config_env; config_env()')
(cd "$DEST" && DATABASE_URL="$SCHEMA_OWNER_DSN" .venv/bin/python -m app.manage migrate)
PGDATABASE="$SCHEMA_OWNER_DSN" psql -X --set=ON_ERROR_STOP=1 --set=expected_database="$owner_name" --set=runtime_role="$app_role" -f "$DEST/deploy/runtime-grants.sql"
(cd "$DEST" && .venv/bin/python -m app.manage verify)
# New service account only; never alter a preexisting account's identity or permissions.
if ! id sliops >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$ROOT" --shell /usr/sbin/nologin sliops
else
  [[ "$(getent passwd sliops | cut -d: -f6)" == "$ROOT" && "$(getent passwd sliops | cut -d: -f7)" == /usr/sbin/nologin ]] || { echo "Existing sliops account is not the dedicated staging account"; exit 2; }
fi
chmod -R a+rX "$DEST/.venv"
ln -s "$DEST" "$ROOT/current"
ln -s "$UI/releases/$ID" "$UI/current"
for unit in sliops-v2-staging.service sliops-v2-notify.service sliops-v2-maintainx.service sliops-v2-maintainx.timer sliops-v2-workflow-due.service sliops-v2-workflow-due.timer; do
  install -m 0644 "$DEST/deploy/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
if ! systemctl start sliops-v2-staging sliops-v2-notify; then
  systemctl stop sliops-v2-staging sliops-v2-notify || true
  exit 1
fi
if ! (for i in $(seq 1 30); do curl -fsS --max-time 3 http://127.0.0.1:3012/health && exit 0; sleep 2; done; exit 1); then
  systemctl stop sliops-v2-staging sliops-v2-notify
  echo 'Health failed: isolated services stopped; preserve files/database for review.'; exit 1
fi
printf '\nInstalled isolated loopback candidate. Nginx unchanged; timers not enabled. Complete identity, storage, data and owner acceptance before exposing any users.\n'
