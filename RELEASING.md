# Releasing Paper Reconciler

A release is a `v*` tag on `main`. Pushing the tag runs `.github/workflows/release.yml`, which
tests, builds, verifies and publishes the plugin as a GitHub Release. Everything before the tag is
done by hand and is listed here.

## 1. Choose the version

Versions follow `MAJOR.MINOR.PATCH`. Before 1.0, a change that drops a Zotero version or changes
what a repair writes raises MINOR; fixes raise PATCH.

A version with a hyphen, such as `0.3.0-beta.1`, is published as a **prerelease**. GitHub's
`releases/latest` skips prereleases, so the README's download link and Zotero's update check never
offer it; people install it from its release page on purpose.

The version must not have been tagged before (`git tag -l`). A version that has a dated CHANGELOG
section but no tag was never released; give the release a new version rather than reusing it.

## 2. Prepare the release in a pull request

On a branch from `main`:

1. Set the same version in `package.json` (`"version"`) and `plugin/manifest.json` (`"version"`).
   If the release supports a different Zotero range, change `strict_min_version` and
   `strict_max_version` in the manifest as well; `update.json` copies them.
2. In `CHANGELOG.md`, move every entry under `## Unreleased` into a new section,
   `## <version> - <YYYY-MM-DD>`, directly below it. Leave the `## Unreleased` heading empty.
3. Check the CHANGELOG the way the release will:

   ```bash
   bash scripts/check-changelog.sh <version>
   ```

4. Run the gate, open the pull request, and merge it once CI passes:

   ```bash
   npm test
   npm run package:xpi
   bash scripts/verify-xpi.sh
   ```

## 3. Run the Zotero checks on `main`

The release workflow runs the Node tests and the XPI check, not a real Zotero. Run the two hosted
Zotero workflows on the merged `main`, and wait for both to pass:

```bash
gh workflow run "Zotero Smoke" --ref main
gh workflow run "Zotero E2E" --ref main
gh run list --workflow "Zotero Smoke" --limit 1
gh run list --workflow "Zotero E2E" --limit 1
```

Each downloads the current Zotero release, so the log records which Zotero version the release was
checked against.

## 4. Tag and push

Tag the commit that passed, not a later one:

```bash
git fetch origin
git tag -a v<version> -m "v<version>" origin/main
git push origin v<version>
```

The **Release** workflow then refuses to publish unless:

- the tag, `package.json` and `plugin/manifest.json` carry the same version;
- `scripts/check-changelog.sh` finds the version's dated section and nothing left under Unreleased;
- `npm test` passes and `scripts/verify-xpi.sh` accepts the built XPI.

## 5. Check what was published

```bash
gh run list --workflow Release --limit 1
gh release view v<version> --json isPrerelease,assets --jq '.isPrerelease, .assets[].name'
```

A release carries four files: `paper-reconciler-<version>.xpi`, `paper-reconciler.xpi` (the same
file, for the README's download link), `paper-reconciler-<version>.xpi.sha256` and `update.json`.
Download `update.json` and check that its `strict_min_version` and `strict_max_version` are the
Zotero range this release supports.

Then install `paper-reconciler.xpi` from the release in a Zotero you can afford to test in, and
confirm the plugin's menu appears.

## If something goes wrong

- **The Release workflow fails before publishing.** Nothing was released. Delete the tag
  (`git push origin :refs/tags/v<version>` and `git tag -d v<version>`), fix the cause through a
  pull request, and tag the fixed commit.
- **A published release is wrong.** Do not move or reuse its tag: people may have installed it, and
  Zotero compares versions to decide what to update. Publish a new PATCH version with the fix.

## Before the first public release

- The add-on ID in `plugin/manifest.json` is `paper-reconciler@mahdi-shafiei.github.io`, settled
  before 0.3.1. It follows Zotero's documented convention of `myplugin@mydomain.org` — a name at a
  domain the author controls — and the `@<user>.github.io` form that GitHub-hosted plugins use.
  **It must never change again.** Zotero matches an installed plugin to its update manifest by the
  id the install was made under: `AddonUpdateChecker.sys.mjs` reads `update.json`'s `addons` object
  keyed by that id, and an install that finds no entry there logs a warning and silently never
  updates. v0.1.0, v0.1.1, v0.2.0 and v0.3.0 were published under the old placeholder, so installs
  of those releases cannot be updated to this id and must be reinstalled.
- The repository is private. Release downloads and the manifest's `update_url` answer only people
  with access to it, so the README's download link and Zotero's update check work for no one else
  until the repository, or wherever the releases are hosted, is public.
