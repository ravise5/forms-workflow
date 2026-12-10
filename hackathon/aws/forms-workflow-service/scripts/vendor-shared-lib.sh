#!/bin/sh
# Copies @aemformssubmission/aem-forms-submissionconfig-reader from a local clone of
# adobe-rnd/aem-forms-shared into vendor/, so `npm install` works without an Artifactory token.
# vendor/ is git-ignored: the shared library is never committed here.
#
#   npm run vendor:shared -- /path/to/aem-forms-shared
#
# Use a clone with the `workflow` submit type (the aem-forms-shared patch in hackathon/aws/fss-patches).
# Once that version is released to Artifactory, depend on it instead (see README, "Shared library").
set -e
SRC="${1:?Usage: npm run vendor:shared -- /path/to/aem-forms-shared}"
PKG="$SRC/packages/aem-forms-submissionconfig-reader"
[ -f "$PKG/package.json" ] || { echo "No package at $PKG"; exit 1; }
DEST="$(dirname "$0")/../vendor/aem-forms-submissionconfig-reader"
rm -rf "$DEST"
mkdir -p "$DEST"
# the package's source and manifest only (no node_modules, tests or git data)
cp "$PKG/package.json" "$DEST/"
cp -R "$PKG/src" "$DEST/"
echo "Vendored $(node -p "require('$PKG/package.json').version") from $PKG into vendor/. Run npm install."
