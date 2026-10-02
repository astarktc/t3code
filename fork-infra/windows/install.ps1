# install.ps1 — check a Windows host and upgrade it to the installer in T3_DIR. deploy.sh runs it on
# each host, after placing the installer and host-check.mjs there, with:
#   T3_DIR            this run's own folder, holding both
#   T3_INSTALLER_SHA  the installer's SHA256 from the build
#   T3_CHECK_ONLY=1   stop before the app would quit
#   T3_FORCE=1        install although runs are active
# It checks the installer, the active runs and the new migrations on a copy of the DB; then quits
# the app, backs up statev2.sqlite, installs silently, refuses an app-update.yml, re-points the
# logon task and the firewall rule at the installed exe, relaunches via the task, waits for
# readiness and 20 s survival, checks ledger and integrity, and keeps the newest 2 DB backups.
$ErrorActionPreference = 'Stop'
# One install at a time on this host. Windows releases the mutex when its process ends, however
# it ends; the exception means exactly that, and the lock is then ours.
$lock = New-Object Threading.Mutex($false, 'Global\t3-fork-install')
try { $mine = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { throw "another install runs here; nothing was changed" }
$app = "$env:LOCALAPPDATA\Programs\t3code"
$installed = "$env:LOCALAPPDATA\t3-fork-installed.txt"   # SHA256 of the installer and both asars of the last good install
$ud  = "$env:USERPROFILE\.t3\userdata"
$task = "T3 Code"
function Asars { foreach ($f in 'app.asar', 'server.asar') { (Get-FileHash "$app\resources\$f" -ErrorAction SilentlyContinue).Hash } }
$sha = $env:T3_INSTALLER_SHA
if ($sha -notmatch '^[0-9A-F]{64}$') { throw "T3_INSTALLER_SHA is not a SHA256" }
$here = $env:T3_CHECK_ONLY -ne '1' -and (Get-Content $installed -ErrorAction SilentlyContinue) -eq (@($sha) + (Asars) -join ' ')
if ($here) { "this build is already installed" } else {
  $exe = (Get-Item "$env:T3_DIR\T3-Code-*-x64.exe").FullName
  if ((Get-FileHash $exe).Hash -ne $sha) { throw "installer $exe is not $sha" }
  # Taildrop marks what it receives as downloaded, and /S then waits forever on a prompt nobody
  # sees. The hash above is what makes the file trusted.
  Unblock-File $exe
  "installer: $exe $($sha.Substring(0, 16))"
}

# host-check.mjs under the installed T3 Code. The exe is a windowed program, which PowerShell
# neither waits for nor reads from when called directly.
function HostCheck([string]$mode) {
  $bin = (Get-ChildItem "$app\T3 Code*.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
  $out = "$env:T3_DIR\host-check.txt"
  $env:ELECTRON_RUN_AS_NODE = '1'
  try { $p = Start-Process -Wait -PassThru -NoNewWindow $bin -ArgumentList "`"$env:T3_DIR\host-check.mjs`"", $mode -RedirectStandardOutput $out -RedirectStandardError "$out.err" }
  finally { Remove-Item Env:ELECTRON_RUN_AS_NODE }
  $text = [IO.File]::ReadAllLines($out)
  $text | Where-Object { $_ -match '^(LEDGER|MIGRATED_MS|ACTIVE_RUNS|RUN|INTEGRITY|FAILED)' } | ForEach-Object { "  $mode $_" }
  # $script: everywhere: wps.sh runs this file inside a child scope, where a plain variable would
  # shadow the one a function sets.
  if ($mode -eq 'status' -and $p.ExitCode -eq 3) { $script:runsActive = $true }
  elseif ($p.ExitCode -ne 0) { throw "host check '$mode' failed: $([IO.File]::ReadAllText("$out.err"))" }
}
$script:runsActive = $false
if (-not $here) {   # to the matching brace before the readiness wait
HostCheck 'dry-run'
HostCheck 'status'
if ($env:T3_CHECK_ONLY -eq '1') { "CHECK OK on $env:COMPUTERNAME - nothing installed"; return }
if ($script:runsActive -and $env:T3_FORCE -ne '1') { throw "runs are active here; nothing was changed" }

# The exe is named after upstream's productName ("T3 Code (Alpha).exe" until 0.1.0,
# "T3 Code (Beta).exe" since), and older setups named the task after it too.
# Bounded: Stop-ScheduledTask once hung an upgrade indefinitely (Alienware, 2026-10-19).
# The app is killed below either way.
$stop = Start-Job { Get-ScheduledTask -TaskName "T3 Code*" -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue }
if (-not (Wait-Job $stop -Timeout 60)) { "Stop-ScheduledTask still running after 60 s; killing the app directly"; Stop-Job $stop }
Remove-Job $stop -Force
Get-Process | Where-Object { $_.Path -like "$app*" } | Stop-Process -Force
for ($i=0; $i -lt 30 -and (Get-Process | Where-Object { $_.Path -like "$app*" }); $i++) { Start-Sleep 1 }
if (Get-Process | Where-Object { $_.Path -like "$app*" }) { throw "app did not quit" }
"quit ok"
$bak = "$ud\statev2.sqlite.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
Copy-Item "$ud\statev2.sqlite" $bak; foreach ($s in '-wal','-shm') { if (Test-Path "$ud\statev2.sqlite$s") { Copy-Item "$ud\statev2.sqlite$s" "$bak$s" } }
"db backed up -> $bak"
$p = Start-Process $exe -ArgumentList '/S' -PassThru
$null = $p.Handle   # without it, ExitCode is empty after WaitForExit
if (-not $p.WaitForExit(600000)) {
  $p.Kill(); Start-ScheduledTask -TaskName $task
  throw "the installer was still waiting after 10 min; stopped it and started the old app again"
}
"installer exit $($p.ExitCode)"
if ($p.ExitCode -ne 0) { Start-ScheduledTask -TaskName $task; throw "the installer failed" }
Get-ChildItem $app -Recurse -Filter app-update.yml | ForEach-Object { throw "app-update.yml present: $($_.FullName)" }
$appExe = (Get-ChildItem "$app\T3 Code*.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
if (-not $appExe) { throw "no T3 Code*.exe in $app" }
"app: $appExe $((Get-Item $appExe).VersionInfo.ProductVersion)"
Get-Process | Where-Object { $_.Path -like "$app*" } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep 2
# Both name the exe by path, so a renamed exe needs them re-pointed. Same as setup.ps1.
Get-NetFirewallRule -DisplayName "T3 Code server (tailnet)" -EA SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName "T3 Code server (tailnet)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3773 -RemoteAddress 100.64.0.0/10 -Program $appExe -Profile Any | Out-Null
$me = "$env:COMPUTERNAME\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $appExe
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Get-ScheduledTask -TaskName "T3 Code*" | Where-Object { $_.TaskName -ne $task } | Unregister-ScheduledTask -Confirm:$false
"task '$task' and firewall rule -> $appExe"
} elseif (Get-ChildItem $app -Recurse -Filter app-update.yml) { throw "app-update.yml present in $app" }

# From here on the same for a fresh install and one that was already there: it must be up.
# Starting the task again does nothing while the app runs (MultipleInstances IgnoreNew).
if (-not (Get-Process | Where-Object { $_.Path -like "$app*" })) { "starting the app"; Start-ScheduledTask -TaskName $task }
$ok = $false
for ($i=0; $i -lt 150; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:3773/.well-known/t3/environment; if ($r.StatusCode -eq 200) { $ok=$true; break } } catch {}; Start-Sleep 2 }
if (-not $ok) { throw "readiness never 200" }
"readiness 200 after ~$($i*2)s: " + ($r.Content | ConvertFrom-Json).serverVersion
Start-Sleep 20
if (-not (Get-Process | Where-Object { $_.Path -like "$app*" })) { throw "app died within 20s" }
"stable 20s"
HostCheck 'verify'
# Keep the newest $keepBackups DB backups (this install's included); a DB backup older than a
# day or two is no realistic rollback, since restoring it loses every thread since.
# BEGIN backup rotation
$keepBackups = 2
Get-ChildItem $ud -File | Where-Object { $_.Name -match '^statev2\.sqlite\.bak-\d{8}-\d{6}$' } |
  Sort-Object Name -Descending | Select-Object -Skip $keepBackups | ForEach-Object {
    foreach ($s in '', '-wal', '-shm') { Remove-Item "$($_.FullName)$s" -ErrorAction SilentlyContinue }
    "db backup pruned: $($_.Name)"
  }
# END backup rotation
@($sha) + (Asars) -join ' ' | Set-Content $installed
foreach ($f in 'app.asar', 'server.asar') { "HASH $f $((Get-FileHash "$app\resources\$f").Hash.Substring(0, 16).ToLower())" }
"DEPLOY OK on $env:COMPUTERNAME"
# The marker makes this build's files unnecessary; a --check-only run leaves them for the real one.
Remove-Item $env:T3_DIR -Recurse -Force -ErrorAction SilentlyContinue
