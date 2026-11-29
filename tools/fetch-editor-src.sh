#!/bin/bash
# Copies the document server's editor bundles to a local cache and pretty-prints
# them, so they can be searched quickly (the originals are minified onto a few
# multi-megabyte lines). One copy per document server build; reruns are no-ops.
#
#   ~/.cache/eurooffice-src/<build>/{word,cell,slide}/app.js     (web-apps UI)
#   ~/.cache/eurooffice-src/<build>/{word,cell,slide}/sdk-all.js (sdkjs core)
#   ~/.cache/eurooffice-src/current -> <build>
#
# Usage: tools/fetch-editor-src.sh [--force]
# Reads EOAI_SSH_HOST and EOAI_DS_CONTAINER from ~/.config/eoai-e2e/config.env.
set -euo pipefail

CONFIG="${EOAI_E2E_CONFIG:-$HOME/.config/eoai-e2e/config.env}"
# shellcheck disable=SC1090
. "$CONFIG"
DS_ROOT=/var/www/euro-office/documentserver
OUT_BASE="$HOME/.cache/eurooffice-src"
HERE="$(cd "$(dirname "$0")" && pwd)"
BEAUTIFY="$HERE/e2e/node_modules/.bin/js-beautify"
[ -x "$BEAUTIFY" ] || { echo "Run 'npm install' in tools/e2e first." >&2; exit 1; }

BUILD=$(ssh "$EOAI_SSH_HOST" "docker exec $EOAI_DS_CONTAINER sh -c \"grep -o -E '[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{20,}' $DS_ROOT/web-apps/apps/api/documents/api.js | head -1\"")
[ -n "$BUILD" ] || { echo "Could not read the document server build." >&2; exit 1; }
OUT="$OUT_BASE/$BUILD"
if [ -f "$OUT/.complete" ] && [ "${1:-}" != "--force" ]; then
  echo "Already have $BUILD in $OUT"
  ln -sfn "$BUILD" "$OUT_BASE/current"
  exit 0
fi

echo "Fetching editor bundles for $BUILD..."
mkdir -p "$OUT"
declare -A APPDIR=([word]=documenteditor [cell]=spreadsheeteditor [slide]=presentationeditor)
for ed in word cell slide; do
  mkdir -p "$OUT/$ed/min"
  ssh "$EOAI_SSH_HOST" "docker exec $EOAI_DS_CONTAINER cat $DS_ROOT/web-apps/apps/${APPDIR[$ed]}/main/app.js" > "$OUT/$ed/min/app.js"
  ssh "$EOAI_SSH_HOST" "docker exec $EOAI_DS_CONTAINER cat $DS_ROOT/sdkjs/$ed/sdk-all.js" > "$OUT/$ed/min/sdk-all.js"
done

echo "Pretty-printing (about a minute)..."
pids=()
for ed in word cell slide; do
  for f in app.js sdk-all.js; do
    "$BEAUTIFY" --indent-size 1 --max-preserve-newlines 1 "$OUT/$ed/min/$f" > "$OUT/$ed/$f" &
    pids+=($!)
  done
done
for p in "${pids[@]}"; do wait "$p"; done

touch "$OUT/.complete"
ln -sfn "$BUILD" "$OUT_BASE/current"
du -sh "$OUT"
echo "Done: $OUT_BASE/current/{word,cell,slide}/{app.js,sdk-all.js} (minified originals in */min/)"
