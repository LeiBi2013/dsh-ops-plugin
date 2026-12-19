// dsh-ops-plugin: DeepSeek Harness 运维插件（合并自 dsh-restart-plugin，2026-12-18）。
//
// 三个工具：
//   restart_dsh        立即重启 DSH（计划任务拉起重启脚本，脱离进程树）
//   set_restart_dsh    定时重启 DSH（delayMinutes 分钟后）
//   set_sleep_schedule 设电脑休眠区间（闹钟式：几点睡几点醒、周几重复）
//
// 重启机制（LeiBi 2026-12-18 设计）：
//   脚本杀掉 DSH -> 重新拉起 -> 验证进程 -> 写 complete 标记；
//   新进程加载本插件时读到标记，注入一条唤醒消息，agent 自动醒来报到。
//   标记文件是临死进程和新进程之间唯一的桥，不依赖模型自觉。
//
// 休眠机制（LeiBi 2026-12-18 20:54 定案）：
//   睡：powercfg 设空闲自动睡（默认 30 分钟无操作）。
//   醒：计划任务 XML 导入（WakeToRun=true 唤醒触发器，schtasks 命令行参数
//       设不了唤醒，必须走 XML；XML 里别写 LogonType，会报格式错误）。
//       唤醒任务动作=跑 wake-marker.ps1 写标记文件（LeiBi 2026-12-19 要求：
//       唤醒后要有标记表示「被唤醒了」，agent 读到就报一声）。
//   本机休眠能力：S3 待机可用、hibernate 未启用。

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync, copyFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// 脚本目录：优先用插件包内自带的 scripts/（开源一键可用），
// 找不到就退回本机约定路径 C:\ai_workplace（老环境兼容）。
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLED_SCRIPTS = join(PLUGIN_DIR, 'scripts')
const LEGACY_SCRIPTS = 'C:\\ai_workplace'

function resolveScript(name) {
  const bundled = join(BUNDLED_SCRIPTS, name)
  if (existsSync(bundled)) return bundled
  const legacy = join(LEGACY_SCRIPTS, name)
  if (existsSync(legacy)) return legacy
  // 都没有：把包内脚本复制到 C:\ai_workplace 兜底（首次使用自动铺一份）。
  try {
    mkdirSync(LEGACY_SCRIPTS, { recursive: true })
    copyFileSync(bundled, legacy)
    return legacy
  } catch {
    return bundled
  }
}

const MARKER_DIR = join(homedir(), '.dsh', 'media', 'restart')
const MARKER_FILE = join(MARKER_DIR, 'complete.json')
const SCRIPT = resolveScript('restart-dsh.ps1')
const TASK_NAME = 'DSHRestart'
const SLEEP_TASK = 'DSHSleepSchedule'
const WAKE_EVENT_TASK = 'DSHWakeEvent'
const WAKE_FILE_TAG = 'wake-trigger'
const WAKE_MARKER_SCRIPT = resolveScript('wake-marker.ps1')
const WAKE_MARKER_DIR = join(homedir(), '.dsh', 'media', 'wake')
const WAKE_MARKER_FILE = join(WAKE_MARKER_DIR, 'wake.json')
// 唤醒标记有效期：7 天内都算未读（自查/插件加载读到就报信清掉）。
const WAKE_MARKER_TTL_MS = 7 * 24 * 3600 * 1000

function makeLogger(ctx) {
  const base = ctx?.logger ?? console
  return {
    info: (m) => base.info?.(`[dsh-ops] ${m}`) ?? console.log(`[dsh-ops] ${m}`),
    warn: (m) => base.warn?.(`[dsh-ops] ${m}`) ?? console.warn(`[dsh-ops] ${m}`),
  }
}

function ensureMarkerDir() {
  if (!existsSync(MARKER_DIR)) mkdirSync(MARKER_DIR, { recursive: true })
}

// 调试日志：ops 插件的 logger 走宿主 console（Electron 下不落盘），
// 注入链路排查需要文件留痕，写到 .dsh\media\wake\ops-debug.log。
const OPS_LOG = join(WAKE_MARKER_DIR, 'ops-debug.log')
function opsLog(msg) {
  try {
    if (!existsSync(WAKE_MARKER_DIR)) mkdirSync(WAKE_MARKER_DIR, { recursive: true })
    appendFileSync(OPS_LOG, '[' + new Date().toISOString() + '] ' + msg + '\n', 'utf8')
  } catch { /* ignore */ }
}

// 读 complete 标记；返回时间戳(ms)或 null。
function readMarker() {
  try {
    if (!existsSync(MARKER_FILE)) return null
    const data = JSON.parse(readFileSync(MARKER_FILE, 'utf8'))
    return typeof data.ts === 'number' ? data.ts : null
  } catch {
    return null
  }
}

// 读唤醒标记（wake.json）；返回 { ts, message } 或 null。只读不消费——
// 注入成功后才由调用方置 consumed（12-19 修复：先消费后注入会丢消息）。
function peekWakeMarker() {
  try {
    if (!existsSync(WAKE_MARKER_FILE)) return null
    const data = JSON.parse(readFileSync(WAKE_MARKER_FILE, 'utf8'))
    if (typeof data.ts !== 'number' || data.ts <= 0) return null
    if (Date.now() - data.ts > WAKE_MARKER_TTL_MS) return null
    return { ts: data.ts, message: String(data.message ?? '') }
  } catch {
    return null
  }
}

// 跑 schtasks，返回 { ok, error }。
function runSchtasks(args, logger) {
  return new Promise((resolve) => {
    execFile('schtasks.exe', args, (err, stdout, stderr) => {
      if (err) {
        logger.warn(`schtasks failed: ${err.message} ${stderr}`)
        resolve({ ok: false, error: String(err.message || stderr) })
        return
      }
      resolve({ ok: true })
    })
  })
}

// 查询计划任务状态。坑（12-19 实锤）：DSH（Electron）进程的子进程继承系统中文码页，
// schtasks 直接跑输出 GBK 中文（文件夹/主机名/任务名/下次运行时间/模式/登录状态），
// Node 按 UTF-8 解码成乱码（锟斤拷），中英文正则全落空。
// 修法：① 外层 cmd /c chcp 936 强制中文码页，encoding:'buffer' 拿原始字节；
//       ② TextDecoder('gbk') 解码；③ 字段名按中文匹配（状态→模式、下次运行时间）。
function queryTask(name) {
  return new Promise((resolve) => {
    execFile('cmd.exe', ['/c', 'chcp 936 >nul && schtasks /Query /TN', name, '/FO', 'LIST'],
      { maxBuffer: 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      if (err) { resolve(null); return }
      let text
      try {
        text = new TextDecoder('gbk').decode(Buffer.from(stdout))
      } catch {
        text = String(stdout ?? '')
      }
      const pick = (re) => {
        const m = text.match(re)
        return m ? m[1].trim() : null
      }
      resolve({
        // 中文系统：模式=状态，下次运行时间，（/FO LIST 无上次运行字段，留空）
        status: pick(/^(?:模式|Status)\s*:\s*(.+)$/m),
        nextRun: pick(/^(?:下次运行时间|Next Run Time)\s*:\s*(.+)$/m),
        lastRun: pick(/^(?:上次运行时间|Last Run Time)\s*:\s*(.+)$/m),
        lastResult: pick(/^(?:上次运行结果|Last Result)\s*:\s*(.+)$/m),
      })
    })
  })
}

// 插件管理的全部计划任务名。
const OPS_TASKS = [
  { name: 'DSHRestart', desc: '立即/定时重启任务（restart_dsh / set_restart_dsh 挂的）' },
  { name: 'DSHSleepGuard', desc: '守睡任务（set_sleep_schedule 挂的，到点跑守睡脚本）' },
  { name: 'DSHSleepSchedule', desc: '休眠区间任务（set_sleep_schedule 挂的）' },
  { name: 'DSHWakeEvent', desc: '唤醒触发器事件任务（set_sleep_schedule 挂的）' },
]

// 经计划任务拉起重启脚本（脱离进程树，DSH 死了脚本还活）。
function launchScript(logger) {
  return new Promise((resolve) => {
    // 提前 150 秒：65 秒会跨分钟算出过去时间，schtasks 警告且任务可能不跑。
    const runAt = new Date(Date.now() + 150_000)
    const hh = String(runAt.getHours()).padStart(2, '0')
    const mm = String(runAt.getMinutes()).padStart(2, '0')
    const cmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${SCRIPT}"`
    const args = [
      '/Create', '/TN', TASK_NAME,
      '/TR', cmd,
      '/SC', 'ONCE', '/ST', `${hh}:${mm}`,
      '/RL', 'HIGHEST',
      '/F',
    ]
    runSchtasks(args, logger).then((r) => {
      if (r.ok) logger.info(`restart script scheduled at ${hh}:${mm} via task ${TASK_NAME}`)
      resolve(r.ok ? { ok: true, scheduledAt: `${hh}:${mm}` } : { ok: false, error: r.error })
    })
  })
}

// 周几数字(0=周日..6=周六) -> 任务 XML 的 DaysOfWeek 片段。
const DAY_TAGS = { 0: 'Sunday', 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday' }
// schtasks /SC WEEKLY /D 要的是三字母大写（MON/TUE/...），跟 XML 标签不是一套。
const DAY_SCHTASKS = { 0: 'SUN', 1: 'MON', 2: 'TUE', 3: 'WED', 4: 'THU', 5: 'FRI', 6: 'SAT' }
const DAY_LABELS_ZH = ['日', '一', '二', '三', '四', '五', '六']

// 生成唤醒任务 XML（WakeToRun=true；不写 LogonType，写了 schtasks 报格式错误）。
// repeatDays 空/缺省 = 每天（ScheduleByDay DayInterval=1）。12-19 修复：唤醒日
// 必须跟守睡日一致，否则守睡任务睡了、唤醒任务不在那天跑，电脑睡死没人叫。
function wakeTaskXml(wakeTime, repeatDays) {
  const days = Array.isArray(repeatDays) && repeatDays.length > 0
    ? repeatDays.map((d) => `      <${DAY_TAGS[d]}/>`).join('\n')
    : null
  const schedule = days
    ? `      <ScheduleByWeek>
        <WeeksInterval>1</WeeksInterval>
        <DaysOfWeek>
${days}
        </DaysOfWeek>
      </ScheduleByWeek>`
    : `      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>`
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>2026-01-01T${wakeTime}:00</StartBoundary>
      <Enabled>true</Enabled>
${schedule}
    </CalendarTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec><Command>powershell.exe</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File "${WAKE_MARKER_SCRIPT}"</Arguments></Exec>
  </Actions>
  <Settings>
    <WakeToRun>true</WakeToRun>
    <Enabled>true</Enabled>
  </Settings>
</Task>
`
}

// 生成事件触发器任务 XML（Kernel-Power 事件 107=睡眠恢复，任何唤醒都触发写标记）。
function wakeEventTaskXml() {
  const sub = '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name=\'Microsoft-Windows-Kernel-Power\'] and (EventID=107)]]</Select></Query></QueryList>'
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription>${sub.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Subscription>
    </EventTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec><Command>powershell.exe</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File "${WAKE_MARKER_SCRIPT}"</Arguments></Exec>
  </Actions>
  <Settings>
    <Enabled>true</Enabled>
  </Settings>
</Task>
`
}

// 设休眠区间（12-19 LeiBi 改版）：到点起算+缓冲期无操作才睡。
// 睡：每日计划任务 DSHSleepGuard 到点跑 sleep-guard.ps1——脚本查缓冲期
//     （idleMinutes 分钟）键鼠空闲，满就睡；有操作就退出继续用。
//     不再用 powercfg 空闲超时（那会在任何时段空闲就睡，消息多时也睡）。
// 醒：XML 导入唤醒任务（WakeToRun）+ 事件触发器任务，照旧写 wake.json 标记、插件注入。
//     12-19 修复：repeatDays 传空 = 守睡和唤醒都每天跑（原来唤醒任务只认
//     repeatDays 里那几天，守睡任务却每天跑——周六睡了、唤醒不在周六，睡死）。
const SLEEP_GUARD_TASK = 'DSHSleepGuard'
const SLEEP_GUARD_SCRIPT = resolveScript('sleep-guard.ps1')

async function applySleepSchedule({ sleepTime, wakeTime, repeatDays, idleMinutes }, logger) {
  const everyDay = !Array.isArray(repeatDays) || repeatDays.length === 0

  // 1) 守睡任务：到点跑 sleep-guard.ps1。每天 = /SC DAILY；指定周几 = /SC WEEKLY /D。
  const guardCmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${SLEEP_GUARD_SCRIPT}" -SleepTime ${sleepTime} -IdleMinutes ${idleMinutes}`
  const guardArgs = everyDay
    ? ['/Create', '/TN', SLEEP_GUARD_TASK, '/TR', guardCmd, '/SC', 'DAILY', '/ST', sleepTime, '/F']
    : ['/Create', '/TN', SLEEP_GUARD_TASK, '/TR', guardCmd, '/SC', 'WEEKLY',
       '/D', repeatDays.map((d) => DAY_SCHTASKS[d]).join(','), '/ST', sleepTime, '/F']
  const r1 = await runSchtasks(guardArgs, logger)
  if (!r1.ok) return { ok: false, error: `守睡任务创建失败：${r1.error}` }

  // 2) 唤醒任务：XML 导入（命令行参数设不了 WakeToRun）。
  const xmlPath = join(tmpdir(), `${WAKE_FILE_TAG}.xml`)
  try {
    // schtasks /XML 要求 UTF-16 带 BOM（Node 的 utf16le 不写 BOM，会报「一个根元素」）。
    writeFileSync(xmlPath, '\ufeff' + wakeTaskXml(wakeTime, repeatDays), 'utf16le')
    const r2 = await runSchtasks(['/Create', '/TN', SLEEP_TASK, '/XML', xmlPath, '/F'], logger)
    if (!r2.ok) return { ok: false, error: `唤醒任务创建失败：${r2.error}` }
  } finally {
    try { rmSync(xmlPath, { force: true }) } catch { /* ignore */ }
  }

  // 3) 事件触发器任务：监听 Kernel-Power 事件 107（睡眠恢复），任何唤醒都写标记。
  const evtPath = join(tmpdir(), `${WAKE_FILE_TAG}-event.xml`)
  try {
    writeFileSync(evtPath, '\ufeff' + wakeEventTaskXml(), 'utf16le')
    const r3 = await runSchtasks(['/Create', '/TN', WAKE_EVENT_TASK, '/XML', evtPath, '/F'], logger)
    if (!r3.ok) return { ok: false, error: `事件触发器任务创建失败：${r3.error}` }
  } finally {
    try { rmSync(evtPath, { force: true }) } catch { /* ignore */ }
  }

  const daysZh = everyDay ? '每天' : repeatDays.map((d) => '周' + DAY_LABELS_ZH[d]).join('、')
  return {
    ok: true,
    message: `${daysZh} ${sleepTime} 起算，${idleMinutes} 分钟内无操作自动睡、${wakeTime} 定时唤醒`,
  }
}

export const inject = ['tools', 'agents']

export function apply(ctx, config) {
  const logger = makeLogger(ctx)
  opsLog('apply called; ctx.agents=' + (typeof ctx.agents) + ' ctx.tools=' + (typeof ctx.tools))
  const tools = ctx.tools
  if (!tools?.register) {
    logger.warn('no tools service; plugin idle')
    return
  }

  // --- 唤醒注入（统一）：读标记 -> 找 agent -> 注入成功才消费标记 ----------
  // 12-19 修复：旧逻辑「先消费标记、60 秒内找不到 agent 就放弃」——重启瞬间
  // QQ 会话还没被新进程认领，agent 不存在，消息就丢了。新逻辑：
  //   ①标记注入成功后才置 consumed（失败留着，下次加载/下轮还能试）；
  //   ②重试窗口拉长到 10 分钟（120 次×5 秒），覆盖会话认领延迟。
  const QQ_STATE_FILE = join(homedir(), '.dsh', 'dsh-qq', 'session-state-3773898180.json')
  // 12-19 修复：会话号会变（LeiBi 用 # 开新会话后键带 #N 后缀、id 换新），
  // 旧逻辑认死「不带 # 的键」——# 开新会话后它仍返回旧 id，agent 查不到、
  // 无限重试灌重复消息。新逻辑：读 gens 里记录的当前代，取对应的 #N 键；
  // gens 缺就退回「带 # 的键里取最大 N」；再没有才用无 # 的键。
  const findSessionId = () => {
    try {
      const st = JSON.parse(readFileSync(QQ_STATE_FILE, 'utf8'))
      const sessions = st?.sessions ?? {}
      const gens = st?.gens ?? {}
      const plainKey = 'qq:3773898180:private:1399738780@iso'
      const gen = Number(gens[plainKey])
      if (Number.isFinite(gen) && gen > 0) {
        const genKey = plainKey + '#' + gen
        if (sessions[genKey]) return sessions[genKey]
      }
      const keyed = Object.keys(sessions)
        .filter((k) => k.includes('private:1399738780') && k.includes('#'))
        .map((k) => ({ k, n: Number(k.split('#')[1]) || 0 }))
        .sort((a, b) => b.n - a.n)
      if (keyed.length > 0) return sessions[keyed[0].k] ?? null
      if (sessions[plainKey]) return sessions[plainKey]
      return null
    } catch {
      return null
    }
  }
  // 注入一条消息到 QQ 私聊会话；onSuccess 在注入成功后调用（消费标记用）。
  // 返回 true 表示已排定注入尝试。
  // 12-19 修复：①失败也要收尾——连续失败到上限就消费标记+记错误，不再无限重发；
  //   ②退避：前 12 次 5 秒一次（覆盖会话认领延迟），之后 30 秒一次；
  //   ③ctx 失效（inactive context）直接放弃，不刷错误日志。
  function scheduleInjection(wakeText, tag, onSuccess, onGiveUp) {
    let attempts = 0
    const done = () => { try { onSuccess?.() } catch { /* ignore */ } }
    const giveUp = (why) => {
      opsLog(tag + ' GAVE UP: ' + why)
      logger.warn(tag + ': ' + why)
      try { onGiveUp?.(why) } catch { /* ignore */ }
    }
    const tryInject = () => {
      attempts++
      try {
        const sid = findSessionId()
        const agent = sid ? ctx.agents?.get?.(sid) : null
        if (agent && typeof agent.followup === 'function') {
          import('@deepseek-ai/dsh-llm').then(({ createUserMessage }) => {
            try {
              const msg = createUserMessage({ content: [{ type: 'text', text: wakeText }], source: { kind: 'user' } })
              agent.followup(msg)
              opsLog(tag + ' INJECTED OK (try#' + attempts + ')')
              logger.info(tag + ' message injected into session')
              done()
            } catch (err) {
              opsLog(tag + ' inject FAILED: ' + (err?.message ?? err))
              logger.warn(tag + ' injection failed: ' + (err?.message ?? err))
              scheduleRetry()
            }
          }).catch((err) => {
            opsLog(tag + ' import FAILED: ' + (err?.message ?? err))
            logger.warn(tag + ' injection import failed: ' + (err?.message ?? err))
            scheduleRetry()
          })
          return
        }
        opsLog(tag + ' try#' + attempts + ' no live agent (sid=' + sid + ')')
      } catch (err) {
        const m = String(err?.message ?? err)
        if (m.includes('inactive context')) {
          giveUp('ctx inactive: ' + m)
          return
        }
        opsLog(tag + ' tryInject error: ' + m)
        logger.warn(tag + ' tryInject error: ' + m)
      }
      scheduleRetry()
    }
    const scheduleRetry = () => {
      // 前 12 次（1 分钟）5 秒一次；之后 30 秒一次到第 52 次，最长约 20 分钟。
      if (attempts < 12) {
        setTimeout(() => { try { tryInject() } catch { /* never crash host */ } }, 5_000)
      } else if (attempts < 52) {
        setTimeout(() => { try { tryInject() } catch { /* never crash host */ } }, 30_000)
      } else {
        giveUp('no live agent after ' + attempts + ' attempts (~20min); marker consumed to stop re-injection')
      }
    }
    setTimeout(() => { try { tryInject() } catch (err) { logger.warn(tag + ' timer failed: ' + (err?.message ?? err)) } }, 5000)
  }

  // 重启注入：complete 标记在 2 分钟窗口内才注入；注入成功后才消费。
  const wakeWindowMs = Number(config?.wakeWindowMs ?? 120_000)
  const markerTs = readMarker()
  if (markerTs !== null && Date.now() - markerTs <= wakeWindowMs) {
    logger.info(`complete marker found (age ${Math.round((Date.now() - markerTs) / 1000)}s); scheduling wake-up injection`)
    const wakeText =
      '【来源：DSH 运维插件】重启脚本已完成：DSH 已被杀掉并重新拉起，' +
      '这条消息是插件在新进程里检测到完成标记后注入的唤醒消息。' +
      '请读一下重启日志的最新一轮，把结果汇报给 LeiBi。'
    scheduleInjection(wakeText, 'restart wake-up',
      () => { try { writeFileSync(MARKER_FILE, JSON.stringify({ ts: 0, consumed: true })) } catch { /* ignore */ } },
      () => { try { writeFileSync(MARKER_FILE, JSON.stringify({ ts: 0, consumed: true })) } catch { /* ignore */ } })
  }

  // 唤醒注入：wake.json（定时唤醒任务/事件触发器任务写），7 天内未读都注入；
  // 注入成功后才消费（readWakeMarker 只读不清）。
  const consumeWakeMarker = () => {
    try { writeFileSync(WAKE_MARKER_FILE, JSON.stringify({ ts: 0, consumed: true })) } catch { /* ignore */ }
  }
  const wakeInjectText = (ts) => {
    const when = new Date(ts)
    const pad = (n) => String(n).padStart(2, '0')
    return '【来源：DSH 运维插件】电脑在 ' +
      `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}` +
      ' 被唤醒（唤醒触发器检测到睡眠恢复并写了标记），这条消息是插件读到标记后注入的。' +
      '请把这个情况汇报给 LeiBi，然后继续干活。'
  }
  // 12-19 修复：原来只在插件加载时读一次标记——睡醒但 DSH 没重启（进程一直活着、
  // 插件不重载）就没人读标记，唤醒消息漏注入（12-19 12:06 LeiBi 按回车唤醒实锤）。
  // 现在加一个每分钟轮询：标记有未读就注入。加载时那次照旧（覆盖重启场景）。
  // 12-19 修复：①注入在途（in-flight）期间不重复排定——旧逻辑 15 秒就放锁，
  //   而注入重试要几分钟，标记又没消费，轮询每 60 秒就再排一单，同一事件灌十几条。
  //   现在标记 ts 记入 wakeInFlightTs，只有消费掉（ts 变化）才允许排下一单。
  //   ②放弃时消费标记，停止重发。
  let wakeInFlightTs = null
  const pollWakeMarker = () => {
    const mark = peekWakeMarker()
    if (!mark) { wakeInFlightTs = null; return }
    if (wakeInFlightTs === mark.ts) return
    wakeInFlightTs = mark.ts
    opsLog('wake poll: marker found ts=' + mark.ts)
    logger.info('wake marker found by poll (ts ' + mark.ts + '); scheduling injection')
    scheduleInjection(wakeInjectText(mark.ts), 'sleep wake-up (poll)', consumeWakeMarker, () => {
      consumeWakeMarker()
      wakeInFlightTs = null
    })
  }
  const wakeTimer = setInterval(pollWakeMarker, 60_000)
  wakeTimer.unref?.()

  const wakeMark = peekWakeMarker()
  if (wakeMark) {
    logger.info(`wake marker found (ts ${wakeMark.ts}); scheduling wake-up injection`)
    wakeInFlightTs = wakeMark.ts
    scheduleInjection(wakeInjectText(wakeMark.ts), 'sleep wake-up', consumeWakeMarker, () => {
      consumeWakeMarker()
      wakeInFlightTs = null
    })
  }

  // --- 工具 1：restart_dsh 立即重启 ---------------------------------------
  tools.register({
    name: 'restart_dsh',
    description:
      '重启 DeepSeek Harness：通过计划任务拉起重启脚本（脱离进程树，不会被连坐杀），' +
      '脚本杀掉 DSH、重新拉起、验证进程后写完成标记。新进程加载本插件时检测到标记，' +
      '自动以用户消息形式注入一条唤醒消息。调用后当前会话会断开，属预期行为。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, scheduledAt: { type: 'string' }, error: { type: 'string' } },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? `重启脚本已挂起（${value.scheduledAt} 启动），DSH 马上会被杀掉重启` : `挂起失败：${value.error ?? '未知'}` },
      ],
    },
    async execute() {
      ensureMarkerDir()
      return await launchScript(logger)
    },
  })

  // --- 工具 2：set_restart_dsh 定时重启 -----------------------------------
  tools.register({
    name: 'set_restart_dsh',
    description:
      '设定一个定时重启：到点后自动执行跟 restart_dsh 一样的动作（计划任务拉起重启脚本、' +
      '杀 DSH、重新拉起、写完成标记、新进程注入唤醒消息）。适合「过一会儿重启」这类安排。',
    parameters: {
      type: 'object',
      properties: {
        delayMinutes: { type: 'number', description: '多少分钟后重启（正数，比如 30）' },
      },
      required: ['delayMinutes'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, scheduledAt: { type: 'string' }, error: { type: 'string' } },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? `定时重启已设定（${value.scheduledAt} 执行）` : `设定失败：${value.error ?? '未知'}` },
      ],
    },
    async execute(args) {
      const delay = Number(args?.delayMinutes)
      if (!Number.isFinite(delay) || delay <= 0) {
        return { ok: false, error: 'delayMinutes 必须是正数' }
      }
      ensureMarkerDir()
      const runAt = new Date(Date.now() + delay * 60 * 1000)
      const hh = String(runAt.getHours()).padStart(2, '0')
      const mm = String(runAt.getMinutes()).padStart(2, '0')
      const cmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${SCRIPT}"`
      const taskArgs = [
        '/Create', '/TN', TASK_NAME,
        '/TR', cmd,
        '/SC', 'ONCE', '/ST', `${hh}:${mm}`,
        '/RL', 'HIGHEST',
        '/F',
      ]
      const r = await runSchtasks(taskArgs, logger)
      if (r.ok) {
        logger.info(`restart scheduled at ${hh}:${mm} (${delay} min from now)`)
        return { ok: true, scheduledAt: `${hh}:${mm}` }
      }
      return { ok: false, error: r.error }
    },
  })

  // --- 工具 3：set_sleep_schedule 设电脑休眠区间 --------------------------
  tools.register({
    name: 'set_sleep_schedule',
    description:
      '给电脑设休眠作息（闹钟式）：周几的几点睡、几点醒。睡=到点起算、缓冲期内无键鼠操作才睡' +
      '（到点跑守睡脚本，不是全局空闲超时），醒=计划任务到点唤醒（唤醒触发器）。' +
      'repeatDays 传空数组=每天。重复设置会覆盖旧安排。' +
      '注意：唤醒需要电脑处于睡眠（S3 待机）状态；本机关机或休眠(hibernate)时无法定时唤醒。',
    parameters: {
      type: 'object',
      properties: {
        sleepTime: { type: 'string', description: '几点睡，24 小时制 HH:mm，比如 23:30' },
        wakeTime: { type: 'string', description: '几点醒，24 小时制 HH:mm，比如 00:30' },
        repeatDays: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 6 },
          description: '周几重复，0=周日 1=周一 ... 6=周六；空数组=每天，比如 [1,2,3,4,5] 是周一到周五',
        },
        idleMinutes: { type: 'number', description: '到点后缓冲多少分钟：这段时间没键鼠操作就睡，默认 30' },
      },
      required: ['sleepTime', 'wakeTime', 'repeatDays'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' }, error: { type: 'string' } },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? `休眠区间已设定：${value.message}` : `设定失败：${value.error ?? '未知'}` },
      ],
    },
    async execute(args) {
      const { sleepTime, wakeTime, repeatDays } = args ?? {}
      const idleMinutes = Number(args?.idleMinutes ?? 30)
      const timeRe = /^([01]\d|2[0-3]):([0-5]\d)$/
      if (!timeRe.test(sleepTime) || !timeRe.test(wakeTime)) {
        return { ok: false, error: 'sleepTime/wakeTime 必须是 24 小时制 HH:mm' }
      }
      if (!Array.isArray(repeatDays) ||
          !repeatDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        return { ok: false, error: 'repeatDays 必须是数组（可传空数组=每天），元素 0(周日)~6(周六)' }
      }
      if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) {
        return { ok: false, error: 'idleMinutes 必须是正数' }
      }
      return await applySleepSchedule({ sleepTime, wakeTime, repeatDays, idleMinutes }, logger)
    },
  })

  // --- 工具 4：list_ops_tasks 列出插件挂的计划任务 -------------------------
  tools.register({
    name: 'list_ops_tasks',
    description:
      '列出运维插件挂的所有 Windows 计划任务（重启任务、休眠区间任务、唤醒触发器任务），' +
      '带状态、下次/上次运行时间、上次运行结果。用于检查计划是否还挂着、有没有到点跑过。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                desc: { type: 'string' },
                status: { type: 'string' },
                nextRun: { type: 'string' },
                lastRun: { type: 'string' },
                lastResult: { type: 'string' },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
          error: { type: 'string' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (!value.ok) return [{ type: 'text', text: `查询失败：${value.error ?? '未知'}` }]
        const lines = value.tasks.map((t) => {
          const parts = [`${t.name}（${t.desc}）`, `状态: ${t.status ?? '未知'}`]
          if (t.nextRun) parts.push(`下次: ${t.nextRun}`)
          if (t.lastRun) parts.push(`上次: ${t.lastRun}${t.lastResult ? ` (结果 ${t.lastResult})` : ''}`)
          return parts.join(' · ')
        })
        return [{ type: 'text', text: lines.length ? lines.join('\n') : '插件没有挂任何计划任务' }]
      },
    },
    async execute() {
      const tasks = []
      for (const t of OPS_TASKS) {
        const info = await queryTask(t.name)
        tasks.push({
          name: t.name,
          desc: t.desc,
          status: info?.status ?? '不存在',
          nextRun: info?.nextRun ?? '',
          lastRun: info?.lastRun ?? '',
          lastResult: info?.lastResult ?? '',
        })
      }
      return { ok: true, tasks }
    },
  })

  // --- 工具 5：delete_ops_task 删除插件挂的计划任务 ------------------------
  tools.register({
    name: 'delete_ops_task',
    description:
      '删除运维插件挂的某个 Windows 计划任务（重启任务/守睡任务/休眠区间任务/唤醒触发器任务）。' +
      '只认插件自己挂的任务名，别的任务不碰。删除后相关安排（定时重启/休眠作息）即失效。',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          enum: ['DSHRestart', 'DSHSleepGuard', 'DSHSleepSchedule', 'DSHWakeEvent'],
          description: '要删除的任务名：DSHRestart=重启任务，DSHSleepGuard=守睡任务，DSHSleepSchedule=休眠区间任务，DSHWakeEvent=唤醒触发器任务',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' }, error: { type: 'string' } },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? `已删除：${value.message}` : `删除失败：${value.error ?? '未知'}` },
      ],
    },
    async execute(args) {
      const name = String(args?.name ?? '')
      const target = OPS_TASKS.find((t) => t.name === name)
      if (!target) {
        return { ok: false, error: '只能删插件挂的任务：DSHRestart / DSHSleepSchedule / DSHWakeEvent' }
      }
      const exists = await queryTask(name)
      if (!exists) {
        return { ok: false, error: `任务 ${name} 不存在（可能已经删过）` }
      }
      const r = await runSchtasks(['/Delete', '/TN', name, '/F'], logger)
      if (!r.ok) {
        return { ok: false, error: r.error }
      }
      opsLog(`task deleted: ${name} (${target.desc})`)
      logger.info(`ops task deleted: ${name}`)
      return { ok: true, message: `${name}（${target.desc}）` }
    },
  })

  logger.info('ops plugin loaded: restart_dsh + set_restart_dsh + set_sleep_schedule + list_ops_tasks + delete_ops_task registered')
}
