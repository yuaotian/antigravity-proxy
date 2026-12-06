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
const RequestLog = require("./request-log");
const Catalog = require("./model-catalog");

const { optError } = Llm;

// ============================================================
// 配置
// ============================================================

const DEFAULT_CONFIG = Object.freeze({
  v: 1,
  enabled: true,
  source: "builtin",
  builtin: Object.freeze({ modelId: "" }),
  // effort：第三方模型的思考等级（第 2 条）。"" = 按 models.dev 目录默认（有档位以 high 为主），off = 关闭思考，其余为具体档位
  custom: Object.freeze({ url: "", apiKey: "", protocol: "auto", model: "", thinking: "auto", effort: "", timeoutSec: 120, resolved: null }),
  proxy: Object.freeze({ mode: "follow", url: "" }),
  defaultMode: "normal",
  deepMaxRounds: 5,
  animation: "auto",
  // 优化历史：完整记录每次流程（写在 DLL 日志目录下，默认保留 7 天）
  history: Object.freeze({ enabled: true, keepDays: 7 }),
  // 模型降级回退（第 1 条）：主模型失败时依次改用；每项为内置 { source:"builtin", modelId } 或同一自定义接口下的 { source:"custom", model }
  fallback: Object.freeze([]),
});

const ENUMS = Object.freeze({
  source: ["builtin", "custom"],
  protocol: ["auto", ...Llm.PROTOCOLS],
  thinking: ["auto", "on", "off"],
  // 第三方思考等级：models.dev 的 reasoning_options 档位（实测出现过的全部值）+ 默认 / 开 / 关
  effort: ["", "off", "on", "none", "minimal", "low", "medium", "high", "xhigh", "max"],
  proxyMode: ["follow", "custom", "direct"],
  defaultMode: ["normal", "deep"],
  // 进度动画：auto（普通 = 环形，深层 = 步进）、random（每次随机一套），其余为具体风格（数字雨 / 霓虹故障 / 全息扫描 / 星图连线 / 终端日志）
  animation: ["auto", "random", "ring", "steps", "fill", "matrix", "cyber", "hud", "stars", "term"],
});
const MAX_INPUT_CHARS = 32000;
/**
 * 回退链长度的硬上限（配置校验用）。界面按“内置模型数 + 第三方模型数”限制可添加的数量（第 1 条），
 * 这两个数取决于运行时拉到的清单，校验层只兜一个足够大的上限，防止配置文件被写入异常长的列表。
 */
const MAX_FALLBACK = 50;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

/**
 * 回退链规整：只接受两种形状、去重（与主模型相同的项在运行时跳过）、最多 MAX_FALLBACK 项。
 * strict 为真时遇到非法项返回 null（页面提交整笔拒绝），否则丢弃非法项（读配置文件时宽松）。
 * @param {any} list @param {boolean} [strict]
 * @returns {({ source: "builtin", modelId: string } | { source: "custom", model: string })[] | null}
 */
function cleanFallback(list, strict) {
  if (!Array.isArray(list)) return strict ? null : [];
  if (strict && list.length > MAX_FALLBACK) return null;
  /** @type {any[]} */
  const out = [];
  const seen = new Set();
  for (const f of list) {
    /** @type {any} */
    let e = null;
    if (f && typeof f === "object" && f.source === "builtin" && typeof f.modelId === "string" && MODEL_ID_RE.test(f.modelId)) e = { source: "builtin", modelId: f.modelId };
    else if (f && typeof f === "object" && f.source === "custom" && typeof f.model === "string" && f.model.trim() && f.model.length <= 200 && !/[\r\n\0]/.test(f.model)) e = { source: "custom", model: f.model.trim() };
    if (!e) { if (strict) return null; continue; }
    const k = e.source === "builtin" ? `b:${e.modelId}` : `c:${e.model}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= MAX_FALLBACK) break;
  }
  return out;
}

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
    builtin: { modelId: MODEL_ID_RE.test(String(b.modelId || "")) ? String(b.modelId) : "" },
    custom: {
      url: str(c.url, 500),
      apiKey: str(c.apiKey, 500),
      protocol: pick(c.protocol, ENUMS.protocol, "auto"),
      model: str(c.model, 200),
      thinking: pick(c.thinking, ENUMS.thinking, "auto"),
      effort: pick(c.effort, ENUMS.effort, ""),
      timeoutSec: int(c.timeoutSec, 10, 600, 120),
      resolved: res,
    },
    proxy: { mode: pick(p.mode, ENUMS.proxyMode, "follow"), url: str(p.url, 300) },
    defaultMode: pick(r.defaultMode, ENUMS.defaultMode, "normal"),
    deepMaxRounds: int(r.deepMaxRounds, 1, 10, 5),
    animation: pick(r.animation, ENUMS.animation, "auto"),
    history: { enabled: hi.enabled !== false, keepDays: int(hi.keepDays, 1, 30, 7) },
    fallback: /** @type {any[]} */ (cleanFallback(r.fallback)),
  };
}

/**
 * 解析代理地址：socks5://[user:pass@]host:port、http://…、或 host:port（按 HTTP）。
 * @param {string} raw
 * @returns {{ host: string, port: number, type: "socks5" | "http", username?: string, password?: string } | null}
 */
/** 回传页面时代理账号的打码占位（applyPatch 据此识别「没改账号」） */
const PROXY_MASK = "••••";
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
  const allowed = { enabled: 1, source: 1, builtin: 1, custom: 1, proxy: 1, defaultMode: 1, deepMaxRounds: 1, animation: 1, history: 1, fallback: 1 };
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
    const keys = ["url", "apiKey", "protocol", "model", "thinking", "effort", "timeoutSec"];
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
    // 思考等级（第 2 条）：只接受 models.dev 出现过的档位与默认 / 开 / 关
    if ("effort" in c) { if (!ENUMS.effort.includes(c.effort)) bad("custom.effort"); next.custom.effort = c.effort; }
    if ("timeoutSec" in c) { if (!Number.isInteger(c.timeoutSec) || c.timeoutSec < 10 || c.timeoutSec > 600) bad("custom.timeoutSec"); next.custom.timeoutSec = c.timeoutSec; }
    if (reset) next.custom.resolved = null;
  }
  if ("proxy" in patch) {
    const p = patch.proxy;
    if (!p || typeof p !== "object" || Object.keys(p).some((k) => k !== "mode" && k !== "url")) bad("proxy");
    if ("mode" in p) { if (!ENUMS.proxyMode.includes(p.mode)) bad("proxy.mode"); next.proxy.mode = p.mode; }
    if ("url" in p) {
      if (typeof p.url !== "string" || p.url.length > 300) bad("proxy.url");
      const parsed = p.url.trim() ? parseProxyUrl(p.url) : null;
      if (p.url.trim() && !parsed) bad("proxy.url");
      // 页面拿到的是打码地址（••••@主机:端口，见 publicConfig）：只改了主机 / 端口 / 协议时沿用已保存的账号密码，
      // 免得改个端口就把账密覆盖成「••••」、之后代理认证全部失败
      const old = parseProxyUrl(cfg.proxy.url);
      if (parsed && parsed.username === PROXY_MASK && !parsed.password && old && old.username) {
        const auth = `${encodeURIComponent(old.username)}${old.password ? `:${encodeURIComponent(old.password)}` : ""}@`;
        next.proxy.url = `${parsed.type}://${auth}${parsed.host.includes(":") ? `[${parsed.host}]` : parsed.host}:${parsed.port}`;
      } else next.proxy.url = p.url.trim();
    }
  }
  if ("history" in patch) {
    // 优化历史：开关与保留天数（1–30）
    const hi = patch.history;
    if (!hi || typeof hi !== "object" || Object.keys(hi).some((k) => k !== "enabled" && k !== "keepDays")) bad("history");
    if ("enabled" in hi) { if (typeof hi.enabled !== "boolean") bad("history.enabled"); next.history.enabled = hi.enabled; }
    if ("keepDays" in hi) { if (!Number.isInteger(hi.keepDays) || hi.keepDays < 1 || hi.keepDays > 30) bad("history.keepDays"); next.history.keepDays = hi.keepDays; }
  }
  if ("fallback" in patch) {
    // 回退链（第 1 条）：整表替换；任何一项不合法整笔拒绝
    const list = cleanFallback(patch.fallback, true);
    if (!list) bad("fallback");
    next.fallback = list;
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
  out.proxy.url = p ? `${p.type === "socks5" ? "socks5" : "http"}://${p.username ? `${PROXY_MASK}@` : ""}${p.host}:${p.port}` : "";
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

  /**
   * 深层：判断是否已理解需求（第 7 条）。旧版只问“代码上下文是否充分”（改哪些文件 / 现在怎么实现 / 约束三点都明确），
   * 片段级检索对大需求永远凑不齐，日志里 3 次运行 4 次判断全是“不充分”、全部跑满 5 轮。
   * 现在改为结构化的理解度自评，是否停止由宿主代码按 judgeDecision 的规则判定（不只信模型报的数字）。
   */
  judge: [
    "你在判断：结合本会话里到目前为止检索到的全部 <code_context>，你是否已经完全理解开发者的真实需求和目标，足以把它改写成精确、可执行的提示词。",
    "",
    "核心准则：直到你有 95% 的信心完全理解开发者的真实需求和目标。通常 1~2 轮检索就够；信心够了就停止，不要为了用满轮数而继续检索。",
    "",
    "逐项写出你的理解（每项一句话；还说不清的留空字符串）：",
    "- goal：开发者最终要达成什么结果；",
    "- scope：需要修改或新增的文件 / 函数 / 模块；",
    "- constraints：必须遵守的接口、数据格式、调用方、配置与兼容性约束；",
    "- acceptance：怎样验证做对了。",
    "",
    "gaps 列出仍不清楚的点：能通过检索代码补齐的标 \"searchable\":true；只能由开发者本人回答的（业务取舍、偏好、外部信息）标 false——这类缺口不必再检索，最终提示词里会写成「[待确认：…]」。",
    "需要继续检索时，给出 1 到 5 个新关键字来补齐 searchable 的缺口：不得与 <used_keywords> 重复，优先选择在已有片段中出现、但还没有展开查看的标识符。",
    "confidence 是你对“已完全理解真实需求和目标”的把握（0 到 100 的整数），不是代码覆盖率。",
    "",
    "只输出一个 JSON 对象，不要任何其它文字：",
    "{\"confidence\":80,\"understanding\":\"目前对需求与相关代码的理解，不超过 200 字\",\"coverage\":{\"goal\":\"\",\"scope\":\"\",\"constraints\":\"\",\"acceptance\":\"\"},\"gaps\":[{\"q\":\"\",\"searchable\":true}],\"keywords\":[]}",
  ].join("\n"),

  /**
   * 深层：整个流程共用的系统提示词（第 8 条：关键字 → 各轮判断 → 最终生成在同一个会话里进行，各阶段的具体要求放在当轮消息里）。
   */
  session: [
    "你是资深提示词工程师，正在帮开发者把 IDE 对话框里随手写下的口语化需求，改写成编程 AI 智能体可以直接执行的结构化提示词。",
    "整个过程在同一个会话里分阶段进行：① 提取检索关键字；② 每轮检索后判断是否已理解需求（可能多轮）；③ 输出最终提示词。",
    "第一条消息给出 <project_root>、<project_tree> 与 <user_input>；之后每轮消息附上新检索到的 <code_context>（格式为“文件:行号”加片段）。",
    "每个阶段的具体要求写在当轮消息的「本轮任务」里，严格按当轮要求的格式输出；你在前面各轮写下的理解与缺口在后续阶段继续有效。",
    "核心准则：直到你有 95% 的信心完全理解开发者的真实需求和目标。",
  ].join("\n"),
});

/** 理解度达到该值（且覆盖完整、没有可检索的缺口）即停止检索 */
const CONFIDENT = 95;
/** 剩余上下文预算不足一轮检索的量时不再检索（旧版阈值 500，第 5 轮只剩约 1.1k 字，检索直接 0 命中，日志实测） */
const MIN_ROUND_CHARS = 4000;

/**
 * 判断结果 → 是否停止检索（第 7 条）。“已理解 95%”的依据由代码判定，不只信模型自报的数字：
 * - confident：confidence ≥ 95，且 coverage 四项（goal / scope / constraints / acceptance）都写出了理解，且没有能靠检索补齐的缺口；
 * - userOnly：剩下的缺口都只能问开发者，继续检索补不齐（这些缺口会在最终提示词里写成「[待确认：…]」）；
 * - noKeywords：没有新的检索方向；
 * - 旧格式 {sufficient:true}（无 confidence）视为 confident。
 * @param {any} j 模型返回的 JSON @param {Set<string>} used 已用过的关键字（小写）
 */
function judgeDecision(j, used) {
  const text = (/** @type {any} */ v, /** @type {number} */ max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const raw = Number(j && j.confidence);
  const confidence = j && j.confidence !== undefined && j.confidence !== null && Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : null;
  const cov = j && j.coverage && typeof j.coverage === "object" ? j.coverage : {};
  const coverage = { goal: text(cov.goal, 200), scope: text(cov.scope, 200), constraints: text(cov.constraints, 200), acceptance: text(cov.acceptance, 200) };
  const covered = Object.values(coverage).every(Boolean);
  const gaps = (Array.isArray(j && j.gaps) ? j.gaps : []).slice(0, 8)
    .map((/** @type {any} */ g) => (typeof g === "string" ? { q: text(g, 200), searchable: true } : { q: text(g && g.q, 200), searchable: !(g && g.searchable === false) }))
    .filter((g) => g.q);
  const searchable = gaps.filter((g) => g.searchable);
  const keywords = sanitizeKeywords(j && j.keywords).filter((k) => !used.has(k.toLowerCase()));
  let stop = "";
  if (confidence === null && j && j.sufficient === true) stop = "confident";
  else if (confidence !== null && confidence >= CONFIDENT && covered && !searchable.length) stop = "confident";
  else if (gaps.length && !searchable.length) stop = "userOnly";
  else if (!keywords.length) stop = "noKeywords";
  return { stop, confidence, coverage, gaps, keywords };
}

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
 * 事件：{type:"step", step:"connect"|"tree"|"keywords"|"search"|"thinking", round?, total?}、{type:"info", …}、
 *   {type:"progress", purpose, phase:"start"|"stream"|"done", sent?, think?, text?}（第 6 条：发送量 / 已思考 / 已生成字数）、{type:"done", result, conv, …}
 * 深层流程（第 7/8 条）：同一逻辑会话里 关键字 → 检索 + 理解度判断（理解度达标 / 无新命中 / 预算不足 / 只剩需问开发者的缺口 即停，最大轮数只是上限）→ 最终生成。
 * @param {{
 *   mode: "normal" | "deep",
 *   input: string,
 *   root: string,
 *   provider: { connect: () => Promise<{ label: string, thinking: boolean, protocol: string }>, generate: (system: string, prompt: string, o?: any) => Promise<string>, chat?: (system: string, messages: { role: "user" | "assistant", content: string }[], o?: any) => Promise<string>, label?: () => string, meter?: any },
 *   maxRounds?: number,
 *   signal?: AbortSignal,
 *   emit?: (ev: any) => void,
 *   listFiles?: typeof Project.listProjectFiles,
 *   trace?: (ev: { kind: "call" | "tree" | "keywords" | "search" | "judge" | "conv", [k: string]: any }) => void,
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
  const pv = /** @type {any} */ (p.provider);
  /**
   * 逻辑会话（第 8 条）：一次优化的全部模型调用共用一个会话 ID 与一条消息链。
   * 旧版每次调用都是全新的 [system, user]，关键字阶段的理由、上一轮的理解都不会传给下一轮，最终生成也看不到；
   * 现在关键字 → 各轮判断 → 最终生成依次追加在同一条链上（上一轮回复原样回传），代码片段每轮只追加新的部分。
   */
  const conv = { id: crypto.randomBytes(6).toString("hex"), /** @type {{ role: "user" | "assistant", content: string }[]} */ messages: [] };

  /**
   * 带记录的模型调用：用途、会话 ID 与轮次、系统提示词、本轮用户消息、原始回复、耗时、本次用量（计量器前后差值）、实际模型。
   * 进度（第 6 条）：自定义接口流式时每 250 ms 推送一次已思考 / 已生成字数；调用开始时推送本次发送量（内置接口不流式，页面按耗时显示）。
   * @param {"keywords" | "judge" | "final"} purpose @param {string} system @param {{ role: "user" | "assistant", content: string }[]} messages
   */
  const call = async (purpose, system, messages) => {
    const t0 = Date.now();
    const m = pv.meter;
    const before = m ? { input: m.input, output: m.output, thinking: m.thinking, cache: m.cache } : null;
    const usage = () => (m && before ? { input: m.input - before.input, output: m.output - before.output, thinking: m.thinking - before.thinking, cache: m.cache - before.cache } : null);
    const last = messages[messages.length - 1];
    const sentChars = system.length + messages.reduce((a, x) => a + x.content.length, 0);
    const turn = messages.filter((x) => x.role === "user").length;
    emit({ type: "progress", purpose, phase: "start", sent: Llm.estimateTokens(system) + messages.reduce((a, x) => a + Llm.estimateTokens(x.content), 0), think: 0, text: 0 });
    let lastAt = 0;
    const onDelta = (/** @type {{ text: string, think: string }} */ s) => {
      const now = Date.now();
      if (now - lastAt < 250) return;
      lastAt = now;
      emit({ type: "progress", purpose, phase: "stream", think: s.think.length, text: s.text.length });
    };
    const model = () => (typeof pv.label === "function" ? String(pv.label()) : "");
    try {
      // 逻辑会话 id 与轮次一并交给模型层：请求级日志据此把同一次优化的各次调用串起来（不参与生成）
      const out = typeof pv.chat === "function" ? await pv.chat(system, messages, { onDelta, conv: conv.id, turn }) : await pv.generate(system, last.content);
      emit({ type: "progress", purpose, phase: "done", text: out.length });
      trace({ kind: "call", purpose, conv: conv.id, turn, model: model(), system, prompt: last.content, sent: sentChars, response: out, ms: Date.now() - t0, usage: usage() });
      return out;
    } catch (e) {
      const err = /** @type {any} */ (e);
      trace({ kind: "call", purpose, conv: conv.id, turn, model: model(), system, prompt: last.content, sent: sentChars, response: "", ms: Date.now() - t0, usage: usage(), error: String(err.code || "internal"), detail: String(err.detail || "").slice(0, 300) });
      throw e;
    }
  };
  /** 在会话里发一轮：用户消息与回复都追加到消息链 @param {"keywords" | "judge" | "final"} purpose @param {string} content */
  const turnText = async (purpose, content) => {
    const msgs = [...conv.messages, { role: /** @type {"user"} */ ("user"), content }];
    const out = await call(purpose, PROMPTS.session, msgs);
    conv.messages = [...msgs, { role: "assistant", content: out }];
    return out;
  };
  /**
   * 在会话里要一个 JSON：解析失败带提醒重试一次；无论成败，本轮消息（含项目结构或新片段）都留在消息链里，后续轮次仍能看到。
   * @param {"keywords" | "judge"} purpose @param {string} content @param {(j: any) => boolean} valid
   */
  const turnJson = async (purpose, content, valid) => {
    for (let i = 0; i < 2; i++) {
      const msgs = [...conv.messages, { role: /** @type {"user"} */ ("user"), content: i ? `${content}\n\n只输出一个 JSON 对象。` : content }];
      const out = await call(purpose, PROMPTS.session, msgs);
      const j = parseJsonLoose(out);
      const ok = Boolean(j && valid(j));
      if (ok || i === 1) {
        conv.messages = [...msgs, { role: "assistant", content: out }];
        return ok ? j : null;
      }
    }
    return null;
  };
  const task = (/** @type {string} */ title, /** @type {string} */ body) => `## 本轮任务：${title}\n${body}`;

  emit({ type: "step", step: "connect" });
  const info = await pv.connect();
  emit({ type: "info", step: "connect", model: info.label, thinking: info.thinking, protocol: info.protocol });

  check();
  emit({ type: "step", step: "tree" });
  const list = await (p.listFiles || Project.listProjectFiles)(p.root);
  const tree = Project.renderTree(list.files, { maxChars: 16000 }).text;
  emit({ type: "info", step: "tree", files: list.total, source: list.source, truncated: list.truncated });
  trace({ kind: "tree", files: list.total, source: list.source, truncated: list.truncated, chars: tree.length });

  let rounds = 0;
  let hits = 0;
  let result = "";
  if (!deep) {
    // 普通优化：单次调用（与旧版相同）
    check();
    emit({ type: "step", step: "thinking", thinking: info.thinking });
    result = cleanResult(await call("final", PROMPTS.final, [{ role: "user", content: buildUserMessage({ root: p.root, tree, input: p.input }) }]));
  } else {
    check();
    emit({ type: "step", step: "keywords" });
    const kj = await turnJson("keywords", `${buildUserMessage({ root: p.root, tree, input: p.input })}\n\n${task("提取检索关键字", PROMPTS.keywords)}`, (j) => Array.isArray(j.keywords));
    let keywords = sanitizeKeywords(kj && kj.keywords);
    const fellBack = !keywords.length;
    if (fellBack) keywords = fallbackKeywords(p.input);
    emit({ type: "info", step: "keywords", keywords });
    trace({ kind: "keywords", keywords, fallback: fellBack });

    const used = new Set();
    const seen = new Set();
    const cache = Project.createFileCache(p.root);
    let chars = 0;
    /** 本轮新检索到、还没发给模型的片段（判断时随消息发出；没判断就结束时随最终生成发出） */
    let pending = "";
    let stop = keywords.length ? "" : "noKeywords";
    for (let round = 1; round <= maxRounds && keywords.length; round++) {
      check();
      rounds = round;
      emit({ type: "step", step: "search", round, total: maxRounds, keywords });
      const r = Project.searchKeywords(list.files, keywords, { cache, seen, maxChars: Math.min(12000, CONTEXT_MAX_CHARS - chars) });
      // 只把真正检索过的关键字记为已用；被本轮字数预算挡掉的留到下一轮（以前会被一并记为已用，之后再也不搜）
      const done = Array.isArray(r.searched) ? r.searched : keywords;
      for (const k of done) used.add(k.toLowerCase());
      const missed = keywords.filter((k) => !done.includes(k));
      hits += r.count;
      if (r.text) {
        const sec = `## 第 ${round} 轮（${done.join(", ")}）\n${r.text}`;
        pending = pending ? `${pending}\n\n${sec}` : sec;
        chars += sec.length;
      }
      emit({ type: "info", step: "search", round, hits: r.count, totalHits: hits });
      // 历史里保存本轮命中的文件、行号与代码片段
      trace({ kind: "search", round, keywords, ...(missed.length ? { missed } : {}), count: r.count, partial: r.partial, hits: r.hits });
      // 停止条件（第 7 条）：最大轮数只是上限；本轮没有新命中、上下文预算不够再检索一轮时不再判断，直接生成
      if (round > 1 && r.count === 0) stop = "noHits";
      else if (round === maxRounds) stop = "maxRounds";
      else if (CONTEXT_MAX_CHARS - chars < MIN_ROUND_CHARS) stop = "budget";
      if (stop) {
        emit({ type: "info", step: "search", round, stop });
        trace({ kind: "judge", round, parsed: false, sufficient: true, stop, understanding: "", keywords: [] });
        break;
      }
      check();
      const ctx = pending ? `<code_context round="${round}">\n${pending}\n</code_context>\n\n` : `<code_context round="${round}">\n（本轮没有新的命中）\n</code_context>\n\n`;
      pending = "";
      const judgeAsk = `${ctx}<used_keywords>\n${[...used].join(", ")}\n</used_keywords>\n\n${task(`判断是否已理解需求（第 ${round} 轮检索后）`, PROMPTS.judge)}`;
      const jj = await turnJson("judge", judgeAsk, (j) => typeof j.confidence === "number" || typeof j.confidence === "string" || typeof j.sufficient === "boolean");
      // 判断失败按“已理解”处理，避免卡在检索环节
      const d = jj ? judgeDecision(jj, used) : { stop: "judgeFail", confidence: null, coverage: null, gaps: [], keywords: [] };
      // 模型没给新关键字、但本轮还有没来得及搜的：继续一轮把它们搜完，而不是以 noKeywords 结束
      const st = d.stop === "noKeywords" && missed.length ? "" : d.stop;
      const next = st ? [] : [...missed, ...d.keywords.filter((k) => !missed.some((m) => m.toLowerCase() === k.toLowerCase()))].slice(0, 8);
      const understanding = jj ? String(jj.understanding || "").slice(0, 600) : "";
      emit({ type: "info", step: "search", round, confidence: d.confidence, understanding: understanding.slice(0, 300), stop: st, sufficient: Boolean(st) });
      trace({ kind: "judge", round, parsed: Boolean(jj), sufficient: Boolean(st), stop: st, confidence: d.confidence, coverage: d.coverage, gaps: d.gaps, understanding, keywords: next });
      if (st) { stop = st; break; }
      keywords = next;
    }

    check();
    emit({ type: "step", step: "thinking", thinking: info.thinking });
    const ctx = pending ? `<code_context round="${rounds}">\n${pending}\n</code_context>\n\n` : "";
    const finalAsk = `${ctx}${task("输出最终提示词", [
      "本会话前面各轮消息里的 <project_root>、<project_tree>、<user_input> 与各轮 <code_context> 都是输入；你在各轮判断里写下的理解、覆盖与缺口也要用上，仍无法确认的写成「[待确认：具体问题]」。",
      "",
      PROMPTS.final,
    ].join("\n"))}`;
    result = cleanResult(await turnText("final", finalAsk));
    trace({ kind: "conv", id: conv.id, turns: conv.messages.length / 2, stop });
  }
  if (!result) throw optError("emptyResult");
  const done = { type: "done", result, model: typeof pv.label === "function" ? String(pv.label()) || info.label : info.label, elapsedMs: Date.now() - started, rounds, hits, conv: conv.id };
  emit(done);
  return done;
}

// ============================================================
// 服务门面（数据桥调用）
// ============================================================

// ============================================================
// 礼物入口（第 3 条）：设置面板角落的赠送活动，内容来自在线 JSON（改仓库文件即可实时生效）
// ============================================================

/** 仓库 main 分支的 raw 根地址：图片可写以 / 开头的仓库根路径（如 /img/sponsor/x.jpg），放进仓库推送即生效 */
const REPO_RAW = "https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/";
const PROMO_RAW = `${REPO_RAW}resources/promo/gift.json`;
/** GitHub 镜像（与在线安装脚本一致）：代理不可用时走它，不经代理 */
const PROMO_MIRROR = "https://wget.la/";
// 缓存 5 分钟：改完 gift.json 推送后很快就能看到；只在打开设置面板时才拉取，不在后台定时联网
const PROMO_TTL_MS = 5 * 60000;
const PROMO_RETRY_MS = 5 * 60000;
/** 手动刷新的最短间隔（防止连点把镜像打爆） */
const PROMO_REFRESH_GAP_MS = 10000;
/** 礼物（轮播项）上限与单张图片大小上限 */
const MAX_PROMO_SLIDES = 8;
const MAX_PROMO_IMAGE_BYTES = 300 * 1024;
/**
 * 内置默认内容（在线 JSON 取不到时使用）：与 resources/promo/gift.json 的文字一致（赞助商 Apex）。
 * 不带图文轮播——在线 JSON 取不到时图片多半也下不来，直接显示文字卡片。
 */
const DEFAULT_PROMO = Object.freeze({
  v: 1, enabled: true, id: "default", platform: "Apex", package: "GPT-福利Luna", code: "",
  url: "https://apexapi.roixw.com/register?utm_source=antigravity-proxy&utm_medium=antigravity-proxy",
  title: { zh: "{platform} 赞助福利", en: "{platform} sponsor perk", ru: "Бонус от спонсора {platform}" },
  body: {
    zh: "新用户注册即送月付套餐，到期免费续期，专用于语义优化；注册后在「自定义接口」填入地址和 Key 即可使用。",
    en: "New users get a monthly plan, renewed free, for prompt optimization. Enter the API URL and key under Custom API.",
    ru: "Новым пользователям — месячный тариф с бесплатным продлением для оптимизации запросов. Адрес API и ключ укажите в «Свой API».",
  },
  button: { zh: "注册领取", en: "Sign up", ru: "Зарегистрироваться" },
});

/**
 * 在线活动内容校验：未知字段丢弃，文字限长，链接只接受不带账号的 https（页面不会拿到任意地址去打开）。
 * @param {any} raw @returns {any}
 */
function sanitizePromo(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  if (!r || r.v !== 1) return null;
  const s = (/** @type {any} */ v, /** @type {number} */ max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const map = (/** @type {any} */ v, /** @type {number} */ max) => {
    /** @type {Record<string, string>} */
    const out = {};
    if (v && typeof v === "object") for (const k of ["zh", "en", "ru"]) { const t = s(v[k], max); if (t) out[k] = t; }
    return out;
  };
  const until = s(r.until, 40);
  const expired = until && Number.isFinite(Date.parse(until)) && Date.parse(until) < Date.now();
  // 多个礼物（轮播）：每项 = 图片 + 标题（text）+ 可选说明（body，缺省用顶层 body）+ 链接；图片写 / 开头的仓库根路径、相对 gift.json 的路径或 https 地址（访问顺序见 promoSources）
  /** @type {{ image: string, text: Record<string, string>, body: Record<string, string>, url: string }[]} */
  const slides = [];
  if (Array.isArray(r.slides)) {
    for (const it of r.slides.slice(0, MAX_PROMO_SLIDES)) {
      if (!it || typeof it !== "object" || Array.isArray(it)) continue;
      const image = promoImageRef(s(it.image, 500));
      const text = map(it.text, 60), body = map(it.body, 200);
      if (!image && !Object.keys(text).length) continue;
      slides.push({ image, text, body, url: httpsUrl(s(it.url, 500)) });
    }
  }
  const iv = Number(r.interval);
  return {
    // hidden=true 与 enabled=false 等效：不显示礼物图标
    v: 1, enabled: r.enabled === true && r.hidden !== true && !expired, id: s(r.id, 60) || "default",
    platform: s(r.platform, 60), package: s(r.package, 80), url: httpsUrl(s(r.url, 500)), code: s(r.code, 80),
    title: map(r.title, 120), body: map(r.body, 600), button: map(r.button, 30),
    slides, interval: Number.isFinite(iv) ? Math.min(15, Math.max(3, Math.round(iv))) : 5,
  };
}

/** 只接受不带账号的 https 链接（页面不会拿到任意地址去打开） @param {string} v */
function httpsUrl(v) {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : "";
  } catch { return ""; }
}

/**
 * 礼物图片引用：https 地址；以 / 开头的仓库根路径（如 /img/sponsor/x.jpg）；或相对 gift.json 目录的路径。
 * 只允许 png / jpg / webp / gif，不允许 ..，不接受 svg（svg 可带脚本）。
 * @param {string} v @returns {string}
 */
function promoImageRef(v) {
  if (/^https:\/\//i.test(v)) return /\.svg(\?|#|$)/i.test(v) ? "" : httpsUrl(v);
  return /^\/?(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,150}\.(png|jpe?g|webp|gif)$/i.test(v) ? v : "";
}

/** 图片引用 → 完整地址：/ 开头按仓库根解析，其余相对路径按 gift.json 所在目录解析 @param {string} ref */
function promoImageUrl(ref) {
  if (/^https:\/\//i.test(ref)) return ref;
  if (ref.startsWith("/")) return REPO_RAW + ref.slice(1);
  return PROMO_RAW.slice(0, PROMO_RAW.lastIndexOf("/") + 1) + ref;
}

/**
 * 礼物内容与图片的访问顺序：经代理访问 raw（插件跟随 DLL 配置的代理，最快）→ wget.la 镜像（不走代理）→ 直接访问（不走代理）。
 * 没有代理（或优化设置选了直连）时跳过第一步；不是本仓库 raw 的 https 图片不走镜像。
 * @param {string} url @param {any} proxy
 * @returns {{ url: string, proxy: any }[]}
 */
function promoSources(url, proxy) {
  /** @type {{ url: string, proxy: any }[]} */
  const out = proxy ? [{ url, proxy }] : [];
  if (url.startsWith("https://raw.githubusercontent.com/")) out.push({ url: PROMO_MIRROR + url, proxy: null });
  out.push({ url, proxy: null });
  return out;
}

/** 按文件头识别图片格式（镜像返回的 Content-Type 不可靠）；不是图片返回 "" @param {Buffer} b */
function imageMime(b) {
  if (b.length > 8 && b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return "";
}

/** 进程退出时要同步执行的收尾（多个服务实例共用一个 exit 监听，避免监听器堆积） */
const EXIT_FLUSHERS = new Set();
let exitHooked = false;
/** @param {() => void} fn */
function onProcessExit(fn) {
  EXIT_FLUSHERS.add(fn);
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => { for (const f of EXIT_FLUSHERS) { try { f(); } catch { /* 退出阶段忽略 */ } } });
}

/** 页面回报的写入结果规整（只留排查需要的字段，防止页面塞入大数据） @param {any} b */
function sanitizeApply(b) {
  const r = b && typeof b === "object" ? b : {};
  const M = ["beforeinput", "insertText", "paste"];
  const R = ["ok", "noop", "caret", "other", "noSel"];
  const n = (/** @type {any} */ v) => (Number.isInteger(v) && v >= 0 ? Math.min(v, 10000000) : 0);
  return {
    ok: r.ok === true,
    how: M.includes(r.how) ? r.how : "",
    tries: (Array.isArray(r.tries) ? r.tries : []).slice(0, 6).filter((t) => t && M.includes(t.m) && R.includes(t.r)).map((t) => ({ m: t.m, r: t.r, b: n(t.b), a: n(t.a) })),
    restored: typeof r.restored === "boolean" ? r.restored : null,
    skip: r.skip === "changed" || r.skip === "rich" ? r.skip : "",
    at: Date.now(),
  };
}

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
 *   openUrl?: (url: string) => any,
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
  // 请求级日志（「请求事件」页）：按天保存每一次真实模型调用的请求与响应，供回溯排错；写入失败不影响优化
  const requestLog = RequestLog.createRequestLog({ home, log, now: deps.now });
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
  /**
   * 模型能力目录（第 2 条）：models.dev，缓存在 ~/.gemini/antigravity-proxy/model-catalog.json，72 小时刷新一次（走与自定义接口相同的代理设置）。
   * 没有 request（旧宿主 / 测试）时只读缓存，不联网。
   */
  const catalog = Catalog.createCatalog({
    file: path.join(home, ".gemini", "antigravity-proxy", "model-catalog.json"),
    fetcher: deps.request,
    proxy: () => proxyFor(load()),
    now: deps.now,
    log,
  });
  /** 查模型能力（失败按未收录） @param {string} model */
  const capsOf = (model) => { try { const r = catalog.lookup(model); return r ? r.caps : null; } catch { return null; } };
  /**
   * 模型提供者：主模型 + 回退链（第 1 条），共用一个计量器；思考参数按目录能力规划（第 2 条）。
   * @param {ReturnType<typeof sanitizeConfig>} cfg @param {any} ctx
   */
  const provider = (cfg, ctx) => Llm.createChainProvider(cfg, {
    home, hubPort: ctx.hubPort, composerModelLabel: ctx.composerModelLabel, request: deps.request, proxy: proxyFor(cfg), signal: ctx.signal,
    listHubs: deps.listHubs,
    modelCaps: capsOf,
    onSwitch: ctx.onSwitch,
    // 请求级日志：注入到模型层（不是全局单例），会话 ID 由本次优化传入（测试 / 试探时为空）
    requestLog, sessionId: ctx.sessionId, source,
    saveResolved: (r) => mutate((c) => { c.custom.resolved = r; }),
    saveBuiltinModel: (id) => mutate((c) => { if (!c.builtin.modelId) c.builtin.modelId = id; }),
  });
  /**
   * 等页面回报“写入输入框”结果再落盘的历史记录（第 4/5 条排查用）：runId → { rec, timer }。
   * 页面在 run 请求里声明 applyReport 才会等待；最多等 APPLY_WAIT_MS，超时照常写入；进程退出时同步写完。
   */
  const pendingHist = new Map();
  const APPLY_WAIT_MS = 60000;
  /** @param {string} id */
  const flushHist = (id) => {
    const p = pendingHist.get(id);
    if (!p) return;
    pendingHist.delete(id);
    clearTimeout(p.timer);
    history.record(p.rec);
  };
  const flushAll = () => { for (const id of [...pendingHist.keys()]) flushHist(id); };
  onProcessExit(flushAll);
  /**
   * 礼物活动缓存：成功后 5 分钟内不再请求；失败 5 分钟内不重试（期间用上次结果或内置默认）。
   * force（手动刷新）跳过缓存并清空图片缓存，但两次强制刷新至少间隔 PROMO_REFRESH_GAP_MS。
   */
  const promoState = { at: 0, tried: 0, forced: 0, /** @type {any} */ data: null };
  /** 图片缓存：图片引用 → data URL（只留当前活动用到的）；手动刷新时清空 */
  /** @type {Map<string, Promise<string>>} */
  const promoImgs = new Map();
  async function loadPromo(force = false) {
    const t = Date.now();
    if (force && t - promoState.forced >= PROMO_REFRESH_GAP_MS) {
      promoState.forced = t;
      promoState.at = 0;
      promoState.tried = 0;
      promoImgs.clear();
    }
    if (promoState.data && t - promoState.at < PROMO_TTL_MS) return promoState.data;
    if (deps.request && t - promoState.tried >= PROMO_RETRY_MS) {
      promoState.tried = t;
      // 代理 → wget.la → 直连（见 promoSources）
      for (const src of promoSources(PROMO_RAW, proxyFor(load()))) {
        try {
          const res = await /** @type {any} */ (deps.request)(src.url, { method: "GET", accept: "application/json", proxy: src.proxy, timeoutMs: 8000, maxBytes: 64 * 1024 });
          if (!res || res.status !== 200) continue;
          const p = sanitizePromo(JSON.parse(Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "")));
          if (p) {
            promoState.data = p;
            promoState.at = t;
            // 活动换了图片：丢掉不再用到的缓存
            const keep = new Set(p.slides.map((/** @type {any} */ x) => x.image));
            for (const k of [...promoImgs.keys()]) if (!keep.has(k)) promoImgs.delete(k);
            return p;
          }
        } catch { /* 换下一个地址 */ }
      }
    }
    return promoState.data || sanitizePromo(DEFAULT_PROMO);
  }
  /**
   * 下载一张礼物图片并转成 data URL（宿主页面的 CSP 允许 data:；访问顺序同 gift.json，不让页面直连图床）。
   * 只认 png / jpeg / gif / webp 文件头，超过 MAX_PROMO_IMAGE_BYTES 放弃；全部地址失败抛 notFound。
   * @param {string} ref
   */
  async function fetchPromoImage(ref) {
    if (!deps.request) throw optError("unsupported", "request");
    for (const src of promoSources(promoImageUrl(ref), proxyFor(load()))) {
      try {
        const res = await /** @type {any} */ (deps.request)(src.url, { method: "GET", accept: "image/*", proxy: src.proxy, timeoutMs: 8000, maxBytes: MAX_PROMO_IMAGE_BYTES });
        if (!res || res.status !== 200 || !Buffer.isBuffer(res.body)) continue;
        const mime = imageMime(res.body);
        if (mime) return `data:${mime};base64,${res.body.toString("base64")}`;
      } catch { /* 换下一个地址 */ }
    }
    throw optError("notFound", ref);
  }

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
    /**
     * 模型清单：source 未传时按已保存的来源。自定义接口的清单附带每个模型在 models.dev 里的能力（思考档位 / 能否关闭 / 上下文），
     * 并顺带在后台刷新到期的目录。
     * @param {{ hubPort?: number, source?: string, signal?: AbortSignal }} [o]
     */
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
    /**
     * 第三方模型能力（第 2 条）：models.dev 里的思考档位、能否关闭、上下文；目录到期时先刷新（最多等 refresh 完成）。
     * @param {{ model?: string, refresh?: boolean }} [o]
     */
    async modelInfo(o = {}) {
      const model = typeof o.model === "string" ? o.model.trim().slice(0, 200) : load().custom.model;
      let refreshed = "";
      try { refreshed = await catalog.refresh(Boolean(o.refresh)); } catch { refreshed = "failed"; }
      const hit = model ? catalog.lookup(model) : null;
      const st = catalog.status();
      return {
        model,
        found: Boolean(hit),
        approx: Boolean(hit && hit.approx),
        id: hit ? hit.caps.id : "",
        reasoning: Boolean(hit && hit.caps.reasoning),
        effort: hit ? hit.caps.effort : [],
        toggle: Boolean(hit && hit.caps.toggle),
        budget: hit ? hit.caps.budget : null,
        context: hit ? hit.caps.context : 0,
        output: hit ? hit.caps.output : 0,
        // 按当前配置会发送的思考参数（页面据此显示“默认 = high”）
        plan: hit ? Llm.planReasoning(load().custom.effort, hit.caps) : null,
        catalogAt: st.fetchedAt, catalogModels: st.models, refreshed,
      };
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
     * @param {{ mode?: string, input?: string, sessionId?: string, hubPort?: number, composerModelLabel?: string, pageRoots?: string[], applyReport?: boolean }} req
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
      // 降级回退时把“已切换到 xx 模型”当作一次连接信息推给页面（tap 在下面定义，先占位）
      /** @type {(ev: any) => void} */
      let tapRef = () => {};
      // 会话 ID 先归一（新对话为空）：请求级日志与用量归属都用它
      const sessionId = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/.test(String(req.sessionId || "")) ? String(req.sessionId) : "";
      const pv = provider(cfg, {
        hubPort: req.hubPort, composerModelLabel: req.composerModelLabel, signal, sessionId,
        onSwitch: (/** @type {any} */ sw) => tapRef({ type: "info", step: "connect", model: sw.info.label, thinking: sw.info.thinking, protocol: sw.info.protocol, fallback: { from: sw.from, code: sw.code } }),
      });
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
        // 判断：理解度、四项覆盖、缺口与停止原因（第 7 条），历史详情里据此显示“理解度 xx% · 停止原因”
        if (ev.kind === "judge") {
          const s = stepOf("search", ev.round);
          if (s) s.info.judge = { parsed: ev.parsed, sufficient: ev.sufficient, stop: ev.stop || "", confidence: ev.confidence ?? null, coverage: ev.coverage || null, gaps: ev.gaps || [], understanding: ev.understanding, keywords: ev.keywords };
          return;
        }
        // 逻辑会话（第 8 条）：同一次优化的全部调用共用的会话 ID、轮数与最终停止原因
        if (ev.kind === "conv") { rec.conv = { id: ev.id, turns: ev.turns, stop: ev.stop || "" }; return; }
        const s = stepOf(ev.kind, ev.kind === "search" ? ev.round : undefined);
        if (s) { const { kind, round, ...info } = ev; Object.assign(s.info, info); }
      };
      /** @param {any} ev */
      const tap = (ev) => {
        // 进度（已思考 / 已生成字数）只推给页面，不进历史
        if (ev.type === "progress") { emit(ev); return; }
        if (ev.type === "info" && ev.step === "connect" && ev.model) model = String(ev.model);
        // 降级回退：记进历史（从哪个模型、因为什么错误切到哪个模型）
        if (ev.type === "info" && ev.step === "connect" && ev.fallback) {
          rec.fallbacks = [...(rec.fallbacks || []), { from: String(ev.fallback.from || ""), to: String(ev.model || ""), code: String(ev.fallback.code || ""), at: Date.now() - tStart }];
        }
        if (ev.type === "step" && ev.step !== "project") rec.steps.push({ step: ev.step, ...(ev.step === "search" ? { round: ev.round } : {}), at: Date.now() - tStart, ms: 0, info: {} });
        if (ev.type === "info") {
          if (ev.step === "connect") { rec.model = String(ev.model || ""); rec.protocol = String(ev.protocol || ""); rec.thinking = ev.thinking === true; }
          const s = stepOf(ev.step, ev.step === "search" ? ev.round : undefined);
          if (s) { const { type, step, round, ...info } = ev; Object.assign(s.info, info); }
        }
        emit(ev.type === "done" ? { ...ev, runId } : ev);
      };
      tapRef = tap;
      /**
       * 收尾：补齐各步耗时、结果与用量后写入历史（写入失败只记日志）。
       * 成功且页面声明会回报写入结果时，先挂起等 /v1/optimizer/applied（最多 60 秒），回报到达后连同写入结果一起落盘。
       * @param {string} result @param {any} [err] @param {any} [r]
       */
      const writeHistory = (result, err, r) => {
        const end = Date.now() - tStart;
        for (let i = 1; i < rec.steps.length; i++) rec.steps[i].ms = (i + 1 < rec.steps.length ? rec.steps[i + 1].at : end) - rec.steps[i].at;
        const m = pv.meter;
        Object.assign(rec, {
          model: rec.model || model, result, code: err ? String(err.code || "internal") : "", detail: err ? String(err.detail || "").slice(0, 500) : "",
          ms: end, output: r ? r.result : "", rounds: r ? r.rounds : rec.steps.filter((s) => s.step === "search").length,
          hits: r ? r.hits : rec.steps.reduce((a, s) => a + (s.step === "search" && Number(s.info.count) ? Number(s.info.count) : 0), 0),
          usage: m ? { calls: m.calls, input: m.input, output: m.output, thinking: m.thinking, cache: m.cache, estimated: m.estimated, byModel: m.byModel || {} } : null,
        });
        if (result === "ok" && req.applyReport === true) {
          const timer = setTimeout(() => flushHist(runId), APPLY_WAIT_MS);
          if (typeof timer.unref === "function") timer.unref();
          pendingHist.set(runId, { rec, timer });
          return;
        }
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
    /**
     * 页面回报“写入输入框”的结果（第 4/5 条排查）：并入挂起的历史记录后立即落盘；已落盘或不认识的运行 ID 忽略。
     * @param {string} runId @param {any} rep
     */
    applied(runId, rep) {
      const p = typeof runId === "string" ? pendingHist.get(runId) : null;
      if (!p) return { recorded: false };
      p.rec.apply = sanitizeApply(rep);
      if (!p.rec.apply.ok) log("warn", `提示词优化结果未写入输入框：${p.rec.apply.skip || p.rec.apply.tries.map((/** @type {any} */ t) => `${t.m}=${t.r}`).join(" → ") || "—"}${p.rec.apply.restored === true ? "（已恢复原文）" : ""}`);
      flushHist(runId);
      return { recorded: true };
    },
    /**
     * 用量汇总（会话概览 / 额度与用量 / 监控概览）：本会话 + 今天 + 近 3 / 7 / 30 天区间，每段带按模型分组与按来源（内置 / 第三方）小计；
     * days > 0 时另给按天分桶。第三方模型按 models.dev 的官方公开价折算（只读本机缓存，到期时后台刷新），内置模型沿用价目表。
     * @param {{ sessionId?: string, prices?: any, days?: number }} q
     */
    usageSummary: (q) => book.summary({ ...q, catalogPrice: (/** @type {string} */ model) => { try { return catalog.price(model); } catch { return null; } } }),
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
    /** 礼物活动内容（第 3 条）：在线 JSON → 内置默认；页面只拿到校验后的字段 */
    /** 礼物活动；refresh=true 为面板上的手动刷新（跳过 5 分钟缓存，连点时 10 秒内只生效一次） @param {{ refresh?: boolean }} [o] */
    promo: (o) => loadPromo(Boolean(o && o.refresh)),
    /** 第 i 个礼物的图片（data URL）；同一张图并发请求只下载一次，失败不缓存 @param {number} i */
    async promoImage(i) {
      const p = await loadPromo();
      const s = p && Array.isArray(p.slides) ? p.slides[i] : null;
      if (!s || !s.image) throw optError("notFound", String(i));
      let job = promoImgs.get(s.image);
      if (!job) {
        job = fetchPromoImage(s.image);
        promoImgs.set(s.image, job);
        job.catch(() => promoImgs.delete(s.image));
      }
      return { image: await job };
    },
    /**
     * 打开领取链接：只打开宿主校验过的链接，不接受页面传入的地址。
     * 传 i 时打开第 i 个礼物的链接，否则打开活动本身的链接（旧版单活动）。
     * @param {{ i?: number }} [o]
     */
    async promoOpen(o) {
      const p = await loadPromo();
      const i = o && Number.isInteger(o.i) ? o.i : -1;
      const url = i >= 0 ? (p && p.slides && p.slides[i] ? p.slides[i].url : "") : (p ? p.url : "");
      if (!url) throw optError("noPromoUrl");
      if (!deps.openUrl) throw optError("unsupported", "openUrl");
      await deps.openUrl(url);
      return { opened: true };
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
    /** 请求事件：有记录的日期（新到旧，带条数与字节，最多 7 天） */
    requestLogDays: () => requestLog.days(),
    requestLogCoverage: () => requestLog.coverage(),
    /** 请求事件：某天的摘要列表（关键字在 model / host / sid / err / 响应正文 / 系统提示词里匹配，不返回正文） @param {string} date @param {any} [q] */
    requestLogList: (date, q) => requestLog.list(date, q),
    /** 请求事件：一条完整记录（含请求与响应正文）；日期或 id 非法、找不到时返回 null @param {string} date @param {string} id */
    requestLogItem: (date, id) => requestLog.item(date, id),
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
  judgeDecision,
  cleanFallback,
  sanitizeApply,
  sanitizePromo,
  DEFAULT_PROMO,
  PROMO_RAW,
  promoImageUrl,
  promoSources,
  imageMime,
  PROMO_TTL_MS,
  MAX_PROMO_IMAGE_BYTES,
  CONFIDENT,
  MIN_ROUND_CHARS,
  MAX_FALLBACK,
  runOptimize,
  createOptimizerService,
};
