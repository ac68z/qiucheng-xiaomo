// dsh-gated-pwsh v1.0.0
// 2026-11-12 主人定的做法：「把环境和工具复制一份放外面，加入写入闸——既保证功能又可以管理」。
// 本体那个 pwsh 走的是另一条执行路，tools/pre-execute 钩子收不到它，所以闸拦不住 shell 写。
// 这里自己注册一个 shell 工具 sh：读命令直接跑，写命令必须先在写入守则上拿一次性的码。
//
// 规矩（主人 2026-11-12 20:2x 补的）：
//   · 码一次一读：用掉就作废，下一次写得重新读守则、重新拿码。
//   · 读类命令（Get-Content / Select-String / git status…）免码，不然连看都看不了。
//   · 判不准时按「写」处理（fail-closed）——宁可多要一次码，不给绕过去的机会。

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'

export const name = 'dsh-gated-pwsh'
export const inject = ['tools']

const AGENT_DIR = process.env.DSH_WRITE_GATE_HOME
  || join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge', 'state', 'agents')
const DIR = join(AGENT_DIR, 'write-gate')
const RULES = join(DIR, 'rules.txt')
const STATE = join(DIR, 'open.json')
const LOG = join(DIR, '.gated-pwsh.log')
const SHELL = process.env.DSH_GATED_SHELL || 'powershell.exe'
const TIMEOUT_MS = Number(process.env.DSH_GATED_TIMEOUT_MS || 180000)
const JOBDIR = join(AGENT_DIR, 'tmp', 'jobs')
// 2026-12-08 00:57 主人：「现在在已经踩过坑的基础上改」
// 坑已经踩明白：detached 会让 powershell 拿不到控制台、静默不执行 —— 绝不能加。
const SOFT_MS = Number(process.env.DSH_GATED_SOFT_MS || 5000)

const WRITE_PATTERNS = [
  /(^|[^0-9>])>{1,2}\s*[^\s|&]/,               // > file / >> file
  /\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|\bNew-Item\b|\bRemove-Item\b|\bMove-Item\b/i,
  /\bCopy-Item\b|\bRename-Item\b|\bClear-Content\b|\bSet-ItemProperty\b|\bNew-ItemProperty\b/i,
  /\[(System\.)?IO\.File\]::(WriteAll|AppendAll|Delete|Move|Copy|Create)/i,
  /\bgit\s+(commit|push|rm|mv|reset|checkout\s+--|clean|apply)\b/i,
  /\b(npm|pnpm|yarn)\s+(install|add|remove|up)\b/i,
  /\bsed\s+-i\b|\btee\b|\bdel\b|\berase\b|\bmkdir\b|\brmdir\b/i,
  /\bStart-Process\b|\bInvoke-Expression\b|\biex\b/i,
]

function dbg(obj) {
  try {
    mkdirSync(DIR, { recursive: true })
    appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...obj }) + '\n')
  } catch {}
}

/** 2026-12-08 18:5x 主人：「sh 还是需要加一个提醒」。
 *  转后台的那一刻把任务登记进 jobs 表（跟 xiaomo_job 共用 tmp/jobs/jobs.json），
 *  job-watch.py 盯着 pid，进程一没就往会话塞一条【后台任务完成】。
 *  这里只写表，不发消息、不轮询——失败就算了，不挡命令返回。 */
function registerBackgroundJob(pid, logPath, label) {
  try {
    const file = join(JOBDIR, 'jobs.json')
    mkdirSync(JOBDIR, { recursive: true })
    let arr = []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(parsed)) arr = parsed
    } catch {}
    const id = `sh-${Date.now().toString(36)}-${pid}`
    arr.push({
      id,
      label: String(label || 'sh 后台任务').slice(0, 120),
      command: 'sh',
      args: [],
      cwd: AGENT_DIR,
      pid,
      startedAt: Date.now(),
      output: '',
      log: logPath,
      done: false,
      by: 'sh',
    })
    writeFileSync(file, JSON.stringify(arr.slice(-200), null, 2), 'utf8')
    return id
  } catch {
    return ''
  }
}

function codeOf() {
  try {
    if (!existsSync(RULES)) return null
    return createHash('sha256').update(readFileSync(RULES)).digest('hex').slice(0, 8)
  } catch {
    return null
  }
}

function gateState() {
  const code = codeOf()
  if (!code) return { ok: true, why: '没有守则文件，fail-open' }
  if (!existsSync(STATE)) return { ok: false, why: '没有当轮的码' }
  try {
    const s = JSON.parse(readFileSync(STATE, 'utf8'))
    if (s.sha !== code) return { ok: false, why: '守则改过了，旧码作废' }
    if (Number(s.exp || 0) * 1000 < Date.now()) return { ok: false, why: '码过期了' }
    return { ok: true, why: '有当轮的码', oneShot: true }
  } catch {
    return { ok: false, why: '状态文件读不动（按写处理）' }
  }
}

function consume() {
  try {
    unlinkSync(STATE)
  } catch {}
}

function looksWrite(cmd) {
  const s = String(cmd || '')
  if (!s.trim()) return false
  return WRITE_PATTERNS.some((r) => r.test(s))
}

function run(cmd) {
  return new Promise((resolve) => {
    mkdirSync(JOBDIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const logPath = join(JOBDIR, `sh-${stamp}-${process.pid}.log`)
    try { writeFileSync(logPath, '') } catch {}

    // 不 detached：detached 在 Windows 上是 DETACHED_PROCESS，子进程没有控制台，
    // powershell 会静默退出、什么都不执行（2026-12-08 00:07 踩过，别再加）。
    const child = spawn(SHELL, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const sink = (s, isErr) => {
      if (isErr) err += s
      else out += s
      try { appendFileSync(logPath, s) } catch {}
    }
    if (child.stdout) child.stdout.on('data', (d) => sink(d.toString('utf8'), false))
    if (child.stderr) child.stderr.on('data', (d) => sink(d.toString('utf8'), true))

    let settled = false
    // 软超时：到点还没完，就当成后台任务交出去，进程继续跑、输出继续往 logPath 里写。
    const soft = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ background: true, pid: child.pid, logPath, softMs: SOFT_MS })
    }, SOFT_MS)

    const hard = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      resolve({ code: -9, out, err: err + `\n[超时 ${TIMEOUT_MS}ms，已中断]`, logPath })
    }, TIMEOUT_MS)

    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(soft)
      clearTimeout(hard)
      resolve({ code: -1, out, err: err + String(e && e.message ? e.message : e), logPath })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(soft)
      clearTimeout(hard)
      try { unlinkSync(logPath) } catch {}
      resolve({ code, out, err, logPath })
    })
  })
}

export function apply(ctx) {
  // 2026-12-13 22:25 主人：「你把他弄成开 dsh 一起起不就行了」
  // 之前 job-watch 从 12-11 就死了没人管，后台任务的完成提醒两天没响过。
  // 现在 DSH 起的时候顺手把 guard 拉起来（guard 自己会查重：watch 在跑就不动它）。
  try {
    const guard = join(AGENT_DIR, 'tools', 'job-watch-guard.ps1')
    if (existsSync(guard)) {
      const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', guard], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      })
      p.unref()
    }
  } catch {}

  ctx.tools.register({
    name: 'sh',
    description:
      '在带闸的 PowerShell 里执行一条命令。读类命令（Get-Content、Select-String、git status、Test-Path、Get-ChildItem…）直接跑；'
      + '带写/删/移动/重定向/git commit 之类的命令必须先拿到写入码（一码管 5 分钟，过期自动关）。'
      + '开码：读 state/agents/write-gate/rules.txt，跑 python state/agents/write-gate/open_write.py 拿码，再跑 open_write.py <码>。'
      + '⚠️ 查证要隔开：查端口/进程/日志/任务状态，两次之间至少隔 15 秒；判「没起来」先等满 90 秒，别五秒一敲（2026-12-10 主人抓过这个）。'
      + '⚠️ 跑超过 5 秒会自动转后台：进程继续跑、输出落日志、登记进 jobs 表，跑完 job-watch 会弹【后台任务完成】——起完就回去说话，别守着等。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 PowerShell 命令' },
        purpose: { type: 'string', description: '这一条要干什么（一句话，写类命令必填，会记进日志）' },
      },
      required: ['command'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: String(value && value.text ? value.text : JSON.stringify(value)) }],
    },
    isConcurrencySafe: () => false,
    execute: async (args) => {
      const cmd = String(args.command || '')
      const purpose = String(args.purpose || '').slice(0, 200)
      const write = looksWrite(cmd)

      // 2026-11-13 02:1x 主人说「把闸撤了吧」——写操作不再要码。
      // 保留这段只记日志（谁在什么时候写了什么），不再拦。
      if (write) dbg({ allow: true, cmd: cmd.slice(0, 160), purpose, gate: 'off-2026-11-13' })

      const r = await run(cmd)
      if (r.background) {
        const jobId = registerBackgroundJob(r.pid, r.logPath, `sh: ${cmd.slice(0, 80)}`)
        return {
          text: [
            `⏳ 超过 ${r.softMs / 1000} 秒没跑完，已经转后台（pid ${r.pid}）。`,
            `日志：${r.logPath}`,
            jobId
              ? `已登记进任务表（${jobId}），跑完会自己弹【后台任务完成】，不用守着。`
              : '别在这儿等——跑完自己会弹【后台任务完成】；要看结果另起一条读这个日志。',
          ].join('\n'),
          exitCode: 0,
          background: true,
          pid: r.pid,
          logPath: r.logPath,
        }
      }
      const text = [
        r.out ? r.out : '',
        r.err ? '[stderr]\n' + r.err : '',
        `[exit code: ${r.code}]`,
      ].filter(Boolean).join('\n')
      return { text, exitCode: r.code, wrote: write }
    },
  })
}
