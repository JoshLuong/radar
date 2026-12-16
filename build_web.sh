#!/usr/bin/env bash
# Web build: the TV's files with web/config.js as js/config.js, into dist/web (netlify.toml).
set -euo pipefail
cd "$(dirname "$0")"
rm -rf dist/web && mkdir -p dist/web/js
cp -R index.html css assets dist/web/
cp js/*.js dist/web/js/
cp web/config.js dist/web/js/config.js
echo "Web build: dist/web ($(du -sh dist/web | cut -f1))"
