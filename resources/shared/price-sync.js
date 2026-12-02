// @ts-check
"use strict";

/**
 * 模型价目同步（单一职责：从 models.dev 目录取官方提供方的价目、精简缓存、判断是否到期；合并优先级由 summary-core.js 的 sanitizeConfig 负责）。
 *
 * 约束：
 * - 只采用官方提供方 google / anthropic 的条目；转售商对同一模型的报价不一，一律不采用；
 * - 请求是固定地址的 GET，不带任何本机或会话信息；每天最多成功一次，失败后至少间隔 1 小时再试；
 * - 缓存只存精简后的价目，不存整份目录；任何失败都不抛出，调用方回退内置价目。
 */

const fs = require("fs");
const path = require("path");

const CATALOG_URL = "https://models.dev/api.json";
const PROVIDERS = ["google", "anthropic"];
const REFRESH_MS = 24 * 3600000;
const RETRY_MS = 3600000;
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;
// 首字符必须是字母或数字：挡掉 __proto__ 之类会污染原型的键
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** 校验并规整价目表：键名合法、三项数值为非负有限数、条数有上限（缓存文件可能被改过，读取时也走这里） */
function cleanPrices(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, p] of Object.entries(raw).slice(0, MAX_ENTRIES)) {
    if (!ID_RE.test(id) || !p || typeof p !== "object") continue;
    const input = num(p.input), cacheRead = num(p.cacheRead), output = num(p.output);
    if (input === null || cacheRead === null || output === null) continue;
    out[id] = { input, cacheRead, output };
  }
  return out;
}

/** 从 models.dev 目录取官方提供方的价目（美元 / 百万 Token，基础档；缺输入价或输出价的条目不采用，不猜） */
function extractPrices(catalog) {
  const raw = {};
  if (!catalog || typeof catalog !== "object") return raw;
  for (const provider of PROVIDERS) {
    const models = catalog[provider] && catalog[provider].models;
    if (!models || typeof models !== "object") continue;
    for (const [id, m] of Object.entries(models)) {
      const c = m && m.cost;
      const input = num(c && c.input), output = num(c && c.output);
      if (!ID_RE.test(id) || input === null || output === null) continue;
      // 没有缓存读取价的模型按 0 记（它本身没有缓存读取）
      const entry = { input, cacheRead: num(c.cache_read) ?? 0, output };
      raw[id] = entry;
      // 宿主界面常把 5-5 写成 5.5：同时登记点号写法，价目匹配才能命中
      const dotted = id.replace(/-(\d+)-(\d+)(?=-|$)/g, "-$1.$2");
      if (dotted !== id && !Object.hasOwn(raw, dotted)) raw[dotted] = entry;
    }
  }
  return cleanPrices(raw);
}

/** 读缓存；文件缺失、损坏或过大返回 null */
function readCache(file) {
  try {
    if (fs.statSync(file).size > MAX_CACHE_BYTES) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || j.v !== 1 || !Number.isFinite(j.fetchedAt)) return null;
    return { fetchedAt: j.fetchedAt, triedAt: Number.isFinite(j.triedAt) ? j.triedAt : 0, prices: cleanPrices(j.prices) };
  } catch { return null; }
}

/** 原子写缓存（同目录临时文件 + rename）；失败返回 false，不抛出 */
function writeCache(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...data }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    return false;
  }
}

/** 是否到期：无缓存必同步；超过 24 小时（或时钟回拨）且最近 1 小时内没试过才同步 */
function isDue(cache, now) {
  if (!cache) return true;
  const recentTry = now >= cache.triedAt && now - cache.triedAt < RETRY_MS;
  const stale = now < cache.fetchedAt || now - cache.fetchedAt >= REFRESH_MS;
  return stale && !recentTry;
}

/** 只读取缓存里的同步价目；没有缓存时返回空表 */
function loadPrices(file) {
  const cache = readCache(file);
  return cache ? cache.prices : {};
}

/**
 * 到期才联网同步；失败保留旧价目并只记录尝试时间。
 * @param {{ file: string, fetcher: (url: string, opts: any) => Promise<any>, proxy?: any, now?: () => number, force?: boolean }} opts
 * @returns {Promise<{ status: "fresh" | "updated" | "failed", prices: Record<string, { input: number, cacheRead: number, output: number }> }>}
 */
async function syncIfDue(opts) {
  const now = (opts.now || Date.now)();
  const cache = readCache(opts.file);
  if (!opts.force && !isDue(cache, now)) return { status: "fresh", prices: cache ? cache.prices : {} };
  try {
    const res = await opts.fetcher(CATALOG_URL, { proxy: opts.proxy || null, timeoutMs: 20000, maxBytes: MAX_CATALOG_BYTES, headers: { accept: "application/json" } });
    if (!res || res.status !== 200) throw new Error("http");
    const text = Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "");
    const prices = extractPrices(JSON.parse(text));
    if (!Object.keys(prices).length) throw new Error("empty");
    writeCache(opts.file, { fetchedAt: now, triedAt: now, prices });
    return { status: "updated", prices };
  } catch {
    // 失败：保留旧价目，只记录尝试时间，避免反复请求
    const prices = cache ? cache.prices : {};
    writeCache(opts.file, { fetchedAt: cache ? cache.fetchedAt : 0, triedAt: now, prices });
    return { status: "failed", prices };
  }
}

module.exports = { CATALOG_URL, REFRESH_MS, RETRY_MS, cleanPrices, extractPrices, readCache, writeCache, isDue, loadPrices, syncIfDue };
