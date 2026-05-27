#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 9 executable for the smoke test}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to a disposable Zotero profile directory}"

if [[ ! -x "$ZOTERO_BIN" ]]; then
  echo "ZOTERO_BIN is not executable: $ZOTERO_BIN" >&2
  exit 1
fi

version="$(node -p "require('./package.json').version")"
xpi="dist/paper-reconciler-${version}.xpi"
if [[ ! -f "$xpi" ]]; then
  bash scripts/package-xpi.sh >/dev/null
fi

mkdir -p "$ZOTERO_PROFILE/extensions"
cp "$xpi" "$ZOTERO_PROFILE/extensions/paper-reconciler@example.com.xpi"

timeout_seconds="${ZOTERO_SMOKE_TIMEOUT:-30}"
set +e
timeout "$timeout_seconds" "$ZOTERO_BIN" \
  -profile "$ZOTERO_PROFILE" \
  -ZoteroDebugText \
  -jsconsole
status=$?
set -e

if [[ "$status" -eq 124 ]]; then
  echo "Zotero smoke launch reached the bounded timeout (${timeout_seconds}s)."
  exit 0
fi

exit "$status"
