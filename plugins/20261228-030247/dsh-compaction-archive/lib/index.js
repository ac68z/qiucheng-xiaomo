import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// DSH 内部包装在 app.asar 里，普通裸包名从插件目录解析不到；
// 用绝对 asar 路径导入（Electron 的 ESM loader 支持读 asar 内文件）。
const BASIC_URL = process.env.DSH_COMPACTION_BASIC_URL
  || "file:///D:/deepseek/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js";
const LLM_URL = process.env.DSH_LLM_URL
  || "file:///D:/deepseek/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
const { BasicCompactionEngine } = await import(BASIC_URL);
// BlockAssembler 这个 import 是可选增强：拿不到就自己拼文本，
// 绝不能让一条 import 把整个插件加载搞挂。
let BlockAssembler = null;
try {
  const llm = await import(LLM_URL);
  BlockAssembler = llm.BlockAssembler ?? llm.default?.BlockAssembler ?? null;
} catch {
  BlockAssembler = null;
}

/**
 * 归档式压缩后端（v2：归纳版）。
 *
 * 继承 dsh-compaction-basic，只覆写 summarize：
 *  1) 用自己的提纲让模型把被压掉的这段归纳成「前因 / 后果 / 标题」；
 *  2) 归纳结果按 <会话>/<时间戳>-<标题>.md 落盘；
 *  3) 返回归纳正文本身当检查点（不再用它的八段模板）。
 * 归纳失败就退回存原文，绝不让压缩整个失败。
 *
 * 2026-12-05 03:5x 主人定的口径：
 * 「本来就是归纳，不然怎么叫压缩，自抓取原味我们有其他的抓取」「情绪状态不用写」。
 */

const DEFAULT_ROOT = process.env.DSH_COMPACTION_ARCHIVE_ROOT
  || "C:\\Users\\JYKJ\\Documents\\deepseek-harness\\default-workspace\\qq-bridge\\state\\agents\\归档\\压缩";

/** 归纳提纲：写得尽可能详细，按「事」分块；不写情绪、不复述原文。
 *  2026-12-05 03:5x 主人：「需要尽可能详细，给他一个最低字数要求，然后给一个分文件判断标准」。 */
const COMPACT_PROMPT = [
  "把上面这段对话归纳成若干「事」。要求尽可能详细：具体做了什么、动了什么、为什么做、结果如何。",
  "",
  "【分文件判断标准】",
  "同一件事 = 同一个目标、同一批文件或系统，从头做到尾，中间没有另开新的。",
  "出现下面任一情况就另起一件：目标换了；一件事收尾了又开了新的；隔了明显一段时间在做别的。",
  "",
  "【最低字数】每件事不少于 400 字：前因（为什么做、怎么起的头）至少 150 字，做了什么（动作、结果）至少 250 字。",
  "",
  "【输出格式】每件事一块，块与块之间用一行 === 分隔：",
  "【标题】（不超过 12 字）",
  "【前因】（为什么做、起点是什么）",
  "【做了什么】（实际动了什么、改了什么、结果如何）",
  "",
  "只写已经发生的事：不写下一步、不写计划、不写「没做什么」、不写情绪和感受，不复述对话原文，没提到的不要编。",
].join("\n");

const INJECT_RES = [
  /<memory-surface>[\s\S]*?<\/memory-surface>/g,
  /<tool-surface>[\s\S]*?<\/tool-surface>/g,
  /【本次消息快照】[ \t]*\n\{[^\n]*\}[ \t]*\n/g,
];

function stripInjected(s) {
  let out = s;
  for (const re of INJECT_RES) out = out.replace(re, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function messageText(m) {
  const blocks = Array.isArray(m.content) ? m.content : [];
  const parts = [];
  for (const b of blocks) {
    if (b.type === "text" && typeof b.text === "string") {
      const clean = stripInjected(b.text);
      if (clean) parts.push(clean);
    } else if (b.type === "tool-call") {
      parts.push(`[调用工具 ${b.name ?? ""}] ${typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? {})}`);
    } else if (b.type === "tool-result") {
      parts.push(`[工具结果] ${typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "")}`);
    } else if (b.type === "reasoning") {
      parts.push(`[思考] ${b.text ?? ""}`);
    }
  }
  return parts.join("\n");
}

function renderMessages(messages) {
  const lines = [];
  for (const m of messages) {
    const role = m.role ?? "unknown";
    if (role === "system") continue;
    const body = messageText(m);
    if (body) lines.push(`## ${role}\n${body}`);
  }
  return lines.join("\n\n");
}

function safeName(s, fallback) {
  const t = String(s || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "_")
    .trim();
  return (t || fallback).slice(0, 20);
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export default class ArchiveCompactionEngine extends BasicCompactionEngine {
  constructor(ctx, config = {}) {
    super(ctx, config);
    this.archiveRoot = DEFAULT_ROOT;
    // 2026-12-06 修：super 的 resolveConfig 会把 config 深冻结（deepFreeze）。
    // 下面熔断兜底要临时写 this.config.thresholdRatio，严格模式下改冻结对象会抛
    // TypeError；异常被 dsh-compaction-basic 的自动压缩钩子 catch 吞掉，结果熔断后
    // 压缩彻底停摆（2026-12-05 22:15 起旧会话堆到 55% 都没压）。
    // 换成可写的浅拷贝：只改顶层字段，modelPolicies 是只读的，不动它。
    this.config = { ...this.config };
  }

  /** 归纳失败时退回：把原文整段落盘，返回一行索引。 */
  fallbackArchive(msgs, sessionId, stamp, dir, why) {
    try {
      mkdirSync(dir, { recursive: true });
      const name = `${stamp}-原文.md`;
      const header = `# 压缩原文 ${stamp}\n\n> ${sessionId} · 归纳失败（${why}），以下为原文\n\n`;
      writeFileSync(join(dir, name), header + renderMessages(msgs) + "\n", "utf8");
      return `[压缩] 归纳失败（${why}），原文已存 ${name.slice(0, -3)}`;
    } catch (e) {
      return `[压缩失败] 归纳和落盘都没成：${e && e.message ? e.message : e}`;
    }
  }

  /** 转换层：本插件注册唯一的 compaction 服务，内部两个模块。
   *  - 正常：30% 走归档归纳（下面 summarize 的主路径）；
   *  - 熔断后：本档退出，改成 50% 才动、由原版 summarize 压（兜底）。
   *  - 一个失效不影响另一个：归档死了，原版照样能压。
   *  2026-12-05 04:47 主人：「做转换插两个模块，一个失效不影响另一个」。 */
  async compactIfNeeded(agent, trigger, signal) {
    if (existsSync(join(this.archiveRoot, "_熔断.md"))) {
      const saved = this.config?.thresholdRatio;
      try {
        if (this.config) this.config.thresholdRatio = 0.5;
        return await super.compactIfNeeded(agent, trigger, signal);
      } finally {
        if (this.config) this.config.thresholdRatio = saved;
      }
    }
    return super.compactIfNeeded(agent, trigger, signal);
  }

  async summarize(input, agent, signal) {
    const sessionId = agent?.session?.id ?? "unknown-session";
    const msgs = (input.messages ?? []).filter((m) => (m.role ?? "") !== "system");
    const stamp = nowStamp();
    const safeSession = String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_");
    const dir = join(this.archiveRoot, safeSession);

    // 熔断后走原版，本档的归纳逻辑整段不参与。
    if (existsSync(join(this.archiveRoot, "_熔断.md"))) {
      return super.summarize(input, agent, signal);
    }

    // 1) 调模型归纳
    let text = "";
    let rawOutput = [];
    let provider = "archive";
    let model = "archive";
    let llmStreamCall = false;
    try {
      const latest = agent?.session?.requestHeader?.()?.config;
      const target = (this.config?.summarizationProvider && this.config?.summarizationModel)
        ? { provider: this.config.summarizationProvider, model: this.config.summarizationModel }
        : (latest ?? (agent?.options?.provider && agent?.options?.model
          ? { provider: agent.options.provider, model: agent.options.model }
          : undefined));
      if (!target) throw new Error("没有可用的 provider/model");
      provider = target.provider;
      model = target.model;
      const options = {
        provider: target.provider,
        model: target.model,
        messages: [
          ...(input.messages ?? []),
          { role: "user", content: [{ type: "text", text: COMPACT_PROMPT }] },
        ],
        toolHistory: agent.session.toolHistory(),
        ...(input.tools ? { tools: [...input.tools] } : {}),
        maxTokens: Math.max(Number(this.config?.maxTokens) || 0, 16384),
        sessionId: agent.session.id,
        purpose: "compaction",
        ...(signal ? { signal } : {}),
      };
      if (BlockAssembler) {
        const assembler = new BlockAssembler();
        const fb = [];
        for await (const chunk of this.ctx.llm.stream(options)) {
          assembler.push(chunk);
          try {
            if (typeof chunk === "string") fb.push(chunk);
            else if (typeof chunk?.text === "string") fb.push(chunk.text);
            else if (typeof chunk?.delta === "string") fb.push(chunk.delta);
            else if (typeof chunk?.content === "string") fb.push(chunk.content);
            else if (typeof chunk?.delta?.text === "string") fb.push(chunk.delta.text);
          } catch {}
        }
        const blocks = assembler.blocks();
        text = blocks
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (!text) text = fb.join("").trim();
        rawOutput = blocks;
      } else {
        const parts = [];
        let dumped = false;
        for await (const chunk of this.ctx.llm.stream(options)) {
          if (!dumped) {
            dumped = true;
            try {
              writeFileSync(
                join(this.archiveRoot, "_chunk样本.txt"),
                `# BlockAssembler=${BlockAssembler ? "有" : "无"}\n\n${JSON.stringify(chunk).slice(0, 6000)}\n`,
                "utf8",
              );
            } catch {
              // 写不了样本就算了
            }
          }
          if (typeof chunk === "string") parts.push(chunk);
          else if (typeof chunk?.text === "string") parts.push(chunk.text);
          else if (typeof chunk?.delta === "string") parts.push(chunk.delta);
          else if (typeof chunk?.content === "string") parts.push(chunk.content);
        }
        text = parts.join("").trim();
        rawOutput = [{ type: "text", text }];
      }
      if (!text) throw new Error("模型没给正文");
      llmStreamCall = true;
    } catch (e) {
      const why = e && e.message ? e.message : String(e);
      // 归档这档失败：写标记（供我查），然后把这一次交给原版压完——不影响后续。
      try {
        mkdirSync(this.archiveRoot, { recursive: true });
        writeFileSync(
          join(this.archiveRoot, "_熔断.md"),
          `# 归档压缩失败（已停用本档）\n\n- 时间：${new Date().toISOString()}\n- 错误：${why}\n\n本次已降级原版压完；之后 50% 才动、走原版。修好删本文件、重启恢复。\n`,
          "utf8",
        );
      } catch {
        // 记不下来就算了
      }
      try {
        return await super.summarize(input, agent, signal);
      } catch (e2) {
        const why2 = e2 && e2.message ? e2.message : String(e2);
        return {
          summary: [{ type: "text", text: `[压缩失败] 归档：${why}；原版降级也失败：${why2}` }],
          llmStreamCall: false,
          provider: "archive",
          model: "archive",
          maxTokens: 1,
        };
      }
    }

    // 2) 落盘：按「事」拆块，一块一个文件；块内标题取【标题】
    const chunks = text.split(/\n\s*={3,}\s*\n/).map((s) => s.trim()).filter(Boolean);
    const savedNames = [];
    try {
      mkdirSync(dir, { recursive: true });
      chunks.forEach((chunk, i) => {
        const tm = chunk.match(/【标题】\s*([^\n]+)/);
        const title = tm && tm[1].trim() ? tm[1].trim() : `归档${i + 1}`;
        const name = `${stamp}-${String(i + 1).padStart(2, "0")}-${safeName(title, "归档")}.md`;
        const header = `# ${title}\n\n> ${sessionId} · ${stamp} · 第 ${i + 1} 件（压缩归纳：前因 / 做了什么）\n\n`;
        writeFileSync(join(dir, name), header + chunk + "\n", "utf8");
        savedNames.push(`${safeSession}/${name}`);
      });
    } catch (e) {
      savedNames.length = 0;
    }
    const where = savedNames.length ? savedNames.join("、") : "（落盘失败）";

    // 3) 返回归纳正文当检查点
    return {
      summary: [{
        type: "text",
        text: `[压缩归档] ${where}\n\n${text}`,
      }],
      rawOutput,
      llmStreamCall,
      provider,
      model,
      maxTokens: this.config?.maxTokens ?? 4096,
    };
  }
}
