#!/usr/bin/env bash
set -euo pipefail

VERSION=$(node -p "require('./package.json').version")
OUTPUT_DIR="../dist"
WGT_NAME="flightboard-v${VERSION}.wgt"

mkdir -p "$OUTPUT_DIR"
rm -f "${OUTPUT_DIR}/${WGT_NAME}"

echo "Packaging Window Seat v${VERSION}..."
# local_config.js is gitignored and holds secrets — never ship it in the .wgt.
zip -r "${OUTPUT_DIR}/${WGT_NAME}" config.xml index.html css js assets \
  -x "*.DS_Store" -x "js/local_config.js" -x "js/local_config.sample.js" -x "js/api.test*"

echo "Package created: ${OUTPUT_DIR}/${WGT_NAME}"
ls -lh "${OUTPUT_DIR}/${WGT_NAME}"
