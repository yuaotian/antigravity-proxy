// @ts-check
"use strict";

/**
 * 模型能力目录（单一职责：从 models.dev 取模型的上下文、输出上限与思考参数形式，精简缓存到本机，并按模型名查询）。
 *
 * 用途（提示词优化第 2 条）：第三方接口选了模型后，按目录显示可选的思考等级、能否关闭思考、最大上下文，
 * 并据此决定请求里发送什么思考参数（见 optimizer-llm.js 的 planReasoning；目录未收录的模型一律不发）。
 *
 * 约束：
 * - 固定地址 GET（https://models.dev/api.json，约 7 MB），不带任何本机或会话信息；每 72 小时（24*3）最多成功一次，失败后至少间隔 1 小时再试；
 * - 只缓存精简字段（每个模型约 100 字节），不存整份目录；下载内容少于 1000 个模型视为异常（被拦截页替换等），不覆盖旧缓存；
 * - 同一模型会被几十家转售平台收录、标注参差不齐：官方条目（canonical_model_id 指向自身）优先，其次是带思考参数的条目（与 promptfmt catalog.rs 一致）；
 * - 任何失败都不抛出：查询返回 null，调用方按“未收录”处理。
 */

const fs = require("fs");
const path = require("path");

const CATALOG_URL = "https://models.dev/api.json";
const REFRESH_MS = 72 * 3600000;
const RETRY_MS = 3600000;
const MAX_CATALOG_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MIN_MODELS = 1000;
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,15}$/;
// 首字符必须是字母或数字：挡掉 __proto__ 之类会污染原型的键
const KEY_RE = /^[a-z0-9][a-z0-9._:-]{0,119}$/;

/**
 * 价目（美元 / 百万 Token）：只取官方条目的公开价，转售条目报价参差不齐，一律不采用（为 null）。
 * @typedef {{ input: number, output: number, cacheRead: number }} ModelCost
 * @typedef {{ id: string, reasoning: boolean, effort: string[], toggle: boolean, budget: { min: number, max: number } | null, context: number, output: number, official: boolean, cost?: ModelCost | null }} ModelCaps
 */

/** 缓存格式版本：2 起每个模型多存官方价目 cost（语义优化第三方模型的折算费用用） */
const CACHE_VERSION = 2;

/** 去掉厂商前缀并转小写：deepseek-ai/DeepSeek-V4-Flash → deepseek-v4-flash @param {string} model */
function bareModel(model) {
  const m = String(model || "").trim();
  return (m.split("/").pop() || m).toLowerCase();
}

/**
 * 依次尝试的查询键（精确 → 去后缀 → 近似）。返回 [键, 是否近似]。
 * - OpenRouter 风格的 :free / :thinking 后缀、-latest；
 * - 日期后缀 -20250514 / -2025-05-14，以及中转常见的 4 位 -MMDD（如 deepseek-v4.1-flash-1017）；
 * - 近似：去掉小版本号（v4.1 → v4、4.5 → 4），用于第三方接口的自定义版本名。
 * @param {string} model @returns {[string, boolean][]}
 */
function lookupKeys(model) {
  const key = bareModel(model);
  /** @type {[string, boolean][]} */
  const out = [];
  const push = (/** @type {string} */ k, /** @type {boolean} */ approx) => { if (k && !out.some((x) => x[0] === k)) out.push([k, approx]); };
  push(key, false);
  let k = key.split(":")[0];
  push(k, false);
  if (k.endsWith("-latest")) { k = k.slice(0, -7); push(k, false); }
  const noDate = k.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
  push(noDate, false);
  const noShort = noDate.replace(/-\d{4}$/, "");
  push(noShort, true);
  // 小版本号：v4.1 → v4、-4.5- → -4-，再与点号写法 / 横线写法互换（5.5 ↔ 5-5）
  for (const base of [noDate, noShort]) {
    push(base.replace(/\./g, "-"), true);
    push(base.replace(/(\d)-(\d)(?=-|$)/g, "$1.$2"), true);
    push(base.replace(/(\d+)\.\d+/g, "$1"), true);
  }
  return out;
}

/** @param {any} v */
const posInt = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
/** 非负有限数（价目可以是 0，例如免费模型）；其它一律 null @param {any} v */
const price = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * 从目录条目取价目：缺输入价或输出价时不采用（不猜）；没有缓存读取价按 0 记，与 price-sync.js 口径一致。
 * @param {any} m @returns {ModelCost | null}
 */
function costOfEntry(m) {
  const c = m && m.cost;
  const input = price(c && c.input), output = price(c && c.output);
  if (input === null || output === null) return null;
  return { input, output, cacheRead: price(c.cache_read) ?? 0 };
}

/** 把目录里的一条模型精简成能力描述 @param {string} id 供应商/模型 @param {any} m @param {boolean} official @returns {ModelCaps} */
function capsOf(id, m, official) {
  /** @type {string[]} */
  let effort = [];
  let toggle = false;
  /** @type {{ min: number, max: number } | null} */
  let budget = null;
  for (const o of Array.isArray(m && m.reasoning_options) ? m.reasoning_options : []) {
    if (!o || typeof o !== "object") continue;
    if (o.type === "toggle") toggle = true;
    else if (o.type === "effort" && Array.isArray(o.values)) effort = o.values.filter((/** @type {any} */ x) => typeof x === "string" && EFFORT_RE.test(x)).slice(0, 10);
    else if (o.type === "budget_tokens") budget = { min: posInt(o.min), max: posInt(o.max) };
  }
  const limit = (m && m.limit) || {};
  // 价目只认官方条目（公开官方价）；转售条目即使标了价也不用，界面按「无匹配价目」处理
  return { id, reasoning: m && m.reasoning === true, effort, toggle, budget, context: posInt(limit.context), output: posInt(limit.output), official, cost: official ? costOfEntry(m) : null };
}

/**
 * 从完整目录建立精简索引：键为去掉厂商前缀的小写模型名。
 * @param {any} catalog @returns {{ count: number, models: Record<string, ModelCaps> }}
 */
function extractCatalog(catalog) {
  /** @type {Record<string, ModelCaps>} */
  const models = Object.create(null);
  let count = 0;
  if (!catalog || typeof catalog !== "object") return { count, models: {} };
  const rank = (/** @type {ModelCaps} */ c) => (c.official ? 2 : 0) + (c.effort.length || c.toggle || c.budget ? 1 : 0);
  /** @type {Map<string, any>} 供应商/模型（小写）→ 原始条目 */
  const byId = new Map();
  for (const [pid, p] of Object.entries(catalog)) {
    const list = p && typeof p === "object" ? /** @type {any} */ (p).models : null;
    if (!list || typeof list !== "object") continue;
    for (const [mid, m] of Object.entries(list)) { count += 1; if (m && typeof m === "object") byId.set(`${pid}/${mid}`.toLowerCase(), m); }
  }
  for (const [id, m] of byId) {
    const key = bareModel(id);
    if (!KEY_RE.test(key)) continue;
    // canonical_model_id 指向官方条目（实测：官方条目多数没有该字段或指向自身；转售条目指向官方）。
    // 官方 / 同供应商条目直接用；转售条目能解析到官方条目时用官方条目的标注，解析不到才用自身标注
    const canon = String(m.canonical_model_id || "").toLowerCase();
    const pid = id.split("/")[0];
    const firstParty = !canon || canon === id || canon.startsWith(`${pid}/`);
    const caps = firstParty ? capsOf(id, m, true) : byId.has(canon) ? capsOf(canon, byId.get(canon), true) : capsOf(id, m, false);
    const old = models[key];
    if (!old || rank(caps) > rank(old)) models[key] = caps;
  }
  return { count, models: { ...models } };
}

/** 读缓存；文件缺失、损坏或过大返回 null @param {string} file */
function readCache(file) {
  try {
    if (fs.statSync(file).size > MAX_CACHE_BYTES) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || (j.v !== 1 && j.v !== CACHE_VERSION) || !Number.isFinite(j.fetchedAt) || !j.models || typeof j.models !== "object") return null;
    // 旧格式（v1，没有价目）：能力字段照常可用，只把同步时间记为 0 让它到期，后台刷新一次补上价目；刷新失败也保留旧能力
    const fetchedAt = j.v === CACHE_VERSION ? j.fetchedAt : 0;
    return { fetchedAt, triedAt: Number.isFinite(j.triedAt) ? j.triedAt : 0, models: /** @type {Record<string, ModelCaps>} */ (j.models) };
  } catch { return null; }
}

/** 原子写缓存（同目录临时文件 + rename）；失败返回 false @param {string} file @param {any} data */
function writeCache(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ v: CACHE_VERSION, ...data }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    return false;
  }
}

/** 是否到期：无缓存必同步；超过 72 小时（或时钟回拨）且最近 1 小时内没试过才同步 @param {{ fetchedAt: number, triedAt: number } | null} cache @param {number} now */
function isDue(cache, now) {
  if (!cache) return true;
  const recentTry = now >= cache.triedAt && now - cache.triedAt < RETRY_MS;
  const stale = now < cache.fetchedAt || now - cache.fetchedAt >= REFRESH_MS;
  return stale && !recentTry;
}

/**
 * 在索引里查模型：精确 → 去后缀 → 近似。
 * @param {Record<string, ModelCaps>} models @param {string} model
 * @returns {{ caps: ModelCaps, key: string, approx: boolean } | null}
 */
function lookup(models, model) {
  if (!models || !model) return null;
  for (const [k, approx] of lookupKeys(model)) {
    if (Object.prototype.hasOwnProperty.call(models, k)) return { caps: models[k], key: k, approx };
  }
  return null;
}

/**
 * 创建目录服务：查询走内存（首次读缓存文件），到期时在后台刷新（同一时间只发一个请求）。
 * @param {{ file: string, fetcher?: (url: string, opts: any) => Promise<any>, proxy?: () => any, now?: () => number, log?: (level: string, text: string) => void }} opts
 */
function createCatalog(opts) {
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  /** @type {ReturnType<typeof readCache> | undefined} */
  let mem;
  /** @type {Promise<string> | null} */
  let inflight = null;
  const load = () => { if (mem === undefined) mem = readCache(opts.file); return mem; };

  /** 到期才联网；失败保留旧缓存，只记录尝试时间 @param {boolean} [force] @returns {Promise<"fresh" | "updated" | "failed" | "skipped">} */
  async function refresh(force) {
    const cache = load();
    const t = now();
    if (!force && !isDue(cache, t)) return "fresh";
    if (!opts.fetcher) return "skipped";
    if (inflight) return /** @type {any} */ (inflight);
    inflight = (async () => {
      try {
        const res = await /** @type {any} */ (opts.fetcher)(CATALOG_URL, { proxy: opts.proxy ? opts.proxy() : null, timeoutMs: 30000, maxBytes: MAX_CATALOG_BYTES, headers: { accept: "application/json" }, accept: "application/json" });
        if (!res || res.status !== 200) throw new Error(`http ${res && res.status}`);
        const text = Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "");
        const r = extractCatalog(JSON.parse(text));
        if (r.count < MIN_MODELS) throw new Error(`too few models (${r.count})`);
        mem = { fetchedAt: t, triedAt: t, models: r.models };
        writeCache(opts.file, mem);
        log("info", `模型目录已更新：models.dev ${r.count} 个模型`);
        return "updated";
      } catch (e) {
        const old = load();
        mem = { fetchedAt: old ? old.fetchedAt : 0, triedAt: t, models: old ? old.models : {} };
        writeCache(opts.file, mem);
        log("warn", `模型目录更新失败（保留旧缓存）：${String(/** @type {any} */ (e).message || e)}`);
        return "failed";
      } finally {
        inflight = null;
      }
    })();
    return /** @type {any} */ (inflight);
  }

  return {
    file: opts.file,
    refresh,
    /** 同步查询（只用已有缓存）；到期时顺带在后台刷新 @param {string} model */
    lookup(model) {
      const c = load();
      if (isDue(c, now())) void refresh(false);
      return c ? lookup(c.models, model) : null;
    },
    /**
     * 官方公开价（美元 / 百万 Token）：语义优化里第三方模型的折算费用用；目录未收录、只有转售条目或缺价时返回 null。
     * approx=true 表示按去掉小版本号等规则近似匹配到的（界面数值前标 ≈）。
     * @param {string} model @returns {(ModelCost & { approx: boolean }) | null}
     */
    price(model) {
      const hit = this.lookup(model);
      const c = hit && hit.caps && hit.caps.cost;
      return c ? { input: c.input, output: c.output, cacheRead: c.cacheRead, approx: hit.approx } : null;
    },
    /** 缓存状态（页面显示“目录更新于”） */
    status() {
      const c = load();
      return { fetchedAt: c ? c.fetchedAt : 0, models: c ? Object.keys(c.models).length : 0 };
    },
  };
}

module.exports = { CATALOG_URL, REFRESH_MS, RETRY_MS, MIN_MODELS, CACHE_VERSION, costOfEntry, bareModel, lookupKeys, extractCatalog, capsOf, readCache, writeCache, isDue, lookup, createCatalog };
