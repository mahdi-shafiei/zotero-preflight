#!/usr/bin/env bash
# Times Scan Current Library in a real Zotero, in a disposable profile, and how long the main
# thread goes unanswered while it runs. Optionally times applying the changes the preview ticks by
# default. Never point it at your own profile or library: it refuses anything but an empty profile
# named paper-reconciler-bench.*, with its data directory inside.
#
#   ZOTERO_BIN=/path/to/zotero ZOTERO_PROFILE=$(mktemp -d /tmp/paper-reconciler-bench.XXXXXX) \
#     BENCH_SIZE=100000 bash scripts/benchmark-zotero.sh
#
# Exactly one library source:
#   BENCH_SIZE=N            seed N synthetic records in the measured shape of a real library
#                           (plugin/modules/bench-driver.js, LIBRARY_SHAPE), then measure
#   BENCH_SOURCE_DB=path    copy that zotero.sqlite, and the fulltext.sqlite beside it if there
#                           is one, into the profile and measure it. Copy a database only while
#                           the Zotero that owns it is closed.
#   BENCH_SOURCE_DIR=path   copy a whole fixture data directory -- zotero.sqlite, fulltext.sqlite and
#                           storage/ -- into the profile and measure it. A fixture is built once:
#                           synthetic by BENCH_FIXTURE_OUT below, a real library's by
#                           scripts/build-bench-fixture.js. Both write its fixture.json last, so a
#                           directory without one is an unfinished build and is refused; a
#                           synthetic fixture's supplies the planted counts the run is checked against.
# Optional:
#   BENCH_SEED=1            generator seed for BENCH_SIZE
#   BENCH_ATTACHMENTS=1     give the BENCH_SIZE records attachments in the measured shape of a real
#                           library (bench-driver.js, ATTACHMENT_SHAPE), written through Zotero's own
#                           routes: zero-byte files, and text through the synced-content route. Off,
#                           the library is the one every earlier synthetic figure was taken on.
#   BENCH_FIXTURE_OUT=dir   build a fixture instead of measuring: seed BENCH_SIZE records, then
#                           copy the data directory to `dir` (new or empty) with a fixture.json, and
#                           stop. A build is heavy work, not a measurement, so it takes no machine
#                           lock and checks no load.
#   BENCH_KEEP_DATA=1       keep the library copied into the profile after the report. By default
#                           a run that reaches its report removes it: a fixture can be tens of GB,
#                           and benchmark profiles are not deleted by anything. A run that fails
#                           before its report leaves it for diagnosis; delete the profile.
#   BENCH_COPY_HEADROOM_BYTES=1073741824
#                           room to leave on the profile's filesystem beyond the copy itself, for
#                           what Zotero writes during the run (its write-ahead log, the results,
#                           the logs). A decision, not a measurement: 1 GiB.
#   BENCH_WARM_RUNS=3       timed warm scans after one cold scan and one untimed warm-up; 0 runs
#                           the cold scan alone, with no warm-up
#   BENCH_APPLY=1           also apply the preview's default selection after the last scan
#   BENCH_APPLY_PER_RULE=N  apply the first N changes of EVERY rule rather than a prefix of the
#                           plan. The plan's first 20 changes are all one rule (0.27% of the work),
#                           so a prefix says nothing about the two rules that are 98.5% of an apply.
#   BENCH_APPLY_RULES=a;b   apply these rules by name instead of the default selection, reaching
#                           changes Tick Safe leaves unticked -- `duplicates / Merge duplicate
#                           records` is 930 changes that no default-selection run can ever reach,
#                           because its risk is not 'safe'. Semicolon-separated; a rule name
#                           contains ' / '. The result records which selection was applied.
#   BENCH_APPLY_WINDOW=1    run the apply with the progress window the product opens, so its
#                           250 ms redraws are inside the measured time and stalls.
#   BENCH_APPLY_LIMIT=N     apply only the first N of that selection, in plan order -- the same
#                           prefix a timed-out full run gets through, so the two are comparable
#   BENCH_SORT_PROBE=1      before the scans, time a `modify`/`item` notice of several sizes and
#                           the list's own sort inside it. One item takes the targeted path and
#                           anything more takes the full sort, so this is the number a notice
#                           commit granularity is chosen on. Read-only: it notifies without
#                           changing anything. Its size-1 row is the control against the apply's
#                           own per-commit figure.
#   BENCH_SORT_PROBE_SIZES  the notice sizes to sweep, comma-separated, ascending or not
#                           (default 1,2,8,85,1024,7147). A whole default selection is 7,147; a
#                           user can tick 172,490 by hand, which is the range nothing had measured.
#                           Each size keeps a discarded warm-up and at least one timed repeat, and
#                           stops repeating once it has spent its budget, so a big sweep cannot
#                           outlast the run; the table says per row how many repeats it got.
#   BENCH_SKIP_TEXT=1       hydrate without reading any attachment text: the serial-stage ceiling,
#                           the part of a scan no concurrent design can take off the main thread.
#                           Its findings lack every text-based rule, so it cannot be combined with
#                           BENCH_APPLY=1, and its timings answer only that question.
#   BENCH_MAX_HARDWARE_CONCURRENCY=N
#                           cap the core count the disposable Zotero reports to N, through Gecko's
#                           dom.maxHardwareConcurrency (verified in Zotero 10.0.6: the main window
#                           and every worker then report N). Pair it with systemd-run's
#                           `-p CPUQuota=` to emulate a machine with N cores; neither does it alone.
#   BENCH_PROFILE=1         record a Gecko profile of the measure run (it slows the run: never
#                           compare its timings with an unprofiled run)
#   BENCH_SQL_LOG=1         log each SQL statement of the measure run and its time to sql.log
#                           (mozStorage's own trace; it slows the run like BENCH_PROFILE)
#   BENCH_TIMEOUT=7200      seconds allowed for each Zotero launch
#   BENCH_MACHINE_LOCK      the machine lock to hold exclusively for the run, or `none` to decline
#                           it (default $XDG_RUNTIME_DIR/agent-machine.lock). Heavy jobs in other
#                           sessions hold it shared, so a measurement waits for them to drain.
#                           🚨 To run SEVERAL legs under one hold -- so a queued job cannot win the
#                           lock between them -- wrap the sequence in `flock -x` yourself AND pass
#                           `none` to each leg. Wrapping without `none` DEADLOCKS: an flock belongs
#                           to the open file description, so the inner run opens its own descriptor
#                           and waits on the outer hold until BENCH_LOCK_WAIT expires
#   BENCH_LOCK_WAIT=1800    seconds to wait for that lock before giving up with exit 75
#   BENCH_HEAVY_JOBS_CMD    the command listing declared heavy jobs; any output refuses the run
#   BENCH_LOAD_SETTLE=300   seconds to let a still-falling load average settle once the machine
#                           lock is held, before the limit below decides. 0 refuses on contact
#   BENCH_MAX_LOAD          the 1-minute load average above which the machine is too busy to
#                           measure on; defaults to a third of the hardware threads
#
# Each launch also writes <mode>.progress beside its result: every step's start, as it happens,
# so a run that is slow, killed or timed out still shows which step its time went to.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
# shellcheck source=scripts/lib/disposable-zotero.sh
source scripts/lib/disposable-zotero.sh

: "${ZOTERO_BIN:?Set ZOTERO_BIN to a Zotero 10 executable for the benchmark}"
: "${ZOTERO_PROFILE:?Set ZOTERO_PROFILE to an empty disposable paper-reconciler-bench profile directory}"

sources=0
for source_var in BENCH_SIZE BENCH_SOURCE_DB BENCH_SOURCE_DIR; do
  [[ -n "${!source_var:-}" ]] && sources=$((sources + 1))
done
if [[ "$sources" -ne 1 ]]; then
  echo "Set exactly one of BENCH_SIZE, BENCH_SOURCE_DB or BENCH_SOURCE_DIR" >&2
  exit 1
fi
if [[ -n "${BENCH_SIZE:-}" && ! "$BENCH_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "BENCH_SIZE must be a positive integer: $BENCH_SIZE" >&2
  exit 1
fi
# A non-empty write-ahead log or rollback journal means the database is open, or was not closed
# cleanly, and a copy of the main file alone would miss its latest writes. Zotero keeps its main
# database in WAL mode and its full-text index with a rollback journal; the check covers both.
require_closed_database() {
  local db="$1" pending
  for pending in "$db-wal" "$db-journal"; do
    if [[ -s "$pending" ]]; then
      echo "$db has an unfinished $(basename "$pending"); close the Zotero that owns it first: $pending" >&2
      exit 1
    fi
  done
}

# A busy machine cannot be measured on, and cannot be corrected for afterwards. Runs launched while
# another job held 8-12 of this machine's 24 hardware threads came out 2-3x slower, while the
# kernel's CPU pressure showed tasks waiting for a core only 7% of the time: the cost was shared
# memory bandwidth, cache and turbo clocks, which no CPU accounting removes. So the benchmark
# refuses a busy machine, as hyperfine and pyperf ask for a quiet one. The default limit is a third
# of the hardware threads: today's quiet launches were at load 1.3-6.7 on 24, the busy ones at 17-25.
max_load="${BENCH_MAX_LOAD:-$(awk -v n="$(nproc)" 'BEGIN { printf "%g", n / 3 }')}"
if [[ ! "$max_load" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "BENCH_MAX_LOAD must be a number: $max_load" >&2
  exit 1
fi
loadavg_file="${BENCH_LOADAVG_FILE:-/proc/loadavg}"

# Validated here as well as in the driver, because the driver parses it after the library has
# loaded: a typo should cost a second, not a cold scan of a 389,224-item library.
if [[ -n "${BENCH_SORT_PROBE_SIZES:-}" && ! "$BENCH_SORT_PROBE_SIZES" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
  echo "BENCH_SORT_PROBE_SIZES must be positive whole numbers separated by commas: $BENCH_SORT_PROBE_SIZES" >&2
  exit 1
fi

if [[ -n "${BENCH_ATTACHMENTS:-}" && "$BENCH_ATTACHMENTS" != 0 && "$BENCH_ATTACHMENTS" != 1 ]]; then
  echo "BENCH_ATTACHMENTS must be 0 or 1: $BENCH_ATTACHMENTS" >&2
  exit 1
fi
if [[ "${BENCH_ATTACHMENTS:-0}" == 1 && -z "${BENCH_SIZE:-}" ]]; then
  echo "BENCH_ATTACHMENTS=1 seeds attachments into a synthetic library, so it needs BENCH_SIZE" >&2
  exit 1
fi
building_fixture=0
if [[ -n "${BENCH_FIXTURE_OUT:-}" ]]; then
  building_fixture=1
  if [[ -z "${BENCH_SIZE:-}" ]]; then
    echo "BENCH_FIXTURE_OUT builds a synthetic fixture, so it needs BENCH_SIZE; a real library's is built by scripts/build-bench-fixture.js" >&2
    exit 1
  fi
  if [[ "${BENCH_APPLY:-0}" == 1 || "${BENCH_SORT_PROBE:-0}" == 1 ]]; then
    echo "BENCH_FIXTURE_OUT builds a fixture and measures nothing, so it cannot be combined with BENCH_APPLY or BENCH_SORT_PROBE" >&2
    exit 1
  fi
  if [[ -e "$BENCH_FIXTURE_OUT" && ( ! -d "$BENCH_FIXTURE_OUT" || -n "$(ls -A -- "$BENCH_FIXTURE_OUT")" ) ]]; then
    echo "BENCH_FIXTURE_OUT must be a new or empty directory: $BENCH_FIXTURE_OUT" >&2
    exit 1
  fi
fi
copy_headroom="${BENCH_COPY_HEADROOM_BYTES:-1073741824}"
if [[ ! "$copy_headroom" =~ ^[0-9]+$ ]]; then
  echo "BENCH_COPY_HEADROOM_BYTES must be a whole number of bytes: $copy_headroom" >&2
  exit 1
fi

# Validated before anything is prepared, so a typo costs a second rather than a run.
if [[ -n "${BENCH_MAX_HARDWARE_CONCURRENCY:-}" && ! "$BENCH_MAX_HARDWARE_CONCURRENCY" =~ ^[1-9][0-9]*$ ]]; then
  echo "BENCH_MAX_HARDWARE_CONCURRENCY must be a positive whole number: $BENCH_MAX_HARDWARE_CONCURRENCY" >&2
  exit 1
fi
if [[ -n "${BENCH_SKIP_TEXT:-}" && "$BENCH_SKIP_TEXT" != 0 && "$BENCH_SKIP_TEXT" != 1 ]]; then
  echo "BENCH_SKIP_TEXT must be 0 or 1: $BENCH_SKIP_TEXT" >&2
  exit 1
fi
# A scan hydrated without text lacks every text-based finding: applying its plan would apply a plan
# the product never produces.
if [[ "${BENCH_SKIP_TEXT:-0}" == 1 && "${BENCH_APPLY:-0}" == 1 ]]; then
  echo "BENCH_SKIP_TEXT=1 cannot be combined with BENCH_APPLY=1: a plan scanned without attachment text is not one the product would apply" >&2
  exit 1
fi

# The 1-minute load average now.
current_load() {
  cut -d' ' -f1 "$loadavg_file"
}

is_over_limit() {
  awk -v cur="$1" -v max="$max_load" 'BEGIN { exit !(cur > max) }'
}

# How long to let a load average that is still falling fall, once this run holds the lock. Zero
# restores the old behaviour of refusing on contact.
load_settle="${BENCH_LOAD_SETTLE:-300}"
if [[ ! "$load_settle" =~ ^[0-9]+$ ]]; then
  echo "BENCH_LOAD_SETTLE must be a whole number of seconds: $load_settle" >&2
  exit 1
fi
load_waited=0

require_quiet_machine() {
  local load
  load="$(current_load)"
  if is_over_limit "$load"; then
    echo "The machine is too busy to measure on: 1-minute load $load, limit $max_load$([[ "$load_waited" -gt 0 ]] && echo " after it waited $load_waited s to settle"). Run it when the machine is quiet." >&2
    exit 1
  fi
}

# Wait for the load the PREVIOUS job left behind, rather than refusing on contact.
#
# Holding the lock EXCLUSIVELY is what makes this correct rather than optimistic: while this run
# holds it, no other session's heavy job can start, so an average still falling from the job that
# just released it will keep falling. Measured 2026-11-19: a leg queued on the lock acquired it the
# instant another session's 15-minute job released, and was then refused by a 1-minute average of
# 9.63 against the limit of 8 -- its predecessor's load, which a 1-minute average cannot shed at the
# moment the work stops. The gate was right; asking it the question that early was not.
#
# This does NOT widen the limit. The limit still decides, in require_quiet_machine, unchanged.
#
# 🚨 Do not copy this pattern onto a SHARED hold. The whole argument is an asymmetry: after an
# exclusive acquire the load can only improve, because nothing new may start; after `flock -s`
# other shared jobs may still begin, so a settle wait there can sit watching the load RISE and
# then measure anyway. Acquire exclusively, then settle, then judge -- in that order, or not at all.
settle_machine() {
  [[ "$load_settle" -gt 0 ]] || return 0
  is_over_limit "$(current_load)" || return 0
  echo "Waiting for the machine to settle: 1-minute load $(current_load), limit $max_load, for up to ${load_settle}s"
  while is_over_limit "$(current_load)" && [[ "$load_waited" -lt "$load_settle" ]]; do
    sleep 1
    load_waited=$((load_waited + 1))
  done
  if is_over_limit "$(current_load)"; then
    echo "Still busy after ${load_waited}s: 1-minute load $(current_load)"
  else
    echo "Settled after ${load_waited}s: 1-minute load $(current_load)"
  fi
}

# ---- the machine lock ------------------------------------------------------------------------
# Several agent sessions share this machine, and the load check above cannot give a measurement the
# machine to itself: it reports the state at launch, and another session's job starting a second
# later is invisible to it. One leg passed that check and was still refused by its own in-run
# controls; another was overlapped by a foreign test suite that the check never saw. So the run also
# takes the kernel's advisory lock that heavy jobs in other sessions take SHARED
# (`flock`): readers-writer exclusion, where many jobs may share the
# machine but a measurement excludes them. `flock` releases it when the last holder of the
# descriptor exits, so holding it for the run means re-executing under it rather than testing it.
#
# This does not replace the load check and does not validate anything: what validates a measurement
# is the run's own sampler and frame controls. The lock only stops a job STARTING inside the window.
lock_file="${BENCH_MACHINE_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/agent-machine.lock}"
lock_wait="${BENCH_LOCK_WAIT:-1800}"
# The registry of declared heavy jobs, never the process table: every check that inferred the
# machine's state from process names, CPU shares or working directories had a false all-clear in it.
# Deliberately unfiltered by state. `--state=` is NOT validated -- `--state=notastate` exits 0 with
# no output (measured 2026-11-19, systemd 255) -- so a typo there would read as "nothing running",
# and listing loaded units instead covers activating and deactivating scopes for free. A stopping
# job can sit in deactivating for up to 90 s.
heavy_jobs_cmd="${BENCH_HEAVY_JOBS_CMD:-systemctl --user list-units --no-legend 'agent-*.scope'}"

if [[ -n "${BENCH_SOURCE_DB:-}" ]]; then
  if [[ ! -f "$BENCH_SOURCE_DB" ]]; then
    echo "BENCH_SOURCE_DB is not a file: $BENCH_SOURCE_DB" >&2
    exit 1
  fi
  require_closed_database "$BENCH_SOURCE_DB"
  # The full-text index beside it is part of the library a person has: Zotero 10 rebuilds a missing
  # one for the whole library in the background, in transactions every timed change then waits
  # behind (fulltext.js, startQueueDrain). Copied with the database when it is there.
  source_fulltext="$(dirname "$BENCH_SOURCE_DB")/fulltext.sqlite"
  if [[ -f "$source_fulltext" ]]; then
    require_closed_database "$source_fulltext"
  fi
fi
if [[ -n "${BENCH_SOURCE_DIR:-}" ]]; then
  if [[ ! -f "$BENCH_SOURCE_DIR/zotero.sqlite" ]]; then
    echo "BENCH_SOURCE_DIR holds no zotero.sqlite: $BENCH_SOURCE_DIR" >&2
    exit 1
  fi
  # The completion marker: both builders write it last, after everything it describes. Without it
  # the directory is an interrupted build, and measuring it would report numbers about a
  # half-written library instead of failing.
  if [[ ! -f "$BENCH_SOURCE_DIR/fixture.json" ]]; then
    echo "BENCH_SOURCE_DIR holds no fixture.json, so it is not a finished fixture: $BENCH_SOURCE_DIR" >&2
    exit 1
  fi
  require_closed_database "$BENCH_SOURCE_DIR/zotero.sqlite"
  if [[ -f "$BENCH_SOURCE_DIR/fulltext.sqlite" ]]; then
    require_closed_database "$BENCH_SOURCE_DIR/fulltext.sqlite"
  fi
fi

# The post-upgrade and sync-reminder banners shift the layout and take focus in a fresh profile;
# Zotero's own defaults for them are in app/omni.ja. Sync stays off, so nothing leaves the machine.
# Debug logging is off and Zotero runs without -ZoteroDebugText: it writes every SQL statement, so
# it would be timed along with the scan, and seeding 100,000 records wrote a 1.6 GB log. The driver
# reports its own failures in the result file instead.
bench_prefs=(
  'user_pref("extensions.zotero.showPostUpgradeBanner", false);'
  'user_pref("extensions.zotero.sync.reminder.setUp.enabled", false);'
  'user_pref("extensions.zotero.sync.reminder.autoSync.enabled", false);'
  'user_pref("extensions.zotero.sync.autoSync", false);'
  'user_pref("extensions.zotero.debug.log", false);'
  'user_pref("extensions.zotero.debug.store", false);'
)
if [[ -n "${BENCH_MAX_HARDWARE_CONCURRENCY:-}" ]]; then
  bench_prefs+=("user_pref(\"dom.maxHardwareConcurrency\", ${BENCH_MAX_HARDWARE_CONCURRENCY});")
fi
pr_prepare_disposable_profile paper-reconciler-bench "${bench_prefs[@]}"

# The allocated size of the named paths, which is what a copy of them needs on the far side, and
# the bytes free beside the profile. Each status is captured on its own line: a df or du in a pipe
# would report the filter's exit status, and a failed reading would read as room.
bytes_used() {
  local out rc
  out="$(du -s -B1 -c -- "$@")"; rc=$?
  [[ "$rc" -eq 0 ]] || { echo "du could not size $* (exit $rc)" >&2; exit 1; }
  out="${out##*$'\n'}"
  echo "${out%%[[:space:]]*}"
}
bytes_free() {
  local out rc
  out="$(df -B1 --output=avail -- "$1")"; rc=$?
  [[ "$rc" -eq 0 ]] || { echo "df could not read the free space beside $1 (exit $rc)" >&2; exit 1; }
  out="${out##*$'\n'}"
  echo "${out//[[:space:]]/}"
}
require_room_for() {
  local needed free
  needed="$(bytes_used "$@")"
  free="$(bytes_free "$ZOTERO_PROFILE")"
  if (( free < needed + copy_headroom )); then
    echo "Not enough room beside $ZOTERO_PROFILE: the copy needs $needed bytes plus $copy_headroom of headroom, and $free are free. Put the profile on a larger filesystem." >&2
    exit 1
  fi
}

# Checked here, with the other cheap refusals and before the lock: a full disk should cost a
# second, not a wait on the lock and the load settle. (It was after them once, and a refused copy
# sat out a 300 s settle on a loaded machine before saying so.) The profile exists by now, so its
# filesystem can be asked.
copy_sources=()
if [[ -n "${BENCH_SOURCE_DB:-}" ]]; then
  copy_sources=("$BENCH_SOURCE_DB")
  [[ -f "$source_fulltext" ]] && copy_sources+=("$source_fulltext")
fi
if [[ -n "${BENCH_SOURCE_DIR:-}" ]]; then
  copy_sources=("$BENCH_SOURCE_DIR/zotero.sqlite")
  [[ -f "$BENCH_SOURCE_DIR/fulltext.sqlite" ]] && copy_sources+=("$BENCH_SOURCE_DIR/fulltext.sqlite")
  [[ -d "$BENCH_SOURCE_DIR/storage" ]] && copy_sources+=("$BENCH_SOURCE_DIR/storage")
fi
if [[ "${#copy_sources[@]}" -gt 0 ]]; then
  require_room_for "${copy_sources[@]}"
fi

# Taken here, after every cheap check above: a bad profile name or an open database should cost a
# second, not a wait on a lock. Held on a descriptor this shell keeps open, which is flock(1)'s own
# shell idiom -- re-executing the script under `flock` holds the lock just as well, but runs
# everything above a second time, and preparing an EMPTY disposable profile twice is refused.
if [[ "$building_fixture" == 1 ]]; then
  echo "Machine lock: not taken -- building a fixture is heavy work, not a measurement"
elif [[ "$lock_file" == none ]]; then
  echo "Machine lock: declined (BENCH_MACHINE_LOCK=none) -- nothing stops another session's job starting mid-run"
else
  if ! command -v flock >/dev/null 2>&1; then
    echo "flock is not installed, so this run cannot take the machine lock. Install util-linux, or set BENCH_MACHINE_LOCK=none to measure without it." >&2
    exit 1
  fi
  # Opened for append, never truncating: the file is shared with every other session's jobs.
  exec {lock_fd}>>"$lock_file" || { echo "Could not open the machine lock: $lock_file" >&2; exit 1; }
  if ! flock -x -w "$lock_wait" "$lock_fd"; then
    echo "Another session holds the machine lock after ${lock_wait}s ($lock_file). Heavy jobs hold it shared; 'fuser -v' on that file names them." >&2
    exit 75
  fi
  # The status is captured and compared, never negated: `if ! check` turns a check that FAILED TO
  # RUN into "clear", and on a machine with no user bus systemctl exits non-zero. A lister that
  # could not run reads as "not quiet".
  set +e
  heavy_jobs="$(sh -c "$heavy_jobs_cmd" 2>&1)"
  heavy_jobs_rc=$?
  set -e
  if [[ "$heavy_jobs_rc" -ne 0 ]]; then
    echo "Could not list the declared heavy jobs (exit $heavy_jobs_rc), so the machine cannot be called quiet: $heavy_jobs" >&2
    exit 75
  fi
  if [[ -n "$heavy_jobs" ]]; then
    echo "Declared heavy jobs are still running, so this run would not be measuring a quiet machine:" >&2
    echo "$heavy_jobs" >&2
    exit 75
  fi
  echo "Machine lock: held exclusively ($lock_file); no declared heavy job is running"
fi

if [[ "$building_fixture" != 1 ]]; then
  settle_machine
  require_quiet_machine
fi

results="${BENCH_RESULT_DIR:-$ZOTERO_PROFILE/bench-results}"
mkdir -p "$results"
timeout_seconds="${BENCH_TIMEOUT:-7200}"

copy_verified() {
  cp "$1" "$2"
  if ! cmp -s "$1" "$2"; then
    echo "The copy differs from its source: $1" >&2
    exit 1
  fi
}

copied_library=0
if [[ -n "${BENCH_SOURCE_DB:-}" ]]; then
  copy_verified "$BENCH_SOURCE_DB" "$zotero_data_dir/zotero.sqlite"
  if [[ -f "$source_fulltext" ]]; then
    copy_verified "$source_fulltext" "$zotero_data_dir/fulltext.sqlite"
  fi
  copied_library=1
fi
if [[ -n "${BENCH_SOURCE_DIR:-}" ]]; then
  copy_verified "$BENCH_SOURCE_DIR/zotero.sqlite" "$zotero_data_dir/zotero.sqlite"
  if [[ -f "$BENCH_SOURCE_DIR/fulltext.sqlite" ]]; then
    copy_verified "$BENCH_SOURCE_DIR/fulltext.sqlite" "$zotero_data_dir/fulltext.sqlite"
  fi
  if [[ -d "$BENCH_SOURCE_DIR/storage" ]]; then
    cp -a -- "$BENCH_SOURCE_DIR/storage" "$zotero_data_dir/storage"
    if ! diff -rq -- "$BENCH_SOURCE_DIR/storage" "$zotero_data_dir/storage" >/dev/null; then
      echo "The copy of the fixture's storage differs from its source: $BENCH_SOURCE_DIR/storage" >&2
      exit 1
    fi
  fi
  cp -- "$BENCH_SOURCE_DIR/fixture.json" "$results/fixture.json"
  copied_library=1
fi

# Only a library this run copied in is removed, and only from inside the disposable profile
# (pr_resolve_data_dir refuses a data directory outside it).
remove_copied_library() {
  if [[ "${BENCH_KEEP_DATA:-0}" == 1 || -z "$zotero_data_dir" ]]; then return 0; fi
  case "$zotero_data_dir" in
    "$ZOTERO_PROFILE"/?*) rm -rf -- "$zotero_data_dir" ;;
    *) echo "Refusing to remove a data directory outside the profile: $zotero_data_dir" >&2; return 1 ;;
  esac
}

zotero_install="$(dirname "$(readlink -f "$ZOTERO_BIN")")"
zotero_version="$(grep -E '^Version=' "$zotero_install/app/application.ini" 2>/dev/null | cut -d= -f2 || true)"

# The resident memory of this run's Zotero and the machine's load, every half second, until it
# exits. The process is found by its executable and by this profile on its command line, never by a
# pattern a shell could match.
sample_rss() {
  local out="$1" proc exe pid=""
  while :; do
    if [[ -z "$pid" ]]; then
      for proc in /proc/[0-9]*; do
        exe="$(readlink "$proc/exe" 2>/dev/null)" || continue
        [[ "$exe" == "$zotero_install"/zotero-bin ]] || continue
        if tr '\0' ' ' < "$proc/cmdline" 2>/dev/null | grep -qF -- "-profile $ZOTERO_PROFILE"; then
          pid="${proc#/proc/}"
          break
        fi
      done
    elif [[ ! -d "/proc/$pid" ]]; then
      return 0
    else
      awk -v t="$(date +%s%3N)" -v cur="$(current_load)" '/^VmRSS:/ { print t "\t" $2 "\t" cur }' "/proc/$pid/status" >> "$out" 2>/dev/null || true
    fi
    sleep 0.5
  done
}

# The steps a launch reached, in full: the last line is the step it was in when it stopped.
show_progress() {
  if [[ -f "$1" ]]; then
    echo "Steps reached ($1):" >&2
    cat "$1" >&2
  else
    echo "No progress file was written: $1" >&2
  fi
}

run_zotero() {
  local mode="$1" result="$2" log="$3" sampler status
  local progress="$results/$mode.progress"
  : > "$results/rss-$mode.tsv"
  cat /proc/loadavg > "$results/load-$mode-before.txt"
  sample_rss "$results/rss-$mode.tsv" &
  sampler=$!
  local profiler_env=()
  if [[ "$mode" == measure && "${BENCH_PROFILE:-0}" == 1 ]]; then
    profiler_env=(MOZ_PROFILER_STARTUP=1 "MOZ_PROFILER_SHUTDOWN=$results/profile.json" MOZ_PROFILER_STARTUP_ENTRIES=134217728)
  fi
  # mozStorage traces each statement (TRACE_STMT) and its time (TRACE_TIME) at debug level, which a
  # main-thread profile cannot show: the statements run on the storage thread.
  # Otherwise both are removed from the environment, not set empty: Gecko names a child process's
  # log after MOZ_LOG_FILE, so an empty one wrote `.child-1.moz_log` into the working directory.
  local sql_log_env=()
  if [[ "$mode" == measure && "${BENCH_SQL_LOG:-0}" == 1 ]]; then
    sql_log_env=(MOZ_LOG=timestamp,mozStorage:5 "MOZ_LOG_FILE=$results/sql.log")
  fi
  set +e
  env -u MOZ_LOG -u MOZ_LOG_FILE "${profiler_env[@]}" "${sql_log_env[@]}" \
    PAPER_RECONCILER_BENCH=1 \
    PAPER_RECONCILER_BENCH_MODE="$mode" \
    PAPER_RECONCILER_BENCH_PROFILE="$ZOTERO_PROFILE" \
    PAPER_RECONCILER_BENCH_DATA_DIR="$zotero_data_dir" \
    PAPER_RECONCILER_BENCH_RESULT="$result" \
    PAPER_RECONCILER_BENCH_PROGRESS="$progress" \
    PAPER_RECONCILER_BENCH_SIZE="${BENCH_SIZE:-}" \
    PAPER_RECONCILER_BENCH_SEED="${BENCH_SEED:-1}" \
    PAPER_RECONCILER_BENCH_ATTACHMENTS="${BENCH_ATTACHMENTS:-0}" \
    PAPER_RECONCILER_BENCH_WARM_RUNS="${BENCH_WARM_RUNS:-3}" \
    PAPER_RECONCILER_BENCH_APPLY="${BENCH_APPLY:-0}" \
    PAPER_RECONCILER_BENCH_APPLY_LIMIT="${BENCH_APPLY_LIMIT:-0}" \
    PAPER_RECONCILER_BENCH_APPLY_PER_RULE="${BENCH_APPLY_PER_RULE:-0}" \
    PAPER_RECONCILER_BENCH_APPLY_WINDOW="${BENCH_APPLY_WINDOW:-0}" \
    PAPER_RECONCILER_BENCH_APPLY_RULES="${BENCH_APPLY_RULES:-}" \
    PAPER_RECONCILER_BENCH_SORT_PROBE="${BENCH_SORT_PROBE:-0}" \
    PAPER_RECONCILER_BENCH_SKIP_TEXT="${BENCH_SKIP_TEXT:-0}" \
    PAPER_RECONCILER_BENCH_SORT_PROBE_SIZES="${BENCH_SORT_PROBE_SIZES:-}" \
    timeout "$timeout_seconds" "${runner[@]}" -no-remote -profile "$ZOTERO_PROFILE" >"$log" 2>&1
  status=$?
  set -e
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
  cat /proc/loadavg > "$results/load-$mode-after.txt"
  if [[ ! -f "$result" ]]; then
    echo "The benchmark wrote no $mode result (Zotero exit $status): $result" >&2
    tail -60 "$log" >&2 || true
    show_progress "$progress"
    exit 1
  fi
  if [[ "$status" -eq 124 ]]; then
    echo "The $mode run reached the ${timeout_seconds}s timeout" >&2
    show_progress "$progress"
    exit 1
  fi
}

# Two launches: seeding warms Zotero's caches, so the measured scan must start in a fresh process
# to be a cold one.
if [[ -n "${BENCH_SIZE:-}" ]]; then
  run_zotero seed "$results/seed.json" "$results/seed.log"
fi

# A fixture is the data directory as the seeding Zotero left it, once that Zotero has exited:
# both databases closed, and storage/ with every placeholder and text cache it wrote.
if [[ "$building_fixture" == 1 ]]; then
  set +e
  RESULT="$results/seed.json" node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.env.RESULT, "utf8")).ok === true ? 0 : 1)'
  seed_ok=$?
  set -e
  if [[ "$seed_ok" -ne 0 ]]; then
    echo "The seed did not succeed, so no fixture was written; see $results/seed.json" >&2
    exit 1
  fi
  require_closed_database "$zotero_data_dir/zotero.sqlite"
  [[ -f "$zotero_data_dir/fulltext.sqlite" ]] && require_closed_database "$zotero_data_dir/fulltext.sqlite"
  # Built in a sibling and renamed onto BENCH_FIXTURE_OUT only when complete. A rename within one
  # filesystem is atomic, so the final path is either absent or a finished fixture: a build killed
  # mid-copy cannot leave a half-copied library there for a later run to measure.
  fixture_building="${BENCH_FIXTURE_OUT%/}.partial-$$"
  if [[ -e "$fixture_building" ]]; then
    echo "A build directory is already there: $fixture_building" >&2
    exit 1
  fi
  discard_fixture_build() {
    echo "$1; nothing was written to $BENCH_FIXTURE_OUT" >&2
    rm -rf -- "$fixture_building"
    exit 1
  }
  mkdir -p -- "$fixture_building"
  fixture_sources=("$zotero_data_dir/zotero.sqlite")
  [[ -f "$zotero_data_dir/fulltext.sqlite" ]] && fixture_sources+=("$zotero_data_dir/fulltext.sqlite")
  [[ -d "$zotero_data_dir/storage" ]] && fixture_sources+=("$zotero_data_dir/storage")
  set +e
  cp -a -- "${fixture_sources[@]}" "$fixture_building/"
  copy_status=$?
  set -e
  [[ "$copy_status" -eq 0 ]] || discard_fixture_build "Copying the seeded library failed (cp exit $copy_status)"
  set +e
  RESULT="$results/seed.json" OUT="$fixture_building/fixture.json" ZOTERO_VERSION="$zotero_version" \
    SIZE="$BENCH_SIZE" SEED="${BENCH_SEED:-1}" ATTACHMENTS="${BENCH_ATTACHMENTS:-0}" node -e '
const fs = require("node:fs");
const seed = JSON.parse(fs.readFileSync(process.env.RESULT, "utf8"));
const fixture = {
  kind: "synthetic", size: Number(process.env.SIZE), seed: Number(process.env.SEED),
  attachments: process.env.ATTACHMENTS === "1", zotero: process.env.ZOTERO_VERSION,
  builtAt: new Date().toISOString(), seedMs: seed.seedMs, planted: seed.planted,
  attachmentSeed: seed.attachments ? { queues: seed.attachments.queues, states: seed.attachments.states,
    placeholders: seed.attachments.placeholders, contents: seed.attachments.contents } : null
};
fs.writeFileSync(process.env.OUT, `${JSON.stringify(fixture, null, 2)}\n`);'
  marker_status=$?
  set -e
  [[ "$marker_status" -eq 0 ]] || discard_fixture_build "Writing fixture.json failed (exit $marker_status)"
  # Validated empty above, so removing it loses nothing; mv -T then renames onto the absent path.
  if [[ -d "$BENCH_FIXTURE_OUT" ]]; then rmdir -- "$BENCH_FIXTURE_OUT"; fi
  mv -T -- "$fixture_building" "$BENCH_FIXTURE_OUT"
  echo "Fixture written: $BENCH_FIXTURE_OUT ($(bytes_used "$BENCH_FIXTURE_OUT") bytes)"
  remove_copied_library
  exit 0
fi
# Seeding takes minutes; the machine must still be quiet when the measured launch starts.
quiet_wait_s="${BENCH_QUIET_WAIT:-300}" quiet_poll_s="${BENCH_QUIET_POLL:-10}" wait_for_quiet_machine
run_zotero measure "$results/measure.json" "$results/measure.log"

set +e
MAX_LOAD="$max_load" RESULTS="$results" ZOTERO_VERSION="$zotero_version" SOURCE="${BENCH_SOURCE_DB:+copy of $BENCH_SOURCE_DB}${BENCH_SOURCE_DIR:+fixture $BENCH_SOURCE_DIR}" SIZE="${BENCH_SIZE:-}" node <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = process.env.RESULTS;
const read = (name) => (fs.existsSync(path.join(dir, name)) ? JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) : null);
const rssPeakMB = (mode) => {
  const file = path.join(dir, `rss-${mode}.tsv`);
  if (!fs.existsSync(file)) return null;
  const kb = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => Number(line.split('\t')[1]));
  return kb.length ? Math.round(Math.max(...kb) / 1024) : null;
};
// The highest 1-minute load the sampler saw while the measured Zotero ran.
const loadPeak = (mode) => {
  const file = path.join(dir, `rss-${mode}.tsv`);
  if (!fs.existsSync(file)) return null;
  const loads = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => Number(line.split('\t')[2]));
  return loads.length ? Math.max(...loads) : null;
};
const load = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split(' ').slice(0, 3).join(' ') : '');
const seed = read('seed.json');
// A fixture's planted counts stand in for the seed's: it was seeded by an earlier run.
const fixture = read('fixture.json');
const measure = read('measure.json');
const summary = {
  conditions: {
    library: process.env.SIZE ? `synthetic, ${process.env.SIZE} records` : process.env.SOURCE,
    zotero: process.env.ZOTERO_VERSION,
    cpu: os.cpus()[0]?.model, threads: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30),
    loadBefore: load('load-measure-before.txt'), loadAfter: load('load-measure-after.txt'),
    loadPeakDuring: loadPeak('measure'), loadLimit: Number(process.env.MAX_LOAD)
  },
  seed: seed && { ok: seed.ok, written: seed.written, seedSeconds: Math.round(seed.seedMs / 1000), rejected: seed.rejected, planted: seed.planted },
  measure,
  peakRssMB: { seed: rssPeakMB('seed'), measure: rssPeakMB('measure') }
};
fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
const s = (ms) => (ms / 1000).toFixed(1);
console.log(`Library: ${summary.conditions.library}; Zotero ${summary.conditions.zotero}; ${summary.conditions.cpu} (${summary.conditions.threads} threads); load ${summary.conditions.loadBefore} -> ${summary.conditions.loadAfter}`);
if (seed) console.log(`Seeded ${seed.written} records in ${s(seed.seedMs)} s (ok=${seed.ok})`);
// A run the machine got busy during is not a measurement of the plugin; it is recorded, and fails.
// 🚨 Reported, NOT a verdict any more. The peak includes the measured work's own load: the apply
// that announces a library edit with one notice does 7,147 changes in ~481 s where the old design
// took 1,027.2 s, so it drives the load average about twice as hard, and three legs in a row were
// refused on this line -- the last with the machine demonstrably quiet. A limit that refuses
// a change for being faster measures the wrong thing. What judges a run now is `measure.ok`, built
// from instruments that measure starvation BY SOMETHING ELSE: the sampler controls before and
// after the work, and the spread of the warm scans.
const overLimit = summary.conditions.loadPeakDuring === null || summary.conditions.loadPeakDuring > summary.conditions.loadLimit;
// Kept in the written summary under its own name, so an old reader is not handed a verdict: this
// says the peak was within the launch limit, not that the run is acceptable (`measure.ok` does).
summary.loadPeakWithinLaunchLimit = !overLimit;
fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`Load during the measured run: peak ${summary.conditions.loadPeakDuring ?? 'not sampled'}, launch limit ${summary.conditions.loadLimit}`
  + '  (includes this run\'s own work; the controls and the scan spread are what judge it)'
  + (overLimit ? '  <-- over the launch limit: read the two sampler controls and the scan spread below' : ''));
if (!measure) { console.log('No measure result'); process.exit(1); }
if (measure.error) { console.log(`Measure failed: ${measure.error}`); process.exit(1); }
console.log(`Waited ${s(measure.itemsViewWaitMs)} s for Zotero's items view to load`
  + (measure.itemsViewRowCount === null || measure.itemsViewRowCount === undefined
    ? '  (row count not reported)'
    : `  -- the list holds ${measure.itemsViewRowCount.toLocaleString('en-US')} rows sorted by ${measure.itemsViewSortField || '(column not reported)'}, which is what a notice sorts`));
const q = measure.quietThread;
console.log(`Zotero's main thread went quiet after ${s(q.waitedMs)} s (${q.windows} window${q.windows === 1 ? '' : 's'})${q.quiet ? '' : ' -- INVALID: it never went a whole window without a stall'}`);
const c = measure.control;
console.log(`Sampler control, before the work: idle max ${c.idle.maxMs.toFixed(1)} ms, ${c.busyMs} ms busy seen as ${c.busy.maxMs.toFixed(1)} ms -> ${c.passed ? 'passed' : 'FAILED'}`);
// The one the load peak used to stand in for. Our own work is finished by the time it runs, so a
// misread here is something else on the thread.
const ca = measure.controlAfter;
console.log(ca
  ? `Sampler control, after the work:  idle max ${ca.idle.maxMs.toFixed(1)} ms, ${ca.busyMs} ms busy seen as ${ca.busy.maxMs.toFixed(1)} ms -> ${ca.passed ? 'passed' : 'FAILED'}`
  : 'Sampler control, after the work:  not measured (an older result)');
// Frames, not timer lateness: the lag sampler says the event loop was blocked, this says the window
// stopped painting. Printed before any frame figure below it, because a suspended requestAnimationFrame
// and a frozen window both report no frames and only this control tells them apart.
const fc = measure.frameControl;
if (!fc) {
  console.log('Frame control: not measured (a result written before this instrument)');
}
else if (!fc.available) {
  console.log(`Frame control: NOT AVAILABLE -- ${fc.reason}; every frame figure below is absent, not zero`);
}
else {
  console.log(`Frame control: ${fc.idle.frames} frames while idle at ${fc.idle.p50Ms.toFixed(1)} ms median, `
    + `a deliberate block seen as a ${fc.busy.maxMs.toFixed(0)} ms gap -> ${fc.passed ? 'passed' : `FAILED (${fc.reason})`}`);
}
const wf = measure.windowFocus;
if (wf) console.log(`The measured window: hasFocus ${wf.hasFocus}, visibility ${wf.visibilityState ?? 'not reported'}`);
// The warm scans repeat identical work inside this one run, so their spread is noise -- and
// external contention lands in it, where the load average cannot tell whose work it is.
// Absent means two different things and they must not print the same: a result written before this
// instrument existed, or a run with fewer than two warm scans to compare. `warmScanSpread` is null
// only in the second case, and missing entirely in the first.
const ws = measure.warmScanSpread;
console.log(ws
  ? `Warm scans agree within ${(ws.spread * 100).toFixed(1)}% (${(ws.minMs / 1000).toFixed(1)}-${(ws.maxMs / 1000).toFixed(1)} s over ${ws.warmRuns} repeats)`
  : ('warmScanSpread' in measure
    ? 'Warm scans: fewer than two in this run, so their spread is not measured'
    : 'Warm scans: not measured (a result written before this instrument)'));
if (measure.failures?.length) {
  console.log(`REFUSED, ${measure.failures.length} instrument${measure.failures.length === 1 ? '' : 's'} say so:`);
  for (const failure of measure.failures) console.log(`  - ${failure}`);
}
// What a notice costs the items list by how many items it names: one item takes the targeted
// path, anything more takes the full sort. This is the number a commit granularity is chosen on.
// Taken cold and warm, because the first attempt was taken only cold and its own control rejected
// it -- the one-item row was 5.44x the apply's per-commit figure.
if (measure.sortCost) {
  // The apply makes ONE commit naming every item it touched, so the figure the probe is checked
  // against is that commit's own cost -- not a per-item mean. An earlier version of this control
  // divided the apply's whole notice time by its item commits and rejected two correct tables at
  // 5.44x and 4.95x, because that mean spanned two regimes ~30x apart.
  const dl = measure.apply?.timing?.deliveries;
  const applyCommits = dl?.instrumented ? dl.rows.filter((r) => (r.commits || 0) > 0) : [];
  const perCommit = applyCommits.length
    ? applyCommits.reduce((a, r) => a + (r.mergedMs || 0), 0) / applyCommits.reduce((a, r) => a + r.commits, 0)
    : null;
  if (perCommit !== null) {
    console.log(`Apply commits: ${applyCommits.reduce((a, r) => a + r.commits, 0)} naming `
      + `${measure.apply.selected} changes, ${perCommit.toFixed(1)} ms each`);
  }
  for (const sc of measure.sortCost) {
    if (!sc.measured) {
      console.log(`Sort cost by notice size (${sc.at}): not measured -- ${sc.reason}`);
      continue;
    }
    console.log(`Sort cost by notice size, ${sc.at} (${sc.rowCount.toLocaleString('en-US')} rows sorted by ${sc.sortField || '(column not reported)'}, median of ${sc.repeats} after a discarded warm-up)`);
    // `frozen ms` is the longest stretch inside the notice with no frame painted -- the freeze a
    // person sees, beside the duration a timer measures. `repeats` is per row because a row the
    // budget cut short is a single reading, not a median, and the two must not read alike.
    if (sc.frames === false) console.log('  (this window painted no frames: the frozen column is not measured, not zero)');
    // Grouped by the shape of the commit, because the same ids in one queue and in one queue per
    // item are not the same commit: `Notifier.commit` merges per queue before any observer runs
    // (notifier.js:334-359, 10.0.6), and the apply hands it one queue per change. `merge ms` is
    // that half, `observers ms` is the dispatch the views are in, and `sorting ms` is the part of
    // the dispatch that was the list's own re-sort.
    for (const shape of [...new Set(sc.rows.map((r) => r.shape))]) {
      console.log(`  ${shape}:`);
      console.log('  items named   queues   notice ms   merge ms   observers ms   sorting ms   frozen ms   sorts   ms per item named   repeats');
      for (const r of sc.rows.filter((r2) => r2.shape === shape)) {
        if (r.totalMs === null) {
          console.log(`  ${String(r.size).padStart(11)}   not measured: the list holds only ${r.available} top-level rows`);
          continue;
        }
        console.log([String(r.size).padStart(13), String(r.queues).padStart(8), r.totalMs.toFixed(1).padStart(11),
          (r.mergeMs === null ? 'n/a' : r.mergeMs.toFixed(1)).padStart(10),
          (r.triggerMs === null ? 'n/a' : r.triggerMs.toFixed(1)).padStart(14),
          r.sortMs.toFixed(1).padStart(12),
          (r.frameGapMs === null ? 'n/a' : r.frameGapMs.toFixed(1)).padStart(11),
          String(r.sorts).padStart(7), (r.totalMs / r.size).toFixed(2).padStart(18),
          `${r.repeatsUsed}${r.budgetSpent ? ' (budget)' : ''}`.padStart(9)].join(' '));
      }
    }
    // The control, and it only means anything for the table taken where the apply runs. A cold
    // table is a different measurement, not a worse one, so it is reported without a verdict.
    // Like with like: the apply's single commit names every change, so the probe row to compare it
    // against is the largest one, not the one-item row.
    // One queue per item is the shape the apply commits (health-runtime.js:252), and `queues ===
    // size` is that shape without naming it. Comparing the apply against the one-queue rows is
    // what made this control read 0.46x and 0.50x on runs whose sorts agreed.
    const biggest = [...sc.rows].filter((r) => r.totalMs !== null && r.queues === r.size)
      .sort((a2, b2) => b2.size - a2.size)[0];
    if (!biggest) continue;
    if (sc.at !== 'after the scans') {
      console.log(`  (not compared with the apply: taken ${sc.at}, where the caches are in a different state)`);
      continue;
    }
    if (perCommit === null) {
      console.log('  CONTROL: no apply in this run to compare the probe against');
      continue;
    }
    const ratio = biggest.totalMs / perCommit;
    console.log(`  CONTROL: a ${biggest.size}-item notice in ${biggest.queues} queues ${biggest.totalMs.toFixed(1)} ms here against ${perCommit.toFixed(1)} ms for the apply's own commit (${ratio.toFixed(2)}x)`
      + (ratio < 0.5 || ratio > 2 ? '  <-- FINDING: more than 2x apart, so this table is not comparable with the apply' : '  -> comparable'));
  }
}
console.log('run      items    total s  ids s  wait s  hydrate s  scan s  preview s  actions  longest stall ms  stalls>100ms  stalls>1s');
for (const run of measure.runs) {
  const p = run.phasesMs;
  console.log([run.label.padEnd(8), String(run.libraryItems).padStart(7), s(run.totalMs).padStart(8), s(p.ids).padStart(6),
    s(p.wait ?? 0).padStart(7), s(p.hydrate).padStart(10), s(p.scan).padStart(7), s(p.preview).padStart(10), String(run.actions).padStart(8),
    run.lag.maxMs.toFixed(0).padStart(17), String(run.lag.over100).padStart(13), String(run.lag.over1000).padStart(10),
    run.valid ? '' : ` INVALID: ${run.invalidReason}`].join(' '));
}
// The scan profile: where hydration goes, each rule phase, memory, and the attachment mix. A figure
// the run could not take prints as '-', never as 0.
const ms = (v) => (v === null || v === undefined ? '-' : s(v));
console.log('');
console.log('hydration  text reads  text chars    text s  file checks  file s  serial s (rest)' + (measure.runs.some((r) => r.skippedText) ? '   [no-text run: text reads skipped]' : ''));
for (const run of measure.runs) {
  const h = run.hydration || {};
  const n = (v) => (v === null || v === undefined ? '-' : String(v));
  console.log([run.label.padEnd(10), n(h.textReads).padStart(10), n(h.textChars).padStart(11), ms(h.textMs).padStart(9),
    n(h.fileChecks).padStart(12), ms(h.fileMs).padStart(7), ms(h.otherMs).padStart(16)].join(' '));
}
for (const run of measure.runs) {
  const phases = run.rulePhasesMs || {};
  const names = run.rulePhasesSeen || [];
  console.log(`rule phases ${run.label}: ${names.length ? names.map((p) => `${p} ${ms(phases[p])} s`).join(', ') : '(none reported)'}`);
}
for (const run of measure.runs) {
  if (!run.memory) { console.log(`memory ${run.label}: not read`); continue; }
  const gib = (v) => (v === null || v === undefined ? '-' : (v / 1073741824).toFixed(2));
  console.log(`memory ${run.label} (GiB, resident/residentPeak -- two instruments, never merged): `
    + run.memory.map((m) => `${m.at} ${gib(m.resident)}/${gib(m.residentPeak)}`).join(', '));
}
const mix = measure.runs[0]?.attachments;
if (mix) {
  const types = Object.entries(mix.byContentType || {}).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t} ${c}`).join(', ');
  console.log(`attachments: ${types || '(none)'}; file present ${mix.fileExists.present}, missing ${mix.fileExists.missing}, unknown ${mix.fileExists.unknown}`);
}
if (measure.apply) {
  const a = measure.apply;
  console.log(`Apply ${a.selected} ${a.selectionKind === 'named rules' ? 'changes of named rules (NOT the default selection)' : 'default-ticked changes'}: ${s(a.totalMs)} s, applied ${a.summary.applied}, skipped ${a.summary.skipped}, failed ${a.summary.failed}; longest stall ${a.lag.maxMs.toFixed(0)} ms`);
  // What the window did while that ran. `frozenMs` is the time in gaps over 100 ms, which is the
  // share of the apply a person would have seen as frozen rather than merely slow.
  if (a.frames) {
    console.log(`  frames while applying: ${a.frames.frames} painted, longest gap ${a.frames.maxMs.toFixed(0)} ms, `
      + `${a.frames.over100} gaps over 100 ms / ${a.frames.over500} over 500 ms / ${a.frames.over1000} over 1 s, `
      + `${s(a.frames.frozenMs)} s in gaps over 100 ms (${(100 * a.frames.frozenMs / a.totalMs).toFixed(1)}% of the apply)`);
  }
  else {
    console.log('  frames while applying: not measured (no requestAnimationFrame on the measured window)');
  }
  const t = a.timing;
  if (!t?.valid) {
    console.log(`Apply timing by rule unavailable: ${t?.invalidReason || 'not recorded'}`);
  } else {
    // "inside" is the change's own work; "transaction" is what opening and committing its
    // transaction added. Batching changes into fewer transactions can only save the second.
    console.log('rule                                              changes  failed  total s  inside s  transaction s  mean ms  slowest ms  sorts  sort s');
    for (const r of t.byRule) {
      console.log([r.rule.padEnd(48), String(r.changes).padStart(8), String(r.failed).padStart(7), s(r.totalMs).padStart(8),
        s(r.insideMs).padStart(9), s(r.transactionMs).padStart(14), (r.totalMs / r.changes).toFixed(1).padStart(8), r.maxMs.toFixed(0).padStart(11),
        // '-' rather than 0: this rule's sorts were not watched, which is not the same as none.
        String(r.viewSorts ?? '-').padStart(6), (r.viewSortMs === null ? '-' : s(r.viewSortMs)).padStart(7)].join(' '));
    }
    console.log(`Between transactions (notices, idle waits and bookkeeping): ${s(t.betweenMs)} s`);
    // The term the upstream items-list sort proposal is about. Zero sorts means the list
    // never reacted, and every per-commit figure in this run is a commit WITHOUT a re-sort.
    if (t.viewSorts === null || t.viewSorts === undefined) {
      console.log('  items list re-sorts: not instrumented (no items view to hook)');
    } else {
      console.log(`  items list re-sorts: ${t.viewSorts} costing ${s(t.viewSortMs)} s`
        + (t.viewSorts === 0 ? '  <-- FINDING: the list never sorted, so these costs exclude it' : ''));
      // Which phase pays for them. Measured, not inferred: the first reading of these sorts was
      // argued from one rule whose transaction was too short to hold a sort, which is an argument
      // about two other numbers. The remainder is printed because the two phases need not cover
      // every sort -- one can land in the apply's own bookkeeping, and then nothing here owns it.
      const inTx = t.viewSortsInTransactions;
      const inDelivery = t.deliveries?.instrumented ? t.deliveries.viewSorts : null;
      if (inTx === null && inDelivery === null) {
        console.log('    attribution: not measured (the probe was not threaded into either phase)');
      } else {
        const share = (n) => (t.viewSorts ? ` (${(n / t.viewSorts * 100).toFixed(1)}%)` : '');
        console.log(`    in transactions: ${inTx ?? '-'}${inTx === null ? '' : share(inTx)} costing ${t.viewSortMsInTransactions === null ? '-' : `${s(t.viewSortMsInTransactions)} s`}`);
        console.log(`    in notice deliveries: ${inDelivery ?? '-'}${inDelivery === null ? '' : share(inDelivery)} costing ${t.deliveries?.viewSortMs === null || inDelivery === null ? '-' : `${s(t.deliveries.viewSortMs)} s`}`);
        if (inTx !== null && inDelivery !== null) {
          const rest = t.viewSorts - inTx - inDelivery;
          console.log(`    in neither: ${rest}${share(rest)}`
            + (rest < 0 ? '  <-- FINDING: the phases overlap, so a delivery ran inside a transaction' : ''));
        }
      }
    }
    // Per-delivery cost. `betweenMs` is a residual, so the delivery is what can be taken out of it by
    // name; what is left over is still the progress window and the bookkeeping together.
    const d = t.deliveries;
    if (!d?.instrumented) {
      console.log(`  notice deliveries: not measured -- ${d?.reason || 'not recorded'}`);
    } else {
      const triggers = Object.entries(d.byTrigger).map(([name, n]) => `${name} ${n}`).join(', ');
      console.log(`  of which notice deliveries: ${s(d.noticeMs)} s over ${d.deliveries} deliveries (${triggers})`);
      // One commit for the whole apply is the design. More than one delivery means a
      // schedule came back; more commits than deliveries means the split did.
      console.log(`  commits: ${d.commits}`
        + (d.deliveries > 1 ? `  <-- FINDING: ${d.deliveries} deliveries, so something delivered mid-apply` : '')
        + (d.commits > d.deliveries ? '  <-- FINDING: more commits than deliveries, so a batch was split' : ''));
      if (Math.abs(d.unexplainedMs) > 1) console.log(`  unexplained inside the delivery: ${s(d.unexplainedMs)} s (its time less its commit)`);
      // Where the commits' seconds went. One run left ~4.2 s of a 4,356 ms delivery attributed to
      // nothing after its two re-sorts were priced at 0.1 s; these two lines are that question.
      console.log(`  inside the commits: ${d.triggerMs === null ? 'not measured (no trigger instrument)' : `${s(d.triggerMs)} s dispatching to the views' observers`}`
        + (d.mergeMs === null ? '' : `, ${s(d.mergeMs)} s merging and de-duplicating the queues before them`));
      // And which notice that dispatch was. One run measured the dispatch as 97.5% of the commit
      // across five of them and could not say which; `ms per item named` is the column that makes
      // 5,000 collection-item adds comparable with 55 citation-key edits.
      const notices = d.rows.flatMap((r) => r.byNotice || []);
      if (!notices.length) {
        console.log(`  by notice: ${d.rows.some((r) => r.byNotice) ? 'none dispatched' : 'not measured (no trigger instrument)'}`);
      } else {
        const bySlice = new Map();
        for (const n of notices) {
          const key = `${n.event}/${n.type}`;
          const seen = bySlice.get(key) || { notices: 0, ms: 0, ids: 0 };
          seen.notices += n.triggers; seen.ms += n.ms; seen.ids += n.ids;
          bySlice.set(key, seen);
        }
        // A notice an observer raised by its own write, inside another notice's dispatch. One run
        // found five triggers against four queued pairs, and the extra was a second modify/item --
        // the notice that is already most of the commit. Its raising frames name the observer.
        const nested = d.rows.flatMap((r) => r.nested || []);
        if (nested.length) {
          console.log(`  nested notices: ${nested.length} raised by an observer's own write inside another notice's dispatch`);
          for (const n of nested) {
            console.log(`    ${n.event}/${n.type}, ${n.ids} item(s), ${n.ms === null ? 'unfinished' : `${n.ms.toFixed(0)} ms`}, inside ${n.raisedInside}`);
            if (n.origin) console.log(`      raised from: ${n.origin}`);
          }
        } else if (d.rows.some((r) => r.nested)) {
          console.log('  nested notices: none -- every notice of this commit was raised by the commit itself');
        }
        // Which observer, inside the dispatch. The residual is every observer this plugin cannot
        // reach: Notifier's `_observers` is closure-private, and about thirty register for `item`.
        const perObserver = d.rows.flatMap((r) => r.byObserver || []);
        if (perObserver.length) {
          const totals = new Map();
          for (const o of perObserver) {
            const seen = totals.get(o.name) || { calls: 0, ms: 0 };
            seen.calls += o.calls; seen.ms += o.ms;
            totals.set(o.name, seen);
          }
          const residual = d.rows.reduce((acc, r) => acc + (r.observerResidualMs || 0), 0);
          console.log(`  by observer   (reached: ${(t.observersReached || []).join(', ') || 'none'}`
            + `${(t.observersNotReached || []).length ? `; not in this window: ${t.observersNotReached.join(', ')}` : ''})`);
          console.log('                observer               notified   ms   share of dispatch');
          for (const [name, o] of [...totals].sort((a2, b2) => b2[1].ms - a2[1].ms)) {
            console.log(['              ', name.padEnd(22), String(o.calls).padStart(8), o.ms.toFixed(0).padStart(6),
              (d.triggerMs ? `${(100 * o.ms / d.triggerMs).toFixed(1)}%` : 'n/a').padStart(19)].join(' '));
          }
          console.log(['              ', 'every other observer'.padEnd(22), '-'.padStart(8), residual.toFixed(0).padStart(6),
            (d.triggerMs ? `${(100 * residual / d.triggerMs).toFixed(1)}%` : 'n/a').padStart(19), ' <- by subtraction, not measured directly'].join(' '));
          // The figure that belongs beside the freeze. A sum over a delivery and the longest
          // uninterrupted stretch inside it are different quantities, and a window freezes for the
          // second: a dispatch 1,267 ms shorter moved the worst gap by only 46 ms.
          const longest = d.rows.reduce((acc, r) => Math.max(acc, r.longestObserverCallMs || 0), 0);
          const worstGap = d.longestFrameGapMs;
          if (longest > 0) {
            console.log(`  longest SINGLE observer call: ${longest.toFixed(0)} ms`
              + (worstGap ? `, against a worst frame gap of ${worstGap.toFixed(0)} ms (${(100 * longest / worstGap).toFixed(0)}% of it)` : '')
              + ' -- this is the block a person feels, not the totals above');
            const calls = d.rows.flatMap((r) => r.observerCalls || []).slice(0, 5);
            console.log('    dearest calls   observer               notice                 items   ms');
            for (const c of calls) {
              console.log(['                 ', c.name.padEnd(22), `${c.event}/${c.type}`.padEnd(22),
                String(c.ids).padStart(6), (c.ms === null ? 'unfinished' : c.ms.toFixed(0)).padStart(6)].join(' '));
            }
          }
        } else if (d.rows.some((r) => r.byObserver)) {
          console.log('  by observer: no observer this plugin can reach was notified');
        }
        console.log('  by notice   event/type               notices   items named   observers ms   share of dispatch   ms per item named');
        for (const [key, n] of [...bySlice].sort((a2, b2) => b2[1].ms - a2[1].ms)) {
          console.log(['             ', key.padEnd(22), String(n.notices).padStart(9),
            String(n.ids).padStart(13), n.ms.toFixed(0).padStart(14),
            (d.triggerMs ? `${(100 * n.ms / d.triggerMs).toFixed(1)}%` : 'n/a').padStart(19),
            (n.ids ? (n.ms / n.ids).toFixed(2) : 'n/a').padStart(19)].join(' '));
        }
      }
      console.log(`  longest stall inside a delivery: ${d.longestStallMs === null ? 'not measured (no sampler was given to the apply)' : `${d.longestStallMs.toFixed(0)} ms`}`);
      // The same freeze as a person would have seen it. Read the frame control above before this.
      console.log(`  longest gap with no frame painted, inside a delivery: ${d.longestFrameGapMs === null ? 'not measured (no frame sampler, or the window had no requestAnimationFrame)' : `${d.longestFrameGapMs.toFixed(0)} ms`}`);
      console.log(`  unaccounted (progress window, bookkeeping): ${s(d.unaccountedMs)} s`
        + (d.overlapsTransaction ? '  <-- FINDING: the delivery cost more than the gap between transactions, so it ran inside one, which the design forbids' : ''));
      const worst = [...d.rows].sort((a2, b2) => b2.ms - a2.ms).slice(0, 5);
      if (worst.length) {
        console.log('  slowest deliveries   trigger   changes   total ms   merged ms   merge ms   observers ms   commits   stall ms   frame gap ms');
        for (const r of worst) {
          console.log(['                     ', String(r.trigger).padEnd(9), String(r.changes).padStart(7),
            r.ms.toFixed(0).padStart(10), String(r.mergedMs ?? '-').padStart(11),
            (r.mergeMs === null || r.mergeMs === undefined ? '-' : r.mergeMs.toFixed(0)).padStart(10),
            (r.triggerMs === null || r.triggerMs === undefined ? '-' : r.triggerMs.toFixed(0)).padStart(14),
            String(r.commits ?? '-').padStart(9),
            (r.stallMs === null || r.stallMs === undefined ? '-' : r.stallMs.toFixed(0)).padStart(10),
            (r.frameGapMs === null || r.frameGapMs === undefined ? '-' : r.frameGapMs.toFixed(0)).padStart(14)].join(' '));
        }
      }
    }
    for (const f of t.failures) console.log(`FAILED ${f.count} x ${f.rule}: ${f.error} (e.g. ${f.actionIDs.join(', ')})`);
  }
}
console.log(`Peak resident memory: seed ${summary.peakRssMB.seed ?? '-'} MB, measure ${summary.peakRssMB.measure ?? '-'} MB`);
// A synthetic library's planted defects are known exactly, so the scan must find exactly them: a
// run that timed a scan over the wrong records, or over fewer of them, fails here.
let plantedFound = true;
const plantedSource = seed?.planted || fixture?.planted;
if (plantedSource) {
  const p = plantedSource;
  const totals = Object.fromEntries((measure.runs.at(-1)?.byRule || []).map((r) => [r.rule, r.total]));
  const checks = [
    ['metadata / Report missing date', p.dateMissing],
    ['citationKeys / Add citation key', p.size - p.citationKeyField],
    ['organization / Add to review collection', p.size - p.filed],
    ['duplicates / Merge duplicate records', p.sharedDoiPairs]
  ];
  // The attachment rules, against what was planted (bench-driver.js, buildSyntheticAttachments).
  const a = p.attachments;
  if (a) {
    checks.push(
      ['attachments / Report missing file', a.missingFilePdfs],
      ['attachments / Report missing full-text index', a.missingTextPdfs],
      ['attachments / Report short full-text index', a.shortTextPdfs],
      ['attachments / Report item without PDF', a.recordsWithoutPdf],
      ['attachments / Report multiple PDFs', a.recordsWithMultiplePdfs],
      ['attachments / Report standalone PDF', a.standalonePdfs],
      ['attachments / Merge duplicate PDF attachments', 0]
    );
  }
  for (const [rule, planted] of checks) {
    const found = totals[rule] ?? 0;
    if (found !== planted) plantedFound = false;
    console.log(`planted ${String(planted).padStart(7)}  found ${String(found).padStart(7)}  ${found === planted ? 'ok ' : 'MISMATCH'}  ${rule}`);
  }
  summary.plantedFound = plantedFound;
  fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
}
console.log(`Full results: ${path.join(dir, 'summary.json')}`);
process.exit(measure.ok && (!seed || seed.ok) && plantedFound ? 0 : 1);
NODE
report_status=$?
set -e
if [[ "$copied_library" == 1 || -n "${BENCH_SIZE:-}" ]]; then
  remove_copied_library
fi
exit "$report_status"
