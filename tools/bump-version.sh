#!/usr/bin/env bash
# Sets the plugin version everywhere it appears: plugin/config.json and the
# VERSION in plugin/boot.js, which loads every asset with "?v=<version>"
# (the panel also shows it in its status line).
# Usage: tools/bump-version.sh 0.4.1
set -euo pipefail

new="${1:-}"
if [[ ! "$new" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: $0 MAJOR.MINOR.PATCH" >&2
  exit 1
fi

cd "$(dirname "$0")/../plugin"
sed -i -E "s/(\"version\": *\")[0-9]+\.[0-9]+\.[0-9]+(\")/\1$new\2/" config.json
sed -i -E "s/(var VERSION = \")[0-9]+\.[0-9]+\.[0-9]+(\")/\1$new\2/" boot.js

grep -q "\"version\": \"$new\"" config.json
grep -q "var VERSION = \"$new\"" boot.js
echo "plugin version set to $new (config.json, boot.js)"
