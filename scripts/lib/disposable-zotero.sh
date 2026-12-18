# shellcheck shell=bash
# Shared by the three scripts that launch a real Zotero: smoke-zotero.sh, run-zotero-e2e.sh and
# benchmark-zotero.sh. Sourced, never run. Each function either succeeds or exits the calling
# script with a message, so a script cannot reach a launch past a failed check.
#
# Every check here runs BEFORE Zotero starts, and each guards the person's own Zotero:
#   - the profile must be named for this run and be empty, so no real profile is ever used;
#   - the data directory must live inside that profile, so no real library is ever opened;
#   - no Zotero from the same install may be running, because a launch beside one can reach it
#     instead of starting a separate instance.

# Requires ZOTERO_BIN to be executable.
pr_require_zotero_bin() {
  if [[ ! -x "$ZOTERO_BIN" ]]; then
    echo "ZOTERO_BIN is not executable: $ZOTERO_BIN" >&2
    exit 1
  fi
}

# Requires ZOTERO_PROFILE to be named `<prefix>.*` or `<prefix>-*` and to be empty.
pr_require_disposable_profile() {
  local prefix="$1"
  local name
  name="$(basename "$ZOTERO_PROFILE")"
  case "$name" in
    "$prefix".*|"$prefix"-*) ;;
    *)
      echo "ZOTERO_PROFILE must be a disposable $prefix profile: $ZOTERO_PROFILE" >&2
      exit 1
      ;;
  esac
  mkdir -p "$ZOTERO_PROFILE"
  if find "$ZOTERO_PROFILE" -mindepth 1 -maxdepth 1 | grep -q .; then
    echo "ZOTERO_PROFILE must be an empty disposable profile: $ZOTERO_PROFILE" >&2
    exit 1
  fi
}

# Sets zotero_data_dir, and requires it to live inside the disposable profile.
pr_resolve_data_dir() {
  zotero_data_dir="${ZOTERO_DATA_DIR:-$ZOTERO_PROFILE/zotero-data}"
  case "$zotero_data_dir" in
    "$ZOTERO_PROFILE"/*) ;;
    *)
      echo "ZOTERO_DATA_DIR must live inside the disposable ZOTERO_PROFILE" >&2
      exit 1
      ;;
  esac
}

# Refuses while any process from the same Zotero install is running. It reads each process's
# executable rather than matching command lines: a pgrep pattern also matches the shell running
# it, which has reported a stopped Zotero as running and killed the calling script. Only
# executables named zotero* count, so a ZOTERO_BIN that resolves into a shared directory such as
# /usr/bin does not match the shell itself.
pr_refuse_if_zotero_running() {
  local install exe proc found=""
  install="$(dirname "$(readlink -f "$ZOTERO_BIN")")"
  for proc in /proc/[0-9]*; do
    exe="$(readlink "$proc/exe" 2>/dev/null)" || continue
    case "$exe" in
      "$install"/zotero*) found+=" ${proc#/proc/}" ;;
    esac
  done
  if [[ -n "$found" ]]; then
    echo "A Zotero from $install is running (pid$found). Close it before launching a disposable one." >&2
    exit 1
  fi
}

# Builds the XPI from this tree and installs it into the profile.
#
# Always rebuild. This was `if [[ ! -f "$xpi" ]]`, so any run that followed an earlier build
# installed whatever was built last -- the leg exercised an artefact that need not contain the
# source under test, and still exited 0. Measured on 2026-11-09: with a marker line added to
# plugin/core/arxiv.js and no prior `npm run package:xpi`, the XPI this script installed contained
# zero occurrences of it. The gate's corpus here is the packaged artefact, so the artefact has to be
# built from the tree the run is about. Rebuilding also keeps the .sha256 and update.json that
# package-xpi.sh writes in step with it, which is what verify-xpi.sh checks.
#
# DIST_DIR is package-xpi.sh's own output directory, read here too: the build went there, so the
# install must come from there. Reading dist/ regardless installed whatever stale XPI was left in it.
pr_install_xpi() {
  local version xpi addon_id
  version="$(node -p "require('./package.json').version")"
  xpi="${DIST_DIR:-dist}/zotero-preflight-${version}.xpi"
  bash scripts/package-xpi.sh >/dev/null
  mkdir -p "$ZOTERO_PROFILE/extensions" "$zotero_data_dir"
  # Zotero loads a profile extension from a file named after the add-on id, so this name is not
  # cosmetic: hardcoded, it silently stopped matching the manifest the moment the id changed, and
  # the plugin would simply not load with nothing saying why.
  addon_id="$(node -p "require('./plugin/manifest.json').applications.zotero.id")"
  cp "$xpi" "$ZOTERO_PROFILE/extensions/${addon_id}.xpi"
}

# Writes the profile's user.js. Extra `user_pref(...)` lines may follow as arguments.
pr_write_user_js() {
  PROFILE="$ZOTERO_PROFILE" DATA_DIR="$zotero_data_dir" node - "$@" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const profile = process.env.PROFILE;
const dataDir = process.env.DATA_DIR;
const prefs = [
  `user_pref("extensions.zotero.dataDir", ${JSON.stringify(dataDir)});`,
  'user_pref("extensions.zotero.useDataDir", true);',
  'user_pref("extensions.zotero.firstRun2", false);',
  'user_pref("extensions.zotero.debug.log", true);',
  'user_pref("extensions.zotero.debug.store", true);',
  // Zotero 10 ships extensions.autoDisableScopes=15, which installs a plugin dropped into
  // <profile>/extensions but leaves it inactive until a human enables it. Without this the plugin
  // records active=false in extensions.json, never runs, and the run can only ever fail.
  'user_pref("extensions.autoDisableScopes", 0);',
  // Zotero bundles the LibreOffice connector and installs it from initIntegration() on startup.
  // A disposable profile has no extensions.zoteroOpenOfficeIntegration.lastAttemptedVersion, so
  // word-processor-plugin-installer.mjs reads every run as "a new version since the last attempt",
  // which sets failSilently=false and puts an "Installation Failed" dialog on whatever display
  // this is launched against. Worse, it is not confined to the disposable profile: unopkg writes
  // to the user's own ~/.config/libreoffice, and runs in quick succession contend for its lock.
  // None of it exercises this plugin.
  'user_pref("extensions.zoteroOpenOfficeIntegration.skipInstallation", true);',
  // Zotero listens on its connector port (23119) unless httpServer.enabled is false (zotero.js:718,
  // 10.0.6). A disposable Zotero would take whatever the machine sends there -- a browser Connector
  // save is written into the throwaway library, queues full-text work mid-run, and is lost with the
  // profile. Nothing a disposable run does uses the server.
  'user_pref("extensions.zotero.httpServer.enabled", false);',
  ...process.argv.slice(2),
];
fs.writeFileSync(path.join(profile, 'user.js'), `${prefs.join('\n')}\n`);
NODE
}

# Sets the `runner` array: Zotero under xvfb-run when it is available.
#
# Headless whenever Xvfb is available. This was gated on `-z "${DISPLAY:-}"`, so on any machine
# with a desktop -- which is every machine a person runs this on -- a disposable-profile Zotero
# opened real windows on their display for the length of the run: measured at 7 windows on :1
# during one 30-second smoke. xvfb-run defaults to `-screen 0 1280x1024x24` on this distribution,
# which is depth enough for Gecko, so no server arguments are passed.
pr_set_runner() {
  runner=("$ZOTERO_BIN")
  if command -v xvfb-run >/dev/null 2>&1; then
    runner=(xvfb-run -a "$ZOTERO_BIN")
  else
    # Said out loud rather than silently inherited: without Xvfb the run still works, on whatever
    # display it has, and the person should know a window is about to appear.
    echo "xvfb-run not found; Zotero will run on ${DISPLAY:-the current display}" >&2
  fi
}

# Runs every pre-launch check and the provisioning a disposable run needs, in order.
pr_prepare_disposable_profile() {
  local prefix="$1"
  shift
  pr_require_zotero_bin
  pr_require_disposable_profile "$prefix"
  pr_resolve_data_dir
  pr_refuse_if_zotero_running
  pr_install_xpi
  pr_write_user_js "$@"
  pr_set_runner
}

# Wait for the 1-minute load average to come back under the limit, for at most `quiet_wait_s`.
#
# The gate before any work refuses an already-busy machine immediately, which costs nothing. This
# one runs AFTER the benchmark has copied its library, and that copy is itself the load: a run
# launched at load 2.05 was refused at 15.97 before Zotero started, by the harness's own setup
# work. A load raised by the setup decays on its own, so the honest move is to wait for it rather
# than to refuse -- and never to raise the limit, which is the detector.
#
# Reads `loadavg_file`, `max_load`, `quiet_wait_s` and `quiet_poll_s` from the caller.
wait_for_quiet_machine() {
  local waited=0 load
  while :; do
    load="$(cut -d' ' -f1 "$loadavg_file")"
    # `load` is a gawk builtin, so naming an awk variable that is fatal there and fine in mawk:
    # it cost two CI legs that passed on a mawk machine. The shell variable keeps the name.
    if ! awk -v cur="$load" -v max="$max_load" 'BEGIN { exit !(cur > max) }'; then
      return 0
    fi
    if [ "$waited" -ge "${quiet_wait_s:-300}" ]; then
      echo "The machine did not go quiet: 1-minute load $load, limit $max_load after ${waited}s. Run it when the machine is quiet." >&2
      exit 1
    fi
    sleep "${quiet_poll_s:-10}"
    waited=$(( waited + ${quiet_poll_s:-10} ))
  done
}
