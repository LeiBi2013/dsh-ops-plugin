# wake-marker.ps1: 唤醒任务调用，写 wake.json 标记（给 DSH 会话读，报「电脑被唤醒了」）
# 12-19 曾加过 keybd_event 模拟 F15 亮屏，后按 LeiBi 要求删除（多一事不如少一事）。
$dir = "$env:USERPROFILE\.dsh\media\wake"
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$file = Join-Path $dir "wake.json"
$now = Get-Date
$msg = "computer woken at " + $now.ToString('yyyy-MM-dd HH:mm:ss')
$obj = @{ ts = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); readable = "true"; message = $msg }
$json = $obj | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($file, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Output "wake marker written: $json"