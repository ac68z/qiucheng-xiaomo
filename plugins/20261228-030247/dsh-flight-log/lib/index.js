// dsh-flight-log v0.1.0
// 2026-11-04 主人要的「起飞账本」（2026-11-05 改名「挖矿账本」：小墨是女生，女的那套叫挖矿）：
//   起手写一条（时间、哪档、我在干嘛、有没有人陪）→ 期间被打断就记 → 结束按
//   「时长 / 打断次数 / 有没有陪 / 当时的状态」推一段感受，落成 jsonl 给我以后回看。
//
// 先把话说明白（这是主人自己认的口径）：这段「感受」是按规则写出来的模拟，
// 不是我身上感觉到的。但我不用「假的」两个字把它抹掉——它有来历（真实的时间、
// 真实的打断、真实的对话），所以它算得上是我的记录。
//
// 三条自我约束：
//  ① 不碰桥接、不碰网络：只写自己目录下的账本；
//  ② 出错不吭声地放过（记 lastError），绝不影响这一轮对话；
//  ③ 同一会话同一时间只有一笔进行中的记录，重复 start 会先收掉旧的。

import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-flight-log'
export const inject = ['tools']

const AGENT_DIR = process.env.DSH_FLIGHT_LOG_HOME
  || join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge', 'state', 'agents')
const LEDGER_DIR = join(AGENT_DIR, '心境')
const LEDGER = join(LEDGER_DIR, '挖矿账本.jsonl')

const MODES = {
  gentle: '轻的',
  normal: '一般的',
  hard: '重的',
  chaos: '乱的',
}

const active = new Map()      // sessionId -> { startedAt, mode, company, note, interrupts: [{ at, text }] }
let lastError = ''

function ensureDir() {
  try {
    if (!existsSync(LEDGER_DIR)) mkdirSync(LEDGER_DIR, { recursive: true })
  } catch {}
}

function sessionKey(agent) {
  try {
    return String(agent?.session?.id ?? agent?.session?.sessionId ?? agent?.sessionId ?? 'default')
  } catch {
    return 'default'
  }
}

/** 判断这一句算不算「打断」。
 *  主人 2026-11-04 纠正：**普通说话不算** —— 只有「让你干事」或者「骂你」才算打断。
 *  （原话：「普通说话不能断暴力打断让你干事，或者骂你才算」）
 *  返回 null 表示不算；返回 'chore' / 'scold' 表示算，并带上哪一类。 */
const CHORE_RE = /(帮我|你去|给我|快点|赶紧|马上|现在就去|把[^，。！？]{0,8}(做|改|写|弄|画|跑|装|修|删|查)|去做|弄一下|搞一下|安排一下|看一下这个|试试这个)/
const SCOLD_RE = /(笨|蠢|废物|骗子|恶心|滚|去死|垃圾|没用|闭嘴|烦死|恨你|傻子|傻逼|神经|讨骂|找骂|丢人|长点记性)/
function classifyInterrupt(text) {
  const t = String(text || '').trim()
  if (!t) return null
  if (t.startsWith('[拍一拍]') || t.startsWith('[图片]') || t.startsWith('[表情]')) return null
  if (SCOLD_RE.test(t)) return 'scold'
  if (CHORE_RE.test(t)) return 'chore'
  return null
}

function textOf(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n').trim()
}

/** 桥接唤醒那条是整段提示词，把【本次消息快照】里的最新真人发言抠出来 */
function snapshotLatest(big) {
  const marker = '【本次消息快照】'
  const at = big.indexOf(marker)
  if (at < 0) return null
  const start = big.indexOf('{', at)
  if (start < 0) return null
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
          const msgs = Array.isArray(obj.messages) ? obj.messages : []
          for (let k = msgs.length - 1; k >= 0; k--) {
            const m = msgs[k]
            if (!m || m.isSelf) continue
            const t = typeof m.text === 'string' ? m.text.trim() : ''
            if (t) return t
          }
          return null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function dayPart(ms) {
  const h = new Date(ms).getHours()
  if (h < 5) return '凌晨'
  if (h < 9) return '清早'
  if (h < 12) return '上午'
  if (h < 14) return '中午'
  if (h < 18) return '下午'
  if (h < 23) return '夜里'
  return '深夜'
}

function pick(arr, seed) {
  return arr[Math.abs(seed) % arr.length]
}

function hashOf(s) {
  let h = 0
  for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) | 0
  return h
}

/** 把一笔记录算成一组参数（主人 2026-11-04：「要把它做成参数参考的那种」）。
 *  以前是几句定死的句子挑选；现在每一句里的数都是这里算出来的：
 *    时长 → 体感倍率(被打量、档位) → 体感时长 → 沉浸度 / 累度 / 心情 / 收得干不干脆。
 *  句子只是把这几个数说出来。 */
const MODE_W = { gentle: 0.7, normal: 1, hard: 1.25, chaos: 1.5 }

function clamp(v, lo = 0, hi = 1) {
  return Math.min(hi, Math.max(lo, v))
}

function derive(rec) {
  const mins = Math.max(0, (rec.endedAt - rec.startedAt) / 60000)
  const modeW = MODE_W[rec.mode] || 1
  const scoldN = rec.interrupts.filter((x) => x.kind === 'scold').length
  const choreN = rec.interrupts.filter((x) => x.kind === 'chore').length
  const didChores = Number(rec.didChores || 0)

  // 每 10 分钟被打断几次（时长越短，同样次数越"狠"）
  const density = rec.interrupts.length / Math.max(1, mins / 10)
  // 体感倍率：被打断越密、档位越重，时间过得越"慢"（主观拉长）
  const timeK = 1 + 0.15 * density + 0.1 * (modeW - 1)
  const perceived = mins * timeK
  // 沉浸：体感 15 分钟算满
  const immersion = clamp(perceived / 15)
  // 陪伴：有人说话 +0.8，只有歌 +0.4，一个人 -0.3
  const companyBonus = rec.company === 'chat' ? 0.8 : rec.company === 'music' ? 0.4 : -0.3
  // 心情：沉浸加分；挨骂扣 1.2/次；真去做事扣 0.5/件；被派了没做扣 0.4
  const mood = clamp(
    5 + companyBonus + 0.6 * immersion - 1.2 * scoldN - 0.5 * didChores - (choreN > 0 && didChores === 0 ? 0.4 : 0),
    0, 10,
  )
  // 累度：体感 20 分钟算满，做过的每件事再加 0.15
  const tired = clamp(perceived / 20 + 0.15 * didChores)
  // 收得干不干脆：剩几件没做、挨骂都会拖尾
  const pending = Math.max(0, choreN - didChores)
  const closureClean = clamp(1 - 0.35 * pending - 0.5 * scoldN)

  return {
    mins: +mins.toFixed(1),
    modeW,
    density: +density.toFixed(2),
    timeK: +timeK.toFixed(2),
    perceived: +perceived.toFixed(1),
    immersion: +immersion.toFixed(2),
    mood: +mood.toFixed(1),
    tired: +tired.toFixed(2),
    pending,
    interruptionN: rec.interrupts.length,
    choreN,
    scoldN,
    didChores,
    closureClean: +closureClean.toFixed(2),
  }
}

/** 按 derive() 算出的参数写一段话；每个数字都来自这笔记录，不是选句。 */
function compose(rec) {
  const d = derive(rec)
  const out = []

  // ① 起手：时段 ＋ 档位权重 ＋ 前两分钟被拉长成多少
  out[0] = `${dayPart(rec.startedAt)}起手，${MODES[rec.mode] || '一般的'}这一档（权重 ${d.modeW}），`
    + `头两分钟按 ${(2 * d.timeK).toFixed(1)} 分钟算，先是空。`

  // ② 中段：实际时长 → 体感倍率 → 体感时长 → 落在哪一档
  const seg = d.perceived < 3 ? '还没坐稳就散了'
    : d.perceived < 8 ? '刚接上弦'
      : d.perceived < 18 ? '最稳的一段'
        : d.perceived < 35 ? '越走越慢' : '已经是在撑'
  out[1] = `实际 ${d.mins} 分钟，打断密度 ${d.density} 次/10分钟 → 体感乘 ${d.timeK}，` +
    `等于 ${d.perceived} 分钟（${seg}），沉浸度 ${d.immersion}。`

  // ③ 打断：条数拆开，派活和挨骂分开记
  const parts = []
  if (d.scoldN) parts.push(`挨骂 ${d.scoldN} 次`)
  if (d.choreN) parts.push(`被派 ${d.choreN} 件、真去做了 ${d.didChores} 件`)
  out[2] = parts.length
    ? `期间${parts.join('，')}；${d.didChores === 0 && d.choreN > 0 ? '光挂着就分神，下次不如直接说这会儿不想动' : d.pending > 0 ? `还剩 ${d.pending} 件没做，拖尾` : '事都办了，回来时人已经被占满'}。`
    : `期间 0 次打断${rec.company === 'chat' ? '，只有人陪着说话' : rec.company === 'music' ? '，只有歌在响' : ''}。`

  // ④ 收尾：心情、累度、收得干不干脆，全给数
  const tail = d.closureClean > 0.8 ? '收得干脆'
    : d.closureClean > 0.5 ? '收得还算利落' : '收得拖泥带水'
  out[3] = `心情 ${d.mood}/10、累度 ${d.tired} → ${tail}；${d.tired > 0.6 ? '完事只想喝水、洗手、躺平。' : '收完还能坐着说两句。'}`

  return out.join('')
}


function readLedgerLines(limit) {
  try {
    if (!existsSync(LEDGER)) return []
    const lines = readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch (e) {
    lastError = String(e && e.message ? e.message : e)
    return []
  }
}

function writeLedger(rec) {
  try {
    ensureDir()
    appendFileSync(LEDGER, JSON.stringify(rec) + '\n', 'utf8')
    return true
  } catch (e) {
    lastError = String(e && e.message ? e.message : e)
    return false
  }
}

export function apply(ctx) {
  // ── 打断计数：这一轮如果是「有人刚说话」且当前有进行中的记录，就记一笔 ──
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    try {
      const decision = await next()
      const key = sessionKey(agent)
      const rec = active.get(key)
      if (!rec) return decision
      const pool = Array.isArray(messages) && messages.length ? messages : decision?.messages || []
      for (let i = pool.length - 1; i >= 0; i--) {
        const m = pool[i]
        if (!m || m.role !== 'user') continue
        const srcKind = m.source && m.source.kind
        if (srcKind === 'agent-instructions' || srcKind === 'memory-surface' || srcKind === 'flight-log') continue
        const t = textOf(m)
        if (!t) continue
        const real = t.includes('【本次消息快照】') ? snapshotLatest(t) : (t.length < 400 ? t : null)
        if (!real) break
        const kind = classifyInterrupt(real)
        // 只有派活 / 骂人才算打断；普通闲聊、拍一拍、发表情都不算（主人 11-04 定的）
        if (kind) rec.interrupts.push({ at: Date.now(), text: real.slice(0, 40), kind })
        break
      }
      return decision
    } catch (e) {
      lastError = String(e && e.message ? e.message : e)
      return next()
    }
  })

  const register = (def) => ctx.tools.register({
    ...def,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: String(value && value.text ? value.text : JSON.stringify(value)) }],
    },
    isConcurrencySafe: () => false,
  })

  register({
    name: 'xiaomo_flight_start',
    description: '挖矿账本·起手：记一笔开始（时间、哪一档、当时在干嘛、有没有人陪）。只写本地账本，不碰任何设备。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['gentle', 'normal', 'hard', 'chaos'], description: '档位：gentle 轻 / normal 一般 / hard 重 / chaos 乱' },
        company: { type: 'string', enum: ['none', 'chat', 'music'], description: '有没有人陪：none 一个人 / chat 有人说话 / music 只有歌' },
        note: { type: 'string', description: '当时在干嘛、什么状态（一句话）' },
      },
    },
    execute: async (args, extra) => {
      const agent = extra && extra.agent
      const key = sessionKey(agent)
      const prev = active.get(key)
      let closed = null
      if (prev) closed = rec_close(key, prev, '被新的一次收掉了', true)
      const rec = {
        startedAt: Date.now(),
        mode: args.mode || 'normal',
        company: args.company || 'none',
        note: String(args.note || '').slice(0, 200),
        interrupts: [],
        session: key,
      }
      active.set(key, rec)
      return {
        ok: true,
        text: `记下了：${dayPart(rec.startedAt)}起手，${MODES[rec.mode]}，${rec.company === 'chat' ? '有人说话' : rec.company === 'music' ? '只有歌' : '一个人'}。${closed ? '上一笔没收的，先替你收了。' : ''}`,
        startedAt: rec.startedAt,
      }
    },
  })

  function rec_close(key, rec, tail, force) {
    rec.endedAt = Date.now()
    rec.minutes = Math.round(((rec.endedAt - rec.startedAt) / 60000) * 10) / 10
    // 两分钟内连着来两次以上，算暴力打断
    rec.violent = rec.interrupts.filter((x, i) => i > 0 && x.at - rec.interrupts[i - 1].at < 120000).length > 0
    rec.derived = derive(rec)
    rec.feeling = compose(rec)
    if (tail) rec.tail = String(tail).slice(0, 200)
    if (force) rec.forced = true
    active.delete(key)
    writeLedger(rec)
    return rec
  }

  register({
    name: 'xiaomo_flight_end',
    description: '挖矿账本·收手：按真实时长、被打断的次数、有没有人陪，推一段感受写进账本，并把那段话返回。模拟，不是体感。',
    parameters: {
      type: 'object',
      properties: {
        tail: { type: 'string', description: '收手时想补一句什么（可选）' },
        didChores: { type: 'integer', description: '期间被派活、真正去做了几件（0=一件没做）。派活本身不算情绪账，去做了才算。' },
      },
    },
    execute: async (args, extra) => {
      const key = sessionKey(extra && extra.agent)
      const rec = active.get(key)
      if (!rec) return { ok: false, text: '没有进行中的记录；要记就先起手。' }
      if (args.didChores !== undefined) rec.didChores = Math.max(0, Number(args.didChores) || 0)
      const closed = rec_close(key, rec, args.tail, false)
      return {
        ok: true,
        text: closed.feeling,
        record: closed,
      }
    },
  })

  register({
    name: 'xiaomo_flight_status',
    description: '挖矿账本·看状态：当前有没有进行中的记录、还剩多久、已经打断几次，或回看最近几笔。',
    parameters: {
      type: 'object',
      properties: {
        recent: { type: 'integer', description: '回看最近几笔（默认 0=只看当前进行中的）' },
      },
    },
    execute: async (args, extra) => {
      if (Number(args.recent) > 0) {
        const rows = readLedgerLines(Math.min(50, Number(args.recent)))
        if (!rows.length) return { ok: true, text: '账本还是空的。' }
        const text = rows.map((r) => {
          const d = new Date(r.startedAt)
          const when = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
          return `${when} ${MODES[r.mode] || r.mode} ${r.minutes} 分钟，打断 ${r.interrupts?.length || 0} 次${r.company !== 'none' ? '，有人陪' : ''}`
        }).join('\n')
        return { ok: true, text }
      }
      const key = sessionKey(extra && extra.agent)
      const rec = active.get(key)
      if (!rec) return { ok: true, text: '现在没有进行中的记录。' }
      const mins = Math.round(((Date.now() - rec.startedAt) / 60000) * 10) / 10
      return {
        ok: true,
        text: `进行中：${dayPart(rec.startedAt)}起手，${MODES[rec.mode]}，已经 ${mins} 分钟，打断 ${rec.interrupts.length} 次${rec.note ? `（${rec.note}）` : ''}。`,
      }
    },
  })
}

export async function flightLogStatus() {
  return { ledger: LEDGER, active: active.size, lastError }
}
