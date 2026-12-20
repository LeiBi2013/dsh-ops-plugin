# Restart DSH: kill all DeepSeek Harness processes, wait, launch a new instance,
# then inject an inbound event into the dsh-onebot-qq plugin via qq-inject.jsonl
# (the plugin's debug injection channel, on by default), which resumes the session.
# Logs to restart-dsh.log so it can be read after DSH dies.
# Usage: powershell.exe -NoProfile -ExecutionPolicy Bypass -File restart-dsh.ps1
#
# 2026-12-18 rewrite (LeiBi: add logging, re-run the restart, then read the log):
#  - Every phase logs a STEP line; a top-level trap logs FATAL with the step name.
#    If the script dies again, the last STEP line in the log shows where.
#  - This file is kept PURE ASCII on purpose. Windows PowerShell 5.1 reads
#    BOM-less .ps1 files as ANSI (GBK here), so a UTF-8 Chinese literal would
#    turn into mojibake at runtime and Select-String would never match. That is
#    a likely reason "inject event never confirmed consumed" failed on every
#    run since 12-13 even when kill+launch worked. The consume needle is built
#    from code points instead of a literal.
$ErrorActionPreference = "Continue"
$exe = "C:\Users\MLTZ\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe"
$workdir = "C:\Users\MLTZ\AppData\Local\Programs\DeepSeek Harness"
$log = "C:\ai_workplace\restart-dsh.log"
$traceFile = "C:\Users\MLTZ\.dsh\media\onebot\qq-trace.jsonl"
$userQQ = "1399738780"
$nick = "用户"
$step = "init"

function Log($msg) {
  $line = "[restart-dsh] $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Host $line
}

# Top-level trap: if anything throws, log exactly which step we died at.
trap {
  Log "FATAL at step '$step': $($_.Exception.Message)"
  Log "=== restart-dsh aborted (trap) ==="
  exit 1
}

Log "=== restart-dsh start ==="
$ppid = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
Log "Self: PID=$PID PPID=$ppid PS=$($PSVersionTable.PSVersion)"

# Kill DSH in a loop until no processes remain (max 30s)
$step = "kill-loop"
Log "STEP: enter kill-loop"
$attempt = 0
while ($attempt -lt 30) {
  $procs = Get-Process | Where-Object { $_.ProcessName -eq "DeepSeek Harness" }
  if (-not $procs) { break }
  $procs | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
  $attempt++
  Start-Sleep -Milliseconds 500
}
Log "Kill loop done after $attempt iterations."
$left = Get-Process | Where-Object { $_.ProcessName -eq "DeepSeek Harness" }
if ($left) { Log "WARNING: $($left.Count) DSH processes still alive." } else { Log "All DSH processes killed." }

$step = "pre-launch-wait"
Log "STEP: pre-launch wait 5s"
Start-Sleep -Seconds 5
Log "Waiting done. Launching DSH (workdir=$workdir)..."

# 2026-12-20 one-shot hook: append model/selection to QQ session (minicpm-o).
$hook = "C:\AIs\minicpm\set-session-model.mjs"
$nodeHook = "C:\Users\MLTZ\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
if ((Test-Path $hook) -and (Test-Path $nodeHook)) {
  try { $ho = & $nodeHook $hook 2>&1 | Out-String; Log "hook set-session-model: $($ho.Trim())" } catch { Log "hook err: $($_.Exception.Message)" }
}


# 2026-12-18: guard against UTF-8 BOM in desktop package.json.
# A PowerShell-written manifest (ConvertTo-Json / Set-Content -Encoding UTF8 on
# PS 5.1) left a BOM and crashed startup: JSON.parse "Unexpected token U+FEFF".
# Strip it before launch so the new process can parse the manifest.
$step = "strip-bom"
$pkg = Join-Path $env:USERPROFILE ".dsh\profiles\desktop\package.json"
if (Test-Path $pkg) {
  $bytes = [System.IO.File]::ReadAllBytes($pkg)
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
    $out = New-Object byte[] ($bytes.Length - 3)
    [Array]::Copy($bytes, 3, $out, 0, $out.Length)
    [System.IO.File]::WriteAllBytes($pkg, $out)
    Log "WARNING: stripped UTF-8 BOM from desktop package.json (would crash startup)"
  }
}

# Launch DSH detached, ELEVATED when possible (LeiBi 2026-12-18 20:32:
# "把重启脚本修到，能重启，以管理员身份把你自己拉起来").
# WMI Create inherits the script's token (no elevation). Start-Process -Verb
# RunAs triggers UAC (invisible in session-0 task context -> fails silently).
# Strategy:
#   1. If the script token is ALREADY elevated (task runs with /RL HIGHEST and
#      the user approved UAC once), WMI Create still works and the child
#      inherits the elevated token -> just WMI.
#   2. If NOT elevated, build a tiny self-elevating wrapper script, register a
#      throwaway scheduled task with /RL HIGHEST (task scheduler can create
#      elevated tasks for the interactive user without a prompt), run it, and
#      the wrapper re-launches restart-dsh.ps1 logic elevated.
$step = "launch"
Log "STEP: launch DSH (elevation-aware)"
function Test-Elevated {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class ElevCheck {
  [DllImport("advapi32.dll")] public static extern bool OpenProcessToken(IntPtr h, int acc, out IntPtr tok);
  [DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr info, int len, out int ret);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@
  $tok = [IntPtr]::Zero
  try {
    if ([ElevCheck]::OpenProcessToken((Get-Process -Id $PID).Handle, 0x8, [ref]$tok)) {
      $buf = [Runtime.InteropServices.Marshal]::AllocHGlobal(4)
      $ok = [ElevCheck]::GetTokenInformation($tok, 20, $buf, 4, [ref]([int]0))
      $elev = if ($ok) { [Runtime.InteropServices.Marshal]::ReadInt32($buf) } else { 0 }
      [Runtime.InteropServices.Marshal]::FreeHGlobal($buf)
      [ElevCheck]::CloseHandle($tok) | Out-Null
      return $elev -eq 1
    }
  } catch { }
  return $false
}
# 2026-12-18 20:42: the elevated-jump-task branch caused the "拒绝访问" error
# (it tried to create a HIGHEST one-shot task from a non-elevated context,
# which UAC denies). Simplify: the restart task itself is now registered with
# /RL HIGHEST, so the script SHOULD already run elevated. Just log the check
# and launch via WMI (which inherits the script's token, elevated or not).
$isElevated = Test-Elevated
Log "Self elevation check: elevated=$isElevated"
$step = "launch-wmi"
try {
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = '"' + $exe + '"'
    CurrentDirectory = $workdir
  }
  if ($r.ReturnValue -eq 0) {
    Log "WMI launch OK, new PID $($r.ProcessId)."
  } else {
    Log "WMI launch failed rc=$($r.ReturnValue); falling back to Start-Process."
    $proc = Start-Process -FilePath $exe -WorkingDirectory $workdir -PassThru
    Log "Start-Process returned PID $($proc.Id)."
  }
} catch {
  Log "launch FAILED: $($_.Exception.Message)"
}

# Wait for a DSH process to appear (max 30s)
$step = "verify-process"
Log "STEP: verify DSH process appears (max 30s)"
$verified = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  $p = Get-Process | Where-Object { $_.ProcessName -eq "DeepSeek Harness" }
  if ($p) { $verified = $true; Log "Verified: DSH running at +$($i+1)s"; break }
}
if (-not $verified) { Log "WARNING: no DSH process detected after 30s." }



# Complete marker: the restart plugin (dsh-restart-plugin) reads this file
# when the NEW DSH process loads it. If the marker timestamp is within the
# wake window (default 120s), the plugin injects a wake-up user message into
# the session. This is the bridge between the dying process and the new one.
# Design by LeiBi 2026-12-18 06:55; plugin source: C:\ai_workplace\dsh-restart-plugin
$step = "write-complete-marker"
Log "STEP: write complete marker"
$markerDir = Join-Path $env:USERPROFILE ".dsh\media\restart"
$markerFile = Join-Path $markerDir "complete.json"
try {
  if (-not (Test-Path $markerDir)) { New-Item -ItemType Directory -Force -Path $markerDir | Out-Null }
  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $markerJson = '{"ts":' + $nowMs + '}'
  [System.IO.File]::WriteAllText($markerFile, $markerJson, (New-Object System.Text.UTF8Encoding($false)))
  Log "Complete marker written: $markerFile (ts=$nowMs)"
} catch {
  Log "WARNING: failed to write complete marker: $($_.Exception.Message)"
}

Log "=== restart-dsh done ==="
