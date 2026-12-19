# dsh-ops-plugin

DeepSeek Harness 运维插件：自重启 + 电脑休眠作息管理。

## 安装

1. 把本仓库放进 DSH profile 的 `node_modules`（或 `pnpm add` 到 profile），并在 `cordis.patch.yml` 里挂载（参考仓库内 `cordis.patch.yml` 片段）。
2. 重启 DSH。插件自带三个脚本（`scripts/restart-dsh.ps1`、`scripts/sleep-guard.ps1`、`scripts/wake-marker.ps1`），首次使用时自动复制到 `C:\ai_workplace` 供计划任务调用，无需手动配置。
3. `scripts/restart-dsh.ps1` 里的 DSH 可执行文件路径（`$exe`）按自己的安装位置改一下。

## 工具

### restart_dsh
立即重启 DeepSeek Harness。通过计划任务拉起重启脚本（脱离 DSH 进程树，不会被连坐杀），脚本杀掉 DSH、重新拉起、验证进程后写完成标记；新进程加载插件时检测到标记，自动注入一条唤醒消息。调用后当前会话会断开，属预期行为。

### set_restart_dsh
设定定时重启，参数 `delayMinutes`（多少分钟后重启）。到点后执行与 restart_dsh 相同的动作。

### set_sleep_schedule
给电脑设休眠作息（闹钟式）：每周几的几点睡、几点醒。

| 参数 | 说明 |
|---|---|
| sleepTime | 几点睡，24 小时制 HH:mm |
| wakeTime | 几点醒，24 小时制 HH:mm |
| repeatDays | 周几重复，0=周日 1=周一 ... 6=周六 |
| idleMinutes | 空闲多少分钟自动睡，默认 30 |

实现：到点起算，缓冲期（idleMinutes）内无键鼠操作才睡（守睡脚本查 GetLastInputInfo）；计划任务（XML 导入，WakeToRun 唤醒触发器）到点唤醒。repeatDays 传空数组=每天。重复设置会覆盖旧安排。

## 限制

- 唤醒需要电脑处于睡眠（S3 待机）状态；关机或休眠(hibernate)时无法定时唤醒。
- 重启脚本路径、唤醒注入的会话号目前是本机写死的常量，开源使用时需按自己的环境改。

## 依赖

- Windows（计划任务 schtasks、powercfg）。
- 重启脚本 `restart-dsh.ps1`、守睡脚本 `sleep-guard.ps1`、唤醒标记脚本 `wake-marker.ps1`（需自备，路径在 src/index.js 的常量里）。
