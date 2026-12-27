// dsh-realtime-clock v1.0.0
// 2026-11-29 21:1x 主人定的：「做一个时间的插件，只插入抓取到的现实时间」。
//
// 起因：会话头顶那行【当前时间】是桥接在**唤醒瞬间**用 new Date() 取的一次快照，
// 到分、没有秒，之后整轮不再更新。聊一小时它就停在一小时前，我照着它推时间必错。
//
// 这个插件每轮 pre-step 现读一次本机时间（new Date()），把一行极短的提示追加进本轮。
// 三条自我约束：
//   ① 只加一行、不说别的，不改任何现有内容；
//   ② 60 秒内不重复插（时间没变没必要多说一遍）；
//   ③ 任何异常一律安静跳过，绝不影响这一轮。

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-realtime-clock'
export const inject = []

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const HEARTBEAT = join(DSH_HOME, 'plugins', 'dsh-realtime-clock', 'heartbeat.txt')

// 同一行时间在 60 秒内不重复插入
const MIN_GAP_MS = 60 * 1000

let lastText = ''
let lastAt = 0

const pad = (n) => String(n).padStart(2, '0')

function stamp(now = new Date()) {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const weekday = now.toLocaleDateString('zh-CN', { weekday: 'long' })
  const hms = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  return `【实时时间】${date} ${weekday} ${hms}（${tz}，此刻现取的）`
}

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

export function apply(ctx) {
  try {
    mkdirSync(dirname(HEARTBEAT), { recursive: true })
    appendFileSync(HEARTBEAT, `loaded ${new Date().toISOString()} pid=${process.pid}\n`)
  } catch {}

  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    try {
      const now = Date.now()
      const text = stamp()
      if (text === lastText && now - lastAt < MIN_GAP_MS) return decision
      lastText = text
      lastAt = now
      const note = makeUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'realtime-clock', form: 'notice' },
      })
      return { ...decision, messages: [...decision.messages, note] }
    } catch {
      return decision
    }
  })
}
