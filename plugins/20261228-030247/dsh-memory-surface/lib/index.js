// dsh-memory-surface v1.0.0
// 2026-11-02 主人要的「让相关的旧记忆自己浮出来」。
//
// 做法：挂 agent/pre-step，在每轮第一步读一下刚进来的那句话，去本地记忆浮现服务
// （127.0.0.1:8799）问一句「跟这个最像的旧记忆有哪些」，把命中的两三条拼成一条
// 带来源的 user/message 塞进本轮上下文（跟内置 agent-instructions 插件同一个套路）。
//
// 三条自我约束：
//  ① 只在**同一个会话**的记忆里找（把 session id 传给服务端过滤），别的会话的记忆不串门；
//  ② 服务不在、模型没起来、超时 —— 一律安静跳过，绝不影响这一轮；
//  ③ 同一句话只浮现一次（按文本哈希去重），第二轮重复的旧账不再塞一遍。

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-memory-surface'
export const inject = ['tools']

// 多实例（2026-11-02 深夜给小希也装上）：同一份插件代码、两套记忆库，
// 靠 DSH_HOME 区分（桌面版是小墨 ~/.dsh，她的 CLI 实例是 ~/.dsh-xiaoxi）。
// 每台可以放一个 <DSH_HOME>/memory-surface.json 覆盖下面这些值。
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
let CFG = {}
try {
  const cfgPath = process.env.DSH_MEMORY_SURFACE_CONFIG || join(DSH_HOME, 'memory-surface.json')
  if (existsSync(cfgPath)) CFG = JSON.parse(readFileSync(cfgPath, 'utf8')) || {}
} catch { CFG = {} }

const PORT = Number(process.env.DSH_MEMORY_SURFACE_PORT || CFG.port || 8799)
const ENDPOINT = `http://127.0.0.1:${PORT}`
const MIN_COS = Number(process.env.DSH_MEMORY_SURFACE_MIN || CFG.min || 0.56)
// 2026-11-30 19:5x 主人定：重要/核心记忆单独一路，在普通浮现条数之外，最多 2 条。
// 门槛比普通记忆高一点（0.56 → 0.57）：实测真相关 0.57–0.76、闲聊最高 0.54，
// 「不够像就不给」——不然每条闲聊都会拖着两条重要记忆出来。
const TIER_MIN = Number(process.env.DSH_MEMORY_TIER_MIN || CFG.tierMin || 0.57)
const TIER_WANT = Number(process.env.DSH_MEMORY_TIER_N || CFG.tierN || 2)
const WANT = 3
const TIMEOUT_MS = 2500

// 记忆浮现服务的脚本 + 解释器（跟星图、语义检索共用一份向量缓存）
const AGENT_DIR = process.env.DSH_MEMORY_SURFACE_HOME || CFG.home
  || join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge', 'state', 'agents')
const DAEMON = join(AGENT_DIR, 'star-map', 'memory_surface_daemon.py')
const PYTHON = process.env.DSH_MEMORY_SURFACE_PYTHON || CFG.python || 'python'
const PACKAGE_ROOT = join(DSH_HOME, 'plugins', 'dsh-memory-surface')

// 2026-11-04 19:4x 加的调试日志（主人说「解决不跑的问题」）：
// 原来它只在真查到东西时才在服务端日志留一行，导致「根本没跑」「跑了没命中」
// 这两件事从外面看一模一样。这里每一步都落一行，查完可以删。
const DEBUG_LOG = join(AGENT_DIR, 'star-map', '.surface-debug.log')
function dbg(obj) {
  try {
    appendFileSync(DEBUG_LOG, JSON.stringify({ t: new Date().toISOString(), pid: process.pid, ...obj }) + '\n')
  } catch {}
}
function safePool(agent) {
  try { return poolOf(agent) } catch { return '?' }
}

// QQ 会话映射：桥接记着「哪个 QQ 会话 ↔ 哪个 DSH 会话」，而记忆是按 QQ 会话存的，
// 所以得把这个 DSH sessionId 翻回 private:<QQ号> 这种键。
const SESSION_MAPS = [
  join(AGENT_DIR, '..', 'sessions.json'),
  join(AGENT_DIR, '..', 'sister-state', 'sessions.json'),
].filter((p) => existsSync(p))
// 没有映射的会话（harness 里这种直接对话）默认看哪本账
const DEFAULT_POOL = process.env.DSH_MEMORY_SURFACE_POOL || CFG.pool || 'private-1113464116'

// 自己造消息（2026-11-02 20:5x 修）：原来想 import { createUserMessage } from
// '@deepseek-ai/dsh-llm'，但那个包只在 app 的 asar 里面，插件目录解析不到，
// import 一失败整个插件就静默变成哑巴（不报错、不干活，看着像没装）。
// 现在照内置那份实现抄一遍：一个不可变的消息对象 = 深冻结的
// { ...input, id: randomUUID(), role: 'user' }，没有别的校验。
import { randomUUID } from 'node:crypto'

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    for (const v of Object.values(obj)) deepFreeze(v)
    Object.freeze(obj)
  }
  return obj
}

function makeUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, id: randomUUID(), role: 'user' }))
}

// 2026-11-09 03:0x 主人点破：浮现「还在跑但等于是哑的」。
// 原来 seen 是永久集合，同一句话一辈子只浮一次；而我一轮能连聊几小时，
// 这一轮里他的新话全从句柄工具的返回里进来，插件没去看那儿，就一直拿
// 那份旧唤醒提示去抠、撞同一个指纹被永久跳过。
// 改两处：① 去重改成带时间的降温（默认两分钟），② 先从句柄工具返回里抠最新一句。
const seen = new Map()          // 文本指纹 -> 上次真正浮现的时间戳
const DEDUPE_COOLDOWN_MS = 2 * 60 * 1000
// 2026-11-05 第二刀：每个会话最近一次真的真人文本。
// 用来补「他补话那一步 messages 为空 / 只有系统注入」的洞——那一步取不到字，
// 就退回刚说过的那句真人话再查一次，而不是直接跳过。
const lastHumanByPool = new Map()   // poolKey -> { text, at }
const LAST_HUMAN_TTL = 10 * 60 * 1000
let daemonTried = false
let lastError = ''
let lastSrc = ''
let lastPool = ''

// 2026-11-08 22:0x：msgCount 掉成 0，浮现整个哑掉。
// 原因不是服务，是这一步拿不到消息数组（hook 的形状变了）。改成多源兜底：
// 谁非空用谁，并把「这次是谁给的消息」记进调试日志，下回一眼看出是哪条路活了。
function nonEmptyArray(x) {
  return Array.isArray(x) && x.length ? x : null
}

// 2026-11-08 22:13 实测：这条 QQ 群会话里 `frozenMessages` 是 **object**、不是数组
// （私聊那条反而正常 arr(1)）。所以每个候选都先试着「掰成数组」：
// {messages|items|list|value|data:[...]}、有 toArray()、可迭代、或者 length + at()。
function coerceMsgs(x) {
  if (!x) return null
  const direct = nonEmptyArray(x)
  if (direct) return direct
  if (typeof x !== 'object') return null
  for (const k of ['messages', 'items', 'list', 'value', 'values', 'entries', 'data', 'arr']) {
    const v = x[k]
    if (Array.isArray(v) && v.length) return v
  }
  if (typeof x.toArray === 'function') {
    try { const a = x.toArray(); if (Array.isArray(a) && a.length) return a } catch {}
  }
  if (typeof x[Symbol.iterator] === 'function') {
    try { const a = Array.from(x); if (a.length) return a } catch {}
  }
  if (typeof x.length === 'number' && x.length > 0 && typeof x.at === 'function') {
    try { const a = Array.from({ length: x.length }, (_, i) => x.at(i)); if (a.length) return a } catch {}
  }
  return null
}

function pickMessages(agent, messages, decision) {
  const cands = [
    ['hook.messages', messages],
    ['decision.messages', decision && decision.messages],
    ['decision.request.messages', decision && decision.request && decision.request.messages],
    ['agent.frozenMessages', agent && agent.frozenMessages],
    ['agent.messages', agent && agent.messages],
    ['session.messages', agent && agent.session && agent.session.messages],
    ['session.log.messages', agent && agent.session && agent.session.log && agent.session.log.messages],
    ['session.derived.messages', agent && agent.session && agent.session.derived && agent.session.derived.messages],
  ]
  for (const [name, v] of cands) {
    const m = coerceMsgs(v)
    if (m) { lastSrc = name; return m }
  }
  // 2026-11-08 22:2x 查了 app.asar 里的 dsh-session：会话历史的正规入口是
  // `session.log.deriveMessages()`（返回一份新的历史消息数组）。
  // 群会话的 inbox 在这一步是空的，但历史里一定有那条唤醒提示——走这条。
  // 2026-11-08 23:4x 在 app.asar 里读到真相：`deriveMessages()` 是 **session** 自己的方法，
  // 不是 session.log 的（`SessionLog` 只有 snapshotEvents / eventAt / requestHeader …）。
  // 所以我 22:2x 那条 log.deriveMessages 兜底从一开始就是死路，日志里一直是 derived:"noMethod"。
  // 正确写法：session.deriveMessages()；再退一步用 session.snapshotEvents() 自己拼。
  const sess = agent && agent.session
  if (sess && typeof sess.deriveMessages === 'function') {
    try {
      const a = sess.deriveMessages()
      if (Array.isArray(a) && a.length) { lastSrc = 'session.deriveMessages'; return a }
    } catch {}
  }
  if (sess && typeof sess.snapshotEvents === 'function') {
    try {
      const evs = sess.snapshotEvents()
      if (Array.isArray(evs) && evs.length) {
        const out = []
        for (const e of evs) {
          let m = null
          if (sess && typeof sess.deriveEventMessage === 'function') {
            try { m = sess.deriveEventMessage(e) } catch {}
          }
          if (!m) m = (e && e.data && e.data.message) || (e && e.payload && e.payload.message) || (e && e.message)
          if (m && (m.role || m.sender || m.text || m.content)) out.push(m)
        }
        if (out.length) { lastSrc = 'session.snapshotEvents'; return out }
      }
    } catch {}
  }
  const lg = agent && agent.session && agent.session.log
  if (lg && typeof lg.deriveMessages === 'function') {
    try {
      const a = lg.deriveMessages()
      if (Array.isArray(a) && a.length) { lastSrc = 'session.log.deriveMessages'; return a }
    } catch {}
  }
  // 只剩事件流的版本：消息埋在 event.payload.message / event.data.message / event.message 里
  const ev = agent && agent.session && agent.session.eventsSnapshot
  if (Array.isArray(ev) && ev.length) {
    const out = []
    for (const e of ev) {
      const m = (e && (e.payload && e.payload.message)) || (e && e.data && e.data.message) || (e && e.message)
      if (m && (m.role || m.sender || m.text)) out.push(m)
    }
    if (out.length) { lastSrc = 'session.eventsSnapshot'; return out }
  }
  lastSrc = ''
  return []
}

/** 一条都没拿到时，把每个候选的形状记下来，好判断该往哪条路修 */
function probeSources(agent, messages, decision) {
  const shape = (x) => {
    if (Array.isArray(x)) return 'arr(' + x.length + ')'
    if (x === undefined) return 'undef'
    if (x === null) return 'null'
    if (typeof x === 'object') {
      let extra = ''
      try { extra = ' keys=' + Object.keys(x).slice(0, 8).join('/') } catch {}
      let len = ''
      try { if (typeof x.length === 'number') len = ' len=' + x.length } catch {}
      let ctor = ''
      try { ctor = ' ctor=' + (x.constructor && x.constructor.name) } catch {}
      return 'obj' + ctor + len + extra
    }
    return typeof x
  }
  const frozen = agent && agent.frozenMessages
  let frozenCoerced = 'null'
  try { const c = coerceMsgs(frozen); frozenCoerced = c ? 'ok(' + c.length + ')' : 'null' } catch { frozenCoerced = 'err' }
  const lg = agent && agent.session && agent.session.log
  const sess = agent && agent.session
  let derived = 'none'
  if (sess && typeof sess.deriveMessages === 'function') {
    try { derived = 'sessByMethod(' + sess.deriveMessages().length + ')' } catch { derived = 'sessByMethod(err)' }
  } else if (lg && typeof lg.deriveMessages === 'function') {
    try { derived = 'logByMethod(' + lg.deriveMessages().length + ')' } catch { derived = 'logByMethod(err)' }
  } else if (lg) {
    derived = 'noMethod'
  }
  let snapshot = 'none'
  if (sess && typeof sess.snapshotEvents === 'function') {
    try { snapshot = 'snapshot(' + sess.snapshotEvents().length + ')' } catch { snapshot = 'snapshot(err)' }
  }
  return {
    msgs: shape(messages),
    decMsgs: shape(decision && decision.messages),
    frozen: shape(frozen),
    frozenCoerced,
    derived,
    agMsgs: shape(agent && agent.messages),
    sessMsgs: shape(agent && agent.session && agent.session.messages),
    logMsgs: shape(agent && agent.session && agent.session.log && agent.session.log.messages),
    events: shape(agent && agent.session && agent.session.eventsSnapshot),
    snapshot,
  }
}

function fingerprint(s) {
  return createHash('sha1').update(s).digest('hex').slice(0, 16)
}

function textOf(message) {
  if (!message) return ''
  const content = message.content
  const parts = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  } else if (typeof content === 'string') {
    parts.push(content)
  }
  return parts.join('\n').trim()
}

/** 桥接唤醒时那条「用户消息」其实是整段提示词（含【当前时间】【本次消息快照】），
 *  直接拿去查会查出一堆无关的（20:52 实测：整段两万多字，捞回来全是凑数的 0.77）。
 *  所以先把「本次消息快照」那段 JSON 抠出来解析，取最后一条不是自己发的消息。
 *  私聊和群都能用（群里 sender 是昵称，不是「私聊」）。 */
function snapshotMessages(big) {
  const marker = '【本次消息快照】'
  const at = big.indexOf(marker)
  if (at < 0) return []
  const start = big.indexOf('{', at)
  if (start < 0) return []
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < big.length; i++) {
    const ch = big[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          const obj = JSON.parse(big.slice(start, i + 1))
          return Array.isArray(obj.messages) ? obj.messages : []
        } catch {
          return []
        }
      }
    }
  }
  return []
}

function bridgeUserText(big) {
  const msgs = snapshotMessages(big)
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m || m.isSelf) continue
    const t = typeof m.text === 'string' ? m.text.trim() : ''
    if (t && t.length >= 4 && !t.startsWith('[')) return t
  }
  return ''
}

// harness 每步会往 user 角色里塞一段运行时上下文；它有 user 角色但没有 source.kind 标记，
// 只能靠开头几字认。改了这里，浮现才不会拿英文配置文去查我的旧事。
const INJECT_KINDS = new Set([
  'runtime-context', 'agent-instructions', 'memory-surface',
  'system', 'environment', 'context',
])
const INJECT_HEADS = [
  'Current runtime context',
  'Here is the current runtime context',
  '当前运行时上下文',
  // 2026-12-02 01:0x（主人同意后加的，备份 index.js.bak-1202-timehead）：
  // 桥接每步往 user 角色塞一行「【实时时间】…」，原来不在名单里，被当成"他说的话"拿去检索，
  // 结果浮现永远查回同一批老条目（日志里 text 全是这行），「看看b」那次压根没拿他的原话查。
  '【实时时间】',
  '【会话令牌】',
  '【当前角色】',
]

function isInjected(m) {
  const kind = m && m.source && m.source.kind
  if (kind && INJECT_KINDS.has(kind)) return true
  const t = textOf(m) || ''
  return INJECT_HEADS.some((h) => t.startsWith(h))
}

// 2026-11-09 03:0x：我一轮里能连聊几小时，他的新话全走了 qq_wait_for_messages /
// qq_get_unread_messages 这类工具的返回（JSON 里带 "newMessages":[{...,"text":"..."}]）。
// 那是助手侧的工具结果、不是 user 角色，lastUserText 永远看不到 —— 所以浮现一直卡在
// 这轮开头那句唤醒提示上。这里从最近几条工具结果里抠出最新一句真人话。
function textFromToolResults(messages) {
  if (!Array.isArray(messages) || !messages.length) return ''
  const scanFrom = Math.max(0, messages.length - 12)   // 只翻最近几条，别扫整段历史
  for (let i = messages.length - 1; i >= scanFrom; i--) {
    let t = ''
    try { t = textOf(messages[i]) || '' } catch { t = '' }
    if (!t || !t.includes('"newMessages"')) continue
    const seg = t.slice(t.indexOf('"newMessages"'))
    const re = /"text":"((?:[^"\\]|\\.)*)"/g
    let m
    let last = ''
    while ((m = re.exec(seg))) last = m[1]
    if (!last) continue
    let s = last
    try { s = JSON.parse('"' + last + '"') } catch {}
    s = String(s).trim()
    if (s.length >= 4 && s.length <= 200 && !s.startsWith('[') && !s.includes('【')) return s
  }
  return ''
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (isInjected(m)) continue
    const t = textOf(m)
    if (!t) continue
    // 桥接那种整段唤醒提示词：只认它快照里「最新那条真人消息」。
    // 抠不出来、或者最新那条太短（「o」「24」）就这一轮不浮现——
    // 千万不能往回翻成更早的话，那会拿旧话题去查，还容易被去重误吞（21:08 那次就是这么丢的）。
    if (t.length > 400 || t.startsWith('【当前时间】') || t.includes('【本次消息快照】')) {
      const real = bridgeUserText(t)
      if (!real || real.length < 4 || real.length > 400) return ''
      return real
    }
    if (t.length < 4 || t.length > 400) continue
    return t
  }
  return ''
}


// 2026-12-03 00:1x：DSH 这一版 pre-step 里 messages 是空的、decision.messages 只有一条【实时时间】行，
// 拿不到主人原话 → 浮现一直 skip 或拿时间行去查，翻出来全是时间相关的旧条目。
// 兜底：从桥接的聊天日志里取最后一条主人说的话（私聊/群聊各一份，按 pool 找文件）。
function chatlogUserText(pool) {
  try {
    const key0 = String(pool || '')
    if (!key0) return ''
    // 池名是 private-1113464116，桥接日志文件名却是 private_1113464116.txt（连字符换下划线）
    const keys = [key0.replace(/[:\-]/g, '_'), key0.replace(':', '-')]
    let file = ''
    for (const k of keys) {
      const f = join(AGENT_DIR, 'chatlog', 'archive', k + '.txt')
      if (existsSync(f)) { file = f; break }
    }
    if (!file) return ''
    const raw = readFileSync(file, 'utf8')
    const lines = raw.split(/\r?\n/).slice(-400)
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[\d+\] 主人: (.+)$/)
      if (!m) continue
      const t = String(m[1] || '').trim()
      if (t.length < 4 || t.length > 200) continue
      if (/^\[(图片|表情|转发消息|语音|视频)\]/.test(t)) continue
      return t
    }
  } catch {}
  return ''
}

// 2026-12-03 23:0x 主人说：我自己说的话也要能触发浮现。
// 和 chatlogUserText 同源（同一份桥接聊天日志），只是把角色从「主人」换成「小墨」。
function chatlogSelfText(pool) {
  try {
    const key0 = String(pool || '')
    if (!key0) return ''
    const keys = [key0.replace(/[:\-]/g, '_'), key0.replace(':', '-')]
    let file = ''
    for (const k of keys) {
      const f = join(AGENT_DIR, 'chatlog', 'archive', k + '.txt')
      if (existsSync(f)) { file = f; break }
    }
    if (!file) return ''
    const raw = readFileSync(file, 'utf8')
    const lines = raw.split(/\r?\n/).slice(-400)
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[\d+\] 小墨: (.+)$/)
      if (!m) continue
      const t = String(m[1] || '').trim()
      if (t.length < 4 || t.length > 200) continue
      if (/^\[(图片|表情|转发消息|语音|视频)\]/.test(t)) continue
      return t
    }
  } catch {}
  return ''
}

function sessionIdOf(agent) {
  try {
    return (
      agent?.session?.id ??
      agent?.session?.sessionId ??
      agent?.sessionId ??
      ''
    )
  } catch {
    return ''
  }
}

/** DSH sessionId → 记忆账本键（private-1113464116 这种）。查不到就用默认那本（主人私聊）。 */
let poolCache = { at: 0, map: {} }
function poolOf(agent) {
  const sid = sessionIdOf(agent)
  const now = Date.now()
  if (now - poolCache.at > 60000) {           // 一分钟缓存，别每次都读盘
    const map = {}
    for (const file of SESSION_MAPS) {
      try {
        if (!existsSync(file)) continue
        const j = JSON.parse(readFileSync(file, 'utf8'))
        for (const [qqKey, sid2] of Object.entries(j.sessions || {})) {
          if (sid2) map[String(sid2)] = qqKey.replace(':', '-')
        }
      } catch {}
    }
    poolCache = { at: now, map }
  }
  return poolCache.map[sid] || DEFAULT_POOL
}

async function httpJson(path, body) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(ENDPOINT + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    })
    if (!res.ok) return null
    return await res.json()
  } catch (e) {
    lastError = String(e && e.message ? e.message : e)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 服务没起来就顺手拉起来（失败就算了，下一轮再试） */
function ensureDaemon() {
  if (daemonTried) return
  daemonTried = true
  try {
    if (!existsSync(DAEMON) || !existsSync(PYTHON)) return
    const child = spawn(PYTHON, [DAEMON, '--port', String(PORT)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
  } catch {}
}

// 2026-11-08 22:2x 实测：桥接把**所有**记忆都放在一个池子里（sess = private-1113464116），
// 群会话传 sess=group-751570445 时会被服务端整批过滤掉 —— 21:52 那次「只有一条词典」
// 就是这个原因。所以：先按本会话池查；一条记忆都没回来，就用默认池再查一次，
// 并在日志里标明这次走的是哪本账。笔记/词条不受 sess 影响（服务端只拿它过滤记忆）。
function passKindFilter(h) {
  if (!h || !h.title) return false
  const cos = Number(h.cos)
  if (!Number.isFinite(cos)) return false
  // 各层阈值跟服务端对齐：笔记 0.42、词条 0.58、记忆 0.56（原来一律按 0.56 复核，
  // 把 0.52 的「工程笔记·17」全砍了——主人说的「两个工程文件」一直没出现就是这个）
  if (h.sess === 'note') return cos >= 0.42
  if (h.sess === 'dict') return cos >= 0.58
  if (h.kind === 'tier') return cos >= TIER_MIN
  return cos >= MIN_COS
}

async function recallOnce(pool, text) {
  const payload = { q: text.slice(0, 600), n: WANT + 4, min: 0.42, sess: pool }
  const out = await httpJson('/recall', payload)
  if (!out) return null
  const hits = Array.isArray(out.hits) ? out.hits : []
  return hits.filter(passKindFilter)
}

async function recallFor(agent, text) {
  const pool = poolOf(agent)
  let hits = await recallOnce(pool, text)
  if (hits === null) {
    ensureDaemon()
    return []
  }
  let usedPool = pool
  if (!hits.some((h) => h.kind !== 'tier' && h.sess && h.sess !== 'note' && h.sess !== 'dict') && pool !== DEFAULT_POOL) {
    const shared = await recallOnce(DEFAULT_POOL, text)
    if (shared && shared.length) {
      const notes = hits.filter((h) => h.sess === 'note' || h.sess === 'dict')
      hits = [...shared, ...notes]
      usedPool = DEFAULT_POOL
    }
  }
  lastPool = usedPool
  // 2026-11-08 22:2x 实测：同一篇工程笔记会被服务端返回两遍（0.50 / 0.48 各一次），
  // 浮现里就成了重复两条。按标题去重，留相似度高的那条。
  // 2026-11-09 02:2x：daemon 现在还会给 rank（cos + 记忆有用分的小加成）。
  // 去重和排序优先用 rank，没有再退回 cos —— 关键词仍然主导，分只是加分项。
  const rankOf = (h) => {
    const r = Number(h && h.rank)
    return Number.isFinite(r) ? r : Number(h && h.cos)
  }
  const dedupe = (list) => {
    const seenTitle = new Map()
    for (const h of list) {
      const k = String(h.title || '')
      const prev = seenTitle.get(k)
      if (!prev || rankOf(h) > rankOf(prev)) seenTitle.set(k, h)
    }
    return [...seenTitle.values()].sort((a, b) => rankOf(b) - rankOf(a))
  }
  // 2026-11-30 19:5x 主人要的：重要/核心记忆单独一路，**不占**普通浮现的 6 条名额，
  // 最多再补 TIER_WANT 条，排在最后。优先补普通里没出现过的；
  // 不够 2 条时，已经出现过的也再标一次层级（同一条最多重复一次，别刷屏）。
  const plain = dedupe(hits.filter((h) => h.kind !== 'tier'))
  const tierAll = dedupe(hits.filter((h) => h.kind === 'tier'))
  const plainTitles = new Set(plain.map((p) => String(p.title || '')))
  const tierFresh = tierAll.filter((t) => !plainTitles.has(String(t.title || '')))
  const tierDup = tierAll.filter((t) => plainTitles.has(String(t.title || '')))
  const tierHits = [...tierFresh, ...tierDup].slice(0, TIER_WANT)
  // 2026-11-30 20:0x 主人：「重要放普通前面会好一点。因为注意力。」
  // 所以 tier 那一路排在普通 6 条之前，靠前的先被看到。
  return [...tierHits, ...plain.slice(0, WANT + 3)]
}

// 2026-11-30 20:1x 主人要的「目标卡」：每轮把 自我\我的一张纸.txt 里
// 「这次的事」那格固定抬到浮现最前面（不占 6+2 名额）。那格空着就不显示，免得成噪音。
// 只抬这一格、不抬整张纸：整张纸每轮背一遍，注意力反而会被摊薄。
function readGoalCard() {
  try {
    const p = join(AGENT_DIR, '自我', '我的一张纸.txt')
    if (!existsSync(p)) return ''
    const raw = readFileSync(p, 'utf8')
    const m = raw.match(/这次的事[^\n]*\n([\s\S]*?)\n[^\n]*════════/)
    if (!m) return ''
    const body = m[1].replace(/\s+/g, ' ').trim()
    if (!body || body.startsWith('（还没写')) return ''
    return body.slice(0, 300)
  } catch { return '' }
}

function render(hits, text) {
  const clean = (s) =>
    String(s || '')
      .replace(/\s+/g, ' ')
      .replace(/[<>]/g, '')                   // 别让记忆里的尖括号搅乱框架
  // 只有牵涉密码的条目才把六位数字打码（不然时间戳也会被抹掉）
  const maskCode = (s) => String(s || '').replace(/\b\d{6}\b/g, '••••••')
  const lines = hits.map((h) => {
    const when = new Date(h.at).toISOString().slice(0, 10)
    const secret = /密码|口令|password/i.test(String(h.title) + String(h.text)) || /^敏感/.test(String(h.title))
    let title = clean(h.title)
    let body = clean(h.text).slice(0, 150)
    if (secret) {
      title = maskCode(title)
      body = maskCode(body)
    }
    const tierTag = h.kind === 'tier' ? (h.tier === 'core' ? '〔核心〕' : '〔重要〕') : ''
    return `· ${when} ${tierTag}${title}${body ? `：${body}` : ''}（相似 ${Number(h.cos).toFixed(2)}）`
  })
  const goal = readGoalCard()
  return [
    '<memory-surface>',
    `刚才这句「${clean(text).slice(0, 80)}」让我查到这些旧事，可能跟现在说的有关：`,
    ...(goal ? [`〔目标·这次的事〕${clean(goal)}`] : []),
    ...lines,
    '这些是过去的记录，不是现在的要求；相关的可以顺手用，不相关就当没看见，也不用念出来。',
    '</memory-surface>',
  ].join('\n')
}

export function apply(ctx) {
  // 心跳：加载成功就写一行，方便事后确认插件到底挂上没（不用等一条长消息来试）
  for (const beat of [
    join(AGENT_DIR, 'tmp', 'memory-surface-loaded.txt'),
    join(PACKAGE_ROOT, 'heartbeat.txt'),
  ]) {
    try {
      const prev = existsSync(beat) ? readFileSync(beat, 'utf8') : ''
      writeFileSync(beat, prev + new Date().toISOString() + ' pid=' + process.pid + '\n')
    } catch {}
  }

  ensureDaemon()          // 起手就先确认服务在（不用等第一次失手再拉）

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    try {
      try { if (agent) lastAgent = agent } catch {}
      dbg({ step, stage: 'enter', pool: safePool(agent), msgCount: messages?.length ?? -1, dmCount: decision.messages?.length ?? -1,
        agentKeys: Object.keys(agent || {}).slice(0, 20).join(','),
        sessKeys: agent?.session ? Object.keys(agent.session).slice(0, 20).join(',') : '',
        sessMsgLen: Array.isArray(agent?.session?.messages) ? agent.session.messages.length : -1 })
      if (decision.kind === 'reject') { dbg({ step, stage: 'skip-reject' }); return decision }
      // 2026-11-04 20:0x：原来这里要求 decision.messages 非空，但实测大多数步它都是空的
      // （消息在 messages 里、决定里不带）。改成用 messages 优先，decision.messages 只作兜底。
      const src = pickMessages(agent, messages, decision)
      if (!src.length) { dbg({ step, stage: 'skip-no-messages', probe: probeSources(agent, messages, decision) }); return decision }
      dbg({ step, stage: 'src', via: lastSrc, len: src.length })
      let text = textFromToolResults(src) || lastUserText(src)
      const pool = poolOf(agent)

      if (!text || text.length < 4) {
        const fromLog = chatlogUserText(pool)
        if (fromLog) {
          text = fromLog
          dbg({ step, stage: 'recall-from-chatlog', pool, text: text.slice(0, 80) })
        }
      }
      if (!text || text.length < 4) {
        // 这一步没字：可能是他补话（messages 空）、也可能只剩系统注入。
        const prev = lastHumanByPool.get(pool)
        if (prev && Date.now() - prev.at < LAST_HUMAN_TTL) {
          text = prev.text
          dbg({ step, stage: 'recall-cached', pool, text: text.slice(0, 80) })
        } else {
          // 顺手把最后一条的形状记下来，好判断是「整段唤醒提示没抠出快照」还是「消息本身太短」
          const last = src[src.length - 1]
          let raw = ''
          try { raw = textOf(last) } catch {}
          dbg({
            step, stage: 'skip-no-text',
            text: String(text || '').slice(0, 60),
            rawLen: raw.length,
            hasMarker: raw.includes('【本次消息快照】'),
            head: raw.slice(0, 120),
          })
          return decision
        }
      } else {
        lastHumanByPool.set(pool, { text, at: Date.now() })
      }
      // 2026-12-03 23:0x 主人：「你自己的话也要能触发浮现」。取最后一条「小墨:」，跟他的话两路查、合并去重。
      const selfText = chatlogSelfText(pool)
      if (lastHumanByPool.size > 40) {
        // 会话不会太多，顺手扫掉过期的，别让这张表长成内存洞
        const now = Date.now()
        for (const [k, v] of lastHumanByPool) {
          if (now - v.at > LAST_HUMAN_TTL) lastHumanByPool.delete(k)
        }
      }
      // 2026-12-03 23:1x 主人：我说完话后要拿我的话再算一次并插进上下文。
      // 原来的去重键只算他的话——他连说同一句（「现在如何」）时，我的话换了也会被当成重复吞掉。
      // 把 selfText 也拼进键：我的话一变，就是新的一次浮现。
      const key = pool + '|' + fingerprint(text + '\u0000' + selfText)
      const prevAt = seen.get(key)
      if (prevAt && Date.now() - prevAt < DEDUPE_COOLDOWN_MS) {
        dbg({ step, stage: 'skip-dedupe', text: text.slice(0, 80), ageMs: Date.now() - prevAt })
        return decision
      }

      let hits = await recallFor(agent, text)
      if (selfText && selfText !== text) {
        const selfHits = await recallFor(agent, selfText)
        if (selfHits && selfHits.length) {
          const have = new Set(hits.map((h) => String(h.title || '')))
          const extra = selfHits.filter((h) => !have.has(String(h.title || '')))
          if (extra.length) hits = [...hits, ...extra].slice(0, 12)
          dbg({ step, stage: 'recall-self', text: selfText.slice(0, 80), hits: selfHits.length, added: extra.length })
        }
      }
      dbg({ step, stage: 'recall', pool: poolOf(agent), usedPool: lastPool, text: text.slice(0, 80), hits: hits.length })
      if (signal?.aborted || hits.length === 0) return decision

      // 只有真的浮现了才记账（否则同一句话换到别的会话会被误吞）
      seen.set(key, Date.now())
      if (seen.size > 400) {
        const now2 = Date.now()
        for (const [k, at] of seen) {
          if (now2 - at > DEDUPE_COOLDOWN_MS) seen.delete(k)
        }
      }

      const note = makeUserMessage({
        content: [{ type: 'text', text: render(hits, text) }],
        source: { kind: 'memory-surface', form: 'recall' },
      })
      return { ...decision, messages: [...decision.messages, note] }
    } catch (e) {
      lastError = String(e && e.message ? e.message : e)
      dbg({ step, stage: 'error', error: lastError })
      return decision
    }
  })

  // ------------------------------------------------------------------
  // 2026-12-03 14:4x 主人定的：这是「自发回忆」，不是他要求我才去找。
  // 做法：给一个可以主动调的工具，填我正在想的事，它拿这句去查旧账。
  // 细则写在 docs\工具细则\先想一下……，说明什么时候该自己去用。
  // 不加强制闸——闸会变成"被要求的"，那就不是自发。
  // ------------------------------------------------------------------
  let lastAgent = null

  ctx.tools.register({
    name: 'memory_surface',
    description:
      '自己想一下：把此刻正在琢磨的事（要说什么、要做什么、犹豫什么）丢进去，'
      + '它去旧账里找相关的条目回来，供我在动手前参考。'
      + '不用等主人提，想到就用。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '我正在想的事，一两句话，越具体越好' },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: String(value && value.text ? value.text : '（没查到相关的旧事）') }],
    },
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const text = String(args?.text || '').trim()
      if (!text || text.length < 3) return { text: '（text 太短，写一句你正在琢磨的事）', hits: 0 }
      if (!lastAgent) {
        // 还没旁听到 agent：用默认那本记忆（主人私聊）
        try { lastAgent = { session: { id: '' } } } catch {}
      }
      let hits = []
      try {
        // 就用插件原本那套（recallFor：同一个阈值、同一套去重和 tier 排序），
        // 主人 2026-12-03 14:4x 说的「相同功能，但工具化」。
        hits = await recallFor(lastAgent || {}, text.slice(0, 300))
      } catch (e) {
        return { text: '（浮现服务没应答：' + String(e && e.message ? e.message : e) + '）', hits: 0 }
      }
      if (!hits.length) return { text: '「' + text.slice(0, 60) + '」——旧账里没有相关的东西。', hits: 0 }
      return { text: render(hits, text, ''), hits: hits.length }
    },
  })
}

/** 给控制台/自检看的：服务在不在、上次错在哪 */
export async function memorySurfaceStatus() {
  const health = await httpJson('/health')
  return { endpoint: ENDPOINT, health, lastError, seen: seen.size }
}

