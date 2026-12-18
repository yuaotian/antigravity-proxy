// @ts-check
"use strict";

/**
 * 提示词优化 · 模型层（单一职责：把“生成一段文本”统一成 connect / generate 两个动作，不关心流程与界面）。
 *
 * 两种模型来源：
 * - 内置（builtin）：调用本机 Antigravity 语言服务器的未公开 RPC（2026-12-02 实测，见 docs/prompt-optimizer.md）：
 *     GetCascadeModelConfigData  列出模型与思考等级（groupedModels：分组 → supportedThinkingLevels；modelId = 分组-等级）
 *     GetModelResponse           一次性生成 {prompt, model} → {response, usage?}；不流式、不产生会话记录、与聊天共用额度
 *                                （较新版本附带 usage 真实用量，旧版本没有时按字数估算）
 *     GetConversationMetadata    按会话 ID 取工作区绝对路径（供项目层使用）
 *   端口与令牌取自 ~/.gemini/antigravity/daemon/hub_<端口>.json（只在宿主进程内使用，绝不下发页面）。
 *   为兼容旧版语言服务器只发 prompt + model 两个字段，系统提示词拼进 prompt。
 * - 自定义（custom）：Chat Completions / Anthropic Messages / Responses 三种协议，“自适应”时并发试探并按最低延迟选择。
 *
 * 依赖注入：HTTP 请求函数（httpClient.request）由宿主传入，本模块在 IDE 与桌面插件两种部署布局下都不需要改引用路径。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { StringDecoder } = require("string_decoder");

/** 自定义接口支持的三种具体协议（auto 由试探决定） */
const PROTOCOLS = Object.freeze(["chat", "anthropic", "responses"]);
const LS_PATH = "/exa.language_server_pb.LanguageServerService/";
const MAX_LS_BYTES = 8 * 1024 * 1024;
const MAX_HTTP_BYTES = 8 * 1024 * 1024;
const TEST_PROMPT = "Reply with exactly: OK";
const BUILTIN_TIMEOUT_MS = 180000;

/**
 * 统一错误：code 为稳定标识（页面据此翻译），detail 为原始信息（截断，仅用于提示与日志）。
 * @param {string} code
 * @param {string} [detail]
 */
function optError(code, detail) {
  return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail: String(detail || "").slice(0, 300) });
}

/** 把底层网络错误映射成稳定错误码；已取消时一律视为 cancelled @param {any} e @param {AbortSignal} [signal] */
function mapNetError(e, signal) {
  if (signal && signal.aborted) return optError("cancelled");
  if (e && typeof e.code === "string" && e.detail !== undefined) return e; // 已是 optError
  const code = String((e && e.code) || "");
  if (code === "timeout" || code === "ETIMEDOUT") return optError("timeout", e && e.message);
  if (code === "aborted") return optError("cancelled");
  if (code === "insecure_url") return optError("badUrl", e && e.message);
  return optError("network", (e && e.message) || code);
}

// ============================================================
// 内置：本机语言服务器
// ============================================================

/** 进程是否存活（EPERM 表示存在但无权限，同样视为存活） @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {any} */ (e).code === "EPERM"; }
}

/**
 * 列出仍在运行的语言服务器登记（目录里大量是死进程残留，按 pid 过滤），按修改时间倒序。
 * @param {{ home?: string, alive?: (pid: number) => boolean }} [opts]
 * @returns {{ pid: number, httpPort: number, httpsPort: number, csrfToken: string, mtimeMs: number }[]}
 */
function listHubs(opts = {}) {
  const dir = path.join(opts.home || os.homedir(), ".gemini", "antigravity", "daemon");
  const alive = opts.alive || isPidAlive;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/^hub_\d+\.json$/.test(n)) continue;
    try {
      const file = path.join(dir, n);
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      const port = (v) => Number.isInteger(v) && v > 0 && v < 65536;
      if (!j || !Number.isInteger(j.pid) || !port(j.httpPort) || typeof j.csrfToken !== "string" || !j.csrfToken) continue;
      if (!alive(j.pid)) continue;
      out.push({ pid: j.pid, httpPort: j.httpPort, httpsPort: port(j.httpsPort) ? j.httpsPort : 0, csrfToken: j.csrfToken, mtimeMs: st.mtimeMs });
    } catch { /* 写入中或损坏的登记跳过 */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 选择与页面同源的语言服务器：按页面端口匹配 httpPort / httpsPort（IDE 聊天页与 2.40 起的客户端主界面走 http 端口，
 * 2.39 及更早的客户端主界面走 https 端口）；匹配不到时取最新的一个。
 * @param {ReturnType<typeof listHubs>} hubs @param {number} [pagePort]
 */
function pickHub(hubs, pagePort) {
  if (!hubs.length) return null;
  const p = Number(pagePort) || 0;
  return (p && hubs.find((h) => h.httpPort === p || h.httpsPort === p)) || hubs[0];
}

/**
 * 调用语言服务器 RPC（Connect 协议 JSON，回环直连，绝不走代理）。
 * @param {{ httpPort: number, csrfToken: string }} hub
 * @param {string} method
 * @param {any} body
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<any>}
 */
function lsCall(hub, method, body, opts = {}) {
  const signal = opts.signal;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(optError("cancelled"));
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: "127.0.0.1", port: hub.httpPort, method: "POST", path: LS_PATH + method, agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-codeium-csrf-token": hub.csrfToken, connection: "close" },
    }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_LS_BYTES) { req.destroy(optError("badResponse", "response too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* 非 JSON */ }
        if (res.statusCode === 200 && j) return resolve(j);
        const code = j && j.code === "unimplemented" ? "lsUnsupported" : "lsError";
        reject(optError(code, `${method} HTTP ${res.statusCode} ${(j && (j.message || j.code)) || ""}`.trim()));
      });
      res.on("error", (e) => reject(mapNetError(e, signal)));
    });
    const timer = setTimeout(() => req.destroy(optError("timeout", method)), opts.timeoutMs || 15000);
    const onAbort = () => req.destroy(optError("cancelled"));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => { clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); });
    req.on("error", (e) => {
      const code = /** @type {any} */ (e).code;
      // 端口不通：语言服务器已退出（登记文件残留）
      reject(code === "ECONNREFUSED" ? optError("noHub", e.message) : mapNetError(e, signal));
    });
    req.end(data);
  });
}

/**
 * 内置模型清单：按 groupedModels 分组（模型 + 思考等级）；旧版语言服务器没有分组时每个模型单独成组。
 * @param {any} data GetCascadeModelConfigData 的返回
 * @returns {{ id: string, name: string, levels: { id: string, label: string, configLabel: string, modelId: string, model: string, disabled: boolean, remaining: number | null }[] }[]}
 */
function parseBuiltinModels(data) {
  const configs = Array.isArray(data && data.clientModelConfigs) ? data.clientModelConfigs : [];
  /** @type {Map<string, any>} modelId → 配置 */
  const byId = new Map();
  for (const c of configs) {
    const model = c && c.modelOrAlias && typeof c.modelOrAlias.model === "string" ? c.modelOrAlias.model : "";
    const modelId = c && typeof c.modelId === "string" ? c.modelId : "";
    if (model && modelId) byId.set(modelId, { ...c, model });
  }
  const level = (c, id, label) => ({
    id, label, configLabel: String(c.label || ""), modelId: String(c.modelId), model: c.model, disabled: c.disabled === true,
    remaining: c.quotaInfo && typeof c.quotaInfo.remainingFraction === "number" ? c.quotaInfo.remainingFraction : null,
  });
  const grouped = data && data.groupedModels && typeof data.groupedModels === "object" ? data.groupedModels : null;
  const groups = [];
  if (grouped) {
    for (const [gid, g] of Object.entries(grouped)) {
      const levels = [];
      for (const t of Array.isArray(g && g.supportedThinkingLevels) ? g.supportedThinkingLevels : []) {
        const suffix = String((t && t.thinkingSuffix) || "");
        const c = byId.get(`${gid}-${suffix}`);
        if (c) levels.push(level(c, suffix, String((t && t.thinkingDisplayName) || suffix)));
      }
      if (levels.length) groups.push({ id: gid, name: String((g && g.displayName) || gid), levels });
    }
  }
  if (!groups.length) {
    for (const c of byId.values()) groups.push({ id: c.modelId, name: String(c.label || c.modelId), levels: [level(c, "", "")] });
  }
  return groups;
}

/** 在清单里找 modelId 对应的等级 @param {ReturnType<typeof parseBuiltinModels>} groups @param {string} modelId */
function findBuiltinLevel(groups, modelId) {
  for (const g of groups) for (const l of g.levels) if (l.modelId === modelId) return { group: g, level: l };
  return null;
}

/** 标签归一化：输入框按钮显示 “Gemini 4 Neon Extra High”，模型配置里是 “Gemini 4 Neon (XHigh)”，两者应视为同一个 @param {string} s */
const normLabel = (s) => String(s || "").toLowerCase().replace(/extra[\s-]*high/g, "xhigh").replace(/[^a-z0-9]+/g, "");

/** 按输入框模型按钮的文字找对应等级：先整体比较，再按“分组名 + 思考等级”比较 @param {ReturnType<typeof parseBuiltinModels>} groups @param {string} label */
function findBuiltinByLabel(groups, label) {
  const want = normLabel(label);
  if (!want) return null;
  for (const g of groups) for (const l of g.levels) if (normLabel(l.configLabel) === want) return { group: g, level: l };
  for (const g of groups) {
    const gn = normLabel(g.name);
    if (!gn || !want.startsWith(gn)) continue;
    const rest = want.slice(gn.length);
    const l = g.levels.find((x) => rest === normLabel(x.label) || rest === normLabel(x.id));
    if (l) return { group: g, level: l };
  }
  return null;
}

/** @param {{ httpPort: number, csrfToken: string }} hub @param {{ signal?: AbortSignal }} [opts] */
async function fetchBuiltinModels(hub, opts = {}) {
  return parseBuiltinModels(await lsCall(hub, "GetCascadeModelConfigData", {}, { timeoutMs: 15000, signal: opts.signal }));
}

// ============================================================
// 自定义接口：三种协议适配
// ============================================================

/**
 * 规范化 API 根地址：去掉末尾斜杠与误填的具体端点（/chat/completions、/responses、/messages、/models）。
 * @param {string} raw
 */
function normalizeRoot(raw) {
  const s = String(raw || "").trim();
  if (!/^https?:\/\//i.test(s)) throw optError("badUrl", s);
  let u;
  try { u = new URL(s); } catch { throw optError("badUrl", s); }
  const p = u.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|responses|messages|models)$/i, "");
  return `${u.protocol}//${u.host}${p}`;
}

/** 根地址不以 /v数字 结尾时，同时尝试补 /v1 的版本 @param {string} root */
function rootVariants(root) {
  return /\/v\d+[a-z0-9.]*$/i.test(new URL(root).pathname) ? [root] : [root, `${root}/v1`];
}

/** OpenAI 风格的 content 可能是字符串或分段数组 @param {any} c */
function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === "string" ? x : (x && typeof x.text === "string" ? x.text : ""))).join("");
  return "";
}

/** 部分模型（如 R1 类）把思考过程用 <think> 包在正文开头：剥掉并标记为思考模型 @param {{ text: string, thinking: boolean }} r */
function stripThink(r) {
  const m = /^\s*<think>[\s\S]*?<\/think>\s*/i.exec(r.text);
  return m ? { text: r.text.slice(m[0].length), thinking: true } : r;
}

/**
 * 用量口径与会话摘要一致：input 不含缓存命中，cache 单列；output 含思考，thinking 是其中的思考部分。
 * @typedef {{ input: number, output: number, thinking: number, cache: number }} Usage
 */
/** @param {any} v */
const tokNum = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
/** 构造用量：输入扣掉缓存命中（不出现负数）；全为 0 视为接口没给用量 @returns {Usage | null} */
function makeUsage(/** @type {any} */ total, /** @type {any} */ cache, /** @type {any} */ output, /** @type {any} */ thinking) {
  const c = tokNum(cache);
  const u = { input: Math.max(0, tokNum(total) - c), output: tokNum(output), thinking: tokNum(thinking), cache: c };
  return u.input + u.output + u.cache > 0 ? u : null;
}

/**
 * 内置模型的真实用量：较新的语言服务器在 GetModelResponse 里附带 usage（数字是字符串、0 值省略；2026-12 实测有
 * inputTokens / outputTokens / responseOutputTokens）。口径同会话摘要：inputTokens 不含缓存命中；outputTokens 含思考，
 * 与 responseOutputTokens（正文）之差记为思考。没有用量（旧版语言服务器）时返回 null，由调用方按字数估算。
 * @param {any} u @returns {Usage | null}
 */
function lsUsage(u) {
  if (!u || typeof u !== "object") return null;
  const out = tokNum(u.outputTokens);
  const resp = tokNum(u.responseOutputTokens);
  const cache = tokNum(u.cacheReadTokens);
  return makeUsage(tokNum(u.inputTokens) + cache, cache, out, resp && out > resp ? out - resp : 0);
}

/**
 * 按字数估算 Token（旧版语言服务器不返回内置模型用量；自定义接口没给 usage 时兜底）：中日韩字符约 1 字 1 token，其余约 4 字符 1 token。
 * @param {string} text
 */
function estimateTokens(text) {
  const s = String(text || "");
  // 假名、中日韩统一表意文字（含扩展 A）、韩文音节、兼容表意文字
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

/**
 * 一次生成的请求内容。messages 为多轮会话（第 8 条：深层优化的各次调用接在同一条消息链上），没有时按单条 prompt 处理；
 * stream 为流式（第 6 条：实时统计思考 / 生成字数）；reasoning 为按 models.dev 能力规划出的思考参数（第 2 条）。
 * @typedef {{ role: "user" | "assistant", content: string }} ChatMessage
 * @typedef {{ type: "toggle", on: boolean } | { type: "effort", value: string } | { type: "budget", value: number }} ReasoningPlan
 * @typedef {{ model: string, system: string, prompt?: string, messages?: ChatMessage[], maxTokens?: number, stream?: boolean, reasoning?: ReasoningPlan | null }} GenPayload
 */

/** 请求里的消息列表：多轮优先，否则单条 prompt @param {GenPayload} p @returns {ChatMessage[]} */
function payloadMessages(p) {
  if (Array.isArray(p.messages) && p.messages.length) {
    return p.messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content ?? "") }));
  }
  return [{ role: "user", content: String(p.prompt ?? "") }];
}

/** Anthropic 开启预算型思考时，max_tokens 必须大于思考预算 */
const ANTHROPIC_BASE_MAX_TOKENS = 8192;

/**
 * 思考参数 → 各协议的请求字段（与 promptfmt codec 的实测映射一致；只发送目录声明支持的形式，严格接口遇到不认识的参数会 400）：
 * - chat：开关型 thinking.type、档位型 reasoning_effort；
 * - anthropic：只发预算型 thinking.budget_tokens（开关 / 档位不发，交给模型默认）；
 * - responses：档位型 reasoning.effort。
 * @param {string} protocol @param {ReasoningPlan | null | undefined} r
 */
function reasoningBody(protocol, r) {
  if (!r) return {};
  if (protocol === "chat") {
    if (r.type === "toggle") return { thinking: { type: r.on ? "enabled" : "disabled" } };
    if (r.type === "effort") return { reasoning_effort: r.value };
  }
  if (protocol === "anthropic" && r.type === "budget") return { thinking: { type: "enabled", budget_tokens: r.value } };
  if (protocol === "responses" && r.type === "effort") return { reasoning: { effort: r.value } };
  return {};
}

const ADAPTERS = {
  chat: {
    path: "/chat/completions",
    /** @param {string} key */
    headers: (key) => (key ? { authorization: `Bearer ${key}` } : {}),
    /** @param {GenPayload} p */
    body: (p) => ({
      model: p.model,
      messages: [...(p.system ? [{ role: "system", content: p.system }] : []), ...payloadMessages(p)],
      stream: Boolean(p.stream),
      // 流式时要求最后一块带用量
      ...(p.stream ? { stream_options: { include_usage: true } } : {}),
      ...(p.maxTokens ? { max_tokens: p.maxTokens } : {}),
      ...reasoningBody("chat", p.reasoning),
    }),
    /** @param {any} j */
    parse: (j) => {
      const m = j && Array.isArray(j.choices) && j.choices[0] ? j.choices[0].message : null;
      const details = j && j.usage && j.usage.completion_tokens_details;
      return { text: contentText(m && m.content), thinking: Boolean(m && (m.reasoning_content || m.reasoning)) || Number(details && details.reasoning_tokens) > 0 };
    },
    /** 用量：prompt_tokens 含缓存命中（OpenAI 的 prompt_tokens_details.cached_tokens，DeepSeek 的 prompt_cache_hit_tokens） @param {any} j */
    usage: (j) => {
      const u = (j && j.usage) || {};
      const cache = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) ?? u.prompt_cache_hit_tokens ?? u.cached_tokens;
      return makeUsage(u.prompt_tokens, cache, u.completion_tokens, u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens);
    },
  },
  anthropic: {
    path: "/messages",
    /** @param {string} key */
    headers: (key) => ({ ...(key ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01" }),
    /** @param {GenPayload} p */
    body: (p) => {
      const think = reasoningBody("anthropic", p.reasoning);
      const budget = p.reasoning && p.reasoning.type === "budget" ? p.reasoning.value : 0;
      return {
        model: p.model,
        max_tokens: (p.maxTokens || ANTHROPIC_BASE_MAX_TOKENS) + budget,
        ...(p.system ? { system: p.system } : {}),
        messages: payloadMessages(p),
        ...(p.stream ? { stream: true } : {}),
        ...think,
      };
    },
    /** @param {any} j */
    parse: (j) => {
      const blocks = j && Array.isArray(j.content) ? j.content : [];
      return {
        text: blocks.filter((b) => b && b.type === "text").map((b) => String(b.text || "")).join(""),
        thinking: blocks.some((b) => b && /thinking/.test(String(b.type))),
      };
    },
    /** 用量：input_tokens 不含缓存；缓存写入按输入计，缓存读取单列；Anthropic 不单独给思考 token @param {any} j */
    usage: (j) => {
      const u = (j && j.usage) || {};
      const read = tokNum(u.cache_read_input_tokens);
      return makeUsage(tokNum(u.input_tokens) + tokNum(u.cache_creation_input_tokens) + read, read, u.output_tokens, 0);
    },
  },
  responses: {
    path: "/responses",
    /** @param {string} key */
    headers: (key) => (key ? { authorization: `Bearer ${key}` } : {}),
    /** @param {GenPayload} p */
    body: (p) => {
      const msgs = payloadMessages(p);
      return {
        model: p.model,
        // 单条消息保持字符串写法（与旧版一致）；多轮会话用消息数组
        input: msgs.length === 1 ? msgs[0].content : msgs,
        ...(p.system ? { instructions: p.system } : {}),
        ...(p.maxTokens ? { max_output_tokens: p.maxTokens } : {}),
        ...(p.stream ? { stream: true } : {}),
        ...reasoningBody("responses", p.reasoning),
      };
    },
    /** @param {any} j */
    parse: (j) => {
      const out = j && Array.isArray(j.output) ? j.output : [];
      let text = j && typeof j.output_text === "string" ? j.output_text : "";
      if (!text) {
        text = out.filter((o) => o && o.type === "message")
          .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
          .filter((c) => c && (c.type === "output_text" || c.type === "text"))
          .map((c) => String(c.text || "")).join("");
      }
      const details = j && j.usage && j.usage.output_tokens_details;
      return { text, thinking: out.some((o) => o && o.type === "reasoning") || Number(details && details.reasoning_tokens) > 0 };
    },
    /** 用量：input_tokens 含缓存命中（input_tokens_details.cached_tokens） @param {any} j */
    usage: (j) => {
      const u = (j && j.usage) || {};
      return makeUsage(u.input_tokens, u.input_tokens_details && u.input_tokens_details.cached_tokens, u.output_tokens, u.output_tokens_details && u.output_tokens_details.reasoning_tokens);
    },
  },
};

/** 从错误响应体里取可读信息 @param {any} j @param {string} raw */
function errorMessage(j, raw) {
  const e = j && (j.error || j);
  const msg = e && (typeof e === "string" ? e : (e.message || e.detail || e.msg));
  return String(msg || raw || "").replace(/\s+/g, " ").slice(0, 300);
}

/** HTTP 状态码 → 稳定错误码 @param {number} status @param {any} j @param {string} raw */
function httpError(status, j, raw) {
  const code = status === 401 || status === 403 ? "auth" : status === 404 ? "notFound" : status === 429 ? "rateLimited" : status >= 400 ? "http" : "badResponse";
  // 带上状态码：400 / 422 时调用方会去掉流式与思考参数重试一次
  return Object.assign(optError(code, `HTTP ${status} ${errorMessage(j, raw)}`.trim()), { status });
}

/** 结束原因里表示「输出没写完」的取值（max_tokens / 长度上限 / 内容过滤 / Responses 的 incomplete） */
const TRUNCATED_STOPS = new Set(["length", "max_tokens", "max_output_tokens", "content_filter", "incomplete"]);

/** 流里的错误事件（三种协议通用）：Chat 中转的 {"error":…}、Anthropic 的 type=error、Responses 的 response.failed / error @param {any} j */
function streamError(j) {
  const t = String(j.type || "");
  if (!(j.error || t === "error" || t === "response.failed")) return "";
  const e = j.error || (j.response && j.response.error) || {};
  return String((e && (e.message || e.type || e.code)) || t || "error").slice(0, 300);
}

/** 本条事件携带的结束原因（没有则返回 ""） @param {string} protocol @param {any} j */
function streamStop(protocol, j) {
  if (protocol === "chat") {
    const c = Array.isArray(j.choices) && j.choices[0];
    return c && c.finish_reason ? String(c.finish_reason) : "";
  }
  if (protocol === "anthropic") return j.type === "message_delta" && j.delta && j.delta.stop_reason ? String(j.delta.stop_reason) : "";
  if (j.type === "response.incomplete") return "incomplete";
  return "";
}

/** 非流式响应的结束原因（与 streamStop 同口径） @param {string} protocol @param {any} j */
function bodyStop(protocol, j) {
  if (!j || typeof j !== "object") return "";
  if (protocol === "chat") { const c = Array.isArray(j.choices) && j.choices[0]; return c && c.finish_reason ? String(c.finish_reason) : ""; }
  if (protocol === "anthropic") return j.stop_reason ? String(j.stop_reason) : "";
  return j.status === "incomplete" ? "incomplete" : "";
}

/** 日志里的协议名（与 request-log 的字段约定一致：chat 记 openai，其余同名） @param {string} protocol */
function wireProtocol(protocol) {
  return protocol === "chat" ? "openai" : protocol === "anthropic" ? "anthropic" : protocol === "responses" ? "responses" : "openai";
}

/** 接口主机名（不含端口、路径与查询；解析不了返回空串） @param {string} url */
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^\[|\]$/g, ""); } catch { return ""; }
}

/**
 * 请求级日志（「请求事件」页）：包住一次真实的模型调用，成功、失败都记一条。
 * 日志对象由宿主注入（不是全局单例）；没有注入或写入失败时一律静默，绝不影响优化本身。
 * @param {any} ctx { requestLog, sid, src, provider, conv, turn }
 * @param {{ protocol: string, host: string, model: string, system?: string, messages?: ChatMessage[] }} meta
 * @returns {{ end: (r: { status?: number, ok: boolean, err?: string, body?: string, text?: string, truncated?: boolean, sse?: any, usage?: any, system?: string, messages?: any[] }) => void } | null}
 */
function startRequestLog(ctx, meta) {
  const book = ctx && ctx.requestLog;
  if (!book || typeof book.append !== "function") return null;
  const at = Date.now();
  const id = crypto.randomBytes(8).toString("hex");
  let closed = false;
  return {
    /** 只写一次（同一次调用里先成功后抛错的路径不会写两条） */
    end(r) {
      if (closed) return;
      closed = true;
      try {
        const hasRes = r.text !== undefined || r.sse !== undefined;
        book.append({
          id, at, endAt: Date.now(),
          sid: String(ctx.sid || ""),
          src: ctx.src === "client" ? "client" : "ide",
          kind: "optimizer",
          provider: ctx.provider === "builtin" ? "builtin" : "custom",
          model: String(meta.model || ""),
          protocol: meta.protocol,
          host: String(meta.host || ""),
          status: Number(r.status) || 0,
          ok: r.ok === true,
          err: String(r.err || ""),
          req: {
            system: r.system !== undefined ? r.system : (meta.system || ""),
            messages: r.messages !== undefined ? r.messages : (meta.messages || []),
            body: String(r.body || ""),
          },
          res: hasRes ? { text: String(r.text || ""), truncated: r.truncated === true, sse: r.sse || null } : null,
          usage: r.usage || null,
          conv: String(ctx.conv || ""),
          turn: Number(ctx.turn) || 0,
        });
      } catch { /* 日志失败不影响优化 */ }
    },
  };
}

/**
 * SSE 增量解析（第 6 条：流式统计思考 / 生成字数；与 promptfmt codec 实测的三种格式一致）：
 * - chat：choices[0].delta.content / reasoning_content | reasoning，最后一块带 usage（stream_options.include_usage）；
 * - anthropic：content_block_delta 的 text_delta / thinking_delta，用量在 message_start 与 message_delta；
 * - responses：response.output_text.delta、response.reasoning(_summary)_text.delta，用量在 response.completed。
 * @param {string} protocol
 * @param {(s: { text: string, think: string }) => void} [onDelta] 每收到正文或思考增量回调一次（累计值）
 */
function createSseReader(protocol, onDelta) {
  const dec = new StringDecoder("utf8");
  let buf = "";
  let fed = false;
  // stop：结束原因（length / max_tokens / incomplete 等表示被截断）；failed：流里的错误事件（中转上游出错时常以 200 结束流）
  // sse：请求级日志用的统计（事件数、首 / 末事件时间、是否收到 [DONE]；未逐块喂入时整体解析，时间会挤在一起）
  const out = { text: "", think: "", thinking: false, /** @type {Usage | null} */ usage: null, stop: "", failed: "", sse: { events: 0, firstAt: 0, lastAt: 0, done: false } };
  /** @type {any} */ let aStart = null;
  /** @type {any} */ let aOut = null;
  /** @param {string} data */
  const handle = (data) => {
    if (!data) return;
    const at = Date.now();
    out.sse.events += 1;
    if (!out.sse.firstAt) out.sse.firstAt = at;
    out.sse.lastAt = at;
    if (data === "[DONE]") { out.sse.done = true; return; }
    /** @type {any} */ let j;
    try { j = JSON.parse(data); } catch { return; }
    if (!j || typeof j !== "object") return;
    const failed = streamError(j);
    if (failed) { out.failed = failed; return; }
    const stop = streamStop(protocol, j);
    if (stop) out.stop = stop;
    let dt = "";
    let dk = "";
    if (protocol === "chat") {
      const d = (Array.isArray(j.choices) && j.choices[0] && j.choices[0].delta) || {};
      dt = contentText(d.content);
      dk = typeof d.reasoning_content === "string" ? d.reasoning_content : typeof d.reasoning === "string" ? d.reasoning : "";
      if (j.usage) out.usage = ADAPTERS.chat.usage(j);
      if (j.usage && Number(j.usage.completion_tokens_details && j.usage.completion_tokens_details.reasoning_tokens) > 0) out.thinking = true;
    } else if (protocol === "anthropic") {
      if (j.type === "message_start" && j.message && j.message.usage) aStart = j.message.usage;
      if (j.type === "message_delta" && j.usage) aOut = j.usage;
      if (j.type === "content_block_start" && j.content_block && /thinking/.test(String(j.content_block.type))) out.thinking = true;
      if (j.type === "content_block_delta" && j.delta) {
        if (j.delta.type === "text_delta") dt = String(j.delta.text || "");
        else if (j.delta.type === "thinking_delta") dk = String(j.delta.thinking || "");
      }
    } else {
      if (j.type === "response.output_text.delta") dt = String(j.delta || "");
      else if (/^response\.reasoning(_summary)?_text\.delta$/.test(String(j.type))) dk = String(j.delta || "");
      else if (j.type === "response.completed" && j.response) {
        out.usage = ADAPTERS.responses.usage(j.response);
        if (Array.isArray(j.response.output) && j.response.output.some((/** @type {any} */ o) => o && o.type === "reasoning")) out.thinking = true;
      }
    }
    if (dt) out.text += dt;
    if (dk) { out.think += dk; out.thinking = true; }
    if ((dt || dk) && onDelta) { try { onDelta({ text: out.text, think: out.think }); } catch { /* 进度回调失败不影响生成 */ } }
  };
  /** @param {string} s */
  const feed = (s) => {
    buf += s;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.startsWith("data:")) handle(line.slice(5).trim());
    }
  };
  return {
    /** @param {Buffer} chunk */
    push(chunk) { fed = true; feed(dec.write(chunk)); },
    /** 结束：没收到增量（被压缩或宿主不支持 onChunk）时整体解析一遍 @param {string} raw */
    finish(raw) {
      if (!fed) feed(raw);
      else feed(dec.end());
      feed("\n");
      if (protocol === "anthropic" && (aStart || aOut)) out.usage = ADAPTERS.anthropic.usage({ usage: { ...(aStart || {}), output_tokens: (aOut && aOut.output_tokens) || (aStart && aStart.output_tokens) || 0 } });
      return out;
    },
  };
}

/** 响应是否为 SSE（服务端可能忽略 stream 参数直接回 JSON） @param {any} res @param {string} raw */
function isSseResponse(res, raw) {
  const ct = String((res && res.headers && res.headers["content-type"]) || "").toLowerCase();
  return ct.includes("event-stream") || /^\s*(event|data):/.test(raw.slice(0, 200));
}

/** 回环地址不走代理（本机 Ollama / LM Studio 等） @param {string} url */
function isLoopbackUrl(url) {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "::1" || /^127\./.test(h);
  } catch { return false; }
}

/**
 * @typedef {{ url: string, apiKey: string, protocol: string, model: string, thinking: string, timeoutSec: number, resolved: any }} CustomConfig
 * @typedef {{ request: (url: string, opts: any) => Promise<{ status: number, body: Buffer }>, proxy: any }} CustomDeps
 */

/**
 * 按指定协议与根地址发一次生成请求。
 * 传入 onDelta 时走流式（SSE）并逐块回调累计的正文 / 思考；带了流式或思考参数而接口以 400 / 422 拒绝时，
 * 去掉这些附加参数重试一次（中转不支持流式或思考参数时不卡流程）。
 * @param {{ protocol: string, root: string }} target
 * @param {CustomConfig} cfg
 * @param {GenPayload} payload
 * @param {CustomDeps} deps
 * @param {{ timeoutMs: number, signal?: AbortSignal, onDelta?: (s: { text: string, think: string }) => void, strict?: boolean, logCtx?: any }} opts strict：生成提示词的调用（被截断时报 truncated；试探 / 测试连接不开）；logCtx：请求级日志上下文（随重试原样传下去）
 */
async function customGenerate(target, cfg, payload, deps, opts) {
  const a = ADAPTERS[/** @type {keyof typeof ADAPTERS} */ (target.protocol)];
  if (!a) throw optError("badProtocol", target.protocol);
  const stream = typeof opts.onDelta === "function";
  try {
    return await customOnce(target, cfg, { ...payload, stream }, deps, opts);
  } catch (e) {
    const status = /** @type {any} */ (e).status;
    if (!(stream || payload.reasoning) || !(status === 400 || status === 422)) throw e;
    // degraded：去掉流式与思考参数后才成功——调用方据此在本次运行里不再发这两项（免得每次调用都先失败一次）
    return { ...(await customOnce(target, cfg, { ...payload, stream: false, reasoning: null }, deps, { ...opts, onDelta: undefined })), degraded: true };
  }
}

/**
 * 发一次请求并解析（流式 / 非流式）。
 * @param {{ protocol: string, root: string }} target @param {CustomConfig} cfg @param {GenPayload} payload @param {CustomDeps} deps
 * @param {{ timeoutMs: number, signal?: AbortSignal, onDelta?: (s: { text: string, think: string }) => void, strict?: boolean, logCtx?: any }} opts strict：生成提示词的调用（被截断时报 truncated；试探 / 测试连接不开）；logCtx：请求级日志上下文
 */
async function customOnce(target, cfg, payload, deps, opts) {
  const a = ADAPTERS[/** @type {keyof typeof ADAPTERS} */ (target.protocol)];
  const url = target.root + a.path;
  const sse = payload.stream ? createSseReader(target.protocol, opts.onDelta) : null;
  // 请求体先序列化：既用于发送，也写进请求级日志（请求头一律不记，Key 不会落盘）
  const bodyText = JSON.stringify(a.body(payload));
  const rec = startRequestLog(opts.logCtx, { protocol: wireProtocol(target.protocol), host: hostOf(url), model: payload.model, system: payload.system || "", messages: payloadMessages(payload) });
  /** 首个数据块的到达时间（首字节时间；宿主不支持 onChunk 时为 0，日志回落到首个 SSE 事件时间） */
  let firstByteAt = 0;
  /** SSE 统计：首事件时间取真正的首字节时间 */
  const sseStats = (/** @type {any} */ s) => (s ? { ...s, firstAt: firstByteAt || s.firstAt } : s);
  let res;
  try {
    res = await deps.request(url, {
      method: "POST",
      body: bodyText,
      headers: { "content-type": "application/json", ...a.headers(cfg.apiKey) },
      accept: sse ? "text/event-stream" : "application/json",
      proxy: isLoopbackUrl(url) ? null : deps.proxy,
      timeoutMs: opts.timeoutMs,
      allowHttp: true,
      maxBytes: MAX_HTTP_BYTES,
      signal: opts.signal,
      // 流式：每收到一块就交给 SSE 解析（宿主 httpClient 支持 onChunk；不支持时在结束后整体解析）
      ...(sse ? { onChunk: (/** @type {Buffer} */ c) => { if (!firstByteAt) firstByteAt = Date.now(); sse.push(c); } } : {}),
    });
  } catch (e) {
    const err = mapNetError(e, opts.signal);
    if (rec) rec.end({ status: 0, ok: false, err: err.code, body: bodyText });
    throw err;
  }
  const raw = res.body.toString("utf8");
  if (sse && res.status < 400 && isSseResponse(res, raw)) {
    const s = sse.finish(raw);
    // 流里带了错误事件：即使已有部分正文也按失败处理（不能把半截结果写进输入框；配了回退链会换模型）
    if (s.failed) {
      if (rec) rec.end({ status: res.status, ok: false, err: "http", body: bodyText, text: s.text, sse: sseStats(s.sse), usage: s.usage });
      throw optError("http", s.failed);
    }
    const r = stripThink({ text: s.text, thinking: s.thinking });
    const cut = TRUNCATED_STOPS.has(s.stop);
    if (!r.text.trim()) {
      if (rec) rec.end({ status: res.status, ok: false, err: "emptyResult", body: bodyText, text: r.text, sse: sseStats(s.sse), usage: s.usage });
      throw optError("emptyResult", raw.slice(0, 200));
    }
    if (opts.strict && cut) {
      if (rec) rec.end({ status: res.status, ok: false, err: "truncated", body: bodyText, text: r.text, sse: sseStats(s.sse), usage: s.usage, truncated: true });
      throw optError("truncated", s.stop);
    }
    if (rec) rec.end({ status: res.status, ok: true, body: bodyText, text: r.text, sse: sseStats(s.sse), usage: s.usage, truncated: cut });
    return { ...r, usage: s.usage };
  }
  let j = null;
  try { j = JSON.parse(raw); } catch { /* 非 JSON */ }
  if (res.status >= 400 || !j) {
    const err = httpError(res.status, j, raw);
    // 错误响应体是排查的关键信息（写日志时脱敏并限长）
    if (rec) rec.end({ status: res.status, ok: false, err: err.code, body: bodyText, text: raw.slice(0, 4000) });
    throw err;
  }
  const r = stripThink(a.parse(j));
  const usage = a.usage(j);
  const stop = bodyStop(target.protocol, j);
  const cut = TRUNCATED_STOPS.has(stop);
  if (!r.text.trim()) {
    if (rec) rec.end({ status: res.status, ok: false, err: "emptyResult", body: bodyText, text: r.text, usage });
    throw optError("emptyResult", raw.slice(0, 200));
  }
  if (opts.strict && cut) {
    if (rec) rec.end({ status: res.status, ok: false, err: "truncated", body: bodyText, text: r.text, usage, truncated: true });
    throw optError("truncated", stop);
  }
  if (rec) rec.end({ status: res.status, ok: true, body: bodyText, text: r.text, usage, truncated: cut });
  // 附上接口返回的用量（没给时为 null，由调用方按字数估算）
  return { ...r, usage };
}

/** 配置指纹：URL / 协议 / 模型 / Key 任一变化都使缓存的试探结果失效（只存哈希，不存明文） @param {CustomConfig} cfg */
function customFingerprint(cfg) {
  return crypto.createHash("sha256").update([cfg.url, cfg.protocol, cfg.model, cfg.apiKey].join("\n")).digest("hex").slice(0, 16);
}

/**
 * 自适应试探：所选协议（auto 为三种）× 根地址变体并发发送最小请求，成功者中取最低延迟。
 * @param {CustomConfig} cfg @param {CustomDeps} deps @param {{ signal?: AbortSignal, logCtx?: any }} [opts]
 */
async function probeCustom(cfg, deps, opts = {}) {
  if (!cfg.model) throw optError("noModel");
  const roots = rootVariants(normalizeRoot(cfg.url));
  const protos = cfg.protocol === "auto" ? PROTOCOLS : [cfg.protocol];
  const timeoutMs = Math.min(Math.max(5, Number(cfg.timeoutSec) || 120), 30) * 1000;
  const tasks = [];
  for (const protocol of protos) for (const root of roots) tasks.push({ protocol, root });
  const results = await Promise.all(tasks.map(async (t) => {
    const t0 = Date.now();
    try {
      const r = await customGenerate(t, cfg, { model: cfg.model, system: "", prompt: TEST_PROMPT, maxTokens: t.protocol === "anthropic" ? 256 : 0 }, deps, { timeoutMs, signal: opts.signal, logCtx: opts.logCtx });
      // 试探也会消耗 Token：带上用量，运行中的首次试探计入本次优化的消耗
      return { ...t, ok: true, latencyMs: Date.now() - t0, thinking: r.thinking, code: "", detail: "", usage: r.usage || estimateUsage(TEST_PROMPT, r.text), est: !r.usage };
    } catch (e) {
      const err = /** @type {any} */ (e);
      return { ...t, ok: false, latencyMs: Date.now() - t0, thinking: false, code: String(err.code || "network"), detail: String(err.detail || ""), usage: null, est: false };
    }
  }));
  if (opts.signal && opts.signal.aborted) throw optError("cancelled");
  const fastest = results.filter((x) => x.ok).sort((a, b) => a.latencyMs - b.latencyMs)[0] || null;
  // 是否思考模型是模型本身的属性：混合推理模型有的请求会思考、有的不会（2026-12-03 第三方 DeepSeek 实测），任一成功请求判定为思考即算
  const best = fastest ? { ...fastest, thinking: results.some((x) => x.ok && x.thinking) } : null;
  return { results, best };
}

/** 按字数估算一次调用的用量 @param {string} prompt @param {string} reply @returns {Usage} */
function estimateUsage(prompt, reply) {
  return { input: estimateTokens(prompt), output: estimateTokens(reply), thinking: 0, cache: 0 };
}

/**
 * @typedef {{ calls: number, input: number, output: number, thinking: number, cache: number, est: boolean, pv?: "builtin" | "custom" }} ModelPart
 * @typedef {{ calls: number, input: number, output: number, thinking: number, cache: number, estimated: boolean, byModel: Record<string, ModelPart>, add: (u: Usage | null, est: boolean, model?: string, pv?: "builtin" | "custom") => void }} Meter
 */
/**
 * 计量器：累计一次运行的全部模型调用；只要有一次是估算的，整体就标记为估算。
 * byModel 按模型分开累计（降级回退时一次运行会用到多个模型，「模型消耗占比」按实际模型记账）；
 * pv 记该模型来自内置（builtin）还是第三方（custom）：回退链可能内置与第三方混用，用量与费用要分开算。
 * @returns {Meter}
 */
function createMeter() {
  return {
    calls: 0, input: 0, output: 0, thinking: 0, cache: 0, estimated: false,
    byModel: {},
    add(u, est, model, pv) {
      this.calls += 1;
      const k = String(model || "").slice(0, 120);
      const b = k ? (this.byModel[k] = this.byModel[k] || { calls: 0, input: 0, output: 0, thinking: 0, cache: 0, est: false }) : null;
      if (b) b.calls += 1;
      // 来源只记第一次见到的（同一模型名不会同时出现在内置与第三方两条链上）
      if (b && !b.pv && (pv === "builtin" || pv === "custom")) b.pv = pv;
      if (!u) return;
      this.input += u.input; this.output += u.output; this.thinking += u.thinking; this.cache += u.cache;
      if (b) { b.input += u.input; b.output += u.output; b.thinking += u.thinking; b.cache += u.cache; }
      if (est) { this.estimated = true; if (b) b.est = true; }
    },
  };
}

/**
 * 按 models.dev 的模型能力与配置的思考等级，规划要发送的思考参数（第 2 条；规则与 promptfmt plan_reasoning 一致，只是默认档改为 high）。
 * - 目录未收录或不是推理模型：不发送（严格接口遇到不认识的参数会 400）；
 * - off：有开关 → 关闭；有档位 → 取最低档（none > minimal > low > 第一个）；只有预算 → 不发送；
 * - 具体档位：目录列出了该档位才发送；
 * - 默认（空）/ on：有档位以 high 为主（没有 high 取最高档）；只有开关 → 打开；只有预算 → 8192（受目录上下限约束）。
 * @param {string} level @param {any} caps 精简后的模型能力（见 model-catalog.js）
 * @returns {ReasoningPlan | null}
 */
function planReasoning(level, caps) {
  if (!caps || !caps.reasoning) return null;
  const effort = Array.isArray(caps.effort) && caps.effort.length ? caps.effort.map(String) : null;
  const toggle = caps.toggle === true;
  const budget = caps.budget && typeof caps.budget === "object" ? caps.budget : null;
  const lv = String(level || "");
  if (lv === "off") {
    if (toggle) return { type: "toggle", on: false };
    if (effort) return { type: "effort", value: ["none", "minimal", "low"].find((v) => effort.includes(v)) || effort[0] };
    return null;
  }
  if (lv && lv !== "on") return effort && effort.includes(lv) ? { type: "effort", value: lv } : null;
  if (effort) {
    const real = effort.filter((v) => v !== "none");
    return { type: "effort", value: effort.includes("high") ? "high" : (real[real.length - 1] || effort[effort.length - 1]) };
  }
  if (toggle) return { type: "toggle", on: true };
  if (budget) {
    const min = Number(budget.min) || 0;
    const max = Number(budget.max) || Infinity;
    return { type: "budget", value: Math.min(max, Math.max(8192, min)) };
  }
  return null;
}

/** 思考参数是否意味着“在思考” @param {ReasoningPlan | null} r */
const planThinks = (r) => Boolean(r && (r.type === "toggle" ? r.on : r.type === "effort" ? r.value !== "none" : true));

/**
 * 内置接口只收一个 prompt：把同一会话的多轮往来按顺序序列化进去（第 8 条：语义上仍是同一会话，模型能看到自己之前的回复）。
 * 只有一条消息时与旧版完全相同（系统提示词 + 空行 + 正文）。
 * @param {string} system @param {ChatMessage[]} messages
 */
function serializeConversation(system, messages) {
  const head = system ? `${system}\n\n` : "";
  if (messages.length <= 1) return `${head}${messages[0] ? messages[0].content : ""}`;
  let n = 0;
  const turns = messages.map((m) => {
    if (m.role === "user") n += 1;
    return `<turn role="${m.role === "assistant" ? "assistant" : "user"}" n="${n}">\n${m.content}\n</turn>`;
  });
  return `${head}以下是本次优化会话的全部往来（按时间顺序，assistant 为你之前的回复）。基于全部往来，只回应最后一条 user 消息：\n\n${turns.join("\n\n")}`;
}

/** /models 确认过的配置指纹 → 时间（进程内；30 分钟内同一配置不再重复确认） */
const MODELS_CHECKED = new Map();
const MODELS_CHECK_TTL_MS = 30 * 60000;

/**
 * 拉取模型列表：先按 Bearer（OpenAI 风格），401/404 时再按 Anthropic 头重试；每个根地址变体依次尝试。
 * @param {CustomConfig} cfg @param {CustomDeps} deps @param {{ signal?: AbortSignal, roots?: string[], timeoutMs?: number }} [opts]
 * @returns {Promise<{ models: string[], root: string }>}
 */
async function listCustomModels(cfg, deps, opts = {}) {
  const roots = opts.roots || rootVariants(normalizeRoot(cfg.url));
  const headerSets = [ADAPTERS.chat.headers(cfg.apiKey), ADAPTERS.anthropic.headers(cfg.apiKey)];
  /** @type {any} */
  let lastErr = null;
  for (const root of roots) {
    for (const headers of headerSets) {
      const url = `${root}/models`;
      try {
        const res = await deps.request(url, { method: "GET", headers, accept: "application/json", proxy: isLoopbackUrl(url) ? null : deps.proxy, timeoutMs: opts.timeoutMs || 15000, allowHttp: true, maxBytes: MAX_HTTP_BYTES, signal: opts.signal });
        const raw = res.body.toString("utf8");
        let j = null;
        try { j = JSON.parse(raw); } catch { /* 非 JSON */ }
        if (res.status >= 400 || !j) { lastErr = httpError(res.status, j, raw); continue; }
        const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
        const ids = list.map((m) => String((m && (m.id || m.name)) || "").trim()).filter(Boolean);
        return { models: [...new Set(ids)].sort(), root };
      } catch (e) {
        lastErr = mapNetError(e, opts.signal);
        if (lastErr.code === "cancelled") throw lastErr;
      }
    }
  }
  throw lastErr || optError("network");
}

/**
 * @typedef {{ onDelta?: (s: { text: string, think: string }) => void, conv?: string, turn?: number }} CallOpts
 *   conv / turn 只用于请求级日志（逻辑会话 id 与轮次），不参与生成
 * @typedef {{
 *   kind: string,
 *   meter: Meter,
 *   label: () => string,
 *   connect: () => Promise<{ label: string, thinking: boolean, protocol: string }>,
 *   chat: (system: string, messages: ChatMessage[], o?: CallOpts) => Promise<string>,
 *   generate: (system: string, prompt: string, o?: CallOpts) => Promise<string>,
 * }} Provider
 */

/**
 * 创建模型提供者：connect 校验可用性（内置不调用模型、不耗额度；自定义优先用 /models 校验），chat / generate 生成文本。
 * @param {any} cfg 完整优化配置（见 prompt-optimizer-core.js 的 DEFAULT_CONFIG）
 * @param {{
 *   home?: string,
 *   hubPort?: number,
 *   composerModelLabel?: string,
 *   request?: CustomDeps["request"],
 *   proxy?: any,
 *   signal?: AbortSignal,
 *   saveResolved?: (resolved: any) => void,
 *   saveBuiltinModel?: (modelId: string) => void,
 *   listHubs?: typeof listHubs,
 *   meter?: Meter,
 *   modelCaps?: (model: string) => any,
 *   requestLog?: any,
 *   sessionId?: string,
 *   source?: "ide" | "client",
 * }} ctx
 * @returns {Provider}
 */
function createProvider(cfg, ctx) {
  const signal = ctx.signal;
  /**
   * 请求级日志上下文：sid 取本次优化传入的会话 ID，conv / turn 由流程层每次调用给出。
   * 日志对象由宿主注入（不是全局单例）；没有注入时为 null，调用处照常生成。
   * @param {CallOpts | null | undefined} o
   */
  const logCtxOf = (o) => (ctx.requestLog ? {
    requestLog: ctx.requestLog,
    provider: cfg.source === "custom" ? "custom" : "builtin",
    sid: String(ctx.sessionId || ""),
    src: ctx.source === "client" ? "client" : "ide",
    conv: o && o.conv ? String(o.conv) : "",
    turn: o && Number.isFinite(Number(o.turn)) ? Number(o.turn) : 0,
  } : null);
  if (cfg.source === "custom") {
    const c = /** @type {CustomConfig} */ (cfg.custom);
    const deps = { request: /** @type {any} */ (ctx.request), proxy: ctx.proxy || null };
    /** @type {{ protocol: string, root: string } | null} */
    let target = null;
    let thinking = false;
    /** @type {ReasoningPlan | null} 思考参数（第 2 条：按 models.dev 能力 + 配置的思考等级） */
    let reasoning = null;
    /** 本次运行是否已降级为普通请求（中转拒绝流式 / 思考参数，400/422 后重试才成功） */
    let plain = false;
    // 计量本次运行的全部模型调用（含首次连接时的自适应试探）；回退链共用同一个计量器
    const meter = ctx.meter || createMeter();
    const timeoutMs = () => Math.max(10, Number(c.timeoutSec) || 120) * 1000;
    /** @type {Provider} */
    const pv = {
      kind: "custom",
      meter,
      label: () => c.model,
      async connect() {
        if (!c.url || !c.model) throw optError("notConfigured");
        if (!deps.request) throw optError("notConfigured", "request");
        // 已取消就不再连接（/models 确认命中缓存时不会发请求，不能指望网络层报 cancelled）
        if (signal && signal.aborted) throw optError("cancelled");
        const fp = customFingerprint(c);
        const cached = c.resolved && c.resolved.fp === fp && PROTOCOLS.includes(c.resolved.protocol) ? c.resolved : null;
        let probed = false;
        if (cached) {
          target = { protocol: cached.protocol, root: cached.root };
          thinking = cached.thinking === true;
        } else {
          const p = await probeCustom(c, deps, { signal, logCtx: logCtxOf(null) });
          for (const r of p.results) if (r.ok) meter.add(r.usage, r.est, c.model, "custom");
          if (!p.best) {
            const first = p.results.find((r) => r.code === "auth") || p.results.find((r) => r.code === "notFound") || p.results[0];
            throw optError(first ? first.code : "network", first ? first.detail : "");
          }
          target = { protocol: p.best.protocol, root: p.best.root };
          thinking = p.best.thinking;
          probed = true;
          if (ctx.saveResolved) ctx.saveResolved({ fp, protocol: p.best.protocol, root: p.best.root, latencyMs: p.best.latencyMs, thinking: p.best.thinking, at: Date.now() });
        }
        // 刚试探过等于已经实际调用成功；用缓存时再用 /models 确认 Key 有效且模型存在（接口不支持列表时跳过）。
        // 同一配置 30 分钟内只确认一次（以前每次优化都多一个往返，接口卡住时最多多等 30 秒）；Key 失效等问题会在生成时照常报出
        if (!probed && !(Date.now() - (MODELS_CHECKED.get(fp) || 0) < MODELS_CHECK_TTL_MS)) {
          try {
            const list = await listCustomModels(c, deps, { signal, roots: [target.root], timeoutMs: 5000 });
            if (list.models.length && !list.models.includes(c.model)) throw optError("modelMissing", c.model);
            MODELS_CHECKED.set(fp, Date.now());
          } catch (e) {
            const code = /** @type {any} */ (e).code;
            if (code === "auth" || code === "modelMissing" || code === "cancelled") throw e;
            MODELS_CHECKED.set(fp, Date.now());
          }
        }
        // 思考参数：目录收录了该模型时按配置的思考等级发送（未收录不发）；能确定是否思考时以它为准
        let caps = null;
        try { caps = ctx.modelCaps ? ctx.modelCaps(c.model) : null; } catch { caps = null; }
        reasoning = planReasoning(String(/** @type {any} */ (c).effort || ""), caps);
        if (reasoning) thinking = planThinks(reasoning);
        else if (caps && caps.reasoning) thinking = true;
        if (c.thinking === "on") thinking = true;
        else if (c.thinking === "off") thinking = false;
        return { label: c.model, thinking, protocol: target.protocol };
      },
      async chat(system, messages, o = {}) {
        if (!target) throw optError("notConnected");
        // 本次运行已经降级过（中转不认流式 / 思考参数）：后续调用直接发普通请求
        const r = await customGenerate(target, c, { model: c.model, system, messages, reasoning: plain ? null : reasoning }, deps,
          { timeoutMs: timeoutMs(), signal, onDelta: plain ? undefined : o.onDelta, strict: true, logCtx: logCtxOf(o) });
        if (r.degraded) plain = true;
        // 接口没给 usage 时按字数估算
        meter.add(r.usage || estimateUsage(`${system}\n\n${messages.map((m) => m.content).join("\n\n")}`, r.text), !r.usage, c.model, "custom");
        return r.text;
      },
      generate(system, prompt, o) { return pv.chat(system, [{ role: "user", content: prompt }], o); },
    };
    return pv;
  }

  // 内置模型
  /** @type {{ httpPort: number, csrfToken: string } | null} */
  let hub = null;
  /** @type {any} */
  let level = null;
  // 内置接口只返回正文，用量一律按字数估算；回退链共用同一个计量器
  const meter = ctx.meter || createMeter();
  const builtinLabel = () => (level ? level.configLabel || level.modelId : String((cfg.builtin && cfg.builtin.modelId) || "builtin"));
  /** @type {Provider} */
  const bv = {
    kind: "builtin",
    meter,
    label: builtinLabel,
    async connect() {
      hub = pickHub((ctx.listHubs || listHubs)({ home: ctx.home }), ctx.hubPort);
      if (!hub) throw optError("noHub");
      const groups = await fetchBuiltinModels(hub, { signal });
      const id = String((cfg.builtin && cfg.builtin.modelId) || "");
      // 首次使用：默认取输入框当前所选模型，取不到时用第一个可用模型；选定后写回配置
      const hit = id ? findBuiltinLevel(groups, id) : (findBuiltinByLabel(groups, ctx.composerModelLabel || "") || firstEnabled(groups));
      if (!hit) throw optError("modelMissing", id || ctx.composerModelLabel || "");
      if (hit.level.disabled) throw optError("modelDisabled", hit.level.configLabel);
      level = hit.level;
      if (!id && ctx.saveBuiltinModel) ctx.saveBuiltinModel(level.modelId);
      // 内置模型都带思考等级，一律视为思考模型
      return { label: level.configLabel || level.modelId, thinking: true, protocol: "builtin" };
    },
    // 内置接口不流式（GetModelResponse 一次性返回），o.onDelta 不会被调用；进度由流程层按耗时显示
    async chat(system, messages, o = {}) {
      if (!hub || !level) throw optError("notConnected");
      const full = serializeConversation(system, messages);
      // 内置接口把整条对话序列化进 prompt：日志里放 req.system，messages 留空（与接口形状一致）
      const rec = startRequestLog(logCtxOf(o), { protocol: "builtin", host: "127.0.0.1", model: builtinLabel(), system: full, messages: [] });
      let j;
      try {
        j = await lsCall(hub, "GetModelResponse", { prompt: full, model: level.model }, { timeoutMs: BUILTIN_TIMEOUT_MS, signal });
      } catch (e) {
        const err = /** @type {any} */ (e);
        // 语言服务器的错误详情里带 HTTP 状态码（如 “GetModelResponse HTTP 503 …”），能取到就记下来
        const status = Number((/HTTP (\d{3})/.exec(String((err && err.detail) || "")) || [])[1]) || 0;
        if (rec) rec.end({ status, ok: false, err: String((err && err.code) || "internal") });
        throw e;
      }
      const text = j && typeof j.response === "string" ? j.response : "";
      // 语言服务器给了真实用量就用真实值（界面不再标 ≈），否则按字数估算
      const real = lsUsage(j && j.usage);
      const usage = real || estimateUsage(full, text);
      const ok = Boolean(text.trim());
      if (rec) rec.end({ status: 200, ok, err: ok ? "" : "emptyResult", text, usage });
      meter.add(usage, !real, builtinLabel(), "builtin");
      if (!ok) throw optError("emptyResult");
      return text;
    },
    generate(system, prompt, o) { return bv.chat(system, [{ role: "user", content: prompt }], o); },
  };
  return bv;
}

/** @param {ReturnType<typeof parseBuiltinModels>} groups */
function firstEnabled(groups) {
  for (const g of groups) for (const l of g.levels) if (!l.disabled) return { group: g, level: l };
  return null;
}

/** 降级回退不切换的错误：用户取消（其余错误——语言服务器不可用、模型下线、超时、网络、限流、HTTP 错误、空结果等——都换下一个模型） */
const NO_FALLBACK = new Set(["cancelled"]);

/**
 * 回退链的各项配置：主模型在前，其后是 cfg.fallback（跳过与主模型相同的项）。
 * 自定义项共用同一个接口地址 / Key / 协议，只换模型；已探测过协议时直接沿用（不再为换模型重复试探）。
 * @param {any} cfg @returns {any[]}
 */
function chainConfigs(cfg) {
  const out = [cfg];
  const key = (/** @type {any} */ c) => (c.source === "custom" ? `c:${c.custom.model}` : `b:${c.builtin.modelId}`);
  const seen = new Set([key(cfg)]);
  for (const f of Array.isArray(cfg.fallback) ? cfg.fallback : []) {
    /** @type {any} */
    let c = null;
    if (f && f.source === "builtin" && f.modelId) c = { ...cfg, source: "builtin", builtin: { modelId: String(f.modelId) } };
    else if (f && f.source === "custom" && f.model && cfg.custom && cfg.custom.url) {
      const custom = { ...cfg.custom, model: String(f.model) };
      const res = cfg.custom.resolved;
      custom.resolved = res && PROTOCOLS.includes(res.protocol) ? { ...res, fp: customFingerprint(custom) } : null;
      c = { ...cfg, source: "custom", custom };
    }
    if (!c || seen.has(key(c))) continue;
    seen.add(key(c));
    out.push(c);
  }
  return out;
}

/**
 * 模型降级回退（第 1 条）：按 [主模型, ...cfg.fallback] 依次尝试。连接失败或某次调用失败（取消除外）时切到下一个模型，
 * 并用新模型重做这一次调用；之后的调用都用新模型（同一逻辑会话的消息链原样交给新模型，上下文不丢）。
 * 计量器在各模型间共用，byModel 按实际模型分开累计。
 * @param {any} cfg @param {Parameters<typeof createProvider>[1] & { onSwitch?: (ev: { from: string, to: string, code: string, info: any }) => void }} ctx
 * @returns {Provider & { switches: { from: string, to: string, code: string }[] }}
 */
function createChainProvider(cfg, ctx) {
  const meter = ctx.meter || createMeter();
  const cfgs = chainConfigs(cfg);
  let idx = 0;
  /** @type {Provider | null} */
  let cur = null;
  /** @type {{ from: string, to: string, code: string }[]} */
  const switches = [];
  const make = (/** @type {number} */ i) => createProvider(cfgs[i], {
    ...ctx, meter,
    // 只有主模型首次使用时才写回默认模型 / 试探结果（回退项不改动用户配置）
    ...(i === 0 ? {} : { saveBuiltinModel: undefined, saveResolved: undefined }),
  });
  /**
   * 从第 i 个开始找能连上的模型；失败记一次切换。
   * @param {number} i @param {any} [firstErr] 触发切换的错误（调用阶段失败时传入）
   */
  async function openFrom(i, firstErr) {
    /** @type {any} */
    let err = firstErr;
    let from = cur ? cur.label() : "";
    for (let k = i; k < cfgs.length; k++) {
      if (err && (NO_FALLBACK.has(String(err.code)) || (ctx.signal && ctx.signal.aborted))) throw err;
      const p = make(k);
      try {
        const info = await p.connect();
        if (err) {
          const sw = { from: from || chainLabel(cfgs[k - 1]), to: info.label, code: String(err.code || "internal") };
          switches.push(sw);
          if (ctx.onSwitch) { try { ctx.onSwitch({ ...sw, info }); } catch { /* 通知失败不影响切换 */ } }
        }
        idx = k;
        cur = p;
        return info;
      } catch (e) {
        // 最后一个也连不上：报它的错误
        if (k === cfgs.length - 1) throw e;
        err = e;
        from = p.label();
      }
    }
    throw err || optError("internal");
  }
  /** @type {Provider & { switches: typeof switches }} */
  const chain = {
    kind: cfg.source === "custom" ? "custom" : "builtin",
    meter,
    switches,
    label: () => (cur ? cur.label() : chainLabel(cfgs[0])),
    connect: () => openFrom(0),
    async chat(system, messages, o) {
      for (;;) {
        if (!cur) throw optError("notConnected");
        try {
          return await cur.chat(system, messages, o);
        } catch (e) {
          const code = String(/** @type {any} */ (e).code || "");
          if (NO_FALLBACK.has(code) || (ctx.signal && ctx.signal.aborted) || idx + 1 >= cfgs.length) throw e;
          await openFrom(idx + 1, e);
        }
      }
    },
    generate(system, prompt, o) { return chain.chat(system, [{ role: "user", content: prompt }], o); },
  };
  return chain;
}

/** 回退链里某项的显示名（连接前） @param {any} c */
function chainLabel(c) {
  return c && c.source === "custom" ? String(c.custom && c.custom.model) : String((c && c.builtin && c.builtin.modelId) || "builtin");
}

module.exports = {
  PROTOCOLS,
  optError,
  mapNetError,
  listHubs,
  pickHub,
  lsCall,
  parseBuiltinModels,
  findBuiltinLevel,
  findBuiltinByLabel,
  fetchBuiltinModels,
  normalizeRoot,
  rootVariants,
  ADAPTERS,
  reasoningBody,
  createSseReader,
  planReasoning,
  serializeConversation,
  chainConfigs,
  createChainProvider,
  customGenerate,
  customFingerprint,
  probeCustom,
  listCustomModels,
  estimateTokens,
  createMeter,
  isLoopbackUrl,
  createProvider,
};
