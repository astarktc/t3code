#!/usr/bin/env bash
# Build this checkout's macOS app and its host check, signed and with auto-update OFF:
#   release/mac-arm64/T3 Code (Beta).app    release/host-check.mjs
#
# Usage: fork-infra/build-mac.sh
#
# --target dir: nothing installs from a dmg or zip, and making, unpacking and re-packing them
# took three quarters of the build. The publish-repo variables are unset, so electron-builder
# gets no publish config and writes no app-update.yml, and the updater disables itself. The build
# is unsigned (upstream's signed path wants a Developer ID and a provisioning profile);
# sign-mac.sh signs it with our Apple team identity and deploy.sh refuses anything else.
set -euo pipefail
cd "$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
export PATH="$HOME/.cargo/bin:$PATH"   # a native resource monitor needs cargo
STARTED=$SECONDS
LOCK_EDITS=$(git status --porcelain -- pnpm-lock.yaml)

OUT=release/mac-arm64
rm -rf "$OUT"
env -u GITHUB_REPOSITORY -u T3CODE_DESKTOP_UPDATE_REPOSITORY \
  pnpm dist:desktop:artifact --platform mac --target dir --arch arm64 --output-dir release
[[ -n "$LOCK_EDITS" ]] || git checkout -q -- pnpm-lock.yaml   # pnpm adds itself to it: local noise

apps=("$OUT"/*.app)
[[ ${#apps[@]} -eq 1 && -d "${apps[0]}" ]] || { echo "ERROR: expected one .app in $OUT" >&2; exit 1; }
APP="${apps[0]}"
[[ ! -e "$APP/Contents/Resources/app-update.yml" ]] \
  || { echo "ERROR: app-update.yml in the bundle — auto-update would be live" >&2; exit 1; }
fork-infra/sign-mac.sh "$APP"
fork-infra/build-host-check.sh
echo "== BUILD OK: $APP (asar $(shasum -a 256 "$APP/Contents/Resources/app.asar" | cut -c1-16), $((SECONDS - STARTED))s)"
