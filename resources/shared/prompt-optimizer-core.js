// @ts-check
"use strict";

/**
 * 提示词优化 · 流程核心（IDE 插件与桌面插件共用；页面经数据桥 /v1/optimizer/* 调用）。
 *
 * 职责：
 * - 配置：~/.gemini/antigravity-proxy/prompt-optimizer.json 的读取、白名单校验、打码（API Key 永不下发页面）、原子写入；
 * - 提示词：普通 / 深层最终生成、深层关键字提取、深层充分性判断三套系统提示词；
 * - 流程：项目路径 → 连接模型 → 项目结构 →（深层：关键字 → 多轮检索与判断）→ 思考生成 → 结果清洗，逐步发出步骤事件；
 * - 服务门面：createOptimizerService 把以上能力组合成数据桥可直接调用的方法。
 *
 * 不负责：HTTP 路由（lib/optimizerRoutes.js）、页面界面（media/prompt-optimizer-page.js）。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const Llm = require("./optimizer-llm");
const Project = require("./optimizer-project");
const Usage = require("./optimizer-usage");
const History = require("./optimizer-history");

const { optError } = Llm;

// ============================================================
// 配置
// ============================================================

const DEFAULT_CONFIG = Object.freeze({
  v: 1,
  enabled: true,
  source: "builtin",
  builtin: Object.freeze({ modelId: "" }),
  custom: Object.freeze({ url: "", apiKey: "", protocol: "auto", model: "", thinking: "auto", timeoutSec: 120, resolved: null }),
  proxy: Object.freeze({ mode: "follow", url: "" }),
  defaultMode: "normal",
  deepMaxRounds: 5,
  animation: "auto",
  // 优化历史：完整记录每次流程（写在 DLL 日志目录下，默认保留 7 天）
  history: Object.freeze({ enabled: true, keepDays: 7 }),
});

const ENUMS = Object.freeze({
  source: ["builtin", "custom"],
  protocol: ["auto", ...Llm.PROTOCOLS],
  thinking: ["auto", "on", "off"],
  proxyMode: ["follow", "custom", "direct"],
  defaultMode: ["normal", "deep"],
  // 进度动画：auto（普通 = 环形，深层 = 步进）、random（每次随机一套），其余为具体风格（数字雨 / 霓虹故障 / 全息扫描 / 星图连线 / 终端日志）
  animation: ["auto", "random", "ring", "steps", "fill", "matrix", "cyber", "hud", "stars", "term"],
});
const MAX_INPUT_CHARS = 32000;

/** @param {string} home */
function configPath(home = os.homedir()) {
  return path.join(home, ".gemini", "antigravity-proxy", "prompt-optimizer.json");
}

const pick = (/** @type {any} */ v, /** @type {readonly string[]} */ list, /** @type {string} */ def) => (list.includes(v) ? v : def);
const str = (/** @type {any} */ v, /** @type {number} */ max) => (typeof v === "string" && v.length <= max && !/[\r\n\0]/.test(v) ? v.trim() : "");
const int = (/** @type {any} */ v, /** @type {number} */ lo, /** @type {number} */ hi, /** @type {number} */ def) => (Number.isInteger(v) && v >= lo && v <= hi ? v : def);

/** 把任意输入规整成完整合法的配置（未知字段丢弃，非法取值回默认） @param {any} raw */
function sanitizeConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const b = r.builtin && typeof r.builtin === "object" ? r.builtin : {};
  const c = r.custom && typeof r.custom === "object" ? r.custom : {};
  const p = r.proxy && typeof r.proxy === "object" ? r.proxy : {};
  const hi = r.history && typeof r.history === "object" ? r.history : {};
  const res = c.resolved && typeof c.resolved === "object" && Llm.PROTOCOLS.includes(c.resolved.protocol) && /^https?:\/\//.test(String(c.resolved.root || ""))
    ? { fp: String(c.resolved.fp || ""), protocol: c.resolved.protocol, root: String(c.resolved.root), latencyMs: Number(c.resolved.latencyMs) || 0, thinking: c.resolved.thinking === true, at: Number(c.resolved.at) || 0 }
    : null;
  return {
    v: 1,
    enabled: r.enabled !== false,
    source: pick(r.source, ENUMS.source, DEFAULT_CONFIG.source),
    builtin: { modelId: /^[a-z0-9][a-z0-9._-]{0,119}$/i.test(String(b.modelId || "")) ? String(b.modelId) : "" },
    custom: {
      url: str(c.url, 500),
      apiKey: str(c.apiKey, 500),
      protocol: pick(c.protocol, ENUMS.protocol, "auto"),
      model: str(c.model, 200),
      thinking: pick(c.thinking, ENUMS.thinking, "auto"),
      timeoutSec: int(c.timeoutSec, 10, 600, 120),
      resolved: res,
    },
    proxy: { mode: pick(p.mode, ENUMS.proxyMode, "follow"), url: str(p.url, 300) },
    defaultMode: pick(r.defaultMode, ENUMS.defaultMode, "normal"),
    deepMaxRounds: int(r.deepMaxRounds, 1, 10, 5),
    animation: pick(r.animation, ENUMS.animation, "auto"),
    history: { enabled: hi.enabled !== false, keepDays: int(hi.keepDays, 1, 30, 7) },
  };
}

/**
 * 解析代理地址：socks5://[user:pass@]host:port、http://…、或 host:port（按 HTTP）。
 * @param {string} raw
 * @returns {{ host: string, port: number, type: "socks5" | "http", username?: string, password?: string } | null}
 */
function parseProxyUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`); } catch { return null; }
  const scheme = u.protocol.replace(/:$/, "").toLowerCase();
  if (!["socks5", "socks5h", "socks", "http", "https"].includes(scheme)) return null;
  const port = Number(u.port);
  if (!u.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port,
    type: scheme.startsWith("socks") ? "socks5" : "http",
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
}

/**
 * 按白名单应用页面提交的修改；任何越界字段或非法取值都整笔拒绝（不做部分写入）。
 * URL / Key / 协议 / 模型变化时清空缓存的试探结果。
 * @param {ReturnType<typeof sanitizeConfig>} cfg
 * @param {any} patch
 */
function applyPatch(cfg, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw optError("badConfig", "patch");
  const next = JSON.parse(JSON.stringify(cfg));
  const bad = (/** @type {string} */ k) => { throw optError("badConfig", k); };
  const allowed = { enabled: 1, source: 1, builtin: 1, custom: 1, proxy: 1, defaultMode: 1, deepMaxRounds: 1, animation: 1, history: 1 };
  for (const k of Object.keys(patch)) if (!(k in allowed)) bad(k);
  if ("enabled" in patch) { if (typeof patch.enabled !== "boolean") bad("enabled"); next.enabled = patch.enabled; }
  if ("source" in patch) { if (!ENUMS.source.includes(patch.source)) bad("source"); next.source = patch.source; }
  if ("defaultMode" in patch) { if (!ENUMS.defaultMode.includes(patch.defaultMode)) bad("defaultMode"); next.defaultMode = patch.defaultMode; }
  if ("animation" in patch) { if (!ENUMS.animation.includes(patch.animation)) bad("animation"); next.animation = patch.animation; }
  if ("deepMaxRounds" in patch) { if (!Number.isInteger(patch.deepMaxRounds) || patch.deepMaxRounds < 1 || patch.deepMaxRounds > 10) bad("deepMaxRounds"); next.deepMaxRounds = patch.deepMaxRounds; }
  if ("builtin" in patch) {
    const b = patch.builtin;
    if (!b || typeof b !== "object" || Object.keys(b).some((k) => k !== "modelId")) bad("builtin");
    if ("modelId" in b) { if (typeof b.modelId !== "string" || (b.modelId && !/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(b.modelId))) bad("builtin.modelId"); next.builtin.modelId = b.modelId; }
  }
  if ("custom" in patch) {
    const c = patch.custom;
    const keys = ["url", "apiKey", "protocol", "model", "thinking", "timeoutSec"];
    if (!c || typeof c !== "object" || Object.keys(c).some((k) => !keys.includes(k))) bad("custom");
    let reset = false;
    if ("url" in c) {
      if (typeof c.url !== "string" || c.url.length > 500) bad("custom.url");
      const v = c.url.trim();
      if (v) { try { Llm.normalizeRoot(v); } catch { bad("custom.url"); } }
      reset = reset || v !== next.custom.url;
      next.custom.url = v;
    }
    if ("apiKey" in c) {
      if (typeof c.apiKey !== "string" || c.apiKey.length > 500 || /[\r\n\0]/.test(c.apiKey)) bad("custom.apiKey");
      reset = reset || c.apiKey.trim() !== next.custom.apiKey;
      next.custom.apiKey = c.apiKey.trim();
    }
    if ("protocol" in c) { if (!ENUMS.protocol.includes(c.protocol)) bad("custom.protocol"); reset = reset || c.protocol !== next.custom.protocol; next.custom.protocol = c.protocol; }
    if ("model" in c) {
      if (typeof c.model !== "string" || c.model.length > 200 || /[\r\n\0]/.test(c.model)) bad("custom.model");
      reset = reset || c.model.trim() !== next.custom.model;
      next.custom.model = c.model.trim();
    }
    if ("thinking" in c) { if (!ENUMS.thinking.includes(c.thinking)) bad("custom.thinking"); next.custom.thinking = c.thinking; }
    if ("timeoutSec" in c) { if (!Number.isInteger(c.timeoutSec) || c.timeoutSec < 10 || c.timeoutSec > 600) bad("custom.timeoutSec"); next.custom.timeoutSec = c.timeoutSec; }
    if (reset) next.custom.resolved = null;
  }
  if ("proxy" in patch) {
    const p = patch.proxy;
    if (!p || typeof p !== "object" || Object.keys(p).some((k) => k !== "mode" && k !== "url")) bad("proxy");
    if ("mode" in p) { if (!ENUMS.proxyMode.includes(p.mode)) bad("proxy.mode"); next.proxy.mode = p.mode; }
    if ("url" in p) {
      if (typeof p.url !== "string" || p.url.length > 300) bad("proxy.url");
      if (p.url.trim() && !parseProxyUrl(p.url)) bad("proxy.url");
      next.proxy.url = p.url.trim();
    }
  }
  if ("history" in patch) {
    // 优化历史：开关与保留天数（1–30）
    const hi = patch.history;
    if (!hi || typeof hi !== "object" || Object.keys(hi).some((k) => k !== "enabled" && k !== "keepDays")) bad("history");
    if ("enabled" in hi) { if (typeof hi.enabled !== "boolean") bad("history.enabled"); next.history.enabled = hi.enabled; }
    if ("keepDays" in hi) { if (!Number.isInteger(hi.keepDays) || hi.keepDays < 1 || hi.keepDays > 30) bad("history.keepDays"); next.history.keepDays = hi.keepDays; }
  }
  return sanitizeConfig(next);
}

/** 打码后的配置（给页面）：不含 API Key 与试探指纹，只告诉页面“是否已填写”与末 4 位 @param {ReturnType<typeof sanitizeConfig>} cfg */
function maskConfig(cfg) {
  const out = JSON.parse(JSON.stringify(cfg));
  const key = cfg.custom.apiKey;
  delete out.custom.apiKey;
  out.custom.hasKey = Boolean(key);
  out.custom.keyHint = key ? `••••${key.slice(-4)}` : "";
  if (out.custom.resolved) delete out.custom.resolved.fp;
  // 代理地址里可能带账号密码：只回传主机与端口
  const p = parseProxyUrl(cfg.proxy.url);
  out.proxy.url = p ? `${p.type === "socks5" ? "socks5" : "http"}://${p.username ? "••••@" : ""}${p.host}:${p.port}` : "";
  out.proxy.hasAuth = Boolean(p && p.username);
  return out;
}

/** @param {string} file */
function readConfig(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 256 * 1024) return sanitizeConfig({});
    return sanitizeConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch { return sanitizeConfig({}); }
}

/** 原子写入（临时文件 + rename），只允许当前用户读写 @param {string} file @param {any} cfg */
function writeConfig(file, cfg) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sanitizeConfig(cfg), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ============================================================
// 提示词
// ============================================================

const PROMPTS = Object.freeze({
  /** 最终生成（普通与深层共用；深层会额外提供 <code_context>） */
  final: [
    "你是资深提示词工程师。任务：把开发者在 IDE 对话框里随手写下的口语化需求，改写成编程 AI 智能体可以直接执行的结构化提示词。",
    "",
    "你会收到：",
    "- <project_root>：项目绝对路径",
    "- <project_tree>：项目源码目录树（已排除依赖目录、编译产物与二进制文件；“dir/ (N files)”表示折叠的目录）",
    "- <user_input>：开发者的原始输入",
    "- <code_context>（可能没有）：按关键字检索到的代码片段，格式为“文件:行号”加片段",
    "",
    "改写规则：",
    "1. 忠实：只澄清、补全和组织用户已经表达的意图，不增加用户没有提出的功能或范围；无法确定的信息写成「[待确认：具体问题]」，不要猜测。",
    "2. 落地：把模糊的说法对应到目录树中真实存在的目录或文件；不确定时不写路径，绝不编造路径。",
    "3. 证据：有 <code_context> 时，它是唯一可信的代码事实来源，可以用 `路径:行号` 引用；片段中没有出现的实现细节不得编造。",
    "4. 可执行：要求按执行顺序编号，每条只描述一个可以检查的动作；验收标准必须能够验证（怎么操作、预期看到什么）。",
    "5. 保真：原文中的代码、报错信息、路径、命令、链接、数字与专有名词一律原样保留，较长的放进代码块。",
    "6. 语言：使用与 <user_input> 相同的语言输出，章节标题也用该语言（英文输入用 Goal / Context / Relevant code / Requirements / Constraints / Deliverables & acceptance）；技术术语保留原文。",
    "7. 适度：原始输入本来就简短明确时保持精简；没有内容的章节直接省略，不要硬凑。",
    "8. 只输出提示词正文本身：不要任何前言、解释或结束语，不要用代码围栏包住全文，不要回答或执行需求本身。",
    "",
    "输出结构（Markdown，按需取舍章节）：",
    "## 目标",
    "一两句话说明要达成的结果。",
    "## 背景",
    "项目、相关模块与现状；基于目录树推断的内容写成“可能位于 …”。",
    "## 相关代码",
    "（仅在有 <code_context> 时）`路径:行号` + 一句话说明其作用。",
    "## 要求",
    "1. …",
    "## 约束",
    "- 不应改动的范围、需遵守的规范与兼容性要求",
    "## 输出与验收",
    "- 交付物",
    "- 可验证的验收标准",
  ].join("\n"),

  /** 深层：提取专属关键字 */
  keywords: [
    "你在为一次代码检索准备关键字。根据开发者的需求和项目目录树，找出最可能直接出现在源码里、能定位到相关实现的关键字。",
    "",
    "要求：",
    "- 给出 3 到 8 个关键字，按相关度从高到低排列。",
    "- 优先选择：函数名、类名、变量名、配置键、接口路由、文件名片段、界面上的文案、报错原文。",
    "- 需求是中文时，同时给出可能的英文标识符写法（例如“会话摘要”→ summary、conversationSummary）。",
    "- 不要输出泛泛的词（如 function、data、优化、问题、修改）。",
    "- 每个关键字是单个词或短标识符，不要整句。",
    "",
    "只输出一个 JSON 对象，不要任何其它文字：",
    "{\"keywords\":[\"关键字1\",\"关键字2\"],\"reason\":\"一句话说明选择理由\"}",
  ].join("\n"),

  /** 深层：判断检索结果是否足够，不足则给新关键字 */
  judge: [
    "你在判断已检索到的代码上下文是否足以把开发者的需求改写成精确、可执行的提示词。",
    "",
    "判断标准——以下三点都基本明确即为“充分”：",
    "1. 需要修改或新增哪些文件 / 函数；",
    "2. 相关功能现在是怎么实现的；",
    "3. 需要遵守的约束（接口、数据格式、调用方、配置等）。",
    "",
    "如果不充分，给出 1 到 5 个新的检索关键字用来补齐缺失的信息：不得与 <used_keywords> 重复，优先选择在已有片段中出现、但还没有展开查看的标识符。",
    "",
    "只输出一个 JSON 对象，不要任何其它文字：",
    "{\"sufficient\":true,\"understanding\":\"目前对需求与相关代码的理解，不超过 200 字\",\"keywords\":[]}",
  ].join("\n"),
});

/**
 * 组装用户消息（各段用标签包住，便于模型区分）。
 * @param {{ root: string, tree: string, input: string, context?: string, used?: string[] }} p
 */
function buildUserMessage(p) {
  const parts = [`<project_root>\n${p.root}\n</project_root>`, `<project_tree>\n${p.tree || "(empty)"}\n</project_tree>`];
  if (p.used && p.used.length) parts.push(`<used_keywords>\n${p.used.join(", ")}\n</used_keywords>`);
  if (p.context) parts.push(`<code_context>\n${p.context}\n</code_context>`);
  parts.push(`<user_input>\n${p.input}\n</user_input>`);
  return parts.join("\n\n");
}

/** 宽松解析模型返回的 JSON：去掉代码围栏，截取第一个 { 到最后一个 } @param {string} text */
function parseJsonLoose(text) {
  const s = String(text || "").replace(/```(?:json)?/gi, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** 关键字规整：字符串、去重（不区分大小写）、单个不超过 64 字符、最多 8 个 @param {any} list */
function sanitizeKeywords(list) {
  const out = [];
  const seen = new Set();
  for (const k of Array.isArray(list) ? list : []) {
    const v = typeof k === "string" ? k.trim().replace(/\s+/g, " ") : "";
    if (!v || v.length > 64 || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
    if (out.length >= 8) break;
  }
  return out;
}

/** 关键字提取失败时的兜底：从输入里取英文标识符与引号内文字 @param {string} input */
function fallbackKeywords(input) {
  const ids = String(input).match(/[A-Za-z_$][A-Za-z0-9_$.-]{2,}/g) || [];
  const quoted = (String(input).match(/[「“"'`]([^「」“”"'`]{2,40})[」”"'`]/g) || []).map((q) => q.slice(1, -1));
  const stop = new Set(["the", "and", "for", "with", "this", "that", "please", "function", "data", "code"]);
  return sanitizeKeywords([...quoted, ...ids].filter((w) => !stop.has(w.toLowerCase()))).slice(0, 6);
}

/**
 * 清洗最终结果：去掉 <think> 块、整体代码围栏、开头的“以下是优化后的提示词：”一类前言。
 * @param {string} text
 */
function cleanResult(text) {
  let s = String(text || "").replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "").trim();
  const fence = /^```[a-z]*\s*\n([\s\S]*?)\n```\s*$/i.exec(s);
  if (fence) s = fence[1].trim();
  const lines = s.split("\n");
  if (lines.length > 1 && lines[0].length <= 60 && /[:：]\s*$/.test(lines[0]) && /(提示词|prompt|优化|optimi[sz]ed|here is|以下是)/i.test(lines[0])) {
    s = lines.slice(1).join("\n").trim();
  }
  return s;
}

/**
 * 让模型返回 JSON：解析失败重试一次，仍失败返回 null（由调用方决定兜底）。
 * @param {{ generate: (system: string, prompt: string) => Promise<string> }} provider
 * @param {string} system @param {string} user @param {(j: any) => boolean} valid
 */
async function askJson(provider, system, user, valid) {
  for (let i = 0; i < 2; i++) {
    const j = parseJsonLoose(await provider.generate(system, i ? `${user}\n\n只输出一个 JSON 对象。` : user));
    if (j && valid(j)) return j;
  }
  return null;
}

// ============================================================
// 流程
// ============================================================

const CONTEXT_MAX_CHARS = 40000;

/**
 * 执行一次优化（项目路径已由调用方确认）。
 * 事件：{type:"step", step:"connect"|"tree"|"keywords"|"search"|"thinking", round?, total?}、{type:"info", …}、{type:"done", result, …}
 * @param {{
 *   mode: "normal" | "deep",
 *   input: string,
 *   root: string,
 *   provider: { connect: () => Promise<{ label: string, thinking: boolean, protocol: string }>, generate: (system: string, prompt: string) => Promise<string> },
 *   maxRounds?: number,
 *   signal?: AbortSignal,
 *   emit?: (ev: any) => void,
 *   listFiles?: typeof Project.listProjectFiles,
 *   trace?: (ev: { kind: "call" | "tree" | "keywords" | "search" | "judge", [k: string]: any }) => void,
 * }} p
 */
async function runOptimize(p) {
  const started = Date.now();
  const emit = p.emit || (() => {});
  // 流程记录（优化历史）：只在宿主需要时传入；记录失败不影响优化
  const trace = (/** @type {any} */ ev) => { if (p.trace) { try { p.trace(ev); } catch { /* ignore */ } } };
  const check = () => { if (p.signal && p.signal.aborted) throw optError("cancelled"); };
  const deep = p.mode === "deep";
  const maxRounds = Math.min(10, Math.max(1, Number(p.maxRounds) || 5));
  /**
   * 带记录的模型调用：用途、完整系统提示词与用户消息、原始回复、耗时、本次用量（计量器前后差值）。
   * @param {"keywords" | "judge" | "final"} purpose
   */
  const caller = (purpose) => ({
    /** @param {string} system @param {string} user */
    async generate(system, user) {
      const t0 = Date.now();
      const m = /** @type {any} */ (p.provider).meter;
      const before = m ? { input: m.input, output: m.output, thinking: m.thinking, cache: m.cache } : null;
      const usage = () => (m && before ? { input: m.input - before.input, output: m.output - before.output, thinking: m.thinking - before.thinking, cache: m.cache - before.cache } : null);
      try {
        const out = await p.provider.generate(system, user);
        trace({ kind: "call", purpose, system, prompt: user, response: out, ms: Date.now() - t0, usage: usage() });
        return out;
      } catch (e) {
        const err = /** @type {any} */ (e);
        trace({ kind: "call", purpose, system, prompt: user, response: "", ms: Date.now() - t0, usage: usage(), error: String(err.code || "internal"), detail: String(err.detail || "").slice(0, 300) });
        throw e;
      }
    },
  });

  emit({ type: "step", step: "connect" });
  const info = await p.provider.connect();
  emit({ type: "info", step: "connect", model: info.label, thinking: info.thinking, protocol: info.protocol });

  check();
  emit({ type: "step", step: "tree" });
  const list = await (p.listFiles || Project.listProjectFiles)(p.root);
  const tree = Project.renderTree(list.files, { maxChars: 16000 }).text;
  emit({ type: "info", step: "tree", files: list.total, source: list.source, truncated: list.truncated });
  trace({ kind: "tree", files: list.total, source: list.source, truncated: list.truncated, chars: tree.length });

  let context = "";
  let rounds = 0;
  let hits = 0;
  if (deep) {
    check();
    emit({ type: "step", step: "keywords" });
    const kj = await askJson(caller("keywords"), PROMPTS.keywords, buildUserMessage({ root: p.root, tree, input: p.input }), (j) => Array.isArray(j.keywords));
    let keywords = sanitizeKeywords(kj && kj.keywords);
    const fellBack = !keywords.length;
    if (fellBack) keywords = fallbackKeywords(p.input);
    emit({ type: "info", step: "keywords", keywords });
    trace({ kind: "keywords", keywords, fallback: fellBack });

    const used = new Set();
    const seen = new Set();
    const cache = Project.createFileCache(p.root);
    const sections = [];
    let chars = 0;
    for (let round = 1; round <= maxRounds && keywords.length; round++) {
      check();
      rounds = round;
      emit({ type: "step", step: "search", round, total: maxRounds, keywords });
      for (const k of keywords) used.add(k.toLowerCase());
      const r = Project.searchKeywords(list.files, keywords, { cache, seen, maxChars: Math.min(12000, CONTEXT_MAX_CHARS - chars) });
      hits += r.count;
      if (r.text) {
        const sec = `## 第 ${round} 轮（${keywords.join(", ")}）\n${r.text}`;
        sections.push(sec);
        chars += sec.length;
      }
      emit({ type: "info", step: "search", round, hits: r.count, totalHits: hits });
      // 历史里保存本轮命中的文件、行号与代码片段
      trace({ kind: "search", round, keywords, count: r.count, partial: r.partial, hits: r.hits });
      // 最后一轮或上下文预算已满：不再判断，直接进入生成
      if (round === maxRounds || chars >= CONTEXT_MAX_CHARS - 500) break;
      check();
      const jj = await askJson(caller("judge"), PROMPTS.judge, buildUserMessage({ root: p.root, tree, input: p.input, used: [...used], context: sections.join("\n\n") }), (j) => typeof j.sufficient === "boolean");
      // 判断失败按“充分”处理，避免卡在检索环节
      if (!jj || jj.sufficient) {
        trace({ kind: "judge", round, parsed: Boolean(jj), sufficient: true, understanding: jj ? String(jj.understanding || "").slice(0, 600) : "", keywords: [] });
        emit({ type: "info", step: "search", round, sufficient: true, understanding: jj ? String(jj.understanding || "").slice(0, 300) : "" });
        break;
      }
      keywords = sanitizeKeywords(jj.keywords).filter((k) => !used.has(k.toLowerCase()));
      trace({ kind: "judge", round, parsed: true, sufficient: false, understanding: String(jj.understanding || "").slice(0, 600), keywords });
    }
    context = sections.join("\n\n");
  }

  check();
  emit({ type: "step", step: "thinking", thinking: info.thinking });
  const result = cleanResult(await caller("final").generate(PROMPTS.final, buildUserMessage({ root: p.root, tree, input: p.input, context })));
  if (!result) throw optError("emptyResult");
  const done = { type: "done", result, model: info.label, elapsedMs: Date.now() - started, rounds, hits };
  emit(done);
  return done;
}

// ============================================================
// 服务门面（数据桥调用）
// ============================================================

/**
 * @param {{
 *   home?: string,
 *   request?: (url: string, opts: any) => Promise<{ status: number, body: Buffer }>,
 *   probeProxy?: (proxy: any, opts: any) => Promise<{ ok: boolean, latencyMs: number, message: string, stage?: string }>,
 *   getFollowProxy?: () => any,
 *   getFallbackRoots?: () => string[],
 *   lookupDbUris?: (sessionId: string) => string[],
 *   listHubs?: typeof Llm.listHubs,
 *   listFiles?: typeof Project.listProjectFiles,
 *   log?: (level: string, text: string) => void,
 *   source?: "ide" | "client",
 *   now?: () => number,
 *   historyDirs?: { own: () => string[], peer?: () => string[] },
 *   openPath?: (dir: string) => any,
 * }} deps
 */
function createOptimizerService(deps = {}) {
  const home = deps.home || os.homedir();
  const file = configPath(home);
  const log = deps.log || (() => {});
  // 用量账本：来源由宿主创建服务时决定（IDE 扩展 = ide，桌面插件 = client），不采信页面
  const book = Usage.createUsageBook({ home, log, now: deps.now });
  const source = deps.source === "client" ? "client" : "ide";
  const hubs = () => (deps.listHubs || Llm.listHubs)({ home });
  const load = () => readConfig(file);
  // 优化历史：本端写在自己的 DLL 日志目录；读取时合并对端目录（宿主告诉我们两端的目录）
  const history = History.createHistory({
    source,
    ownDirs: () => (deps.historyDirs && deps.historyDirs.own ? deps.historyDirs.own() : []),
    peerDirs: () => (deps.historyDirs && deps.historyDirs.peer ? deps.historyDirs.peer() : []),
    keepDays: () => load().history.keepDays,
    enabled: () => load().history.enabled,
    now: deps.now,
    log,
  });
  /** 内部写回（试探结果、首次默认模型），不经页面白名单 @param {(cfg: any) => void} fn */
  const mutate = (fn) => {
    try { const cfg = load(); fn(cfg); writeConfig(file, cfg); } catch (e) { log("warn", `提示词优化配置写入失败：${String(/** @type {any} */ (e).message || e)}`); }
  };
  /** @param {ReturnType<typeof sanitizeConfig>} cfg */
  const proxyFor = (cfg) => {
    if (cfg.proxy.mode === "direct") return null;
    if (cfg.proxy.mode === "custom") return parseProxyUrl(cfg.proxy.url);
    try { return deps.getFollowProxy ? deps.getFollowProxy() || null : null; } catch { return null; }
  };
  /** @param {ReturnType<typeof sanitizeConfig>} cfg @param {any} ctx */
  const provider = (cfg, ctx) => Llm.createProvider(cfg, {
    home, hubPort: ctx.hubPort, composerModelLabel: ctx.composerModelLabel, request: deps.request, proxy: proxyFor(cfg), signal: ctx.signal,
    listHubs: deps.listHubs,
    saveResolved: (r) => mutate((c) => { c.custom.resolved = r; }),
    saveBuiltinModel: (id) => mutate((c) => { if (!c.builtin.modelId) c.builtin.modelId = id; }),
  });

  return {
    configFile: file,
    isEnabled: () => load().enabled,
    getConfig: () => maskConfig(load()),
    /** @param {any} patch */
    saveConfig(patch) {
      const next = applyPatch(load(), patch);
      writeConfig(file, next);
      return maskConfig(next);
    },
    /** 模型清单：source 未传时按已保存的来源 @param {{ hubPort?: number, source?: string, signal?: AbortSignal }} [o] */
    async listModels(o = {}) {
      const cfg = load();
      const source = o.source === "custom" || o.source === "builtin" ? o.source : cfg.source;
      if (source === "builtin") {
        const hub = Llm.pickHub(hubs(), o.hubPort);
        if (!hub) throw optError("noHub");
        return { source, groups: await Llm.fetchBuiltinModels(hub, { signal: o.signal }), current: cfg.builtin.modelId };
      }
      if (!cfg.custom.url) throw optError("notConfigured", "url");
      const r = await Llm.listCustomModels(cfg.custom, { request: /** @type {any} */ (deps.request), proxy: proxyFor(cfg) }, { signal: o.signal });
      return { source, models: r.models, current: cfg.custom.model };
    },
    /** 自适应试探（自定义接口）：结果写回配置供后续直接使用 @param {{ signal?: AbortSignal }} [o] */
    async probe(o = {}) {
      const cfg = load();
      if (!cfg.custom.url) throw optError("notConfigured", "url");
      const r = await Llm.probeCustom(cfg.custom, { request: /** @type {any} */ (deps.request), proxy: proxyFor(cfg) }, { signal: o.signal });
      if (r.best) {
        const best = r.best;
        mutate((c) => { c.custom.resolved = { fp: Llm.customFingerprint(c.custom), protocol: best.protocol, root: best.root, latencyMs: best.latencyMs, thinking: best.thinking, at: Date.now() }; });
      }
      return r;
    },
    /** 测试当前模型：连接校验 + 一次最小生成 @param {{ hubPort?: number, composerModelLabel?: string, signal?: AbortSignal }} [o] */
    async test(o = {}) {
      const cfg = load();
      const t0 = Date.now();
      const pv = provider(cfg, o);
      const info = await pv.connect();
      const reply = (await pv.generate("", "Reply with exactly: OK")).trim().slice(0, 80);
      return { ok: true, latencyMs: Date.now() - t0, model: info.label, thinking: info.thinking, protocol: info.protocol, reply };
    },
    /** 测试代理：连到自定义接口主机（未填写时用默认探测目标） @param {{ url?: string }} [o] */
    async testProxy(o = {}) {
      const cfg = load();
      const proxy = o.url ? parseProxyUrl(o.url) : proxyFor(cfg);
      if (!proxy) return { ok: false, code: "noProxy", latencyMs: 0, message: "" };
      if (!deps.probeProxy) throw optError("unsupported", "probeProxy");
      let target;
      try {
        const u = new URL(Llm.normalizeRoot(cfg.custom.url));
        target = { host: u.hostname, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) };
      } catch { target = undefined; }
      const r = await deps.probeProxy(proxy, { timeoutMs: 6000, ...(target ? { target } : {}) });
      return { ok: r.ok, latencyMs: r.latencyMs, message: r.message, target: target ? `${target.host}:${target.port}` : "" };
    },
    /**
     * 执行一次优化：先确认项目路径（拿不到就不进入流程），再按模式走完各步骤。
     * @param {{ mode?: string, input?: string, sessionId?: string, hubPort?: number, composerModelLabel?: string, pageRoots?: string[] }} req
     * @param {(ev: any) => void} emit
     * @param {AbortSignal} [signal]
     */
    async run(req, emit, signal) {
      const cfg = load();
      if (!cfg.enabled) throw optError("disabled");
      const input = String(req.input || "").trim();
      if (!input) throw optError("noInput");
      if (input.length > MAX_INPUT_CHARS) throw optError("inputTooLong");
      emit({ type: "step", step: "project" });
      const tStart = Date.now();
      const hub = Llm.pickHub(hubs(), req.hubPort);
      const proj = await Project.resolveProjectRoot({
        sessionId: /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/.test(String(req.sessionId || "")) ? String(req.sessionId) : "",
        hub, lsCall: Llm.lsCall,
        pageRoots: Array.isArray(req.pageRoots) ? req.pageRoots : [],
        lookupDbUris: deps.lookupDbUris || ((sid) => Project.lookupWorkspaceUrisFromDb(sid, home)),
        fallbackRoots: deps.getFallbackRoots ? deps.getFallbackRoots() : [],
        signal,
      });
      if (!proj) throw optError("noProject");
      emit({ type: "project", root: proj.root, source: proj.source });
      const mode = req.mode === "deep" ? "deep" : "normal";
      log("info", `提示词优化开始：${mode === "deep" ? "深层" : "普通"}，项目 ${proj.root}（来源 ${proj.source}），模型来源 ${cfg.source}`);
      const pv = provider(cfg, { hubPort: req.hubPort, composerModelLabel: req.composerModelLabel, signal });
      // 记账：运行 ID 随 done / error 事件交给页面（新对话发送后据此归属会话）；模型名取连接成功后的标签
      const runId = book.newRunId();
      const t0 = Date.now();
      let model = cfg.source === "custom" ? cfg.custom.model : "";
      /** @param {"ok" | "error" | "cancelled"} result @param {string} [code] */
      const record = (result, code) => {
        // 一次模型调用都没发生（如连接阶段就失败）不记：没有消耗
        if (!pv.meter || pv.meter.calls === 0) return;
        book.record({ id: runId, sessionId: String(req.sessionId || ""), source, mode, provider: cfg.source, model, meter: pv.meter, ms: Date.now() - t0, result, code });
      };
      // 优化历史：完整记录这一次流程（各步骤与耗时、关键字、每轮检索命中的代码片段与判断、每次模型调用的完整提示词与原始回复、结果与用量）
      const sessionId = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/.test(String(req.sessionId || "")) ? String(req.sessionId) : "";
      /** @type {any} */
      const rec = {
        v: 1, id: runId, at: new Date(tStart).toISOString(), source, mode, sessionId,
        project: { root: proj.root, source: proj.source }, provider: cfg.source, model: "", protocol: "", thinking: null,
        input, steps: [{ step: "project", at: 0, ms: t0 - tStart, info: { root: proj.root, source: proj.source } }], calls: [],
        output: "", result: "", code: "", detail: "", ms: 0, rounds: 0, hits: 0, usage: null,
      };
      /** 最近一个同名步骤（检索按轮次区分） @param {string} name @param {number} [round] */
      const stepOf = (name, round) => {
        for (let i = rec.steps.length - 1; i >= 0; i--) { const s = rec.steps[i]; if (s.step === name && (round === undefined || s.round === round)) return s; }
        return null;
      };
      /** @param {any} ev */
      const traceEv = (ev) => {
        if (ev.kind === "call") { const { kind, ...c } = ev; rec.calls.push(c); return; }
        if (ev.kind === "judge") { const s = stepOf("search", ev.round); if (s) s.info.judge = { parsed: ev.parsed, sufficient: ev.sufficient, understanding: ev.understanding, keywords: ev.keywords }; return; }
        const s = stepOf(ev.kind, ev.kind === "search" ? ev.round : undefined);
        if (s) { const { kind, round, ...info } = ev; Object.assign(s.info, info); }
      };
      /** @param {any} ev */
      const tap = (ev) => {
        if (ev.type === "info" && ev.step === "connect" && ev.model) model = String(ev.model);
        if (ev.type === "step" && ev.step !== "project") rec.steps.push({ step: ev.step, ...(ev.step === "search" ? { round: ev.round } : {}), at: Date.now() - tStart, ms: 0, info: {} });
        if (ev.type === "info") {
          if (ev.step === "connect") { rec.model = String(ev.model || ""); rec.protocol = String(ev.protocol || ""); rec.thinking = ev.thinking === true; }
          const s = stepOf(ev.step, ev.step === "search" ? ev.round : undefined);
          if (s) { const { type, step, round, ...info } = ev; Object.assign(s.info, info); }
        }
        emit(ev.type === "done" ? { ...ev, runId } : ev);
      };
      /** 收尾：补齐各步耗时、结果与用量后写入历史（写入失败只记日志） @param {string} result @param {any} [err] @param {any} [r] */
      const writeHistory = (result, err, r) => {
        const end = Date.now() - tStart;
        for (let i = 1; i < rec.steps.length; i++) rec.steps[i].ms = (i + 1 < rec.steps.length ? rec.steps[i + 1].at : end) - rec.steps[i].at;
        const m = pv.meter;
        Object.assign(rec, {
          model: rec.model || model, result, code: err ? String(err.code || "internal") : "", detail: err ? String(err.detail || "").slice(0, 500) : "",
          ms: end, output: r ? r.result : "", rounds: r ? r.rounds : rec.steps.filter((s) => s.step === "search").length,
          hits: r ? r.hits : rec.steps.reduce((a, s) => a + (s.step === "search" && Number(s.info.count) ? Number(s.info.count) : 0), 0),
          usage: m ? { calls: m.calls, input: m.input, output: m.output, thinking: m.thinking, cache: m.cache, estimated: m.estimated } : null,
        });
        history.record(rec);
      };
      let r;
      try {
        r = await runOptimize({ mode, input, root: proj.root, maxRounds: cfg.deepMaxRounds, signal, emit: tap, listFiles: deps.listFiles, provider: pv, trace: traceEv });
      } catch (e) {
        const err = /** @type {any} */ (e);
        const code = signal && signal.aborted ? "cancelled" : String(err.code || "internal");
        record(code === "cancelled" ? "cancelled" : "error", code);
        writeHistory(code === "cancelled" ? "cancelled" : "error", { code, detail: err && err.detail });
        if (pv.meter && pv.meter.calls > 0 && err && typeof err === "object") err.runId = runId;
        throw e;
      }
      record("ok");
      writeHistory("ok", null, r);
      log("info", `提示词优化完成：用时 ${r.elapsedMs} ms，检索 ${r.rounds} 轮、命中 ${r.hits} 处，模型调用 ${pv.meter ? pv.meter.calls : 0} 次`);
      return { ...r, runId };
    },
    /** 用量汇总（会话概览）：本会话 + 今天 @param {{ sessionId?: string, prices?: any }} q */
    usageSummary: (q) => book.summary(q),
    /**
     * 新对话发送后把之前的运行归到该会话。页面只能看到“出现了一个会话 ID”，可能是新建的，也可能是用户切到了旧会话，
     * 所以向语言服务器核对会话创建时间：必须在这次运行开始之后、结束后 30 分钟以内创建，核对不了就不归属。
     * @param {string[]} ids @param {string} sessionId @param {{ hubPort?: number }} [o]
     */
    async linkUsage(ids, sessionId, o = {}) {
      if (!Usage.SESSION_ID_RE.test(String(sessionId || "")) || !Array.isArray(ids) || !ids.length) return 0;
      const hub = Llm.pickHub(hubs(), o.hubPort);
      if (!hub) return 0;
      let created = NaN;
      try {
        const j = await Llm.lsCall(hub, "GetConversationMetadata", { conversationId: sessionId }, { timeoutMs: 5000 });
        created = Date.parse(String((j && j.metadata && j.metadata.createdAt) || ""));
      } catch { return 0; }
      if (!Number.isFinite(created)) return 0;
      // 运行记录的 at 是结束时间，开始时间 = at - ms；留 2 秒时钟误差
      return book.link(ids, sessionId, (r) => r.at - r.ms <= created + 2000 && created - r.at <= 30 * 60 * 1000);
    },
    /** 优化历史：有记录的日期与文件（两端合并） */
    historyDays: () => history.days(),
    /** 优化历史：某天的一页（单页累计 ≤ 50 MB） @param {string} date @param {number} [cursor] */
    historyPage: (date, cursor) => history.page(date, cursor),
    /** 优化历史：一条完整记录 @param {string} ref @param {string} id */
    historyItem: (ref, id) => history.item(ref, id),
    /** 在资源管理器里打开历史目录（指定文件时打开它所在目录） @param {string} [ref] */
    async historyOpen(ref) {
      const dir = history.dirOf(ref);
      if (!dir) throw optError("noHistoryDir");
      if (!deps.openPath) throw optError("unsupported", "openPath");
      await deps.openPath(dir);
      return { dir };
    },
  };
}

module.exports = {
  DEFAULT_CONFIG,
  ENUMS,
  configPath,
  sanitizeConfig,
  applyPatch,
  maskConfig,
  readConfig,
  writeConfig,
  parseProxyUrl,
  PROMPTS,
  buildUserMessage,
  parseJsonLoose,
  sanitizeKeywords,
  fallbackKeywords,
  cleanResult,
  askJson,
  runOptimize,
  createOptimizerService,
};
