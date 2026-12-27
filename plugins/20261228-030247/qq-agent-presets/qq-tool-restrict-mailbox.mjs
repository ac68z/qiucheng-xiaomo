import os from 'node:os'
import path from 'node:path'

// 信箱版守卫：**只给"群里那两间"用**（桥接 socialV2.tooledGroups 指过来）。
//
// 来源（2026-10-23 深夜主人的要求）：
//   「你给你妹妹看 B 站的权限了没」→「给他们一个可以看自己信箱的权限吧」
//   「给他们工具但所范围只在沙箱」→「沙箱是信箱」
//
// 跟 qq-tool-restrict-owner.mjs 的关系：**同一份危险名单，放行的手少一只**。
//   owner 版给了 pwsh；这里**不给**——能跑命令就等于能读整个硬盘，
//   那「沙箱是信箱」就只是一句话。这一版只留：读、写、找、看图。
//   刻意 import 基名单再过滤，别各写一份，以后基名单加名字这边自动跟着拒。
//
// ⚠️ 必须知道的边界（跟 owner 版同一条）：DSH 的围栏按**会话工作区**算，
//   而这里的工作区被桥接指到「这个群的信箱」那一格，所以**写**被夹在信箱里；
//   但**读没有围栏**——要真隔离得让它跑在别的系统账号下，不在本方案范围。
import { RESTRICTED_TOOL_NAMES } from './qq-tool-restrict.mjs'

/** 群里那两间能用的手：只有纸质活儿，没有命令行。 */
export const MAILBOX_ALLOWED_LOCAL_TOOLS = Object.freeze([
  'read', 'read_image',          // 读信、看信里的图
  'write', 'edit',               // 写回信（沙箱围栏把目标夹在信箱里）
  'glob', 'grep',                // 在信箱里找文件
  'todo_write',                  // 维护任务列表（无害）
  'ask_user_question',           // 把问题转给人（无害）
])

export const name = 'qq-tool-restrict-mailbox'
export const inject = ['tools']

// 执行期白名单：MCP 只放这三个命名空间 —— 故意不含 mcp__dev-memory__。
const SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
]

export function apply(ctx) {
  const allowed = new Set(MAILBOX_ALLOWED_LOCAL_TOOLS)
  const deny = RESTRICTED_TOOL_NAMES.filter((n) => !allowed.has(n))
  for (const n of deny) {
    try {
      ctx.tools.restrict({ deny: [n] })
    } catch (error) {
      console.error(`[qq-tool-restrict-mailbox] skip restrict ${n}: ${error?.message ?? error}`)
    }
  }

  // 带路径参数的工具：**只准碰信箱里面**。
  // 为什么还要这一道：DSH 的沙箱围栏只挡写、不挡读（owner preset 的注释里也写着这条），
  // 而主人今晚追了一句「能不能不允许他们读外面的」——那就得在守卫里自己判路径。
  // 判据只有一条：解析成绝对路径后，是否落在 <用户目录>\Desktop\信箱 之下。
  const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'glob', 'grep'])
  const PATH_KEYS = ['file_path', 'path', 'root', 'cwd', 'dir']
  const mailboxRoot = path.join(os.homedir(), 'Desktop', '信箱')

  function resolveInside(p) {
    const abs = path.resolve(String(p))
    return abs === mailboxRoot || abs.startsWith(mailboxRoot + path.sep)
  }

  // 2026-11-12 23:1x 主人连着纠了我一次：
  //   ①「我是说你读取那个工具的闸门，可以给他们」→ 放的是**闸**，不是全部文件；
  //   ②「我让你只放闸让他们可以看闸，你全放了」→ 我把读全开了，收窄回来。
  // 现在的分寸：只准读写入闸这一格，别的一概还在信箱里。
  const GATE_DIR = path.join(
    os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace',
    'qq-bridge', 'state', 'agents', 'write-gate',
  )

  function insideGate(p) {
    try {
      const abs = path.resolve(String(p))
      const root = path.resolve(GATE_DIR)
      return abs === root || abs.startsWith(root + path.sep)
    } catch {
      return false
    }
  }

  ctx.tools.guard((exec) => {
    const n = exec?.name
    if (typeof n !== 'string' || n.length === 0) return '工具名无效，已拒绝'
    if (PATH_TOOLS.has(n)) {
      const args = exec?.args || exec?.arguments || {}
      const given = PATH_KEYS.map((k) => args?.[k]).filter((v) => typeof v === 'string' && v.length > 0)
      // 路径全在闸里 → 放行（主人定的是「可以看闸」）
      if (given.length > 0 && given.every((p) => insideGate(p))) return
      // 没给路径 = 默认在当前工作区（就是这格信箱）里找，放行；
      // 给了路径就逐个判，有一个在外面就整条拒。
      for (const p of given) {
        if (!resolveInside(p)) {
          return `只能碰自己的信箱（${mailboxRoot}），这个路径在外面："${p}"。要读别的文件请让主人那边递过来。`
        }
      }
      return
    }
    if (allowed.has(n)) return
    if (SAFE_PREFIXES.some((prefix) => n.startsWith(prefix))) return
    return `工具 "${n}" 不在信箱白名单内，已拒绝（只允许 QQ MCP 工具 + 读写信箱的工具，没有命令行）`
  })
}
