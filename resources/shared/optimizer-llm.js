// @ts-check
"use strict";

/**
 * 提示词优化 · 模型层（单一职责：把“生成一段文本”统一成 connect / generate 两个动作，不关心流程与界面）。
 *
 * 两种模型来源：
 * - 内置（builtin）：调用本机 Antigravity 语言服务器的未公开 RPC（2026-12-02 实测，见 docs/prompt-optimizer.md）：
 *     GetCascadeModelConfigData  列出模型与思考等级（groupedModels：分组 → supportedThinkingLevels；modelId = 分组-等级）
 *     GetModelResponse           一次性生成 {prompt, model} → {response}；不流式、不产生会话记录、与聊天共用额度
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
 * 选择与页面同源的语言服务器：IDE 聊天页是 http 端口，客户端主界面是 https 端口；匹配不到时取最新的一个。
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
 * 按字数估算 Token（内置模型接口不返回用量；自定义接口没给 usage 时兜底）：中日韩字符约 1 字 1 token，其余约 4 字符 1 token。
 * @param {string} text
 */
function estimateTokens(text) {
  const s = String(text || "");
  // 假名、中日韩统一表意文字（含扩展 A）、韩文音节、兼容表意文字
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

/** @typedef {{ model: string, system: string, prompt: string, maxTokens?: number }} GenPayload */
const ADAPTERS = {
  chat: {
    path: "/chat/completions",
    /** @param {string} key */
    headers: (key) => (key ? { authorization: `Bearer ${key}` } : {}),
    /** @param {GenPayload} p */
    body: (p) => ({
      model: p.model,
      messages: [...(p.system ? [{ role: "system", content: p.system }] : []), { role: "user", content: p.prompt }],
      stream: false,
      ...(p.maxTokens ? { max_tokens: p.maxTokens } : {}),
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
    body: (p) => ({ model: p.model, max_tokens: p.maxTokens || 8192, ...(p.system ? { system: p.system } : {}), messages: [{ role: "user", content: p.prompt }] }),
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
    body: (p) => ({ model: p.model, input: p.prompt, ...(p.system ? { instructions: p.system } : {}), ...(p.maxTokens ? { max_output_tokens: p.maxTokens } : {}) }),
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
  return optError(code, `HTTP ${status} ${errorMessage(j, raw)}`.trim());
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
 * @param {{ protocol: string, root: string }} target
 * @param {CustomConfig} cfg
 * @param {GenPayload} payload
 * @param {CustomDeps} deps
 * @param {{ timeoutMs: number, signal?: AbortSignal }} opts
 */
async function customGenerate(target, cfg, payload, deps, opts) {
  const a = ADAPTERS[/** @type {keyof typeof ADAPTERS} */ (target.protocol)];
  if (!a) throw optError("badProtocol", target.protocol);
  const url = target.root + a.path;
  let res;
  try {
    res = await deps.request(url, {
      method: "POST",
      body: JSON.stringify(a.body(payload)),
      headers: { "content-type": "application/json", ...a.headers(cfg.apiKey) },
      accept: "application/json",
      proxy: isLoopbackUrl(url) ? null : deps.proxy,
      timeoutMs: opts.timeoutMs,
      allowHttp: true,
      maxBytes: MAX_HTTP_BYTES,
      signal: opts.signal,
    });
  } catch (e) {
    throw mapNetError(e, opts.signal);
  }
  const raw = res.body.toString("utf8");
  let j = null;
  try { j = JSON.parse(raw); } catch { /* 非 JSON */ }
  if (res.status >= 400 || !j) throw httpError(res.status, j, raw);
  const r = stripThink(a.parse(j));
  if (!r.text.trim()) throw optError("emptyResult", raw.slice(0, 200));
  // 附上接口返回的用量（没给时为 null，由调用方按字数估算）
  return { ...r, usage: a.usage(j) };
}

/** 配置指纹：URL / 协议 / 模型 / Key 任一变化都使缓存的试探结果失效（只存哈希，不存明文） @param {CustomConfig} cfg */
function customFingerprint(cfg) {
  return crypto.createHash("sha256").update([cfg.url, cfg.protocol, cfg.model, cfg.apiKey].join("\n")).digest("hex").slice(0, 16);
}

/**
 * 自适应试探：所选协议（auto 为三种）× 根地址变体并发发送最小请求，成功者中取最低延迟。
 * @param {CustomConfig} cfg @param {CustomDeps} deps @param {{ signal?: AbortSignal }} [opts]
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
      const r = await customGenerate(t, cfg, { model: cfg.model, system: "", prompt: TEST_PROMPT, maxTokens: t.protocol === "anthropic" ? 256 : 0 }, deps, { timeoutMs, signal: opts.signal });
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
 * 计量器：累计一个提供者的全部模型调用；只要有一次是估算的，整体就标记为估算。
 * @returns {{ calls: number, input: number, output: number, thinking: number, cache: number, estimated: boolean, add: (u: Usage | null, est: boolean) => void }}
 */
function createMeter() {
  return {
    calls: 0, input: 0, output: 0, thinking: 0, cache: 0, estimated: false,
    add(u, est) {
      this.calls += 1;
      if (!u) return;
      this.input += u.input; this.output += u.output; this.thinking += u.thinking; this.cache += u.cache;
      if (est) this.estimated = true;
    },
  };
}

/**
 * 拉取模型列表：先按 Bearer（OpenAI 风格），401/404 时再按 Anthropic 头重试；每个根地址变体依次尝试。
 * @param {CustomConfig} cfg @param {CustomDeps} deps @param {{ signal?: AbortSignal, roots?: string[] }} [opts]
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
        const res = await deps.request(url, { method: "GET", headers, accept: "application/json", proxy: isLoopbackUrl(url) ? null : deps.proxy, timeoutMs: 15000, allowHttp: true, maxBytes: MAX_HTTP_BYTES, signal: opts.signal });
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
 * 创建模型提供者：connect 校验可用性（内置不调用模型、不耗额度；自定义优先用 /models 校验），generate 生成文本。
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
 * }} ctx
 */
function createProvider(cfg, ctx) {
  const signal = ctx.signal;
  if (cfg.source === "custom") {
    const c = /** @type {CustomConfig} */ (cfg.custom);
    const deps = { request: /** @type {any} */ (ctx.request), proxy: ctx.proxy || null };
    /** @type {{ protocol: string, root: string } | null} */
    let target = null;
    let thinking = false;
    // 计量本次运行的全部模型调用（含首次连接时的自适应试探）
    const meter = createMeter();
    return {
      kind: "custom",
      meter,
      async connect() {
        if (!c.url || !c.model) throw optError("notConfigured");
        if (!deps.request) throw optError("notConfigured", "request");
        const fp = customFingerprint(c);
        const cached = c.resolved && c.resolved.fp === fp && PROTOCOLS.includes(c.resolved.protocol) ? c.resolved : null;
        let probed = false;
        if (cached) {
          target = { protocol: cached.protocol, root: cached.root };
          thinking = cached.thinking === true;
        } else {
          const p = await probeCustom(c, deps, { signal });
          for (const r of p.results) if (r.ok) meter.add(r.usage, r.est);
          if (!p.best) {
            const first = p.results.find((r) => r.code === "auth") || p.results.find((r) => r.code === "notFound") || p.results[0];
            throw optError(first ? first.code : "network", first ? first.detail : "");
          }
          target = { protocol: p.best.protocol, root: p.best.root };
          thinking = p.best.thinking;
          probed = true;
          if (ctx.saveResolved) ctx.saveResolved({ fp, protocol: p.best.protocol, root: p.best.root, latencyMs: p.best.latencyMs, thinking: p.best.thinking, at: Date.now() });
        }
        // 刚试探过等于已经实际调用成功；用缓存时再用 /models 确认 Key 有效且模型存在（接口不支持列表时跳过）
        if (!probed) {
          try {
            const list = await listCustomModels(c, deps, { signal, roots: [target.root] });
            if (list.models.length && !list.models.includes(c.model)) throw optError("modelMissing", c.model);
          } catch (e) {
            const code = /** @type {any} */ (e).code;
            if (code === "auth" || code === "modelMissing" || code === "cancelled") throw e;
          }
        }
        if (c.thinking === "on") thinking = true;
        else if (c.thinking === "off") thinking = false;
        return { label: c.model, thinking, protocol: target.protocol };
      },
      /** @param {string} system @param {string} prompt */
      async generate(system, prompt) {
        if (!target) throw optError("notConnected");
        const r = await customGenerate(target, c, { model: c.model, system, prompt }, deps, { timeoutMs: Math.max(10, Number(c.timeoutSec) || 120) * 1000, signal });
        // 接口没给 usage 时按字数估算
        meter.add(r.usage || estimateUsage(`${system}\n\n${prompt}`, r.text), !r.usage);
        return r.text;
      },
    };
  }

  // 内置模型
  /** @type {{ httpPort: number, csrfToken: string } | null} */
  let hub = null;
  /** @type {any} */
  let level = null;
  // 内置接口只返回正文，用量一律按字数估算
  const meter = createMeter();
  return {
    kind: "builtin",
    meter,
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
    /** @param {string} system @param {string} prompt */
    async generate(system, prompt) {
      if (!hub || !level) throw optError("notConnected");
      const full = system ? `${system}\n\n${prompt}` : prompt;
      const j = await lsCall(hub, "GetModelResponse", { prompt: full, model: level.model }, { timeoutMs: BUILTIN_TIMEOUT_MS, signal });
      const text = j && typeof j.response === "string" ? j.response : "";
      meter.add(estimateUsage(full, text), true);
      if (!text.trim()) throw optError("emptyResult");
      return text;
    },
  };
}

/** @param {ReturnType<typeof parseBuiltinModels>} groups */
function firstEnabled(groups) {
  for (const g of groups) for (const l of g.levels) if (!l.disabled) return { group: g, level: l };
  return null;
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
  customGenerate,
  customFingerprint,
  probeCustom,
  listCustomModels,
  estimateTokens,
  createMeter,
  isLoopbackUrl,
  createProvider,
};
