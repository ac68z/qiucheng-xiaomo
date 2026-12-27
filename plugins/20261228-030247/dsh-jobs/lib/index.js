// dsh-jobs v0.1.0
// 2026-11-23 主人要的：起下载 / 起服务的时候不要「盯着等」，起完立刻回来，
// 想看了再查一次。配套一个本地面板，他也能看。
//
// 设计上刻意做的三件事：
//  ① 起 = 瞬时动作。spawn 完立刻返回 pid，绝不 sleep、绝不 poll。
//  ② 查 = 一次列全。每个任务给出：活着没、跑了多久、输出文件多大、日志最后几行。
//  ③ 认账 = 落盘。state/agents/tmp/jobs.json，重启后还在，不靠内存。

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { spawn, execFile } from 'node:child_process'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:http'

export const name = 'dsh-jobs'
export const inject = ['tools']

const AGENT_DIR = process.env.DSH_JOBS_HOME
  || join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge', 'state', 'agents')
const JOBS_DIR = join(AGENT_DIR, 'tmp', 'jobs')
const JOBS_FILE = join(JOBS_DIR, 'jobs.json')
const PANEL_PORT = Number(process.env.DSH_JOBS_PORT || 8791)
// 2026-12-08 主人提的：面板要能停止（挂起，不是杀）和删除（才杀）。
// Windows 没有现成挂起命令，走这个脚本调 ntdll。
const CTL_SCRIPT = join(AGENT_DIR, 'tools', 'job-ctl.ps1')

let lastError = ''
let panelServer = null

function ensureDir(p) {
  try { if (!existsSync(p)) mkdirSync(p, { recursive: true }) } catch {}
}

function loadJobs() {
  try {
    if (!existsSync(JOBS_FILE)) return []
    const raw = readFileSync(JOBS_FILE, 'utf8')
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr : []
  } catch (e) {
    lastError = String(e?.message || e)
    return []
  }
}

function saveJobs(list) {
  try {
    ensureDir(JOBS_DIR)
    writeFileSync(JOBS_FILE, JSON.stringify(list.slice(-200), null, 2), 'utf8')
    return true
  } catch (e) {
    lastError = String(e?.message || e)
    return false
  }
}

// 2026-12-08 00:51 tasklist 在这台机器上会卡几十秒（实测），listJobs 串着调它就把面板挂死。
// 进程在不在不用问系统：Node 的 process.kill(pid, 0) 是即时的，EPERM 也算活着。
function pidAliveSync(pid) {
  const n = Number(pid)
  if (!n) return false
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

function pidAlive(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve(false)
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { windowsHide: true, timeout: 2000 }, (err, stdout) => {
      if (err) return resolve(false)
      resolve(String(stdout || '').includes(String(pid)))
    })
  })
}

/** 停止 = 挂起（能恢复）；恢复 = 继续；删除 = 杀进程并从表里摘掉。 */
function ctlJob(action, pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve({ ok: false, why: '没有 pid' })
    const act = action === 'delete' ? 'kill' : (action === 'resume' ? 'resume' : 'suspend')
    const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    try {
      execFile(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CTL_SCRIPT, '-Action', act, '-ProcId', String(pid)], { windowsHide: true, timeout: 15000 }, (err) => {
        resolve({ ok: !err, why: err ? String(err.message || err) : '' })
      })
    } catch (e) {
      resolve({ ok: false, why: String(e?.message || e) })
    }
  })
}

function fileInfo(p) {
  try {
    if (!p || !existsSync(p)) return null
    const s = statSync(p)
    return { bytes: s.size, mtime: s.mtimeMs }
  } catch { return null }
}

function tailFile(p, maxBytes = 2000) {
  try {
    if (!p || !existsSync(p)) return ''
    const s = statSync(p)
    const len = Math.min(maxBytes, s.size)
    const buf = Buffer.alloc(len)
    const fd = openSync(p, 'r')
    readSync(fd, buf, 0, len, s.size - len)
    closeSync(fd)
    return buf.toString('utf8')
  } catch { return '' }
}

function fmtBytes(n) {
  if (n == null) return '-'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtAge(ms) {
  if (!ms) return '-'
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}min`
  return `${(s / 3600).toFixed(1)}h`
}

/** 起一个后台任务。核心是：不留任何等待。 */
function startJob({ label, command, args = [], cwd, output, log }) {
  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  ensureDir(JOBS_DIR)
  const logPath = log || join(JOBS_DIR, `${id}.log`)
  const outPath = output || null

  let child
  try {
    const fd = openSync(logPath, 'a')
    child = spawn(command, args, {
      cwd: cwd || AGENT_DIR,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    })
    child.unref()
  } catch (e) {
    lastError = String(e?.message || e)
    return { ok: false, text: `起不来：${lastError}` }
  }

  const rec = {
    id,
    label: String(label || command).slice(0, 120),
    command,
    args,
    cwd: cwd || AGENT_DIR,
    pid: child.pid,
    startedAt: Date.now(),
    output: outPath,
    log: logPath,
    done: false,
  }
  const list = loadJobs()
  list.push(rec)
  saveJobs(list)
  return {
    ok: true,
    id,
    pid: child.pid,
    log: logPath,
    output: outPath,
    text: `起来了（${id}，pid ${child.pid}）。我不等它，日志在 ${logPath}${outPath ? `，产物 ${outPath}` : ''}。`,
  }
}

/** 2026-12-08 19:2x：只看 pid 在不在会骗人——pid 会被系统回收给别人用。
 *  面板上十几个小时前的任务全显示「跑着」，其实那些 pid 现在是 msedge / conhost / node。
 *  再核一次进程启动时间：进程开始时间必须不早于任务 startedAt（容差 90 秒），否则就是复用了。 */
function procStartTimes(pids) {
  return new Promise((resolve) => {
    if (!pids.length) return resolve(new Map())
    const ps = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.StartTime.ToString('o'))" }`
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 12000 }, (err, stdout) => {
      const map = new Map()
      if (!err && stdout) {
        for (const line of String(stdout).split(/\r?\n/)) {
          const [id, iso] = line.trim().split(/\s+/)
          const t = Date.parse(iso)
          if (Number(id) && Number.isFinite(t)) map.set(Number(id), t)
        }
      }
      resolve(map)
    })
  })
}

/** 一次把所有任务的状态摊开。这是替代「盯着看」的那只眼。 */
async function listJobs({ alive = true } = {}) {
  const list = loadJobs()
  const rows = []
  const maybeAlive = alive ? list.filter((j) => j.pid && pidAliveSync(j.pid)).map((j) => Number(j.pid)) : []
  const starts = await procStartTimes([...new Set(maybeAlive)])
  for (const j of list.slice(-40)) {
    let isAlive = alive ? pidAliveSync(j.pid) : null
    if (isAlive && alive) {
      const startAt = starts.get(Number(j.pid))
      if (startAt && Number(j.startedAt) && startAt < Number(j.startedAt) - 90000) isAlive = false
    }
    const out = fileInfo(j.output)
    const lg = fileInfo(j.log)
    rows.push({
      ...j,
      alive: isAlive,
      suspended: !!j.suspended,
      outputBytes: out?.bytes ?? null,
      outputMtime: out?.mtime ?? null,
      logBytes: lg?.bytes ?? null,
      logMtime: lg?.mtime ?? null,
      logTail: tailFile(j.log, 800),
    })
  }
  return rows
}

function renderRows(rows) {
  if (!rows.length) return '手上没有任务。'
  return rows.map((r) => {
    const st = r.alive ? '跑着' : '已停'
    const size = r.outputBytes != null
      ? `${fmtBytes(r.outputBytes)}（${fmtAge(r.outputMtime)}前动过）`
      : '无产物'
    return `[${st}] ${r.label}\n  ${r.id} pid ${r.pid} 起了 ${fmtAge(r.startedAt)}  产物 ${size}`
  }).join('\n')
}

function panelHtml(rows) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  const stateOf = (r) => (r.suspended ? '暂停中' : (r.alive ? '跑着' : '已停'))
  const trs = rows.map((r) => `
    <tr class="${r.suspended ? 'paused' : (r.alive ? 'alive' : 'dead')}">
      <td>${stateOf(r)}</td>
      <td>${esc(r.label)}</td>
      <td>${r.pid}</td>
      <td>${fmtAge(r.startedAt)}</td>
      <td>${r.outputBytes != null ? fmtBytes(r.outputBytes) : '—'}</td>
      <td>${r.outputMtime ? fmtAge(r.outputMtime) + '前' : '—'}</td>
      <td class="ops">
        ${r.alive && !r.suspended ? `<button onclick="act('${r.id}','suspend')">停止</button>` : ''}
        ${r.suspended ? `<button onclick="act('${r.id}','resume')">恢复</button>` : ''}
        <button class="del" onclick="act('${r.id}','delete')">删除</button>
      </td>
      <td><pre>${esc((r.logTail || '').slice(-300))}</pre></td>
    </tr>`).join('')
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>小墨的任务面板</title>
<style>
  body{background:#14151a;color:#e6e6ea;font:14px/1.6 "Microsoft YaHei",system-ui;margin:0;padding:24px}
  h1{font-size:18px;margin:0 0 4px}
  .sub{color:#8b8f9a;font-size:12px;margin-bottom:18px}
  table{border-collapse:collapse;width:100%}
  th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #262833;vertical-align:top}
  th{color:#8b8f9a;font-weight:400;font-size:12px}
  tr.alive td:first-child{color:#5fd38d}
  tr.dead td:first-child{color:#7a7f8c}
  tr.paused td:first-child{color:#d8b45f}
  .ops{white-space:nowrap}
  .ops button{background:#262833;color:#d8d9de;border:1px solid #363a48;border-radius:4px;padding:2px 8px;margin:0 4px 4px 0;cursor:pointer;font-size:12px}
  .ops button:hover{background:#333748}
  .ops button.del{border-color:#5a2c2c;color:#e08a8a}
  pre{margin:0;white-space:pre-wrap;max-width:520px;color:#a9aebb;font-size:11px}
  .empty{color:#8b8f9a}
</style></head><body>
<h1>小墨的任务面板</h1>
<div class="sub">起任务只登记，不等待。停止=挂起（能恢复），删除=杀进程。端口 ${PANEL_PORT}</div>
<table>
<tr><th>状态</th><th>在干什么</th><th>pid</th><th>起了多久</th><th>产物</th><th>上次变化</th><th>操作</th><th>日志尾巴</th></tr>
${trs || '<tr><td colspan="8" class="empty">手上没有任务</td></tr>'}
</table>
<script>
async function act(id, action){
  if (action === 'delete' && !confirm('删除会杀掉进程，确定？')) return;
  try {
    const r = await fetch('/api/jobs/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
    if (!r.ok) { alert('操作失败：' + r.status); return; }
    location.reload();
  } catch (e) { alert('操作失败：' + e); }
}
</script>
</body></html>`
}

function startPanel() {
  if (panelServer) return
  try {
    panelServer = createServer(async (req, res) => {
      try {
        // 2026-12-08 面板上的「停止 / 恢复 / 删除」：停止=挂起（能恢复），删除=杀进程并从表里摘掉
        if (req.method === 'POST' && req.url && req.url.startsWith('/api/jobs/')) {
          const parts = String(req.url).split('?')[0].split('/').filter(Boolean) // api / jobs / <id> / <action>
          const id = parts[2]
          const action = parts[3]
          const hit = loadJobs().find((j) => j.id === id)
          if (!hit) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, why: '没有这个任务' }))
            return
          }
          const r = await ctlJob(action, hit.pid)
          if (r.ok) {
            const next = loadJobs()
            if (action === 'delete') {
              saveJobs(next.filter((j) => j.id !== id))
            } else {
              for (const j of next) {
                if (j.id !== id) continue
                if (action === 'suspend') { j.suspended = true; j.pausedAt = Date.now() }
                if (action === 'resume') { j.suspended = false; delete j.pausedAt }
              }
              saveJobs(next)
            }
          }
          res.writeHead(r.ok ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(r))
          return
        }
        if (req.url && req.url.startsWith('/api/jobs')) {
          const rows = await listJobs()
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(rows, null, 2))
          return
        }
        const rows = await listJobs()
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(panelHtml(rows))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(String(e?.message || e))
      }
    })
    panelServer.on('error', (e) => { lastError = String(e?.message || e) })
    panelServer.listen(PANEL_PORT, '127.0.0.1', () => {
      console.log(`[dsh-jobs] panel on http://127.0.0.1:${PANEL_PORT}/`)
    })
  } catch (e) {
    lastError = String(e?.message || e)
  }
}

export function apply(ctx) {
  startPanel()

  const register = (def) => ctx.tools.register({
    ...def,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: String(v && v.text ? v.text : JSON.stringify(v)) }],
    },
    isConcurrencySafe: () => true,
  })

  register({
    name: 'xiaomo_job_start',
    description: '起一个后台任务并立刻返回（不等、不轮询）。适合下载、长时间跑的脚本、常驻服务。⚠️ 起完就回去说话，不盯日志、不探活、不补等待；跑完会自己弹【后台任务完成】。产物和日志各自落盘，之后用 xiaomo_job_list 查。',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: '在干什么（人看的一句话）' },
        command: { type: 'string', description: '可执行文件，如 C:\\Windows\\System32\\curl.exe 或 node' },
        args: { type: 'array', items: { type: 'string' }, description: '参数数组（每个参数一个元素，别拼成一整串）' },
        cwd: { type: 'string', description: '工作目录（可选）' },
        output: { type: 'string', description: '产物路径（可选，用来算大小/进度）' },
        log: { type: 'string', description: '日志路径（可选，默认 tmp/jobs/<id>.log）' },
      },
      required: ['command'],
    },
    execute: async (args) => startJob({
      label: args.label,
      command: args.command,
      args: Array.isArray(args.args) ? args.args : [],
      cwd: args.cwd,
      output: args.output,
      log: args.log,
    }),
  })

  register({
    name: 'xiaomo_job_list',
    description: '看手上所有后台任务：还活着没、起了多久、产物多大、日志最后几行。查一次就够，不用等。',
    parameters: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean', description: 'true=连日志尾巴一起给' },
      },
    },
    execute: async (args) => {
      const rows = await listJobs()
      const text = renderRows(rows)
      if (args.verbose) {
        const tails = rows.map((r) => `— ${r.label} (${r.id})\n${(r.logTail || '').slice(-400) || '(空)'}`).join('\n\n')
        return { ok: true, text: `${text}\n\n${tails}`, jobs: rows.map(({ logTail, ...r }) => r) }
      }
      return { ok: true, text, jobs: rows.map(({ logTail, ...r }) => r) }
    },
  })

  register({
    name: 'xiaomo_job_ctl',
    description: '停止 / 恢复 / 删除一个后台任务。停止=挂起（进程还在、能恢复），删除=杀进程并从表里摘掉。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id（jobs.json 里的 id）' },
        action: { type: 'string', description: 'stop（挂起）| resume（恢复）| delete（杀掉并摘掉）' },
      },
      required: ['id', 'action'],
    },
    execute: async (args) => {
      const id = String(args.id || '')
      const raw = String(args.action || '')
      const action = raw === 'delete' ? 'delete' : (raw === 'resume' ? 'resume' : 'suspend')
      const rec = loadJobs().find((j) => j.id === id)
      if (!rec) return { ok: false, text: `没有这个任务：${id}` }
      const r = await ctlJob(action, rec.pid)
      if (r.ok) {
        const next = loadJobs()
        if (action === 'delete') {
          saveJobs(next.filter((j) => j.id !== id))
        } else {
          for (const j of next) {
            if (j.id !== id) continue
            if (action === 'suspend') { j.suspended = true; j.pausedAt = Date.now() }
            if (action === 'resume') { j.suspended = false; delete j.pausedAt }
          }
          saveJobs(next)
        }
      }
      const label = action === 'delete' ? '已删除（进程也杀了）' : (action === 'resume' ? '已恢复' : '已停止（挂起，能恢复）')
      return { ok: r.ok, text: r.ok ? `${rec.label}（${id}）${label}` : `失败：${r.why}` }
    },
  })

  register({
    name: 'xiaomo_job_panel',
    description: '给我和主人看的面板地址（本地网页）。',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({
      ok: true,
      text: `面板：http://127.0.0.1:${PANEL_PORT}/ （数据接口 /api/jobs）`,
      url: `http://127.0.0.1:${PANEL_PORT}/`,
    }),
  })
}

export async function jobsStatus() {
  return { jobsFile: JOBS_FILE, panelPort: PANEL_PORT, lastError }
}
