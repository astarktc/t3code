#!/usr/bin/env bash
# T3 Code fork deploy — the ONE installer for both Macs (fork-infra/README.md).
#
# Every absorption before 2026-09-14 hand-wrote a throwaway install script into
# /tmp, and they drifted: the sunlnk bug (2026-09-13) and the launchd quit-loop +
# vacuous pgrep guard (2026-09-14) were all dispatch bugs, not build bugs. This
# script is the committed, tested path. Do not improvise another one.
#
# Usage:
#   fork-infra/deploy.sh --local [--app <path>] [--detach] [--check-only] [--force] [--expect-asar <hash16>]
#   fork-infra/deploy.sh --remote <ssh-host> [--app <path>] [--check-only] [--force]
#   fork-infra/deploy.sh --attach <ssh-host> [<run>]
#
#   --local    install onto THIS machine and verify it came back up.
#   --remote   send the differences from the installed app plus this script to <ssh-host>
#              (use its tailnet alias), run --local there detached, and follow its log.
#   --attach   follow a --remote run again after the link or this side went away: the newest,
#              or the one named (each run prints its name).
#   --check-only  everything up to the point where the app would quit: transfer, signature,
#              active runs, and the new migrations on a copy of the host's DB.
#   --detach   re-exec in the background, immune to the app (and the session that
#              dispatched this) going away. REQUIRED when dispatching from inside
#              a Pi thread hosted by T3 Code itself, because step 4 quits the app.
#   --force    proceed even if the pre-flight finds active orchestration runs.
#   --allow-unsigned  install an artifact sign-mac.sh has not signed (a rollback to an
#              ad-hoc build). Costs every privacy grant and the Keychain ACL again.
#
# NEVER dispatch this with `launchctl submit`: submit implies KeepAlive, so launchd
# re-runs the script every time it exits and step 1 ("quit the app") turns into an
# endless quit loop that reads exactly like a crash-on-startup. Use --detach.
# macOS has no `setsid` either (`nohup setsid …` exits 127 and installs nothing).

set -uo pipefail

# The app is identified by its bundle id, never by name: the bundle and executable
# names follow upstream's productName, which changed from "T3 Code (Alpha)" to
# "T3 Code (Beta)" at 0.1.0. The artifact names the new app; the installed one is
# found by bundle id, whatever its directory is called.
BUNDLE_ID="com.t3tools.t3code"
PORT=3773
# The orchestrator lives in statev2.sqlite; state.sqlite is the frozen V1 file.
# Every guard and verify below must read the live one — reading V1 makes the
# active-run pre-flight vacuous and the ledger readout stale (README hazard 7).
DB="$HOME/.t3/userdata/statev2.sqlite"
[[ -f "$DB" ]] || DB="$HOME/.t3/userdata/state.sqlite"
# The main Electron process is INVISIBLE to pgrep on macOS (both -f and -x; only
# the Helper children match), so any pgrep-based guard is vacuous for the app
# proper (README hazard 3). Match the bundle's executable directory in
# `ps -o comm` instead. APP_DIR is the installed bundle being replaced.
APP_DIR=""

MODE="" HOST="" RUN="" APP="" DETACH=0 FORCE=0 CHECK_ONLY=0 EXPECT_ASAR="" ALLOW_UNSIGNED=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)  MODE=local ;;
    --remote) MODE=remote; HOST="${2:?--remote needs an ssh host}"; shift ;;
    --attach) MODE=attach; HOST="${2:?--attach needs an ssh host}"; shift
              if [[ "${2:-}" =~ ^t3-stage- ]]; then RUN="$2"; shift; fi ;;
    --app)    APP="${2:?--app needs a path}"; shift ;;
    --check-only) CHECK_ONLY=1 ;;
    --detach) DETACH=1 ;;
    --force)  FORCE=1 ;;
    --expect-asar) EXPECT_ASAR="${2:?--expect-asar needs a hash}"; shift ;;
    --allow-unsigned) ALLOW_UNSIGNED=1 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done
[[ -n "$MODE" ]] || { echo "ERROR: pass --local or --remote <host>" >&2; exit 2; }

log() { printf '== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

app_pids() {
  [[ -n "$APP_DIR" ]] || return 0
  ps -axo pid=,comm= | awk -v p="$APP_DIR/Contents/MacOS/" 'index($0, p) { print $1 }'
}
app_running() { [[ -n "$(app_pids)" ]]; }

asar_hash() { shasum -a 256 "$1" | cut -c1-16; }

# Our builds are signed by fork-infra/sign-mac.sh with our Apple Development team's
# identity (README, Code signing). Any other signature would cost every privacy grant
# and a Keychain prompt on install, so refuse it unless --allow-unsigned (a deliberate
# rollback). No keychain access needed.
TEAM_ID="N66437Y9GD"
TEAM_DR="anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */ and certificate leaf[subject.OU] = $TEAM_ID"
check_signature() {  # $1 = .app
  codesign --verify --deep --strict "$1" 2>/dev/null || die "signature of $(basename "$1") does not verify"
  local dr
  dr=$(codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p')
  if [[ "$dr" == "identifier \"$BUNDLE_ID\" and $TEAM_DR" ]]; then
    log "signature: our team $TEAM_ID ✓"
  elif [[ $ALLOW_UNSIGNED -eq 1 ]]; then
    log "WARNING: not signed with our identity (${dr:-none}); --allow-unsigned given"
  else
    die "$(basename "$1") is not signed with our identity (designated: ${dr:-none}).
  Run fork-infra/sign-mac.sh <.app> first, or pass --allow-unsigned for a deliberate ad-hoc rollback."
  fi
}

bundle_id_of() { /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null; }

# The installed bundle: the /Applications app with our bundle id, or a T3 Code
# bundle directory with no Info.plist (a gutted install, hazard 1), whatever its
# name. Empty when nothing is installed; dies when there is more than one.
installed_bundle() {
  local app found=()
  for app in /Applications/*.app; do
    if [[ "$(bundle_id_of "$app")" == "$BUNDLE_ID" ]] \
      || [[ "$(basename "$app")" == T3\ Code*.app && ! -e "$app/Contents/Info.plist" ]]; then
      found+=("$app")
    fi
  done
  [[ ${#found[@]} -le 1 ]] || die "several installed copies of $BUNDLE_ID: ${found[*]} — keep one"
  [[ ${#found[@]} -eq 0 ]] || printf '%s\n' "${found[0]}"
}

# ---------------------------------------------------------------- artifact ----
# The signed app build-mac.sh made, and the host check built beside it (../host-check.mjs).
resolve_app() {
  if [[ -z "$APP" ]]; then
    local root apps
    root=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null) \
      || die "not in the fork repo; pass --app <path>"
    apps=("$root"/release/mac-arm64/*.app)
    [[ ${#apps[@]} -eq 1 && -d "${apps[0]}" ]] || die "no release/mac-arm64/*.app; build first (build-mac.sh)"
    APP="${apps[0]}"
  fi
  [[ -d "$APP" ]] || die "no such app: $APP"
  APP="$(cd "$APP" && pwd -P)"
  [[ "$(bundle_id_of "$APP")" == "$BUNDLE_ID" ]] || die "$APP is not $BUNDLE_ID"
  HOST_CHECK="$(dirname "$(dirname "$APP")")/host-check.mjs"
  [[ -f "$HOST_CHECK" ]] || die "no $HOST_CHECK; build it with fork-infra/build-host-check.sh"
  log "artifact: $APP"
}
# The new build's own Electron runs the check, so it sees the SQLite the server will use.
host_check() {  # $1 = status | dry-run | verify
  ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")" \
    "$HOST_CHECK" "$1" "$DB"
}
verify_artifact() {
  [[ ! -e "$APP/Contents/Resources/app-update.yml" ]] \
    || die "app-update.yml present — auto-update would be live"
  check_signature "$APP"
  NEW_ASAR=$(asar_hash "$APP/Contents/Resources/app.asar")
  if [[ -n "$EXPECT_ASAR" && "$NEW_ASAR" != "$EXPECT_ASAR" ]]; then
    die "asar mismatch: artifact $NEW_ASAR != expected $EXPECT_ASAR"
  fi
  log "artifact verified (asar $NEW_ASAR, no update feed)"
}

# ------------------------------------------------------------------ remote ----
# The host does the work and owns its log; this side only sends files and reads. A dropped
# link or a closed lid costs nothing: --attach <host> picks the same run up again.
# Every run has a folder of its own there, so two of them cannot touch each other's files; the
# install itself is one at a time (the deploy lock, below).
SSH=(ssh -n -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)

follow_remote() {
  local seen=0 chunk misses=0
  while true; do
    if chunk=$("${SSH[@]}" "$HOST" "tail -n +$((seen + 1)) $REMOTE_LOG" 2>/dev/null); then
      misses=0
      if [[ -n "$chunk" ]]; then
        printf '%s\n' "$chunk"
        seen=$((seen + $(printf '%s\n' "$chunk" | wc -l)))
        local rc
        rc=$(printf '%s\n' "$chunk" | sed -n 's/^EXIT \([0-9]*\)$/\1/p')
        [[ -z "$rc" ]] || return "$rc"
      fi
    else
      misses=$((misses + 1))
      log "no answer from $HOST ($misses); the run goes on there"
      [[ $misses -lt 40 ]] || die "gave up reading; resume with: fork-infra/deploy.sh --attach $HOST $RUN"
    fi
    sleep 5
  done
}

if [[ "$MODE" == attach ]]; then
  if [[ -z "$RUN" ]]; then
    RUN=$("${SSH[@]}" "$HOST" 'cd /tmp && ls -td t3-stage-*/deploy.log 2>/dev/null | head -1 | cut -d/ -f1') || die "cannot reach $HOST"
    [[ -n "$RUN" ]] || die "no run on $HOST to follow"
  fi
  REMOTE_LOG="/tmp/$RUN/deploy.log"
  log "following $RUN on $HOST"
  follow_remote; exit $?
fi

if [[ "$MODE" == remote ]]; then
  resolve_app
  verify_artifact

  RUN="t3-stage-$(date +%Y%m%d-%H%M%S)-$$"
  REMOTE_STAGE="/tmp/$RUN"
  REMOTE_LOG="$REMOTE_STAGE/deploy.log"
  # Send only what differs from the app installed there: start from an APFS clone of it, which
  # takes no time or space, and let rsync turn that into the new build.
  "${SSH[@]}" "$HOST" "
    find /tmp/ -maxdepth 1 -name 't3-stage-*' -mtime +1 -exec rm -rf {} +
    mkdir -p $REMOTE_STAGE/app || exit 1
    for a in /Applications/*.app; do
      [ \"\$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' \"\$a/Contents/Info.plist\" 2>/dev/null)\" = $BUNDLE_ID ] || continue
      ditto --clone \"\$a\" '$REMOTE_STAGE/app/$(basename "$APP")'; break
    done" || die "cannot prepare $HOST"
  SENT=0
  for try in 1 2 3 4 5 6 7 8; do
    log "sending the differences to $HOST (try $try)"
    # rsync 3 escapes the remote path itself; inner quotes would become part of the name.
    if rsync -a -z --delete --partial --timeout=120 --stats \
        -e 'ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8' \
        "$APP/" "$HOST:$REMOTE_STAGE/app/$(basename "$APP")/" \
        | sed -n 's/^\(sent .*\)$/== \1/p'; then SENT=1; break; fi
    sleep 5
  done
  [[ $SENT -eq 1 ]] || die "could not send the app to $HOST"
  scp -q -C "$HOST_CHECK" "${BASH_SOURCE[0]}" "$HOST:$REMOTE_STAGE/" || die "could not send the scripts to $HOST"

  # Quoting is written out by hand: macOS ships bash 3.2, which has no ${a[*]@Q}.
  FLAGS="--expect-asar $NEW_ASAR"
  [[ $FORCE -eq 1 ]] && FLAGS="$FLAGS --force"
  [[ $CHECK_ONLY -eq 1 ]] && FLAGS="$FLAGS --check-only"
  [[ $ALLOW_UNSIGNED -eq 1 ]] && FLAGS="$FLAGS --allow-unsigned"
  "${SSH[@]}" "$HOST" "cat > $REMOTE_STAGE/run.sh <<'RUN'
T3_DEPLOY_REMOTE=1 bash $REMOTE_STAGE/deploy.sh --local --app '$REMOTE_STAGE/app/$(basename "$APP")' $FLAGS
rc=\$?
rm -rf $REMOTE_STAGE/app
echo \"EXIT \$rc\"
RUN
: > $REMOTE_LOG
perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash $REMOTE_STAGE/run.sh > $REMOTE_LOG 2>&1 < /dev/null &" \
    || die "could not start the deploy on $HOST"
  log "running on $HOST (resume: fork-infra/deploy.sh --attach $HOST $RUN)"
  follow_remote; exit $?
fi

# ------------------------------------------------------------------- local ----
# Self-detach. macOS has no setsid(1), but perl's POSIX::setsid works: the re-exec
# gets its OWN session + process group. nohup alone is NOT enough when dispatched
# from a Pi bash tool inside T3 Code — the tool kills its process group when the
# app quits (step 4) aborts the call, taking a merely-nohup'd child with it
# (README hazard 5). Guarded by an env flag so the body runs exactly once.
if [[ $DETACH -eq 1 && "${T3_DEPLOY_DETACHED:-}" != "1" ]]; then
  LOG="/tmp/t3-deploy-$(date +%Y%m%d-%H%M%S).log"
  resolve_app
  RE_ARGS=(--local --app "$APP")
  [[ $FORCE -eq 1 ]] && RE_ARGS[${#RE_ARGS[@]}]="--force"
  [[ $CHECK_ONLY -eq 1 ]] && RE_ARGS[${#RE_ARGS[@]}]="--check-only"
  [[ $ALLOW_UNSIGNED -eq 1 ]] && RE_ARGS[${#RE_ARGS[@]}]="--allow-unsigned"
  if [[ -n "$EXPECT_ASAR" ]]; then
    RE_ARGS[${#RE_ARGS[@]}]="--expect-asar"; RE_ARGS[${#RE_ARGS[@]}]="$EXPECT_ASAR"
  fi
  T3_DEPLOY_LOG="$LOG" T3_DEPLOY_DETACHED=1 nohup perl -MPOSIX -e 'POSIX::setsid() or die "setsid: $!"; exec @ARGV or die "exec: $!"' -- \
    "${BASH_SOURCE[0]}" "${RE_ARGS[@]}" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  echo "dispatched detached (pid $!)"
  echo "log: $LOG"
  echo "watch: tail -f $LOG"
  exit 0
fi

# Always leave a durable record: this script quits the app that may be hosting the
# session watching it, and an interrupted terminal must not take the evidence with
# it. (2026-09-14: a --local run's output was lost to an aborted tool call.)
# Ignore SIGPIPE before forking tee: if the terminal/ssh channel watching this
# run goes away (2026-09-17: an aborted --remote tool call), BSD tee must NOT
# die on its stdout write — with SIGPIPE ignored it warns and keeps writing the
# log file, and the script keeps going to a real verdict.
trap '' PIPE
if [[ "${T3_DEPLOY_LOGGING:-}" != "1" ]]; then
  export T3_DEPLOY_LOGGING=1
  RUN_LOG="${T3_DEPLOY_LOG:-/tmp/t3-deploy-$(date +%Y%m%d-%H%M%S).log}"
  echo "== logging to $RUN_LOG"
  exec > >(tee -a "$RUN_LOG") 2>&1
fi

# Every probe is bounded. A backend that has bound the port but is still
# starting can accept a connection and never answer it; an unbounded curl then
# blocks the readiness loop forever (2026-09-17: 6 min hang on the work Mac,
# only unstuck by killing the curl by hand).
probe() { curl -s --connect-timeout 2 --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/.well-known/t3/environment" || true; }

resolve_app

# 0. One deploy at a time on this machine, whoever started it. The kernel holds the lock for as
#    long as this script has fd 9 open, so a crash releases it and nothing is ever stale.
exec 9>>/tmp/t3-deploy.flock || die "cannot open the deploy lock"
perl -MFcntl=:flock -e 'open(my $f, ">>&=", 9) or exit 2; exit(flock($f, LOCK_EX | LOCK_NB) ? 0 : 1)' \
  || die "another deploy runs here; nothing was changed"

# 1. Verify the artifact before running anything of it or touching the installed bundle.
NEW_NAME=$(basename "$APP")
verify_artifact

# 2. Pre-flight: don't kill live orchestration work. An unreadable DB stops the deploy.
check_active_runs() {
  [[ -f "$DB" ]] || return 0
  STATUS=$(host_check status 2>&1); RC=$?
  ACTIVE=$(printf '%s\n' "$STATUS" | sed -n 's/^ACTIVE_RUNS \([0-9]*\)$/\1/p')
  [[ -n "$ACTIVE" && ( $RC -eq 0 || $RC -eq 3 ) ]] \
    || { printf '%s\n' "$STATUS" >&2; die "cannot read this host's active runs; nothing was changed"; }
  printf '%s\n' "$STATUS" | grep '^RUN ' | sed 's/^/==   /'
  # A Pi thread dispatching this deploy counts itself: a detached deploy (only ever used from
  # inside the app) tolerates exactly that thread's one run, by its id. By the time the dry run is
  # done that turn can be over, and the one run left somebody else's. T3 gives every agent process
  # its thread id; without it nothing is tolerated. The detached body re-execs WITHOUT --detach
  # (it carries T3_DEPLOY_DETACHED=1 instead), so either signal counts.
  ALLOWED=0
  if [[ $DETACH -eq 1 || "${T3_DEPLOY_DETACHED:-}" == "1" ]] && [[ -n "${T3CODE_THREAD_ID:-}" ]] \
    && printf '%s\n' "$STATUS" | grep '^RUN ' | grep -qF "\"thread\":\"$T3CODE_THREAD_ID\""; then
    ALLOWED=1
  fi
  if [[ "${ACTIVE:-0}" -gt $ALLOWED ]]; then
    if [[ $CHECK_ONLY -eq 1 ]]; then
      log "PRE-FLIGHT: $ACTIVE active run(s) — a real deploy would stop here"
    elif [[ $FORCE -eq 1 ]]; then
      log "PRE-FLIGHT: $ACTIVE active run(s) — proceeding (--force)"
    else
      die "$ACTIVE active orchestration run(s); finish them or pass --force"
    fi
  elif [[ "${ACTIVE:-0}" -eq 1 ]]; then
    log "pre-flight: 1 active run = this dispatching thread ✓"
  else
    log "pre-flight: 0 active runs ✓"
  fi
}
check_active_runs

# 3. Run the new build's migrations on a throwaway clone of this host's DB, while the app is
#    still up. A renumbered, consolidated or failing migration stops the deploy here instead of
#    crash-looping the server after it (README, migration hazard).
if [[ -f "$DB" ]]; then
  CHECK=$(host_check dry-run 2>&1) || { printf '%s\n' "$CHECK" >&2; die "the migration dry run failed; nothing was changed"; }
  log "migrations on a copy: $(printf '%s\n' "$CHECK" | grep -E '^(LEDGER|MIGRATED_MS|INTEGRITY)' | tr '\n' ' ')✓"
fi
if [[ $CHECK_ONLY -eq 1 ]]; then
  log "CHECK OK on $(hostname -s) — nothing installed (--check-only)"
  exit 0
fi
# Again, right before quitting: the dry run reads the whole DB, minutes on the work Mac, and a run
# can start meanwhile.
check_active_runs

# 4. Quit the app and PROVE it quit (ps-based — see APP_DIR).
APP_DIR=$(installed_bundle) || exit 1
log "installed bundle: ${APP_DIR:-none}"
if app_running; then
  log "quitting $BUNDLE_ID"
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 45); do app_running || break; sleep 1; done
  if app_running; then
    log "still running after 45s — sending TERM"
    app_pids | xargs kill 2>/dev/null || true
    for _ in $(seq 1 15); do app_running || break; sleep 1; done
  fi
  app_running && die "app would not quit; refusing to overwrite a live bundle"
  log "app quit ✓"
else
  log "app not running ✓"
fi

# 5. Install in place (README hazard 1). Where our user cannot write /Applications
#    itself (the work Mac: no admin rights), the bundle DIRECTORY can be neither
#    removed, renamed nor created, so `rm -rf` on it guts the bundle and then fails.
#    Only its contents are ours to replace. Rename the directory to the artifact's
#    name where /Applications allows it; otherwise the old name stays and only the
#    app inside changes.
if [[ -z "$APP_DIR" ]]; then
  TARGET="/Applications/$NEW_NAME"
elif [[ "$(basename "$APP_DIR")" == "$NEW_NAME" ]]; then
  TARGET="$APP_DIR"
elif [[ ! -e "/Applications/$NEW_NAME" ]] && mv "$APP_DIR" "/Applications/$NEW_NAME" 2>/dev/null; then
  TARGET="/Applications/$NEW_NAME"
  log "renamed $(basename "$APP_DIR") -> $NEW_NAME"
else
  TARGET="$APP_DIR"
  log "keeping the directory name $(basename "$APP_DIR") (cannot rename in /Applications here); the app inside is $NEW_NAME"
fi
APP_DIR="$TARGET"
if [[ -d "$TARGET" ]]; then
  find "$TARGET" -mindepth 1 -maxdepth 1 -exec rm -rf {} + \
    || die "could not clear existing bundle contents"
fi
mkdir -p "$TARGET"
ditto --clone "$APP" "$TARGET" || die "ditto into $TARGET failed — bundle is now INCOMPLETE, re-run this script"
INSTALLED=$(asar_hash "$TARGET/Contents/Resources/app.asar")
[[ "$INSTALLED" == "$NEW_ASAR" ]] || die "installed asar $INSTALLED != artifact $NEW_ASAR"
check_signature "$TARGET"
log "installed ✓ (asar $INSTALLED)"

# 5b. A Mac that loads a custom frontend folder gets this app's own web client there, while the
#     app is down, so the window never runs an older UI than its server (README, "The MBP's
#     custom frontend"). A failure must not stop the relaunch; it is repeated in the verdict.
#     --remote copies only this script, so it can only report a host that needs the step.
FRONTEND_WARNING=""
PUBLISH="$(dirname "${BASH_SOURCE[0]}")/publish-frontend.sh"
if [[ "${T3_DEPLOY_REMOTE:-}" != "1" && -f "$PUBLISH" ]]; then
  bash "$PUBLISH" --from-app "$TARGET" || FRONTEND_WARNING="the custom frontend was NOT refreshed; run fork-infra/publish-frontend.sh --from-app '$TARGET'"
elif grep -Eq '"customFrontend": *\{ *"directory"' "$HOME/.t3/userdata/desktop-settings.json" 2>/dev/null; then
  FRONTEND_WARNING="this host loads a custom frontend, which --remote does not refresh"
fi
[[ -z "$FRONTEND_WARNING" ]] || log "WARNING: $FRONTEND_WARNING"

# 6. Relaunch and verify for real.
#    README hazard 6: `open -a` passes the caller's
#    ENVIRONMENT to the launched app (man open: "just as if you had launched the
#    application directly through its full path"). A Pi thread hosted by T3 Code runs
#    with ELECTRON_RUN_AS_NODE=1 (T3 spawns Pi under its bundled Electron-as-node), so a
#    --detach install dispatched from inside T3 relaunched the app as a bare Node
#    process with no script: it exited in ~30 ms with no desktop.startup span, and
#    `open` still returned 0. Scrub every ELECTRON_*/T3_* variable before `open`, and
#    every PI_* one: the calling Pi thread's PI_OFFLINE, PI_SESSION_ID, PI_MODEL and
#    PI_CACHE_RETENTION would otherwise reach every Pi process the relaunched app starts.
#    The exit code is not evidence; a process appearing AND staying is. Poll for it,
#    retry `open` once, and fail with a message distinct from the migration/no-window
#    hazard.
launch_and_wait() {
  local v; local -a scrub=() names=()
  for v in $(env | grep -oE '^(ELECTRON_[A-Z0-9_]*|T3_[A-Z0-9_]*|PI_[A-Z0-9_]*)='); do
    scrub+=(-u "${v%=}"); names+=("${v%=}")
  done
  [[ ${#names[@]} -gt 0 ]] && log "scrubbing inherited launch env (README hazard 6): ${names[*]}"
  env "${scrub[@]}" open -a "$TARGET" || return 1
  for _ in $(seq 1 10); do app_running && return 0; sleep 1; done
  return 1
}
if ! launch_and_wait; then
  log "open -a started no process within 10s — retrying open once"
  launch_and_wait || die "app did not launch after two 'open -a' attempts (install is complete, asar $INSTALLED) — open it by hand and re-verify: curl http://127.0.0.1:$PORT/.well-known/t3/environment"
fi
log "app process up ✓"
#    Wall-clock budget, not iteration count: a connection-refused probe returns
#    instantly, so a 45-iteration loop burned out in 91 s on 2026-09-18.
CODE=000
READY_DEADLINE=$((SECONDS + 300))
while (( SECONDS < READY_DEADLINE )); do
  CODE=$(probe)
  [[ "$CODE" == "200" ]] && break
  app_running || { log "app process disappeared while waiting for readiness"; break; }
  sleep 2
done
if [[ "$CODE" != "200" ]]; then
  echo "ERROR: backend never became ready (readiness=$CODE) within 300s" >&2
  echo "       This is the no-window hazard. Look at TODAY's traces:" >&2
  echo "       ~/.t3/userdata/logs/server.trace.ndjson and desktop.trace.ndjson" >&2
  echo "       (server-child.log is NOT written by trace-era builds — its newest" >&2
  echo "        lines are from an old incident and will mislead you)" >&2
  ls -lt "$HOME/.t3/userdata/logs/" 2>/dev/null | head -5 >&2
  exit 1
fi
log "readiness 200 ✓"
curl -s --connect-timeout 2 --max-time 5 "http://127.0.0.1:$PORT/.well-known/t3/environment" \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); print("== serverVersion:", d["serverVersion"], "| protocol:", d.get("orchestrationProtocolVersion"))' 2>/dev/null

# 7. Post-install state checks. A server that answers has a V2 database.
DB="$HOME/.t3/userdata/statev2.sqlite"
[[ -f "$DB" ]] || die "the app is installed and up, but there is no $DB"
  # Installed and running, so this cannot undo anything; it decides the verdict.
  if VERIFY=$(host_check verify 2>&1); then
    log "after the migration: $(printf '%s\n' "$VERIFY" | grep -E '^(LEDGER|INTEGRITY)' | tr '\n' ' ')✓"
  else
    printf '%s\n' "$VERIFY" >&2
    die "the app is installed and up, but its DB check failed"
  fi

# 8. A graceful quit shortly after this point means something is TELLING the app
#    to quit (a KeepAlive'd dispatcher), not that the build is broken.
sleep 20
if app_running && [[ "$(probe)" == "200" ]]; then
  log "stable 20s after launch ✓"
  [[ -z "$FRONTEND_WARNING" ]] || log "WARNING: $FRONTEND_WARNING"
  log "DEPLOY OK on $(hostname -s) — asar $INSTALLED"
else
  echo "ERROR: app went away within 20s of a healthy launch." >&2
  echo "       Check for a dispatcher restarting this script:" >&2
  echo "         launchctl list | grep -i t3 ; pgrep -fl deploy.sh" >&2
  echo "       launchctl submit implies KeepAlive and produces exactly this." >&2
  exit 1
fi
