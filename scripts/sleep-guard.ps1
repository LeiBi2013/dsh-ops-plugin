# sleep-guard.ps1: 到点守睡脚本（dsh-ops-plugin set_sleep_schedule 挂的计划任务动作）
# 逻辑：到点起算，缓冲期内（idleMinutes 分钟）无键鼠操作就睡；有操作就退出继续用。
# 用法：powershell -File sleep-guard.ps1 -SleepTime 23:30 -IdleMinutes 10
param(
  [Parameter(Mandatory = $true)]
  [string]$SleepTime,
  [Parameter(Mandatory = $true)]
  [int]$IdleMinutes
)

$dir = "$env:USERPROFILE\.dsh\media\wake"
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$log = Join-Path $dir "sleep-guard.log"
function Log($msg) {
  $line = "[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] " + $msg
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Output $line
}

# 解析 HH:mm
if ($SleepTime -notmatch '^([01]?\d|2[0-3]):([0-5]\d)$') {
  Log "bad SleepTime: $SleepTime"
  exit 1
}
$h = [int]$Matches[1]
$m = [int]$Matches[2]

# 到点时刻：固定为「今天」的 sleepTime（守睡任务由 schtasks /SC DAILY /ST 到点拉起，
# 脚本启动即视为到点；不要自己加天——12-19 实锤：启动晚一秒就被算成明天，整天空跑）。
$now = Get-Date
$target = $now.Date.AddHours($h).AddMinutes($m)

Log "armed: sleepTime=$SleepTime idleMinutes=$IdleMinutes target=$($target.ToString('yyyy-MM-dd HH:mm'))"

# 等到点（正常情况任务到点才被拉起，这里几乎不用等）
$waitSec = [int]($target - $now).TotalSeconds
if ($waitSec -gt 0) { Start-Sleep -Seconds $waitSec }

# 缓冲期：每分钟查一次键鼠空闲时间，连续 IdleMinutes 分钟没动就睡
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Idle {
  [DllImport("user32.dll")]
  public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  public static uint IdleSeconds() {
    var lii = new LASTINPUTINFO();
    lii.cbSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return 0;
    return (uint)((Environment.TickCount - lii.dwTime) / 1000);
  }
}
"@

$deadline = (Get-Date).AddMinutes($IdleMinutes)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 30
  $idle = [Idle]::IdleSeconds()
  Log "idle check: ${idle}s idle, deadline $($deadline.ToString('HH:mm:ss'))"
  if ($idle -ge ($IdleMinutes * 60)) {
    Log "idle >= ${IdleMinutes} min, sleeping now"
    & rundll32.exe powrprof.dll,SetSuspendState 0,1,0
    exit 0
  }
}
Log "activity detected within buffer window, staying awake"