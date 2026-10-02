# fork-infra/windows — Windows remote environments

The Gaming PC (`ssh gpc`) and the Alienware (`ssh alien`) run a Windows build of the fork
as **network-accessible T3 servers on :3773**, paired into the MBP app as remote
environments, built from the same `patched` branch the Macs run.

## Build and upgrade both hosts

```
fork-infra/windows/deploy.sh [--check-only] [--no-build] [--force] [--host <gpc|alien>]
```

Run it from the MBP once `patched` is pushed; it refuses when `origin/patched` is not the
checkout's head. It builds on the Gaming PC (`build.ps1`, about 3 minutes), hands the installer to
the Alienware over Taildrop without touching the MBP, and runs `install.ps1` on both hosts at once:

1. The installer's SHA256 must be the build's. Then its downloaded mark is cleared: Taildrop sets
   one, and a silent install waits forever on the prompt it causes.
2. `host-check.mjs` (`fork-infra/README.md`, `deploy.sh`) runs the new migrations on a copy of that
   host's DB and lists its active runs. `--check-only` ends here; active runs stop a real install
   unless `--force`.
3. The app quits, `statev2.sqlite` is backed up (`statev2.sqlite.bak-<yyyyMMdd-HHmmss>` with
   `-wal`/`-shm`, newest 2 sets kept), the installer runs silently, an `app-update.yml` is refused,
   and the logon task and firewall rule are re-pointed at the installed exe. Both name the exe by
   path, and it is named after upstream's `productName` (`T3 Code (Beta).exe` since 0.1.0). An
   installer that hangs is stopped after 10 minutes and the old app started again.
4. After the relaunch: readiness, 20 s survival, ledger and `integrity_check`. Both hosts must end
   with the same `app.asar` and `server.asar` hashes; `serverVersion` proves nothing, since `main`
   keeps one version between releases.

One build and one install run at a time per host; a second one refuses and changes nothing. A re-run
skips a transfer that arrived and a host that already runs this installer. `--no-build` reuses the
last finished build (`release\t3-fork-build.txt` names its commit) and refuses one of other product
code.

## Build host (`C:\src\t3code` on the Gaming PC)

Toolchain on the GPC: Node 26, pnpm 11.10.0 (npm global), Rust stable-msvc, VS 2022 Build
Tools (VCTools workload + `VC.Runtimes.x86.x64.Spectre`), Python 3.13 (user scope). The
build script's preflight names anything missing.

**Payload guard.** The packaging script refuses a Windows payload of more than
`WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT` (80) files. Upstream builds Windows on Linux, where
`scripts/prepare-server-compile-cache.cjs` (afterPack) skips the prepared server compile cache;
a native build on the GPC generates it (files under `resources\server-compile-cache`, one per
server bundle chunk, so the count grows whenever upstream splits the server bundle further),
and the payload is far above 80 (322 files at upstream fb88a6e9011, since upstream loads adapters and migrations lazily). `build.ps1` therefore raises the guard to 500 in
the build-only clone before packaging (the next build's `checkout -f` resets it). By hand, make the same edit. The cache is what our Windows hosts have always shipped:
it speeds up server startup.

**Locked exe.** `build.ps1` preloads `ebusy-retry.cjs`, because electron-builder can find the exe
it just wrote still held by another program and gives up. `[ebusy-retry]` lines in the host's
`%TEMP%\t3-build-dist.log` (UTF-16, the full packaging output) show it waiting.

## First install + launch (per machine, from the MBP)

`wps.sh <host> [NAME=value …] < script.ps1` runs a PowerShell script on a host and follows it. The
script runs as a process of its own there, outside the SSH session, so a dropped link or a closed
lid stops only the reading; `wps.sh <host> --attach <id>` (printed at the start) picks it up again.
A thrown error prints `FAILED: …` and exits 1. A script that prints `FAILED:` on a native command's
progress output hit PowerShell 5.1 turning native stderr into a terminating error under
`$ErrorActionPreference = 'Stop'`: run that command under `Continue` and check `$LASTEXITCODE`.

1. Copy the installer over and run it silently (`/S`); it installs per-user to
   `%LOCALAPPDATA%\Programs\t3code`. The artifact carries no `app-update.yml`, so the
   updater stays off.
2. `wps.sh <host> < setup.ps1` — writes `serverExposureMode: network-accessible`, adds an
   inbound firewall rule for the app, scoped to the tailnet (`100.64.0.0/10`), registers
   the **"T3 Code" logon task** (removing any older `T3 Code*` task), starts it, and waits
   for readiness.
3. `wps.sh <host> < pair.ps1` — mints a 12 h pairing link (`/pair#token=…`); paste it into
   the MBP app's add-environment flow.

Launch facts:

- The app must run in the **console session**. A process started from SSH lives in the
  SSH logon session and dies with it. The logon task (Interactive principal,
  `ExecutionTimeLimit 0` — the default would kill it after 3 days — battery-safe, a single
  instance) is both autostart and the way to start it remotely (`Start-ScheduledTask`).
- The task principal must be `COMPUTERNAME\user`. `USERDOMAIN` reads `WORKGROUP` inside
  SSH sessions.
- JSON written from PowerShell 5.1 must be BOM-free (`[IO.File]::WriteAllText` with
  `UTF8Encoding($false)`).

Health check from the MBP: `curl http://alex-gpc23:3773/.well-known/t3/environment` /
`http://desktop-mlolprc:3773/...` — the endpoint returns 200 with `serverVersion`. State and
traces live in `%USERPROFILE%\.t3\userdata\` (`statev2.sqlite`, `logs\server.trace.ndjson`).
