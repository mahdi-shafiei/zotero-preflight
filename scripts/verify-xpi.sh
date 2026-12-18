#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

version="$(node -p "require('./package.json').version")"
dist_dir="${DIST_DIR:-dist}"
xpi="${dist_dir}/zotero-preflight-${version}.xpi"
checksum="${xpi}.sha256"
fixed_xpi="${dist_dir}/zotero-preflight.xpi"
update_manifest="${dist_dir}/update.json"

# A bare `test -f` exits 1 with no output, which reads as a broken gate rather than a
# missing build. Name the file and the step that produces it.
require_build_artifact() {
  if [[ ! -f "$1" ]]; then
    echo "Missing build artifact: $1" >&2
    echo "Run 'npm run package:xpi' first; 'npm test' does not leave one behind." >&2
    exit 1
  fi
}

require_build_artifact "$xpi"
require_build_artifact "$checksum"
require_build_artifact "$fixed_xpi"
require_build_artifact "$update_manifest"

# A release publishes these four files and nothing else. Anything more in the output directory was
# not written by the build, so it is named and refused rather than left for a glob to publish.
unexpected_count=0
while IFS= read -r -d '' present; do
  case "$present" in
    "$xpi" | "$checksum" | "$fixed_xpi" | "$update_manifest") ;;
    *)
      echo "The build did not write this file: $present" >&2
      unexpected_count=$((unexpected_count + 1))
      ;;
  esac
done < <(find "$dist_dir" -mindepth 1 -maxdepth 1 -print0)
if [[ "$unexpected_count" -gt 0 ]]; then
  exit 1
fi

archive_list="$(unzip -l "$xpi")"
required_files=(
  manifest.json
  bootstrap.js
  prefs.js
  preferences.xhtml
  preferences.js
  preferences.css
  locale/en-US/preflight.ftl
  icons/preflight.svg
  chrome/content/run-progress.xhtml
  chrome/content/repair-plan-dialog.xhtml
  chrome/content/repair-plan-dialog.css
  chrome/content/run-progress.css
  chrome/content/dialog-tree.css
  chrome/content/dialog-tree.js
  core/health.js
  core/item-types.js
  core/duplicate-classes.js
  modules/health-runtime.js
  modules/dialog-utils.js
  modules/run-progress.js
  modules/notice-batcher.js
  modules/notice-delivery.js
  modules/repair-plan-dialog.js
  modules/disposable-run.js
  modules/e2e-driver.js
  modules/bench-driver.js
)
# A bare grep here ended the script at the first missing file under `set -e`, with no output.
# Name every missing file, so a packaging rule that drops several shows them all in one run.
missing_count=0
for required_file in "${required_files[@]}"; do
  if ! grep -E "[[:space:]]${required_file//./\\.}$" <<<"$archive_list" >/dev/null; then
    echo "XPI is missing required file: $required_file" >&2
    missing_count=$((missing_count + 1))
  fi
done
if [[ "$missing_count" -gt 0 ]]; then
  exit 1
fi
if grep -E '[[:space:]]plugin/manifest\.json$|[[:space:]]tests/' <<<"$archive_list" >/dev/null; then
  echo "XPI contains files outside plugin root layout" >&2
  exit 1
fi

# Every check above and below derives its reference FROM THE BUILD: package-xpi.sh writes the
# .sha256, the fixed-name copy and update.json around whatever it has just packaged, so each of
# those holds by construction and none of them can tell an XPI built from this tree from one built
# from another tree. A verifier's references need an origin the artefact cannot influence, and the
# only such anchor here is plugin/ itself.
#
# Measured 2026-11-24: a smoke leg ran on a deliberately broken tree, the source was restored from
# a saved copy, and `git status --porcelain` read 0 lines -- dist/ is gitignored, so that proof was
# blind to it. The packaged bootstrap.js still carried the break and this script passed over it.
#
# The archive is a verbatim `(cd plugin && zip -qr ...)` with no substitution, so the comparison is
# byte-exact rather than a heuristic, and it runs in both directions: an entry that disagrees with
# its source file, an entry with no source file, and a source file with no entry.
archive_all="$(unzip -Z1 "$xpi")"
# A listing of nothing but directories leaves this empty rather than ending the script, so the
# liveness check below reports it instead of `grep` exiting 1 with nothing said.
archive_entries="$(grep -v '/$' <<<"$archive_all" || true)"
compared=0
drifted=0
absent=0
while IFS= read -r entry; do
  [[ -n "$entry" ]] || continue
  compared=$((compared + 1))
  source_file="plugin/${entry}"
  if [[ ! -f "$source_file" ]]; then
    echo "XPI carries a file the source tree does not have: $entry" >&2
    drifted=$((drifted + 1))
  elif ! unzip -p "$xpi" "$entry" | cmp -s - "$source_file"; then
    echo "XPI entry does not match the source tree: $entry" >&2
    drifted=$((drifted + 1))
  fi
done <<<"$archive_entries"
while IFS= read -r source_file; do
  entry="${source_file#plugin/}"
  if ! grep -qxF "$entry" <<<"$archive_entries"; then
    echo "Source file missing from the XPI: $entry" >&2
    absent=$((absent + 1))
  fi
done < <(find plugin -type f ! -name '.DS_Store' | sort)
# An equality check passes on nothing. With no entries compared every loop above is a no-op and the
# build would read as corresponding, so the absence of a comparison is refused rather than reported
# as a pass.
if [[ "$compared" -eq 0 ]]; then
  echo "No XPI entries were compared against plugin/: the correspondence check did not run" >&2
  exit 1
fi
if [[ "$drifted" -gt 0 || "$absent" -gt 0 ]]; then
  echo "The XPI was not built from this tree: $drifted of $compared entries disagree, $absent source files missing." >&2
  echo "Run 'npm run package:xpi' and verify again; a restored source file does not rebuild the artefact." >&2
  exit 1
fi

actual_hash="$(sha256sum "$xpi" | cut -d ' ' -f1)"

# The files published beside the XPI are written again here, from the tree and the hash of the XPI
# just checked against it, and must match byte for byte. Checking only the hash inside them let an
# update.json that named another download, or other Zotero versions, through.
expected_checksum="$(printf '%s  %s' "$actual_hash" "$(basename "$xpi")")"
if ! printf '%s\n' "$expected_checksum" | cmp -s - "$checksum"; then
  echo "$checksum is not the checksum of $xpi" >&2
  echo "  expected: $expected_checksum" >&2
  echo "  recorded: $(cat "$checksum")" >&2
  exit 1
fi

# The fixed-name download must be the release build itself, not merely a file of the same name.
fixed_hash="$(sha256sum "$fixed_xpi" | cut -d ' ' -f1)"
if [[ "$fixed_hash" != "$actual_hash" ]]; then
  echo "$fixed_xpi is not the same file as $xpi" >&2
  echo "  $xpi: $actual_hash" >&2
  echo "  $fixed_xpi: $fixed_hash" >&2
  exit 1
fi

expected_update="$(mktemp)"
trap 'rm -f "$expected_update"' EXIT
node scripts/lib/update-manifest.js "$actual_hash" > "$expected_update"
if ! cmp -s "$expected_update" "$update_manifest"; then
  echo "$update_manifest is not the update.json this tree writes for $xpi:" >&2
  diff -u "$expected_update" "$update_manifest" >&2 || true
  exit 1
fi
