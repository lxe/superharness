#!/usr/bin/env bash
# Builds CTailcat.xcframework (macOS + iOS arm64 + iOS Simulator arm64/x86_64)
# from upstream tailscale/tailcat into ios/Packages/TailcatKit/CTailcat.xcframework.
set -euo pipefail

TAG="${TAILCAT_TAG:-v0.8.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/Packages/TailcatKit/CTailcat.xcframework"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git clone --depth 1 --branch "$TAG" https://github.com/tailscale/tailcat.git "$TMP/tailcat"
(cd "$TMP/tailcat/swift" && make xcframework)
rm -rf "$DEST"
cp -R "$TMP/tailcat/swift/CTailcat.xcframework" "$DEST"
echo "Installed $DEST"
