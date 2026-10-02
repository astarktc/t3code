#!/usr/bin/env bash
# Bundle host-check.ts and this checkout's migrations into one file any host's T3 Code can run.
# Usage: fork-infra/build-host-check.sh [<out.mjs>]   (default release/host-check.mjs)
set -euo pipefail
ROOT=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
OUT="${1:-$ROOT/release/host-check.mjs}"
ESBUILD=$(ls -d "$ROOT"/node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild 2>/dev/null | tail -1)
[[ -n "$ESBUILD" ]] || { echo "ERROR: no esbuild under node_modules/.pnpm; run pnpm install" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"
# The server build inlines these files the same way (apps/server/vite.config.ts, serverAssets).
ASSETS=$(cd "$ROOT/apps/server/src" && node -e '
  const files = require("node:fs").globSync("persistence/**/*.raw.*").map((f) => f.replaceAll("\\", "/"));
  console.log(JSON.stringify(Object.fromEntries(files.map((f) => [f, require("node:fs").readFileSync(f, "utf8")]))))')
# fork-infra is no workspace package, so its bare imports resolve through the server's.
NODE_PATH="$ROOT/apps/server/node_modules" "$ESBUILD" "$ROOT/fork-infra/host-check.ts" \
  --bundle --platform=node --format=esm --target=node24 --log-level=warning --outfile="$OUT" \
  --define:__T3CODE_SERVER_ASSETS__="$ASSETS" \
  --banner:js='import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);'
echo "== host check: $OUT"
