#!/bin/bash
# Run a PowerShell script on a Windows host and follow it, whatever the link does.
#
#   wps.sh <host> [NAME=value ...] < script.ps1     run it (each NAME becomes $env:NAME)
#   wps.sh <host> --attach <id>                     follow a run whose reader went away
#
# The script is copied to the host's %TEMP% and started as a process of its own, outside the
# SSH session (which kills its children when it ends), so a dropped link or a closed lid stops
# only the reading. Errors arrive as text: a thrown error prints "FAILED: …". Exits 0, or 1 when
# the script failed or died.
set -uo pipefail
host=${1:?usage: wps.sh <host> < script.ps1}; shift
workdir=""
SSH=(ssh -n -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
retry() { local i; for i in 1 2 3 4 5; do "$@" && return 0; sleep 4; done; return 1; }
# Short commands only: cmd.exe allows 8191 characters. Progress and errors as CLIXML are dropped.
ps_now() {
  local e
  e=$(printf '%s' "\$ProgressPreference='SilentlyContinue'; $1" | iconv -t UTF-16LE | base64 | tr -d '\n')
  "${SSH[@]}" "$host" "powershell -NoProfile -NonInteractive -EncodedCommand $e" \
    2> >(grep -v -e CLIXML -e '<Objs' >&2) | tr -d '\r'
}

if [[ "${1:-}" == --attach ]]; then
  id=${2:?--attach needs an id}
else
  id="t3-wps-$(date +%Y%m%d-%H%M%S)-$$"
  workdir=$(mktemp -d /tmp/t3-wps.XXXXXX) || exit 1
  file=$workdir/$id.ps1
  trap 'rm -rf "$workdir"' EXIT
  {
    printf '\xef\xbb\xbf'   # PowerShell 5.1 reads a script without a BOM as ANSI
    printf '%s\n' "\$ProgressPreference = 'SilentlyContinue'" \
      "[Console]::OutputEncoding = New-Object Text.UTF8Encoding(\$false)"
    for pair in "$@"; do
      printf "\$env:%s = '%s'\n" "${pair%%=*}" "$(printf '%s' "${pair#*=}" | sed "s/'/''/g")"
    done
    printf '%s\n' "\$wpsExit = 0" "try { & {"
    cat
    printf '\n%s\n' "} 2>&1 | Out-String -Stream -Width 220 | ForEach-Object { [Console]::Out.WriteLine(\$_) } } catch {" \
      "  \"FAILED: \$(\$_.Exception.Message)\"; \"\$(\$_.InvocationInfo.PositionMessage)\"; \$wpsExit = 1 }" \
      "exit \$wpsExit"
  } > "$file"
  retry scp -q -o ConnectTimeout=20 "$file" "$host:AppData/Local/Temp/" || { echo "FAILED: cannot reach $host"; exit 1; }
  echo "== $host: $id (resume: wps.sh $host --attach $id)" >&2
  # Started once and never retried: if the answer is lost, the run may still be going.
  started=$(ps_now "\$b = \"\$env:TEMP\\$id\"
\$c = \"cmd.exe /v:on /c powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \`\"\$b.ps1\`\" > \`\"\$b.log\`\" 2>&1 & echo !errorlevel!> \`\"\$b.exit\`\"\"
\$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = \$c }
\"started \$(\$r.ReturnValue)\"")
  if [[ "$started" != *"started 0"* ]]; then
    echo "WARNING: no confirmation that $id started on $host (${started:-no answer}); looking for it" >&2
  fi
fi

# The log is read as bytes from where the last read ended, base64 on the wire, so neither the
# console's code page nor a half-written line changes it.
chunk=$(mktemp /tmp/t3-wps-chunk.XXXXXX) || exit 1
trap 'rm -rf "$chunk" ${workdir:+"$workdir"}' EXIT
pos=0 misses=0 absent=0
while true; do
  code="" n="" more="" data="" end=""
  if answer=$(ps_now "\$b = \"\$env:TEMP\\$id\"
\$exit = if (Test-Path \"\$b.exit\") { (Get-Content \"\$b.exit\" -Raw).Trim() } else { '-' }
if (-not (Test-Path \"\$b.log\")) { \"\$exit absent 0 - .\"; return }
\$f = [IO.File]::Open(\"\$b.log\", 'Open', 'Read', 'ReadWrite')
[void]\$f.Seek($pos, 'Begin'); \$n = [Math]::Min(\$f.Length - $pos, 200000); \$d = New-Object byte[] \$n
\$n = \$f.Read(\$d, 0, \$n); \$more = \$f.Length - $pos - \$n; \$f.Close()
\"\$exit \$n \$more -\$([Convert]::ToBase64String(\$d, 0, \$n)) .\""); then
    read -r code n more data end <<< "$answer"
  fi
  # A link that drops mid-answer leaves part of one: nothing counts as read unless the closing dot
  # arrived and the bytes decode to the promised length.
  if [[ "$end" == . && "$n" == absent ]]; then
    absent=$((absent + 1))
    [[ $absent -lt 10 ]] || { echo "FAILED: $id never started on $host, or is already cleaned up"; exit 1; }
  elif [[ "$end" == . && "$n" =~ ^[0-9]+$ ]] \
    && printf '%s' "${data#-}" | base64 -d > "$chunk" && [[ "$(stat -f %z "$chunk")" -eq "$n" ]]; then
    misses=0
    tr -d '\r' < "$chunk"
    pos=$((pos + n))
    if [[ "$code" != - && "$more" == 0 ]]; then
      # The log can hold a pairing link, so nothing of the run stays behind.
      ps_now "Remove-Item \"\$env:TEMP\\$id.*\" -Force -ErrorAction SilentlyContinue" >/dev/null
      [[ "$code" == 0 ]]; exit
    fi
    [[ "$more" != 0 ]] && continue
  else
    misses=$((misses + 1))
    [[ $misses -lt 60 ]] || { echo "gave up reading $host; the run goes on there. Resume: wps.sh $host --attach $id" >&2; exit 1; }
  fi
  sleep 4
done
