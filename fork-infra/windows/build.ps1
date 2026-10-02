# build.ps1 — build the Windows installer from origin/patched on the Gaming PC. deploy.sh runs it
# there with $env:T3_COMMIT, the commit it must build. Its last line names the result:
#   INSTALLER <commit> <sha256> <path>
# No app-update.yml: the publish variables are unset.
# ErrorActionPreference stays Continue: on PowerShell 5.1, git/pnpm progress on stderr under Stop
# becomes a terminating error. Native steps are checked via $LASTEXITCODE instead.
$ErrorActionPreference = 'Continue'
# One build at a time in this clone (install.ps1 explains the exception).
$lock = New-Object Threading.Mutex($false, 'Global\t3-fork-build')
try { $mine = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { throw "another build runs here" }
cd C:\src\t3code
# Which commit release\ holds, for deploy.sh --no-build. Gone until this build succeeds.
$manifest = 'release\t3-fork-build.txt'
Remove-Item $manifest -ErrorAction SilentlyContinue
git fetch --depth 1 origin patched 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { throw "git fetch failed: $LASTEXITCODE" }
# -f: a build regenerates tracked files (AnnotationStyles.generated.ts), and this clone is
# build-only, so local changes are always build drift and must not block the checkout.
git checkout -f -B patched FETCH_HEAD 2>&1 | ForEach-Object { "$_" }
if ($LASTEXITCODE -ne 0) { throw "git checkout failed: $LASTEXITCODE" }
git log --oneline -1
$head = git rev-parse HEAD
if ($env:T3_COMMIT -and $head -ne $env:T3_COMMIT) { throw "origin/patched is $head here, expected $env:T3_COMMIT" }
$env:Path = "$env:LOCALAPPDATA\Programs\Python\Python313;$env:APPDATA\npm;$env:USERPROFILE\.cargo\bin;$env:Path"
Remove-Item Env:GITHUB_REPOSITORY -ErrorAction SilentlyContinue
Remove-Item Env:T3CODE_DESKTOP_UPDATE_REPOSITORY -ErrorAction SilentlyContinue
pnpm install --frozen-lockfile --config.confirmModulesPurge=false 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 5
if ($LASTEXITCODE -ne 0) { throw "pnpm install failed: $LASTEXITCODE" }
# Upstream cross-builds Windows on Linux, where afterPack skips the prepared server compile
# cache; a native build adds those files (one per server bundle chunk, so the count grows as
# upstream splits the bundle) and exceeds the 80-file payload guard. Raise the guard in this
# build-only clone (README, "Payload guard").
$guard = 'scripts\build-desktop-artifact.ts'
$src = [IO.File]::ReadAllText("C:\src\t3code\$guard")
$raised = $src -replace 'WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = \d+;', 'WINDOWS_PACKAGED_PAYLOAD_FILE_LIMIT = 500;'
if ($raised -ne $src) {
  [IO.File]::WriteAllText("C:\src\t3code\$guard", $raised, (New-Object System.Text.UTF8Encoding($false)))
  "payload guard raised to 500"
} else { "payload guard not found (upstream reshaped it) - building with upstream's limit" }
# electron-builder gives up when the exe it just wrote is briefly locked (ebusy-retry.cjs).
$env:NODE_OPTIONS = '--require=C:/src/t3code/fork-infra/windows/ebusy-retry.cjs'
pnpm dist:desktop:win:x64 2>&1 | ForEach-Object { "$_" } | Tee-Object "$env:TEMP\t3-build-dist.log" | Select-Object -Last 15
if ($LASTEXITCODE -ne 0) { throw "packaging failed: $LASTEXITCODE; full output in $env:TEMP\t3-build-dist.log" }
$exe = Get-ChildItem release\T3-Code-*-x64.exe | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$sha = (Get-FileHash $exe.FullName).Hash
"$head $sha $($exe.Name)" | Set-Content $manifest
"INSTALLER $head $sha $($exe.FullName)"
