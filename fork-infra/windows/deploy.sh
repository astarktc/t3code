#!/bin/bash
# Build the Windows installer on the Gaming PC and upgrade both Windows hosts, from the MBP.
#
#   fork-infra/windows/deploy.sh [--check-only] [--no-build] [--force] [--host <gpc|alien>]
#
#   --check-only  build, hand the installer over and check both hosts; install nothing
#   --no-build    reuse the Gaming PC's last finished build, if it is of this product code
#   --force       install although a host has active runs
#   --host        only this host
#
# Builds origin/patched, which must be this checkout's head. The installer never touches the MBP:
# the Gaming PC hands it to the Alienware with Taildrop, over the LAN when both are on it. Every
# step runs on its host and survives this side going away (wps.sh); re-running skips what is done.
set -uo pipefail
cd "$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
WPS=fork-infra/windows/wps.sh
CHECK=release/host-check.mjs
ALIEN_NODE=desktop-mlolprc   # the Alienware's tailnet name
BUILD=1 CHECK_ONLY=0 FORCE=0 HOSTS=(gpc alien)
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-only) CHECK_ONLY=1 ;;
    --no-build) BUILD=0 ;;
    --force) FORCE=1 ;;
    --host) HOSTS=("${2:?--host needs gpc or alien}"); shift ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done
die() { echo "ERROR: $*" >&2; exit 1; }
LOGS=$(mktemp -d /tmp/t3-windows-deploy.XXXXXX)
echo "== logs: $LOGS"

COMMIT=$(git rev-parse HEAD)
[[ "$(git ls-remote origin refs/heads/patched | cut -f1)" == "$COMMIT" ]] \
  || die "origin/patched is not this checkout's head; push it first"
fork-infra/build-host-check.sh || die "no host check"

if [[ $BUILD -eq 1 ]]; then
  "$WPS" gpc "T3_COMMIT=$COMMIT" < fork-infra/windows/build.ps1 | tee "$LOGS/build.log"
  [[ ${PIPESTATUS[0]} -eq 0 ]] || die "the build failed"
else
  "$WPS" gpc <<'PS' | tee "$LOGS/build.log"
$m = Get-Content C:\src\t3code\release\t3-fork-build.txt -ErrorAction SilentlyContinue
if (-not $m) { throw "no finished build here; run without --no-build" }
$commit, $sha, $name = $m -split ' ', 3
$exe = "C:\src\t3code\release\$name"
if ((Get-FileHash $exe).Hash -ne $sha) { throw "$exe is not the file that build made" }
"INSTALLER $commit $sha $exe"
PS
  [[ ${PIPESTATUS[0]} -eq 0 ]] || die "no installer to reuse"
fi
read -r _ BUILT SHA INSTALLER < <(grep '^INSTALLER ' "$LOGS/build.log" | tail -1)
[[ "${SHA:-}" =~ ^[0-9A-F]{64}$ && -n "${INSTALLER:-}" ]] || die "the build named no installer"
# Commits that only touch these scripts and their docs do not change the product.
[[ "$BUILT" == "$COMMIT" ]] || git diff --quiet "$BUILT" "$COMMIT" -- . ':!fork-infra' 2>/dev/null \
  || die "the installer there is ${BUILT:0:11}, not ${COMMIT:0:11}; run without --no-build"

# Every run stages into a folder of its own, so a second one cannot swap files under the first.
RUN="t3-deploy-$(date +%Y%m%d-%H%M%S)-$$"
upgrade() {  # $1 = gpc | alien
  local host=$1 name=${INSTALLER##*\\} staged
  staged=$("$WPS" "$host" "RUN=$RUN" "NAME=$name" "SHA=$SHA" "CHECK_ONLY=$CHECK_ONLY" "SRC=$([[ "$host" == gpc ]] && echo "$INSTALLER")" <<'PS'
Get-ChildItem $env:TEMP -Directory -Filter 't3-deploy-*' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-2) } | Remove-Item -Recurse -Force
$dir = "$env:TEMP\$env:RUN"
New-Item -ItemType Directory $dir | Out-Null
# install.ps1 makes the same comparison and then needs no installer; a check always wants one.
$asars = foreach ($f in 'app.asar', 'server.asar') { (Get-FileHash "$env:LOCALAPPDATA\Programs\t3code\resources\$f" -ErrorAction SilentlyContinue).Hash }
if ($env:CHECK_ONLY -ne '1' -and (Get-Content "$env:LOCALAPPDATA\t3-fork-installed.txt" -ErrorAction SilentlyContinue) -eq (@($env:SHA) + $asars -join ' ')) { "STAGED installed"; return }
# The build itself, or a copy an earlier run left here (--check-only, a dropped link).
$from = @($env:SRC) + @(Get-ChildItem "$env:TEMP\t3-deploy-*\$env:NAME" | ForEach-Object FullName) |
  Where-Object { $_ -and (Get-FileHash $_).Hash -eq $env:SHA } | Select-Object -First 1
if ($from) { Copy-Item $from $dir; "STAGED copied" } else { "STAGED missing" }
PS
  ) || { printf '%s\n' "$staged"; return 1; }
  echo "$staged"
  if [[ "$staged" == *"STAGED missing"* ]]; then
    [[ "$host" == alien ]] || { echo "FAILED: the build is not at $INSTALLER"; return 1; }
    "$WPS" gpc "SRC=$INSTALLER" "NODE=$ALIEN_NODE" <<'PS' || return 1
& 'C:\Program Files\Tailscale\tailscale.exe' file cp $env:SRC "$($env:NODE):"
if ($LASTEXITCODE -ne 0) { throw "Taildrop failed: $LASTEXITCODE" }
PS
    "$WPS" alien "RUN=$RUN" "NAME=$name" <<'PS' || return 1
$ErrorActionPreference = 'Stop'
# "file get" empties the whole inbox, and anything else in it is the operator's. So it lands in
# Downloads, never in a folder these scripts delete, and only the installer is taken out.
$downloads = "$env:USERPROFILE\Downloads"
$in = "$downloads\$env:RUN"
New-Item -ItemType Directory $in | Out-Null
$ErrorActionPreference = 'Continue'
& 'C:\Program Files\Tailscale\tailscale.exe' file get --conflict=overwrite $in
$got = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if (Test-Path "$in\$env:NAME") { Move-Item "$in\$env:NAME" "$env:TEMP\$env:RUN\" }
foreach ($f in Get-ChildItem $in) {
  if (Test-Path "$downloads\$($f.Name)") { "also received, kept in $in (Downloads has that name): $($f.Name)" }
  else { Move-Item $f.FullName $downloads; "also received, now in Downloads: $($f.Name)" }
}
if (-not (Get-ChildItem $in -Force)) { Remove-Item $in }
if ($got -ne 0) { throw "tailscale file get failed: $got" }
if (-not (Test-Path "$env:TEMP\$env:RUN\$env:NAME")) { throw "Taildrop delivered no $env:NAME" }
PS
  fi
  scp -q -C -o ConnectTimeout=20 "$CHECK" "$host:AppData/Local/Temp/$RUN/" || { echo "FAILED: cannot reach $host"; return 1; }
  "$WPS" "$host" "T3_INSTALLER_SHA=$SHA" "T3_CHECK_ONLY=$CHECK_ONLY" "T3_FORCE=$FORCE" "T3_RUN=$RUN" \
    < <(echo '$env:T3_DIR = "$env:TEMP\$env:T3_RUN"'; cat fork-infra/windows/install.ps1)
}
PIDS=()
for host in "${HOSTS[@]}"; do
  upgrade "$host" > "$LOGS/$host.log" 2>&1 &
  PIDS+=($!)
done
RC=0
for i in "${!HOSTS[@]}"; do
  wait "${PIDS[$i]}" || RC=1
  sed "s/^/[${HOSTS[$i]}] /" "$LOGS/${HOSTS[$i]}.log"
done
[[ $RC -eq 0 ]] || die "a host failed; see $LOGS"
if [[ $CHECK_ONLY -eq 0 && ${#HOSTS[@]} -eq 2 ]]; then
  HASHES=$(grep '^HASH ' "$LOGS/gpc.log")
  [[ $(printf '%s\n' "$HASHES" | grep -c '^HASH [a-z.]* [0-9a-f]\{16\}$') -eq 2 && "$HASHES" == "$(grep '^HASH ' "$LOGS/alien.log")" ]] \
    || die "the two hosts do not run the same build"
fi
echo "== WINDOWS OK ($([[ $CHECK_ONLY -eq 1 ]] && echo checked, nothing installed || echo installed)) — built from ${BUILT:0:11}"
