#!/usr/bin/env bash
# Refuses a release whose version CHANGELOG.md does not describe.
#
# Usage: bash scripts/check-changelog.sh <version> [changelog path, default CHANGELOG.md]
#
# Passes only when the changelog has exactly one `## <version> - YYYY-MM-DD` heading, matched
# exactly rather than as a substring, and nothing is left listed under `## Unreleased` -- so a
# tag can never ship merged changes that no released section names.
#
# Keep a Changelog tooling (for example the keep-a-changelog npm parser) was considered and not
# used: it expects bracketed headings, `## [1.0.0] - 2017-06-20`, and this changelog writes
# `## 1.0.0 - 2017-06-20`. The rule here is two checks over plain lines.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="${1:?usage: check-changelog.sh <version> [changelog]}"
changelog="${2:-$repo_root/CHANGELOG.md}"

VERSION="$version" CHANGELOG="$changelog" node <<'NODE'
const fs = require('node:fs');

const version = process.env.VERSION;
const file = process.env.CHANGELOG;
const lines = fs.readFileSync(file, 'utf8').split('\n');
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dated = new RegExp(`^## ${escaped} - \\d{4}-\\d{2}-\\d{2}\\s*$`);
const problems = [];

const sections = lines.filter((line) => dated.test(line));
if (sections.length === 0) {
  problems.push(`${file} has no "## ${version} - YYYY-MM-DD" section. Move the Unreleased entries under one.`);
} else if (sections.length > 1) {
  problems.push(`${file} lists ${version} more than once (${sections.length} sections).`);
}

const start = lines.findIndex((line) => /^## Unreleased\s*$/.test(line));
if (start !== -1) {
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const entries = lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => /^\s*[-*]\s+\S/.test(line));
  if (entries.length) {
    problems.push(`${file} still lists ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} under Unreleased. `
      + `Move them under ## ${version} before tagging.`);
  }
}

if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`${file} describes ${version}.`);
NODE
