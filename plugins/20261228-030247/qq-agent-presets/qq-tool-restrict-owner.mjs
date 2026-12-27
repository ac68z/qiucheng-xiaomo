// 放宽版守卫：**只给"主人的私聊"那个会话**用。
//
// 来源（2026-10-07 主人的要求）：
//   「给他一个工作区，但必要可以给权限出来的那种」
//   「给，但要规定一些不能改，改动要询问并列出可能后果，比如记忆」
//
// 跟 qq-tool-restrict.mjs 的关系：**同一份危险名单，只是减去"主人私聊要用的本地工具"**。
//   刻意 import 基名单再过滤，而不是各写一份 —— 以后有人往基名单里加名字，这边自动跟着拒。
//   （唯一会漏的是"新加的名字恰好等于下面 ALLOWED 里的某一个"，那种情况由
//    test-preset-local-tools.mjs 的双向对账拦下。）
//
// 为什么敢在私聊放本地工具：DSH 的文件围栏是**按会话**的，默认 workspace-write ——
//   只能改会话工作区之内（现在 = qq-bridge\state\agents）；工作区外一律 FS_SANDBOX_DENIED，
//   想动就得自己申请升权、由人批准一次。所以"只许动一个文件夹"是**沙箱**保证的，
//   不靠模型自觉；而"要动禁区先问、并列出后果"是提示词层的要求（见 preset 正文
//   【你的手与禁区】）。群里那份 preset 仍然全禁 —— 那条边界一个字不动。
//
// ⚠️ 必须知道的边界（别把这份名单当"隔离"）：沙箱只挡**写**，读没有围栏。
//   所以下面不放行 mcp__dev-memory__ 只挡"工具接口"，挡不住它用 read/pwsh 直接读那些文件。
//   真要隔开得让它跑在另一个系统账号下 —— 不在本方案范围内。
import { RESTRICTED_TOOL_NAMES } from './qq-tool-restrict.mjs'

/** 主人私聊里真给它的手；其余本地/危险工具照旧拒。 */
export const OWNER_ALLOWED_LOCAL_TOOLS = Object.freeze([
  'pwsh',                        // 跑命令（在沙箱里跑）
  'read', 'read_image',          // 读
  'write', 'edit',               // 写（沙箱围栏把目标拦在工作区内）
  'glob', 'grep',                // 找
  'load_workspace_dependencies', // 拿 Python/Node 的绝对路径 —— 不然它跑不了脚本
  'todo_write',                  // 维护任务列表（无害）
  'ask_user_question',           // 把问题转给人（无害）
  // 2026-11-04：小墨自己的「起飞账本」插件（dsh-flight-log）。只写本地账本、不碰设备，
  // 所以放进主人私聊的白名单；群那份 preset 一个字不动。
  'xiaomo_flight_start',
  'xiaomo_flight_end',
  'xiaomo_flight_status',
  // 2026-11-12 主人要求：自带写入闸的 shell（dsh-gated-pwsh）。读写命令都在这儿跑，
  // 写命令要先拿一次性的码 —— 比裸 pwsh 多一道闸，所以放行。
  'sh',
  // 2026-11-23 主人要「起完就回来、别盯」：dsh-jobs 的三只手。
  // 只登记/查询后台任务 + 提供本地面板，不碰设备、不写别人的目录，所以放行。
  'xiaomo_job_start',
  'xiaomo_job_list',
  'xiaomo_job_panel',
  // 2026-12-03 22:46 主人要求：memory_surface（先想一下·自发回忆）在主人私聊放行。
  // 这是他 12-03 14:4x 定的「万能入口」，但白名单漏了它，私聊里一直调不了。
  'memory_surface',
])

export const name = 'qq-tool-restrict-owner'
export const inject = ['tools']

// 执行期白名单：MCP 只放这三个命名空间 —— **故意不含 mcp__dev-memory__**
// （那是开发助手的记忆，不是小墨的；它自己的记忆走 qq_* 那几个工具）。
const SAFE_PREFIXES = [
  // 2026-11-20 20:35（主人当场说「修」）：DSH 现在把桥接的直连工具注册成**无前缀**的
  // scoped 名字（qq_send_message / qq_wait_for_messages …），上面那三条前缀一条都认不出，
  // 于是把「发消息」这条路整个拦掉了 —— 会话哑了整整一轮。
  // 补一条 qq_ 前缀兜住它们；这些仍然只是 QQ 桥接自己的工具，没有放宽本地工具。
  'qq_',
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
  // 2026-11-02 主人同意：屏幕注意力插件的工具（观察类免审；点击/输入那类仍要被
  // DSH 审批链拦一次，approval policy=never 时等于用不了）。
  'saperm_',
]

export function apply(ctx) {
  const allowed = new Set(OWNER_ALLOWED_LOCAL_TOOLS)
  // 基名单 - 我们要放行的那几个 = 本 preset 真正要拒的。
  const deny = RESTRICTED_TOOL_NAMES.filter((n) => !allowed.has(n))
  // 逐个 restrict：当前 DSH 版本不存在的名字会单独抛错并跳过
  // （restrict 的 unknown 校验是整批原子性的，所以不能一次传整个列表）。
  for (const n of deny) {
    try {
      ctx.tools.restrict({ deny: [n] })
    } catch (error) {
      console.error(`[qq-tool-restrict-owner] skip restrict ${n}: ${error?.message ?? error}`)
    }
  }

  // 执行期兜底：不在白名单内的一律拒绝。restrict 只影响"继承的全局层"，
  // 而 scoped 工具（preset 行自己注册的）只能靠这道 guard 兜。
  ctx.tools.guard((exec) => {
    const n = exec?.name
    if (typeof n !== 'string' || n.length === 0) return '工具名无效，已拒绝'
    // 2026-11-12 20:4x 主人定：裸 pwsh 走的是另一条执行路，写入闸拦不到它，
    // 所以停用它；命令一律走带闸的 sh（dsh-gated-pwsh：读免码、写要一次性码）。
    if (n === 'pwsh') {
      return '裸 pwsh 已停用（它绕过写入闸）。改用 sh：读命令免码，写命令先拿一次性码。'
    }
    if (allowed.has(n)) return
    if (SAFE_PREFIXES.some((prefix) => n.startsWith(prefix))) return
    return `工具 "${n}" 不在"主人私聊"白名单内，已拒绝（只允许 QQ MCP 工具 + 本地文件/命令工具）[owner-guard-v2]`
  })
}
