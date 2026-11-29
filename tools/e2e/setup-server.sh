#!/bin/bash
# One-off (idempotent) server setup for the browser tests:
#  - a dedicated Nextcloud test user (password generated and stored in the local config),
#  - blank docx/xlsx/pptx fixtures in its e2e/ folder (copied from the document server's
#    own "new file" templates); each test opens a fresh copy of one of them.
# Usage: tools/e2e/setup-server.sh
set -euo pipefail

CONFIG="${EOAI_E2E_CONFIG:-$HOME/.config/eoai-e2e/config.env}"
if [ ! -f "$CONFIG" ]; then
  mkdir -p "$(dirname "$CONFIG")"
  cp "$(dirname "$0")/config.example.env" "$CONFIG"
  chmod 600 "$CONFIG"
  echo "Created $CONFIG: fill in the server details, then run this again." >&2
  exit 1
fi
# shellcheck disable=SC1090
. "$CONFIG"

if [ -z "${EOAI_TEST_PASSWORD:-}" ]; then
  EOAI_TEST_PASSWORD=$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 28)
  sed -i "s|^EOAI_TEST_PASSWORD=.*|EOAI_TEST_PASSWORD=$EOAI_TEST_PASSWORD|" "$CONFIG"
  chmod 600 "$CONFIG"
  echo "Generated a test password (stored in $CONFIG)."
fi

# The script and password go over SSH on stdin, never on a command line.
{
  printf 'set -euo pipefail\n'
  printf 'NC=%q DS=%q U=%q PW=%q\n' "$EOAI_NC_CONTAINER" "$EOAI_DS_CONTAINER" "$EOAI_TEST_USER" "$EOAI_TEST_PASSWORD"
  cat <<'REMOTE'
occ() { docker exec -u www-data "$@"; }
if occ "$NC" php occ user:info "$U" >/dev/null 2>&1; then
  docker exec -u www-data -e OC_PASS="$PW" "$NC" php occ user:resetpassword --password-from-env "$U" >/dev/null
  echo "User $U exists (password reset to the configured one)."
else
  docker exec -u www-data -e OC_PASS="$PW" "$NC" php occ user:add --password-from-env --display-name "E2E test" "$U" >/dev/null
  echo "Created user $U."
fi
occ "$NC" php occ user:setting "$U" firstrunwizard show 0

DD=$(occ "$NC" php occ config:system:get datadirectory)
DIR="$DD/$U/files/e2e"
docker exec -u www-data "$NC" mkdir -p "$DIR/runs"
TMP=$(mktemp -d)
for ext in docx xlsx pptx; do
  docker cp "$DS:/var/www/euro-office/documentserver/document-templates/new/en-US/new.$ext" "$TMP/blank.$ext"
  docker cp "$TMP/blank.$ext" "$NC:$DIR/blank.$ext"
done
rm -rf "$TMP"
docker exec "$NC" sh -c "chown -R www-data:www-data \"$DIR\" && chmod 664 \"$DIR\"/blank.*"
occ "$NC" php occ files:scan --path="$U/files/e2e" >/dev/null
echo "Fixtures ready in $U/files/e2e: blank.docx blank.xlsx blank.pptx"
REMOTE
} | ssh "$EOAI_SSH_HOST" bash -s
