#!/usr/bin/env bash
# Sets the plugin version everywhere it appears: plugin/config.json and the
# "?v=" cache-busting queries in plugin/index.html (which the panel also shows).
# Usage: tools/bump-version.sh 0.3.2
set -euo pipefail

new="${1:-}"
if [[ ! "$new" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: $0 MAJOR.MINOR.PATCH" >&2
  exit 1
fi

cd "$(dirname "$0")/../plugin"
sed -i -E "s/(\"version\": *\")[0-9]+\.[0-9]+\.[0-9]+(\")/\1$new\2/" config.json
sed -i -E "s/\?v=[0-9]+\.[0-9]+\.[0-9]+/?v=$new/g" index.html

grep -q "\"version\": \"$new\"" config.json
count=$(grep -c "?v=$new" index.html)
echo "plugin version set to $new (config.json + $count asset URLs in index.html)"
