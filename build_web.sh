#!/usr/bin/env bash
# Web build: the TV's files with web/config.js as js/config.js, plus the install tags and phone layer, into dist/web (netlify.toml).
set -euo pipefail
cd "$(dirname "$0")"
rm -rf dist/web && mkdir -p dist/web/js dist/web/css
cp -R assets dist/web/
cp css/style.css web/mobile.css dist/web/css/
cp js/*.js dist/web/js/
cp web/config.js dist/web/js/config.js
cp web/mobile.js dist/web/js/
cp web/manifest.webmanifest web/icon-192.png web/icon-512.png web/apple-touch-icon.png web/favicon-32.png web/og-image.png dist/web/
node web/make-index.js > dist/web/index.html
echo "Web build: dist/web ($(du -sh dist/web | cut -f1))"
