#!/usr/bin/env bash
# The Rule 2 gate: the pinned ESLint from tools/lint over every tracked JavaScript file outside
# tests/, failing on any finding. eslint.config.mjs holds the two limits and refuses inline
# directives, so a finding cannot be excused, only fixed.
#
# The corpus is git's list of tracked files, passed explicitly, and the run is refused unless
# ESLint reports on every one of them: a file an ignore pattern swallowed would otherwise pass
# by never being read.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

eslint="tools/lint/node_modules/.bin/eslint"
if [[ ! -x "$eslint" ]]; then
  echo "ESLint is not installed: run npm ci --prefix tools/lint" >&2
  exit 1
fi

mapfile -t files < <(git ls-files -- '*.js' '*.mjs' ':!tests/' ':!tools/')
if [[ "${#files[@]}" -eq 0 ]]; then
  echo "No tracked JavaScript files were found, so there is nothing to vouch for" >&2
  exit 1
fi

report="$(mktemp)"
trap 'rm -f "$report"' EXIT
set +e
"$eslint" --format json --output-file "$report" -- "${files[@]}"
eslint_status=$?
set -e
# 1 means findings, which the report below lists; anything higher is ESLint failing to run.
if [[ "$eslint_status" -gt 1 ]]; then
  echo "ESLint itself failed (exit $eslint_status)" >&2
  exit "$eslint_status"
fi

REPORT="$report" EXPECTED="${#files[@]}" ROOT="$repo_root" node <<'NODE'
// ESLint exits 1 for findings and for some failures to run at all, so a report that is missing or
// unreadable is the only sign of the second, and it must not be read as "no findings".
let results;
try {
  results = JSON.parse(require('node:fs').readFileSync(process.env.REPORT, 'utf8'));
} catch (error) {
  console.error(`ESLint wrote no readable report, so nothing was checked: ${error.message}`);
  process.exit(2);
}
const expected = Number(process.env.EXPECTED);
let findings = 0;
for (const result of results) {
  for (const message of result.messages) {
    findings += 1;
    const file = result.filePath.replace(`${process.env.ROOT}/`, '');
    console.log(`${file}:${message.line}:${message.column} ${message.ruleId || 'error'} ${message.message}`);
  }
}
console.log(`Rule 2 lint: ${results.length} of ${expected} files read, ${findings} finding${findings === 1 ? '' : 's'}`);
if (results.length !== expected) {
  console.error('ESLint did not report on every tracked file; refusing to call that a pass');
  process.exit(1);
}
process.exit(findings ? 1 : 0);
NODE
