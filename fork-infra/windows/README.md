# fork-infra/windows — Windows remote environments

The Gaming PC (`ssh gpc`) and the Alienware (`ssh alien`) run a Windows build of the fork
as **network-accessible T3 servers on :3773**, paired into the MBP app as remote
environments. They are not part of the absorption pipeline (`deploy.sh` is macOS-only):
they are rebuilt on demand with the steps below, from the same `patched` branch the Macs run.

## Build (on the Gaming PC — `C:\src\t3code`)

Build from `patched` (after `update.sh` has pushed it to `origin`).

Toolchain on the GPC: Node 26, pnpm 11.10.0 (npm global), Rust stable-msvc, VS 2022 Build
Tools (VCTools workload + `VC.Runtimes.x86.x64.Spectre`), Python 3.13 (user scope). The
build script's preflight names anything missing.

From the MBP: `./wps.sh gpc < build.ps1` (fetch `origin/patched`, install, build; ~5 min, and
the output arrives only at the end). Stage the installer with matching hashes on each host's
`%TEMP%`, then upgrade each one (next section). By hand on the GPC, the equivalent is:

```powershell
cd C:\src\t3code; git fetch --depth 1 origin patched; git checkout -B patched FETCH_HEAD
$env:Path = "$env:LOCALAPPDATA\Programs\Python\Python313;$env:APPDATA\npm;$env:USERPROFILE\.cargo\bin;$env:Path"
pnpm install --frozen-lockfile --config.confirmModulesPurge=false
pnpm dist:desktop:win:x64   # -> release\T3-Code-<ver>-x64.exe (~8 min)
```

**Payload guard.** The packaging script refuses a Windows payload of more than
`WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT` (80) files. Upstream builds Windows on Linux, where
`scripts/prepare-server-compile-cache.cjs` (afterPack) skips the prepared server compile cache;
a native build on the GPC generates it (files under `resources\server-compile-cache`, one per
server bundle chunk, so the count grows whenever upstream splits the server bundle further),
and the payload is far above 80 (308 files at upstream 37b4d20f801, after upstream began loading adapters and migrations lazily). `build.ps1` therefore raises the guard to 500 in
the build-only clone before packaging (the next build's `checkout -f` resets it). By hand, make the same edit. The cache is what our Windows hosts have always shipped:
it speeds up server startup.

## Upgrade an installed host (from the MBP)

1. No active runs on the host, and its migration ledger checked: `scp` its
   `.t3/userdata/statev2.sqlite`, `-wal` and `-shm` together into one MBP directory, read
   `effect_sql_migrations`, and run `fork-infra/dry-run-migrations.sh <dir>/statev2.sqlite`
   (`fork-infra/README.md`, migration hazard section). Windows hosts skip absorptions, so their ledgers lag the Macs'. The dry
   run is redundant only when `git diff --quiet <host's base> <new base> --
   apps/server/src/persistence/` holds and the ledger already matches: then the new build
   runs the migration code the host's last launch already accepted.
2. Copy `T3-Code-<ver>-x64.exe` into the host's `%TEMP%` (`scp … 'alien:AppData/Local/Temp/'`;
   the Alienware gets it via the MBP from the Gaming PC).
3. `wps.sh <host> < install.ps1` — quits the app, backs up `statev2.sqlite`, installs
   silently, refuses an `app-update.yml`, re-points the logon task and the firewall rule at
   the installed exe, relaunches via the task, waits for readiness and checks the app
   survives 20 s. Then it keeps the newest 2 `statev2.sqlite.bak-<yyyyMMdd-HHmmss>` sets
   (with `-wal`/`-shm`) and deletes older ones; other backups are left alone. Output arrives only at the end. A run that hangs leaves
   `%TEMP%\t3-install-<timestamp>.log` on the host showing how far it got; no log at all
   means the script never started (a `powershell` at ~0 CPU blocked reading stdin, which
   `wps.sh`'s single-line `ReadLine()` transport exists to prevent) — kill the stuck
   `powershell` there and re-run. Both name the exe by path, and the exe is named after upstream's
   `productName` (`T3 Code (Beta).exe` since 0.1.0), so a rebrand would otherwise leave the
   task launching nothing and the tailnet blocked.
4. Verify from the MBP: the installed `app.asar` hash
   (`ssh <host> 'certutil -hashfile "%LOCALAPPDATA%\Programs\t3code\resources\app.asar" SHA256'`)
   is the same on both hosts and differs from the previous build's, and the pulled DB shows the
   expected ledger and `integrity_check` ok. `serverVersion` cannot prove an upgrade: upstream
   `main` keeps one version between releases, so a rebuild at the same version overwrites
   `T3-Code-<ver>-x64.exe` (and the Macs' `release/T3-Code-<ver>-*`) under the same name.

## First install + launch (per machine, from the MBP)

`wps.sh <host> < script.ps1` runs a PowerShell script over SSH with errors rendered as
text (raw `powershell -Command` over Windows OpenSSH hides them in CLIXML): a thrown error
prints `FAILED: …` and exits 1. The script travels over ssh's stdin, because Windows
OpenSSH runs the remote command through `cmd.exe`, whose 8191-character limit a script
the size of `install.ps1` exceeds. Output arrives only when the script ends. A script that
prints `FAILED:` on a native command's progress output hit PowerShell 5.1 turning native stderr
into a terminating error under `$ErrorActionPreference = 'Stop'`: run that command under
`Continue` and check `$LASTEXITCODE`.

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
