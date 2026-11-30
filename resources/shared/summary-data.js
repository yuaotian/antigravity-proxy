// @ts-check
"use strict";

/**
 * 会话摘要位数据层（Node，零外部依赖）：为聊天框标题行 / 输入框旁的摘要与展开面板提供数值。
 *
 * 隐私边界与 session-reader.js 一致：
 * - 只读 conversations/<id>.db 的 gen_metadata（数值、模型名、耗时、上下文占用）与 steps.metadata（时间戳）；
 * - 绝不读取 steps.step_payload 等正文列，不缓存、不下发任何提示词、回复或工具内容。
 *
 * 口径：
 * - 缓存读取不计入输入（cacheIncludedInInput=false），与 session-reader.js 一致；
 * - 吐字速度 = 本轮输出 Token ÷ 解码耗时（不含首字等待与工具调用时间），缺耗时则为 null；
 * - 实测 0 保持 0，缺失保持 null，前端展示为 “—”。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { decodeGenMetadataBlob, getDatabaseSync, defaultProductRoots } = require("./session-reader");

const MAX_CHART_TURNS = 24;
const MAX_SCAN_FILES = 200;
const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
// steps.status 状态码：2 表示执行中（沿用 5adb0c6 的判定，未见宿主文档，随宿主升级需复核）
const STEP_STATUS_RUNNING = 2;

// ============================================================
// 轻量 Protobuf 读取（仅用于 steps.metadata 的时间戳与生成序号）
// ============================================================

function readVarint(buf, st, end) {
  let result = 0n;
  let shift = 0n;
  while (st.off < end) {
    const b = buf[st.off++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7n;
    if (shift > 63n) break;
  }
  throw new Error("varint 越界");
}

function skip(buf, st, wt, end) {
  if (wt === 0) readVarint(buf, st, end);
  else if (wt === 1) st.off += 8;
  else if (wt === 5) st.off += 4;
  else if (wt === 2) {
    // 先读长度再前移：写成 st.off += readVarint(...) 会先取旧的 off，导致少跳过长度字节
    const len = Number(readVarint(buf, st, end));
    st.off += len;
  }
  else throw new Error("未知 wire type");
  if (st.off > end) throw new Error("字段越界");
}

/**
 * 解码 steps.metadata：字段 1 = 创建时间（Timestamp），字段 9 = 本步 usage（存在即表示这是一次模型生成），
 * 字段 20.3 = 生成序号；执行页另取字段 32（已开始）、8（已完成），不以创建时间冒充开始。
 * @param {Uint8Array} raw
 * @returns {{ tsMs: number | null, startedMs: number | null, completedMs: number | null, isGeneration: boolean, genIndex: number }}
 */
function decodeStepMetadata(raw) {
  const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw || []);
  const out = { tsMs: /** @type {number | null} */ (null), startedMs: /** @type {number | null} */ (null), completedMs: /** @type {number | null} */ (null), isGeneration: false, genIndex: 0 };
  const st = { off: 0 };
  const end = buf.length;
  try {
    while (st.off < end) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, end)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if ((fn === 1 || fn === 8 || fn === 32) && wt === 2) {
        const len = Number(readVarint(buf, st, end));
        const subEnd = st.off + len;
        if (subEnd > end) break;
        let sec = 0;
        let nanos = 0;
        while (st.off < subEnd) {
          const t2 = Number(BigInt.asUintN(32, readVarint(buf, st, subEnd)));
          if (t2 >>> 3 === 1 && (t2 & 7) === 0) sec = Number(readVarint(buf, st, subEnd));
          else if (t2 >>> 3 === 2 && (t2 & 7) === 0) nanos = Number(readVarint(buf, st, subEnd));
          else skip(buf, st, t2 & 7, subEnd);
        }
        const ms = sec * 1000 + Math.floor(nanos / 1e6);
        if (sec > 0 && nanos >= 0 && nanos < 1e9 && Number.isSafeInteger(ms) && ms <= 8640000000000000) {
          if (fn === 1) out.tsMs = ms;
          else if (fn === 8) out.completedMs = ms;
          else out.startedMs = ms;
        }
        st.off = subEnd;
      } else if (fn === 9 && wt === 2) {
        out.isGeneration = true;
        skip(buf, st, wt, end);
      } else if (fn === 20 && wt === 2) {
        const len = Number(readVarint(buf, st, end));
        const subEnd = Math.min(end, st.off + len);
        while (st.off < subEnd) {
          const t2 = Number(BigInt.asUintN(32, readVarint(buf, st, subEnd)));
          if (t2 >>> 3 === 3 && (t2 & 7) === 0) out.genIndex = Number(readVarint(buf, st, subEnd));
          else skip(buf, st, t2 & 7, subEnd);
        }
        st.off = subEnd;
      } else {
        skip(buf, st, wt, end);
      }
    }
  } catch {
    // 损坏或截断的块：返回已解析部分
  }
  return out;
}

/**
 * 只从已经按绑定 ID 打开的会话库取最近 48 个步骤。旧库缺少元数据与真正的空表分别返回 null、[]。
 * 克隆自其他会话的生成记录由调用方已有的 gen_metadata 归属检查剔除；不访问计划、工具参数或正文列。
 * @param {any} db
 * @param {string} sessionId
 * @param {Set<number>} [foreignGenerations]
 */
function readExecutionSteps(db, sessionId, foreignGenerations = new Set()) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  const limit = 48;
  try {
    // 旧版 steps 缺少 status；仍可读时间，但不可将没有结束时间的旧行断言为正在执行。
    const cols = db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name);
    if (!cols.includes("idx") || !cols.includes("metadata")) return null;
    const select = cols.includes("status") ? "SELECT idx, metadata, status FROM steps" : "SELECT idx, metadata FROM steps";
    const raw = db.prepare(select + " ORDER BY idx DESC LIMIT ?").all(limit + 1);
    const rows = [];
    for (const step of raw.slice(0, limit)) {
      const index = Number(step.idx);
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const m = decodeStepMetadata(step.metadata);
      if (m.isGeneration && foreignGenerations.has(m.genIndex)) continue;
      rows.push({ index, createdMs: m.tsMs, startedMs: m.startedMs, completedMs: m.completedMs, running: step.status === STEP_STATUS_RUNNING && m.completedMs === null });
    }
    return { rows, truncated: raw.length > limit, sampledAt: Date.now() };
  } catch { return null; }
}

// ============================================================
// 单个会话库读取
// ============================================================

/**
 * @typedef {Object} Turn
 * @property {number} gen
 * @property {number | null} tsMs
 * @property {string} model
 * @property {number | null} input
 * @property {number | null} cache
 * @property {number | null} output
 * @property {number | null} thinking
 * @property {number | null} ttftMs
 * @property {number | null} decodeMs
 * @property {number | null} contextTokens
 * @property {number | null} contextLimit
 * @property {boolean} error
 */

/**
 * 读取一个会话库的逐轮生成记录（不含正文）。
 * @param {string} dbPath
 * @param {string} sessionId
 * @returns {{ mtimeMs: number, size: number, turns: Turn[] } | null}
 */
function readConversationTurns(dbPath, sessionId) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  let st;
  try { st = fs.statSync(dbPath); } catch { return null; }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all();
    // 只取 metadata 列（时间戳与序号），不触碰 step_payload 正文列
    /** @type {Map<number, number>} */
    const tsByGen = new Map();
    try {
      const steps = db.prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC").all();
      for (const s of steps) {
        const m = decodeStepMetadata(/** @type {any} */ (s).metadata);
        if (m.isGeneration && m.tsMs !== null && !tsByGen.has(m.genIndex)) tsByGen.set(m.genIndex, m.tsMs);
      }
    } catch {
      // 旧版库没有 steps 表或结构不同：时间戳保持未知
    }
    const target = String(sessionId || "").trim().toLowerCase();
    /** @type {Turn[]} */
    const turns = [];
    for (const row of /** @type {any[]} */ (rows)) {
      if (!row || !row.data) continue;
      const genIndex = Number(row.idx || 0);
      const d = decodeGenMetadataBlob(row.data, genIndex);
      // 过滤分叉 / 旁路会话克隆来的父会话记录
      if (d.originCascadeId && target && d.originCascadeId !== target) continue;
      if (!d.hasAnyToken && !d.hasError) continue;
      turns.push({
        gen: genIndex,
        tsMs: tsByGen.has(genIndex) ? /** @type {number} */ (tsByGen.get(genIndex)) : null,
        model: d.modelDisplay || d.model || "",
        input: d.inputTokens,
        cache: d.cacheReadTokens,
        output: d.outputTokens,
        thinking: d.thinkingTokens,
        ttftMs: d.ttftMs,
        decodeMs: d.decodeMs,
        contextTokens: d.contextTokens,
        contextLimit: d.contextLimit,
        error: d.hasError,
      });
    }
    return { mtimeMs: Math.trunc(st.mtimeMs), size: st.size, turns };
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

// ============================================================
// 汇总计算（纯函数，便于单测）
// ============================================================

const add = (a, b) => (b === null || b === undefined ? a : (a ?? 0) + b);
const speed = (out, ms) => (out !== null && ms !== null && ms > 0 ? Math.round((out / ms) * 10000) / 10 : null);
const ratio = (cache, input) => {
  if (cache === null || input === null) return null;
  const denom = cache + input;
  return denom > 0 ? Math.round((cache / denom) * 1000) / 10 : null;
};

/**
 * 按模型名匹配价目（美元 / 百万 Token），依次尝试：
 *   1) 精确匹配；
 *   2) 忽略末尾括号档位与大小写、空白视为连字符后匹配（“Gemini 4 Neon (XHigh)” 命中 gemini-4-neon）；
 *   3) 型号加后缀匹配（gemini-4-neon-xhigh 命中 gemini-4-neon），多个前缀同时命中时取最长的，避免误配。
 * 归一化规则须与 summary-core.js 的 normPriceKey 保持一致。
 * @param {Record<string, any>} prices
 * @param {string} model
 */
function priceFor(prices, model) {
  if (!prices || typeof prices !== "object" || !model) return null;
  const norm = (s) => String(s).replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase().replace(/\s+/g, "-");
  const keys = Object.keys(prices);
  const name = String(model);
  const target = norm(name);
  const exact = keys.find((k) => k.trim().toLowerCase() === name.trim().toLowerCase());
  const loose = exact || keys.find((k) => norm(k) === target);
  // 后缀匹配：同一型号的不同档位后缀（-xhigh、-thinking 等）沿用基础型号价目
  const byPrefix = loose || keys.filter((k) => norm(k) && target.startsWith(`${norm(k)}-`)).sort((a, b) => norm(b).length - norm(a).length)[0];
  const p = byPrefix ? prices[byPrefix] : null;
  if (!p || typeof p !== "object") return null;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  return { input: num(p.input), cacheRead: num(p.cacheRead ?? p.cache), output: num(p.output) };
}

/**
 * 计算一组记录的折算费用；任一模型没有价目时，该模型不计入且 partial=true；全部无价目返回 null。
 * @param {{ model: string, input: number | null, cache: number | null, output: number | null }[]} rows
 * @param {Record<string, any>} prices
 */
function costOf(rows, prices) {
  let total = 0;
  let priced = 0;
  let missing = 0;
  for (const r of rows) {
    const p = priceFor(prices, r.model);
    if (!p) { missing += 1; continue; }
    priced += 1;
    total += ((r.input || 0) * p.input + (r.cache || 0) * p.cacheRead + (r.output || 0) * p.output) / 1e6;
  }
  if (priced === 0) return null;
  return { usd: Math.round(total * 10000) / 10000, partial: missing > 0 };
}

/** 按模型聚合 */
function groupByModel(turns, prices) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const t of turns) {
    const key = t.model || "unknown";
    const r = map.get(key) || { model: key, input: null, cache: null, output: null, reqs: 0 };
    r.input = add(r.input, t.input);
    r.cache = add(r.cache, t.cache);
    r.output = add(r.output, t.output);
    r.reqs += 1;
    map.set(key, r);
  }
  const rows = Array.from(map.values()).map((r) => {
    const c = costOf([r], prices);
    return { ...r, total: (r.input || 0) + (r.cache || 0) + (r.output || 0), costUsd: c ? c.usd : null };
  });
  // 按 Token 降序；同值时按请求数降序、再按模型名升序，保证多模型占比的顺序稳定
  return rows.sort((a, b) => (b.total - a.total) || ((b.reqs || 0) - (a.reqs || 0)) || String(a.model).localeCompare(String(b.model)));
}

/**
 * 由逐轮记录生成本会话摘要。
 * @param {string} sessionId
 * @param {{ mtimeMs: number, turns: Turn[] } | null} data
 * @param {Record<string, any>} prices
 */
function buildSessionSummary(sessionId, data, prices) {
  const turns = data ? data.turns : [];
  if (!data || turns.length === 0) {
    return { id: sessionId, found: Boolean(data), sampledAt: data ? data.mtimeMs : null, reqs: data ? 0 : null, errors: 0, totals: null, last: null, avg: null, turns: [], byModel: [], cost: null };
  }
  let input = null, cache = null, output = null, thinking = null;
  let decodeOut = 0, decodeMs = 0, ttftSum = 0, ttftCount = 0, errors = 0;
  for (const t of turns) {
    input = add(input, t.input);
    cache = add(cache, t.cache);
    output = add(output, t.output);
    thinking = add(thinking, t.thinking);
    if (t.output !== null && t.decodeMs !== null && t.decodeMs > 0) { decodeOut += t.output; decodeMs += t.decodeMs; }
    if (t.ttftMs !== null) { ttftSum += t.ttftMs; ttftCount += 1; }
    if (t.error) errors += 1;
  }
  // 最近一轮：取最后一条带 Token 的记录
  const lastTok = [...turns].reverse().find((t) => t.input !== null || t.output !== null) || turns[turns.length - 1];
  const ctxTokens = lastTok.contextTokens ?? ((lastTok.input || 0) + (lastTok.cache || 0) + (lastTok.output || 0));
  const cost = costOf(turns.map((t) => ({ model: t.model, input: t.input, cache: t.cache, output: t.output })), prices);
  return {
    id: sessionId,
    found: true,
    sampledAt: data.mtimeMs,
    reqs: turns.length,
    errors,
    model: lastTok.model || null,
    totals: { input, cache, output, thinking, total: (input || 0) + (cache || 0) + (output || 0) },
    last: {
      tps: speed(lastTok.output, lastTok.decodeMs),
      ttftMs: lastTok.ttftMs,
      hitRate: ratio(lastTok.cache, lastTok.input),
      contextTokens: ctxTokens,
      contextLimit: lastTok.contextLimit,
      tsMs: lastTok.tsMs,
    },
    avg: {
      tps: decodeMs > 0 ? Math.round((decodeOut / decodeMs) * 10000) / 10 : null,
      ttftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
      hitRate: ratio(cache, input),
    },
    turns: turns.slice(-MAX_CHART_TURNS).map((t, i, arr) => ({
      n: turns.length - arr.length + i + 1,
      input: t.input,
      cache: t.cache,
      output: t.output,
      tps: speed(t.output, t.decodeMs),
      ttftMs: t.ttftMs,
      model: t.model,
      tsMs: t.tsMs,
    })),
    byModel: groupByModel(turns, prices),
    cost: cost ? cost.usd : null,
    costPartial: cost ? cost.partial : false,
  };
}

/** 本地时区当天 0 点 */
function startOfToday(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ============================================================
// 数据源：带 mtime 缓存的读取器
// ============================================================

/**
 * 会话库的修改指纹：宿主先把新记录写进 <id>.db-wal，检查点之前主库的 mtime 与大小都不变，
 * 所以必须把 -wal 一起算进去，否则刚结束的一轮要等几十秒才出现。
 * @param {string} dbPath
 * @returns {{ mtimeMs: number, key: string } | null}
 */
function dbStamp(dbPath) {
  let st;
  try { st = fs.statSync(dbPath); } catch { return null; }
  if (!st.isFile()) return null;
  let wal = null;
  try {
    const w = fs.statSync(`${dbPath}-wal`);
    // 0 字节的 WAL 不含任何记录：只读打开 WAL 模式的库会留下空的 -wal/-shm，其修改时间不代表数据变化，忽略它，避免预筛选与缓存键被误触发
    if (w.size > 0) wal = w;
  } catch { /* 没有 WAL 或已检查点 */ }
  return {
    mtimeMs: Math.max(st.mtimeMs, wal ? wal.mtimeMs : 0),
    key: `${st.mtimeMs}:${st.size}:${wal ? `${wal.mtimeMs}:${wal.size}` : "-"}`,
  };
}

class SummaryData {
  /**
   * @param {{ roots?: { hostSource: string, dir: string }[], homeDir?: string, now?: () => number }} [opts]
   */
  constructor(opts = {}) {
    this.roots = Array.isArray(opts.roots) ? opts.roots : defaultProductRoots(opts.homeDir || os.homedir());
    this.now = opts.now || Date.now;
    /** @type {Map<string, { key: string, data: any }>} */
    this.cache = new Map();
    /** @type {{ key: string, value: any } | null} */
    this.todayCache = null;
    /** 区间用量缓存（periods）：会话库指纹与价目都没变时直接复用 */
    /** @type {{ key: string, value: any } | null} */
    this.periodsCache = null;
    /** 按自然日聚合缓存（daily）：会话库指纹、回溯天数与价目都没变时直接复用 */
    /** @type {{ key: string, value: any } | null} */
    this.dailyCache = null;
  }

  /** 由会话 ID 定位会话库（按 mtime 取最新的一份，兼容 IDE 与桌面共用/迁移目录） */
  findDb(sessionId, hostSource) {
    if (!SESSION_ID_RE.test(String(sessionId || ""))) return null;
    let best = null;
    for (const r of this.roots) {
      // 会话面板携带明确宿主时只读该宿主；旧版调用与跨端用量聚合保持原口径。
      if (hostSource !== undefined && r.hostSource !== hostSource) continue;
      const p = path.join(r.dir, "conversations", `${sessionId}.db`);
      const st = dbStamp(p);
      if (st && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs };
    }
    return best ? best.path : null;
  }

  /** 读取（并缓存）单个会话库的逐轮记录；文件未变化时直接复用 */
  readTurns(dbPath, sessionId) {
    const st = dbStamp(dbPath);
    if (!st) return null;
    const hit = this.cache.get(dbPath);
    if (hit && hit.key === st.key) return hit.data;
    const data = readConversationTurns(dbPath, sessionId);
    if (data) {
      // 摘要里的“数据更新于”取主库与 WAL 中较新的修改时间
      data.mtimeMs = Math.trunc(st.mtimeMs);
      this.cache.set(dbPath, { key: st.key, data });
      if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value);
    }
    return data;
  }

  /** 本会话摘要 */
  session(sessionId, prices, hostSource) {
    const db = this.findDb(sessionId, hostSource);
    if (!db) return buildSessionSummary(sessionId, null, prices);
    return buildSessionSummary(sessionId, this.readTurns(db, sessionId), prices);
  }

  /**
   * 今日用量（本机所有 Antigravity 客户端）：扫描今天修改过的会话库，只累计时间戳落在今天的生成记录。
   * @param {Record<string, any>} prices
   */
  today(prices) {
    const now = this.now();
    const since = startOfToday(now);
    // 选库逻辑与 periods() 共用 listDbs：按 mtime 预筛选、同一会话取最新一份、最多 MAX_SCAN_FILES 个
    const { files } = this.listDbs(since);
    const key = `${since}|${files.map(([id, f]) => `${id}:${f.key}`).join(",")}|${JSON.stringify(prices || {})}`;
    if (this.todayCache && this.todayCache.key === key) return this.todayCache.value;

    /** @type {Turn[]} */
    const all = [];
    let unknownTs = 0;
    for (const [id, f] of files) {
      const data = this.readTurns(f.path, id);
      if (!data) continue;
      for (const t of data.turns) {
        if (t.tsMs === null) { unknownTs += 1; continue; }
        if (t.tsMs >= since && t.tsMs <= now + 60000) all.push(t);
      }
    }
    const rows = groupByModel(all, prices);
    const totals = rows.reduce((s, r) => ({
      input: add(s.input, r.input), cache: add(s.cache, r.cache), output: add(s.output, r.output), reqs: s.reqs + r.reqs,
    }), { input: null, cache: null, output: null, reqs: 0 });
    const cost = costOf(rows, prices);
    const value = {
      since,
      sampledAt: now,
      conversations: files.length,
      reqs: totals.reqs,
      totals: { ...totals, total: (totals.input || 0) + (totals.cache || 0) + (totals.output || 0) },
      byModel: rows,
      cost: cost ? cost.usd : null,
      costPartial: cost ? cost.partial : false,
      unknownTs,
    };
    this.todayCache = { key, value };
    return value;
  }

  /**
   * 区间用量：今天 / 近 3 天 / 近 7 天 / 近 30 天（自然日对齐、含今天，与 startOfToday 口径一致）。
   * 以 30 天为下限只扫一遍会话库，再按轮次时间戳分桶；读库复用 readTurns 的 mtime 缓存，重复调用不重复解码。
   * 没有时间戳的轮次无法归入任何区间：计入 unknownTs 交给界面提示，不再静默丢弃。
   * @param {Record<string, any>} prices
   */
  periods(prices) {
    const now = this.now();
    const sinces = { today: startOfDay(now, 0), d3: startOfDay(now, 2), d7: startOfDay(now, 6), d30: startOfDay(now, 29) };
    const names = Object.keys(sinces);
    const { files, total } = this.listDbs(sinces.d30);
    const key = `${sinces.d30}|${files.map(([id, f]) => `${id}:${f.key}`).join(",")}|${JSON.stringify(prices || {})}`;
    if (this.periodsCache && this.periodsCache.key === key) return this.periodsCache.value;

    /** @type {Record<string, Turn[]>} */
    const buckets = {};
    /** @type {Record<string, Set<string>>} */
    const ids = {};
    for (const k of names) { buckets[k] = []; ids[k] = new Set(); }
    let unknownTs = 0;
    for (const [id, f] of files) {
      const data = this.readTurns(f.path, id);
      if (!data) continue;
      for (const t of data.turns) {
        if (t.tsMs === null) { unknownTs += 1; continue; }
        if (t.tsMs > now + 60000) continue;
        for (const k of names) {
          if (t.tsMs >= sinces[k]) { buckets[k].push(t); ids[k].add(id); }
        }
      }
    }
    /** @type {Record<string, any>} */
    const periods = {};
    for (const k of names) periods[k] = { since: sinces[k], ...rangeSummary(buckets[k], prices, ids[k].size) };
    const value = { sampledAt: now, unknownTs, truncated: total > files.length, periods };
    this.periodsCache = { key, value };
    return value;
  }

  /**
   * 按自然日聚合的用量（概览页热力图与近 30 天趋势用）：从今天起向前共 days 天，按本地时区 0 点分桶，含没有记录的空白日。
   * 口径与 today() / periods() 一致：只读时间戳落在区间内的生成记录，没有时间戳的轮次计入 unknownTs 而不是静默丢弃。
   * 空白日 has=false、reqs=0；费用按当天各模型分别计价，缺价目的模型不计入并标 costPartial，全部无价目则为 null。
   * 受 MAX_SCAN_FILES 限制，会话库过多时 truncated=true，界面需提示「仅统计最近修改的会话」。
   * @param {Record<string, any>} prices
   * @param {number} [days=140] 向前回溯的天数（热力图近 20 周为 140，上限 366）
   */
  daily(prices, days = 140) {
    const now = this.now();
    const n = Math.max(1, Math.min(366, Math.trunc(Number(days)) || 140));
    const since = startOfDay(now, n - 1);
    const { files, total } = this.listDbs(since);
    const key = `${since}|${n}|${files.map(([id, f]) => `${id}:${f.key}`).join(",")}|${JSON.stringify(prices || {})}`;
    if (this.dailyCache && this.dailyCache.key === key) return this.dailyCache.value;

    const p2 = (v) => String(v).padStart(2, "0");
    // 本地日期键 YYYY-MM-DD：与 startOfDay 同为本地时区，跨夏令时也落在正确的日期上
    const dayKey = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    };
    /** @type {Map<string, { date: string, tsMs: number, turns: Turn[] }>} */
    const buckets = new Map();
    // 先按时间升序建好每一天（含空白日），保证前端拿到的数组长度固定、顺序固定
    for (let i = n - 1; i >= 0; i -= 1) {
      const tsMs = startOfDay(now, i);
      buckets.set(dayKey(tsMs), { date: dayKey(tsMs), tsMs, turns: [] });
    }
    let unknownTs = 0;
    for (const [id, f] of files) {
      const data = this.readTurns(f.path, id);
      if (!data) continue;
      for (const t of data.turns) {
        if (t.tsMs === null) { unknownTs += 1; continue; }
        if (t.tsMs < since || t.tsMs > now + 60000) continue;
        const b = buckets.get(dayKey(t.tsMs));
        if (b) b.turns.push(t);
      }
    }
    const list = Array.from(buckets.values()).map((b) => {
      if (b.turns.length === 0) {
        return { date: b.date, tsMs: b.tsMs, has: false, reqs: 0, errors: 0, input: null, cache: null, output: null, total: 0, cost: null, costPartial: false };
      }
      const rows = groupByModel(b.turns, prices);
      const sum = rows.reduce((s, r) => ({ input: add(s.input, r.input), cache: add(s.cache, r.cache), output: add(s.output, r.output) }), { input: null, cache: null, output: null });
      const cost = costOf(rows, prices);
      // 选中日详情所需（只用已读取的数值，不碰正文）：24 小时请求分布、上下文峰值占比、平均首字等待
      const hourly = new Array(24).fill(0);
      let peakCtx = null;
      let ttftSum = 0;
      let ttftN = 0;
      for (const t of b.turns) {
        if (t.tsMs !== null) hourly[new Date(t.tsMs).getHours()] += 1;
        if (Number.isFinite(t.contextTokens) && t.contextLimit > 0) {
          const p = (t.contextTokens / t.contextLimit) * 100;
          if (peakCtx === null || p > peakCtx) peakCtx = p;
        }
        if (t.ttftMs !== null && t.ttftMs !== undefined) { ttftSum += t.ttftMs; ttftN += 1; }
      }
      return {
        date: b.date,
        tsMs: b.tsMs,
        has: true,
        reqs: b.turns.length,
        errors: b.turns.filter((t) => t.error).length,
        // 当天按模型的分布（与区间汇总同口径，含各模型折算费用）；空白日没有这些字段，前端按「没有记录」处理
        byModel: rows.map((r) => ({ model: r.model, reqs: r.reqs, input: r.input, cache: r.cache, output: r.output, total: r.total, costUsd: r.costUsd })),
        hourly,
        peakCtx: peakCtx === null ? null : Math.round(peakCtx * 10) / 10,
        avgTtft: ttftN > 0 ? Math.round(ttftSum / ttftN) : null,
        input: sum.input,
        cache: sum.cache,
        output: sum.output,
        total: (sum.input || 0) + (sum.cache || 0) + (sum.output || 0),
        cost: cost ? cost.usd : null,
        costPartial: cost ? cost.partial : false,
      };
    });
    const value = { since, sampledAt: now, days: list, unknownTs, truncated: total > files.length };
    this.dailyCache = { key, value };
    return value;
  }

  /**
   * 列出修改时间不早于 since 的会话库：同一会话在多个根目录各有一份时只取最新的一份，按新到旧排序，最多 MAX_SCAN_FILES 个。
   * @param {number} since
   * @returns {{ files: [string, { path: string, mtimeMs: number, key: string }][], total: number }}
   */
  listDbs(since) {
    /** @type {Map<string, { path: string, mtimeMs: number, key: string }>} */
    const latest = new Map();
    for (const r of this.roots) {
      const dir = path.join(r.dir, "conversations");
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith(".db")) continue;
        const p = path.join(dir, n);
        const st = dbStamp(p);
        if (!st || st.mtimeMs < since) continue;
        const id = n.slice(0, -3);
        const prev = latest.get(id);
        if (!prev || st.mtimeMs > prev.mtimeMs) latest.set(id, { path: p, mtimeMs: st.mtimeMs, key: st.key });
      }
    }
    const all = Array.from(latest.entries()).sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
    return { files: all.slice(0, MAX_SCAN_FILES), total: all.length };
  }
}

/** 本地时区当天 0 点再向前回溯 back 天（用 setDate 回溯，跨夏令时也落在 0 点） */
function startOfDay(nowMs, back) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

/** 把一组轮次汇总成区间用量（按模型聚合 + 折算费用）；字段形状与 today() 保持一致，供 periods() 复用 */
function rangeSummary(turns, prices, conversations) {
  const rows = groupByModel(turns, prices);
  const totals = rows.reduce((s, r) => ({
    input: add(s.input, r.input), cache: add(s.cache, r.cache), output: add(s.output, r.output), reqs: s.reqs + r.reqs,
  }), { input: null, cache: null, output: null, reqs: 0 });
  const cost = costOf(rows, prices);
  return {
    conversations,
    reqs: totals.reqs,
    totals: { ...totals, total: (totals.input || 0) + (totals.cache || 0) + (totals.output || 0) },
    byModel: rows,
    cost: cost ? cost.usd : null,
    costPartial: cost ? cost.partial : false,
  };
}

/**
 * 给逐请求记录补上折算费用（美元）：requests 为监控快照里的请求列表，按模型名匹配价目（与 costOf 同一套 priceFor）。
 * 没有价目、请求出错、或三项 Token 全缺失的记录 costUsd=null，不计入、不猜测。返回新数组，不修改入参。
 * @param {any[]} requests
 * @param {Record<string, any>} prices
 */
function annotateRequestCosts(requests, prices) {
  if (!Array.isArray(requests)) return [];
  const nz = (v) => v !== null && v !== undefined;
  return requests.map((r) => {
    if (!r || typeof r !== "object") return r;
    const p = r.status === "error" ? null : priceFor(prices, r.model);
    if (!p || !(nz(r.inputTokens) || nz(r.cacheReadTokens) || nz(r.outputTokens))) return { ...r, costUsd: null };
    const usd = ((r.inputTokens || 0) * p.input + (r.cacheReadTokens || 0) * p.cacheRead + (r.outputTokens || 0) * p.output) / 1e6;
    return { ...r, costUsd: Math.round(usd * 1e6) / 1e6 };
  });
}

module.exports = {
  SummaryData,
  annotateRequestCosts,
  startOfDay,
  decodeStepMetadata,
  readExecutionSteps,
  readConversationTurns,
  buildSessionSummary,
  groupByModel,
  costOf,
  priceFor,
  startOfToday,
  MAX_CHART_TURNS,
};
