#!/usr/bin/env bash
# Publish a web build into the folder T3 Code Desktop loads as its custom frontend
# (README, "The MBP's custom frontend"). Desktop reloads its window when index.html changes.
#
# Usage: fork-infra/publish-frontend.sh                     build this checkout's apps/web, publish it
#        fork-infra/publish-frontend.sh --from-app <.app>   publish the web client that app bundles
#        fork-infra/publish-frontend.sh --release <name>    republish a kept release (rollback)
#
# Does nothing when Desktop uses its built-in frontend or a dev server. The folder comes from
# Desktop's own setting; it is never chosen or changed here, because only the operator trusts one.
set -euo pipefail

FRONTENDS="${T3_FRONTENDS_DIR:-$HOME/Library/Application Support/T3 Code Frontends}"
SETTINGS="${T3_DESKTOP_SETTINGS:-$HOME/.t3/userdata/desktop-settings.json}"
RELEASES="$FRONTENDS/Releases"
KEEP=3

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '== frontend: %s\n' "$*"; }

MODE=build ARG=""
case "${1:-}" in
  "") ;;
  --from-app) MODE=app; ARG="${2:?--from-app needs a .app}" ;;
  --release)  MODE=release; ARG="${2:?--release needs a name under Releases/}" ;;
  *) die "unknown flag: $1" ;;
esac

[[ -f "$SETTINGS" ]] || { log "no desktop settings; built-in frontend, nothing to publish"; exit 0; }
LIVE=$(jq -r '.customFrontend.directory // empty' "$SETTINGS")
if [[ -z "$LIVE" ]]; then
  log "no custom frontend folder selected; nothing to publish"
  exit 0
fi
[[ -f "$LIVE/index.html" ]] || die "the selected folder has no index.html: $LIVE"
# Files are pruned below, so both folders must really sit where they appear to: no symlinks.
ROOT_REAL=$(cd "$FRONTENDS" && pwd -P)
[[ "$(cd "$LIVE" && pwd -P)" == "$ROOT_REAL/$(basename "$LIVE")" ]] \
  || die "the selected folder is not one of ours under $FRONTENDS: $LIVE"
[[ ! -L "$RELEASES" ]] || die "$RELEASES is a symlink"

mkdir -p "$RELEASES"
TMP=$(mktemp -d "$FRONTENDS/.staging.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
STAGE="$TMP/build"
mkdir "$STAGE"

case "$MODE" in
  build)
    ROOT=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
    NAME=$(git -C "$ROOT" rev-parse --short=11 HEAD)
    [[ -z "$(git -C "$ROOT" status --porcelain -- apps packages)" ]] || NAME="$NAME-dirty-$(date +%Y%m%d-%H%M%S)"
    LOG="/tmp/t3-frontend-build.log"
    (cd "$ROOT/apps/web" && "$ROOT/node_modules/.bin/vp" build) > "$LOG" 2>&1 \
      || { tail -30 "$LOG" >&2; die "web build failed ($LOG)"; }
    cp -cR "$ROOT/apps/web/dist/." "$STAGE/"
    ;;
  app)
    # The app's own Electron, run as Node, reads inside app.asar.
    ASAR="$ARG/Contents/Resources/app.asar"
    NAME="app-$(shasum -a 256 "$ASAR" | cut -c1-16)"
    ELECTRON_RUN_AS_NODE=1 "$ARG/Contents/MacOS/$(defaults read "$ARG/Contents/Info" CFBundleExecutable)" -e '
      const fs = require("node:fs"), path = require("node:path");
      const copy = (from, to) => {
        fs.mkdirSync(to, { recursive: true });
        for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
          const [a, b] = [path.join(from, entry.name), path.join(to, entry.name)];
          if (entry.isDirectory()) copy(a, b);
          else fs.writeFileSync(b, fs.readFileSync(a));
        }
      };
      copy(process.argv[1], process.argv[2]);
    ' "$ASAR/apps/server/dist/client" "$STAGE" || die "cannot read the web client in $ASAR"
    ;;
  release)
    NAME="$ARG"
    [[ "$NAME" != */* && -f "$RELEASES/$NAME/index.html" ]] || die "no such release: $NAME (have: $(ls "$RELEASES" | tr '\n' ' '))"
    cp -cR "$RELEASES/$NAME/." "$STAGE/"
    ;;
esac
[[ -s "$STAGE/index.html" && -d "$STAGE/assets" ]] || die "the build has no index.html or assets"

# Copied aside and renamed, and old ones renamed away before they are deleted, so a release
# under its own name is always complete.
if [[ "$MODE" != release ]]; then
  cp -cR "$STAGE" "$TMP/release"
  [[ ! -e "$RELEASES/$NAME" ]] || mv "$RELEASES/$NAME" "$TMP/replaced"
  mv "$TMP/release" "$RELEASES/$NAME"
fi
chmod 700 "$RELEASES/$NAME"
touch "$RELEASES/$NAME"

# Assets first, index.html last and in one step: the window reloads on index.html, and must
# find every file it names.
rsync -a --exclude /index.html "$STAGE/" "$LIVE/"
cp "$STAGE/index.html" "$LIVE/.index.html.new"
mv -f "$LIVE/.index.html.new" "$LIVE/index.html"

# Keep the newest releases, then drop live files that none of them has. A window that has not
# reloaded yet can still load the previous build's chunks.
ls -t "$RELEASES" | tail -n "+$((KEEP + 1))" | while IFS= read -r old; do mv "$RELEASES/$old" "$TMP/pruned-$old"; done
(cd "$LIVE" && find . -type f) | while IFS= read -r file; do
  kept=0
  for release in "$RELEASES"/*/; do [[ -e "$release$file" ]] && { kept=1; break; }; done
  [[ $kept -eq 1 ]] || rm -f "$LIVE/$file"
done

DIFF=$(diff -rq "$STAGE" "$LIVE" | grep -vF "Only in $LIVE" || true)
[[ -z "$DIFF" ]] || die "the live folder differs from the build: $DIFF"
log "published $NAME to $LIVE ✓ (kept: $(ls -t "$RELEASES" | tr '\n' ' '))"
