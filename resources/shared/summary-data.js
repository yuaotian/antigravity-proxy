// @ts-check
"use strict";

/**
 * 会话摘要位数据层（Node，零外部依赖）：为聊天框标题行 / 输入框旁的摘要与展开面板提供数值。
 *
 * 隐私边界与 session-reader.js 一致：
 * - 只读 conversations/<id>.db 的 gen_metadata（数值、模型名、耗时、上下文占用）与 steps.metadata（时间戳）；
 * - 除 readMcpCalls 与 readTokenBreakdown 里的技能读取次数外（二者都只在 clientMcpDetail 开启时读取正文列，默认开启、可在设置里关闭），绝不读取 steps.step_payload 等正文列，不缓存、不下发任何提示词、回复或工具内容；
 * - readMcpCalls 是例外之一：由桌面桥按需调用（clientMcpDetail 默认开启，用户可在设置里关闭），只取 MCP 调用的参数与返回值，即读即用、不缓存，先脱敏再限长。
 *
 * 口径：
 * - 缓存读取不计入输入（cacheIncludedInInput=false），与 session-reader.js 一致；
 * - 吐字速度 = 本轮输出 Token ÷ 解码耗时（不含首字等待与工具调用时间），缺耗时则为 null；
 * - 实测 0 保持 0，缺失保持 null，前端展示为 “—”。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { decodeGenMetadataBlob, getDatabaseSync, defaultProductRoots, readSessionTitles } = require("./session-reader");

const MAX_CHART_TURNS = 24;
// 吐字速度明细侧栏最多返回的轮次（长会话只看最近这些轮，界面注明已截断）
const MAX_SPEED_TURNS = 500;
// 某一天的逐请求元数据上限（最新的在前，超出时 truncated=true）
const MAX_DAY_REQUESTS = 500;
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

/** @typedef {{ currentRun: true, beforeIdx?: number, runStartIdx?: number }} RunPage */

/**
 * 默认取最近 48 个步骤；桌面侧卡可只取最近一次输入后的步骤。旧库缺少元数据与真正的空表分别返回 null、[]。
 * 克隆自其他会话的生成记录由调用方已有的 gen_metadata 归属检查剔除；不访问计划、工具参数或正文列。
 * @param {any} db
 * @param {string} sessionId
 * @param {{ has: (idx: number) => boolean }} [foreignGenerations]
 * @param {RunPage} [page]
 */
function readExecutionSteps(db, sessionId, foreignGenerations = new Set(), page) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  const limit = 48;
  try {
    // 旧版 steps 缺少 status；仍可读时间，但不可将没有结束时间的旧行断言为正在执行。
    const cols = db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name);
    if (!cols.includes("idx") || !cols.includes("metadata")) return null;
    // step_type 只是一个整数列（步骤类型编号，不含内容）；旧库没有该列时行里不带 type
    const hasType = cols.includes("step_type");
    const select = `SELECT idx, metadata${cols.includes("status") ? ", status" : ""}${hasType ? ", step_type" : ""} FROM steps`;
    // 输入边界独立于 48 步窗口；每次向前翻页都复核，避免把新一轮拼进已展开的旧记录。
    const input = page?.currentRun && hasType
      ? db.prepare("SELECT idx, metadata FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1").get() : null;
    const runStartIdx = input && Number.isSafeInteger(input.idx) && input.idx >= 0 ? input.idx : null;
    const boundary = runStartIdx !== null ? decodeStepMetadata(input.metadata) : null;
    if (boundary?.isGeneration && foreignGenerations.has(boundary.genIndex)) return null;
    const before = page?.beforeIdx;
    if (before !== undefined || page?.runStartIdx !== undefined) {
      if (runStartIdx === null || page?.runStartIdx !== runStartIdx || before === undefined || !Number.isSafeInteger(before) || before <= runStartIdx) return null;
    }
    const where = runStartIdx === null ? "" : " WHERE idx > ?" + (before === undefined ? "" : " AND idx < ?");
    const args = runStartIdx === null ? [] : [runStartIdx];
    if (before !== undefined) args.push(before);
    const raw = db.prepare(select + where + " ORDER BY idx DESC LIMIT ?").all(...args, limit + 1);
    const rows = [];
    for (const step of raw.slice(0, limit)) {
      const index = Number(step.idx);
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const m = decodeStepMetadata(step.metadata);
      if (m.isGeneration && foreignGenerations.has(m.genIndex)) continue;
      const row = { index, createdMs: m.tsMs, startedMs: m.startedMs, completedMs: m.completedMs, running: step.status === STEP_STATUS_RUNNING && m.completedMs === null };
      if (hasType) row.type = step.step_type !== null && step.step_type !== undefined && Number.isSafeInteger(Number(step.step_type)) ? Number(step.step_type) : null; // NULL 记为未知，不能被 Number(null) 当成类型 0
      rows.push(row);
    }
    const result = { rows, truncated: raw.length > limit, sampledAt: Date.now() };
    if (!page?.currentRun) return result;
    // 游标必须取过滤前的最后一行；整页均为外来生成时也能前进。缺边界只展示观测窗口。
    const cursor = result.truncated ? raw[limit - 1].idx : null;
    const nextBeforeIdx = runStartIdx !== null && Number.isSafeInteger(cursor) && cursor > runStartIdx ? cursor : null;
    const head = runStartIdx !== null && before === undefined;
    const last = head && rows[0]?.index === raw[0]?.idx ? rows[0] : null;
    // 只认显式 FINISH 的完成时间；FILE_CHANGE 是记录次数，不代表不同文件数或写入成功。
    const completed = last?.type === 2 ? last.completedMs : null;
    return {
      ...result, runStartIdx, nextBeforeIdx,
      runInputMs: boundary?.tsMs ?? null, runStartedMs: boundary?.startedMs ?? null,
      runCompletedMs: completed !== null && completed >= (boundary?.startedMs ?? boundary?.tsMs ?? 0) ? completed : null,
      fileOperationCount: head && !result.truncated ? rows.filter((row) => row.type === 86).length : null,
    };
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
   * 本会话逐轮的吐字速度与耗时（会话概览「吐字速度明细」侧栏用，只在侧栏打开时请求）。
   * 与 session() 同一份逐轮记录（复用 readTurns 的 mtime 缓存，不重复解码），只给数值：轮次、时间、模型、输出 Token、速度、首字、生成时长、是否出错。
   * 最多返回最近 MAX_SPEED_TURNS 轮；读不到库返回 null（未知，不当作 0）。
   * @param {string} sessionId
   * @param {string} [hostSource]
   */
  speedTurns(sessionId, hostSource) {
    const db = this.findDb(sessionId, hostSource);
    const data = db ? this.readTurns(db, sessionId) : null;
    if (!data) return null;
    const all = data.turns;
    const rows = all.slice(-MAX_SPEED_TURNS).map((t, i, arr) => ({
      n: all.length - arr.length + i + 1,
      tsMs: t.tsMs,
      model: t.model || "",
      output: t.output,
      tps: speed(t.output, t.decodeMs),
      ttftMs: t.ttftMs,
      decodeMs: t.decodeMs,
      error: t.error === true,
    }));
    return { id: sessionId, sampledAt: data.mtimeMs, total: all.length, truncated: all.length > rows.length, rows };
  }

  /**
   * 运行进度（只读）：最近 48 个步骤的序号、状态与起止时间，不含计划、工具参数或正文。
   * 与本会话摘要一样按 hostSource 精确定位会话库；读不到库、没有 SQLite 支持或旧库没有步骤表时返回 null（未知，不当作 0）。
   * @param {string} sessionId
   * @param {string} [hostSource]
   * @param {RunPage} [page]
   */
  progress(sessionId, hostSource, page) {
    const dbPath = this.findDb(sessionId, hostSource);
    const DatabaseSync = getDatabaseSync();
    if (!dbPath || !DatabaseSync) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      // 同一只读快照内校验本轮边界及归属。只查询窗口内实际遇到的生成，避免每次翻页全表解码。
      db.exec("BEGIN");
      const target = String(sessionId).trim().toLowerCase();
      let lookup;
      try { lookup = db.prepare("SELECT data FROM gen_metadata WHERE idx = ?"); } catch { /* 旧库没有生成表 */ }
      const foreign = { has(idx) {
        const data = lookup?.get(idx)?.data;
        if (!data) return false;
        const origin = decodeGenMetadataBlob(data, idx).originCascadeId;
        return Boolean(origin && origin !== target);
      } };
      const result = readExecutionSteps(db, sessionId, foreign, page);
      db.exec("COMMIT");
      return result;
    } catch {
      return null;
    } finally {
      if (db) { try { db.close(); } catch { /* 忽略关闭失败 */ } }
    }
  }

  /**
   * 步骤内 MCP 调用详情（会读取步骤正文列，仅在用户开启 clientMcpDetail 后由桌面桥调用）。
   * 即读即用，不缓存；读不到库、没有 SQLite 支持或旧库缺列时返回 null（未知，不当作空）。
   * @param {string} sessionId
   * @param {string} [hostSource]
   */
  mcpCalls(sessionId, hostSource) {
    const dbPath = this.findDb(sessionId, hostSource);
    const DatabaseSync = getDatabaseSync();
    if (!dbPath || !DatabaseSync) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return readMcpCalls(db, sessionId);
    } catch {
      return null;
    } finally {
      if (db) { try { db.close(); } catch { /* 忽略关闭失败 */ } }
    }
  }

  /**
   * 会话 Token 统计（只读 gen_metadata 与 steps.metadata，不读正文列；按绑定的会话 ID 精确打开）。
   * 读不到库、没有 SQLite 支持或旧库缺列时返回 null（未知，不当作空）。
   * @param {string} sessionId
   * @param {string} [hostSource]
   * @param {{ readBodies?: boolean }} [opts] 由桌面桥按 clientMcpDetail 传入；false 时不读步骤正文列
   */
  tokenBreakdown(sessionId, hostSource, opts) {
    const dbPath = this.findDb(sessionId, hostSource);
    const DatabaseSync = getDatabaseSync();
    if (!dbPath || !DatabaseSync) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return readTokenBreakdown(db, sessionId, opts);
    } catch {
      return null;
    } finally {
      if (db) { try { db.close(); } catch { /* 忽略关闭失败 */ } }
    }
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
    // 今日吐字速度与首字均值（新对话的今日概览用）：算法与 buildSessionSummary 的会话均值一致——速度按输出 Token 总数 ÷ 生成总时长加权
    let decodeOut = 0, decodeMs = 0, ttftSum = 0, ttftN = 0;
    for (const t of all) {
      if (t.output !== null && t.decodeMs !== null && t.decodeMs > 0) { decodeOut += t.output; decodeMs += t.decodeMs; }
      if (t.ttftMs !== null) { ttftSum += t.ttftMs; ttftN += 1; }
    }
    const value = {
      since,
      sampledAt: now,
      conversations: files.length,
      reqs: totals.reqs,
      totals: { ...totals, total: (totals.input || 0) + (totals.cache || 0) + (totals.output || 0) },
      byModel: rows,
      cost: cost ? cost.usd : null,
      costPartial: cost ? cost.partial : false,
      avg: {
        tps: decodeMs > 0 ? Math.round((decodeOut / decodeMs) * 10000) / 10 : null,
        ttftMs: ttftN > 0 ? Math.round(ttftSum / ttftN) : null,
      },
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
    /** @type {Map<string, { date: string, tsMs: number, turns: Turn[], ids: Set<string> }>} */
    const buckets = new Map();
    // 先按时间升序建好每一天（含空白日），保证前端拿到的数组长度固定、顺序固定
    for (let i = n - 1; i >= 0; i -= 1) {
      const tsMs = startOfDay(now, i);
      buckets.set(dayKey(tsMs), { date: dayKey(tsMs), tsMs, turns: [], ids: new Set() });
    }
    let unknownTs = 0;
    for (const [id, f] of files) {
      const data = this.readTurns(f.path, id);
      if (!data) continue;
      for (const t of data.turns) {
        if (t.tsMs === null) { unknownTs += 1; continue; }
        if (t.tsMs < since || t.tsMs > now + 60000) continue;
        const b = buckets.get(dayKey(t.tsMs));
        if (b) { b.turns.push(t); b.ids.add(id); }
      }
    }
    const list = Array.from(buckets.values()).map((b) => {
      if (b.turns.length === 0) {
        return { date: b.date, tsMs: b.tsMs, has: false, reqs: 0, conversations: 0, errors: 0, input: null, cache: null, output: null, total: 0, cost: null, costPartial: false };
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
        conversations: b.ids.size,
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
   * 某一天的逐请求元数据（回答「不关联会话也能看全部请求」）：扫描该日及之后修改过的会话库，
   * 只读 gen_metadata 与 steps.metadata（不读 step_payload），返回开始时间落在当天的生成请求。
   * 时间取 steps.metadata 的创建时间；拿不到时间戳的轮次无法归入任何一天，计入 unknownTs。
   * endMs = startMs + ttftMs + decodeMs（有值时），否则为 null；最多返回 MAX_DAY_REQUESTS 条（开始时间新的在前）。
   * 日期非法或没有 SQLite 支持时返回 null（未知，不当作空）。
   * @param {string} dateKey 本地日期键 YYYYMMDD（也接受 YYYY-MM-DD）
   */
  /** 只给当前列表中的会话补标题；不改变数值和正文接口。 */
  sessionTitles(sessionIds) { return readSessionTitles(this.roots, sessionIds); }

  /** 近 30 个本地自然日的合并计数：聊天元数据 + 语义优化摘要，包含明确的空白日。 */
  requestIndex(optimizerDays = [], coverage = null) {
    const daily = this.daily({}, 30);
    const optimizer = new Map((Array.isArray(optimizerDays) ? optimizerDays : []).map((d) => [String(d.date), d]));
    const days = daily.days.map((d) => {
      const date = d.date.replace(/-/g, "");
      const log = optimizer.get(date);
      const count = log && Number.isFinite(log.count) ? Math.max(0, Math.trunc(log.count)) : 0;
      const complete = Boolean(coverage?.since && date >= coverage.since && getDatabaseSync() && !daily.truncated);
      return { date, count: d.reqs + count, chat: d.reqs, optimizer: count, conversations: d.conversations,
        complete, bytes: log?.bytes || 0 };
    });
    return { days, sampledAt: daily.sampledAt, unknownTs: daily.unknownTs,
      truncated: daily.truncated || !getDatabaseSync() || !Array.isArray(optimizerDays) };
  }

  requestsForDay(dateKey) {
    const range = parseDayKey(dateKey);
    if (!range || !getDatabaseSync()) return null;
    // 用 listDbs(since) 预筛选：该日之后还修改过的会话库也可能含当天的请求（长会话跨天），所以只按起点过滤
    const { files, total } = this.listDbs(range.since);
    /** @type {any[]} */
    const rows = [];
    let unknownTs = 0;
    for (const [id, f] of files) {
      const data = this.readTurns(f.path, id);
      if (!data) continue;
      for (const t of data.turns) {
        if (t.tsMs === null || t.tsMs === undefined) { unknownTs += 1; continue; }
        if (t.tsMs < range.since || t.tsMs >= range.until) continue;
        const startMs = t.tsMs;
        const decode = Number.isFinite(t.decodeMs) ? Number(t.decodeMs) : null;
        const ttft = Number.isFinite(t.ttftMs) ? Number(t.ttftMs) : 0;
        rows.push({
          sid: id,
          gen: t.gen,
          model: t.model || "",
          startMs,
          endMs: decode === null ? null : startMs + ttft + decode,
          ttftMs: t.ttftMs,
          decodeMs: t.decodeMs,
          input: t.input,
          cache: t.cache,
          output: t.output,
          thinking: t.thinking,
          contextTokens: t.contextTokens,
          contextLimit: t.contextLimit,
          error: t.error === true,
        });
      }
    }
    rows.sort((a, b) => b.startMs - a.startMs);
    const truncated = rows.length > MAX_DAY_REQUESTS || total > files.length;
    const visible = rows.slice(0, MAX_DAY_REQUESTS);
    const titles = this.sessionTitles(visible.map((r) => r.sid));
    for (const row of visible) row.title = titles[row.sid] || "";
    return { date: range.key, rows: visible, truncated, unknownTs };
  }

  /**
   * 单轮轨迹：用户输入、思考摘要、工具调用与错误（本地库可读部分）。
   * 默认不调用；请求详情里由用户显式开启后才取数。
   * @param {string} sessionId
   * @param {number} gen
   * @param {string} [hostSource]
   */
  turnTrace(sessionId, gen, hostSource) {
    const dbPath = this.findDb(sessionId, hostSource);
    const DatabaseSync = getDatabaseSync();
    if (!dbPath || !DatabaseSync) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return readTurnTrace(db, sessionId, gen);
    } catch {
      return null;
    } finally {
      if (db) { try { db.close(); } catch { /* ignore */ } }
    }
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

/**
 * 日期键 → 当天本地 0 点（since）与次日 0 点（until）；只接受 YYYYMMDD 与 YYYY-MM-DD，
 * 非法格式或不存在的日期（如 2026-02-30 会被 Date 顺延）返回 null。
 * @param {string} key
 */
function parseDayKey(key) {
  const s = String(key || "").trim();
  let y = 0;
  let m = 0;
  let d = 0;
  if (/^\d{8}$/.test(s)) { y = Number(s.slice(0, 4)); m = Number(s.slice(4, 6)); d = Number(s.slice(6, 8)); }
  else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { y = Number(s.slice(0, 4)); m = Number(s.slice(5, 7)); d = Number(s.slice(8, 10)); }
  else return null;
  const start = new Date(y, m - 1, d, 0, 0, 0, 0);
  if (start.getFullYear() !== y || start.getMonth() !== m - 1 || start.getDate() !== d) return null;
  const next = new Date(y, m - 1, d + 1, 0, 0, 0, 0);
  return { key: `${y}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}`, since: start.getTime(), until: next.getTime() };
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

// ============================================================
// 步骤内 MCP 调用详情（读取 steps.step_payload 正文）
// 仅由桌面桥在用户开启 clientMcpDetail 后调用；即读即用，不缓存、不落盘；参数与返回值先脱敏再限长。
// step_payload 结构来自对真实会话库的只读探查（未见宿主文档，随宿主升级需复核）：
//   字段 5.4.2 = 工具名（call_mcp_tool），5.4.3 = 含 ServerName / ToolName / Arguments 的 JSON，140.2.6.2.3 = 返回文本。
// ============================================================

const MCP_STEP_TYPE = 132; // 工具执行步骤
const MCP_PROXY_TOOL = "call_mcp_tool";
const MCP_SCAN_STEPS = 96; // 最多回看的工具步骤数
const MCP_MAX_CALLS = 24; // 最多返回的 MCP 调用数
const MCP_MAX_PAYLOAD = 1048576; // 单步正文超过 1 MB 直接跳过
const MCP_MAX_TEXT = 8000; // 参数、返回值各自的字符上限
const TRACE_MAX_STEPS = 30; // 单轮轨迹最多展示的步骤数
const MCP_SECRET_KEY_RE = /api[-_]?key|token|passw(?:or)?d|secret|authorization|cookie|credential|private[-_]?key/i;
const MCP_SECRET_TEXT_RE = /(api[-_]?key|token|passw(?:or)?d|secret|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi;

/** 严格解析一层 protobuf：必须恰好读完，否则视为非消息；只保留长度前缀字段，其余字段跳过 */
function mcpParse(buf) {
  const st = { off: 0 };
  const out = [];
  try {
    while (st.off < buf.length) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, buf.length)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn < 1 || fn > 2000) return null;
      if (wt === 2) {
        const len = Number(readVarint(buf, st, buf.length));
        const start = st.off;
        st.off += len;
        if (st.off > buf.length) return null;
        out.push({ fn, sub: buf.subarray(start, st.off) });
      } else if (wt === 0 || wt === 1 || wt === 5) skip(buf, st, wt, buf.length);
      else return null;
    }
  } catch { return null; }
  return out;
}

/** 沿字段号路径（同号重复取第一个）取严格 UTF-8 文本；含控制字符或编码非法一律视为非文本 */
function mcpText(buf, route) {
  let cur = buf;
  for (const fn of route) {
    const f = mcpParse(cur)?.find((x) => x.fn === fn);
    if (!f) return null;
    cur = f.sub;
  }
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(cur);
    return /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s) ? null : s;
  } catch { return null; }
}

/** 文本里形如 key=value / "key": "value" 的凭据与 Bearer 令牌整值替换 */
function mcpRedactText(s) {
  return String(s).replace(MCP_SECRET_TEXT_RE, "$1$2[已脱敏]").replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/g, "Bearer [已脱敏]");
}

/** 递归脱敏：键名像凭据的整值替换，其余结构不变；层数与条目数有上限 */
function mcpRedactValue(v, depth = 0) {
  if (depth > 8) return "[过深]";
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => mcpRedactValue(x, depth + 1));
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v).slice(0, 50)) o[k] = MCP_SECRET_KEY_RE.test(k) ? "[已脱敏]" : mcpRedactValue(x, depth + 1);
    return o;
  }
  return typeof v === "string" ? mcpRedactText(v) : v;
}

/** 参数可能是对象，也可能是 JSON 字符串；统一输出脱敏后的缩进文本 */
function mcpFormatArgs(raw) {
  let v = raw;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return mcpRedactText(v); } }
  return typeof v === "string" ? mcpRedactText(v) : JSON.stringify(mcpRedactValue(v), null, 2) ?? "";
}

/** 限长并标记是否被截断 */
function mcpClip(s) {
  return s.length > MCP_MAX_TEXT ? { text: s.slice(0, MCP_MAX_TEXT), truncated: true } : { text: s, truncated: false };
}

/**
 * 读取某一轮的"轨迹"内容（用户输入、思考摘要、工具调用与错误）。
 * 本地会话库不保存助手最终回复正文，也不保存每轮完整请求体；这里只取实际存在的字段，
 * 解析失败或结构变化时如实返回空，不猜测。默认由用户在请求详情里显式开启后才调用。
 * @param {any} db 已只读打开的会话库
 * @param {string} sessionId
 * @param {number} gen 生成序号（gen_metadata.idx）
 */
function readTurnTrace(db, sessionId, gen) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  const g = Number(gen);
  if (!Number.isSafeInteger(g) || g < 0) return null;
  try {
    const cols = db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name);
    if (!["idx", "step_type", "metadata", "step_payload"].every((c) => cols.includes(c))) return null;
    // 先取序号与元数据，按生成序号归组；正文再按需逐条读取，避免整库载入
    const rows = db.prepare("SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC").all();
    const mine = [];
    /** 用户输入步骤里 19.3 会重复出现（附件/上下文占位），取其中最长的一段文本作为提示词 */
    const promptOf = (buf) => {
      let best = null;
      for (const a of (mcpParse(buf) || []).filter((x) => x.fn === 19)) {
        for (const b of (mcpParse(a.sub) || []).filter((x) => x.fn === 3)) {
          const t = mcpText(b.sub, [1]);
          if (t !== null && t.trim() && (!best || t.length > best.length)) best = t;
        }
      }
      return best;
    };
    /** @type {number[]} */
    const userCandidates = [];
    /** 所有生成步骤的位置：用于判断用户输入与当前轮之间是否隔着别的轮次 */
    const genStepIdx = [];
    const getP = db.prepare("SELECT step_payload AS p FROM steps WHERE idx = ?");
    for (const r of rows) {
      const index = Number(r.idx);
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const m = decodeStepMetadata(/** @type {any} */ (r).metadata);
      if (m.isGeneration) genStepIdx.push(index);
      const buf = () => { const x = getP.get(index); return x && x.p instanceof Uint8Array ? x.p : null; };
      if (Number(r.step_type) === 14) {
        // 用户输入步骤没有可靠的生成序号，先记录位置，稍后按本轮起点挑最近的一条
        const p = buf();
        if (p && promptOf(p) !== null) userCandidates.push(index);
        continue;
      }
      if (m.genIndex !== g) continue;
      mine.push({ index, type: Number(r.step_type), buf: buf() });
    }
    if (mine.length === 0 && userCandidates.length === 0) return null;
    // 用户输入：优先取本轮第一条步骤之前最近的一条；找不到时退回最后一条
    const firstIdx = mine.length ? mine[0].index : Infinity;
    const before = userCandidates.filter((i) => i < firstIdx);
    const userIdx = before.length ? before[before.length - 1] : userCandidates.length ? userCandidates[userCandidates.length - 1] : null;
    // 中间还隔着别的生成步骤时，说明这条用户输入属于更早的轮次（后续轮次可能不落库），宁可不展示也不张冠李戴
    const adjacent = userIdx !== null && !genStepIdx.some((i) => i > userIdx && i < firstIdx);
    const showUserIdx = adjacent ? userIdx : null;
    // 用户输入：取本轮第一条步骤之前最近的一条，找不到时退回最后一条
    let user = null;
    if (showUserIdx !== null) {
      const p = getP.get(showUserIdx);
      const t = p && p.p instanceof Uint8Array ? promptOf(p.p) : null;
      if (t !== null) user = mcpClip(mcpRedactText(t));
    }
    const steps = [];
    for (const s of mine.slice(0, TRACE_MAX_STEPS)) {
      if (!s.buf) continue;
      const pick = (...routes) => { for (const r of routes) { const t = mcpText(/** @type {Uint8Array} */ (s.buf), r); if (t !== null) return t; } return null; };
      const name = pick([5, 4, 2], [20, 7, 2]);
      const args = pick([5, 4, 3], [20, 7, 3]);
      const thought = pick([20, 3]);
      const status = pick([20, 8]);
      const result = pick([140, 2, 6, 2, 3], [14, 4]);
      const err = pick([24, 3, 2], [24, 3, 1], [24, 3, 5], [24, 3, 9]);
      if (name === null && args === null && thought === null && status === null && result === null && err === null) continue;
      const clip = (v) => (v === null ? null : mcpClip(mcpRedactText(String(v))));
      const a = clip(args); const th = clip(thought); const rs = clip(result); const er = clip(err);
      steps.push({
        idx: s.index, type: s.type,
        name: name === null ? null : String(name).slice(0, 80),
        args: a ? a.text : null, argsTruncated: a ? a.truncated : false,
        thought: th ? th.text : null, thoughtTruncated: th ? th.truncated : false,
        status: status === null ? null : String(status).slice(0, 200),
        result: rs ? rs.text : null, resultTruncated: rs ? rs.truncated : false,
        error: er ? er.text : null, errorTruncated: er ? er.truncated : false,
      });
    }
    return { gen: g, user, steps, count: steps.length, sampledAt: Date.now() };
  } catch { return null; }
}

/**
 * 读取最近的 MCP 调用（工具名、参数、返回值）。旧库缺少所需列时返回 null（未知，不当作空）。
 * 先只取序号与错误详情长度（不读内容），再逐步读取正文，凑满 MCP_MAX_CALLS 条即停，避免一次载入大量正文。
 * @param {any} db 已按绑定 ID 只读打开的会话库
 * @param {string} sessionId
 */
function readMcpCalls(db, sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  try {
    const cols = db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name);
    if (!["idx", "step_type", "step_payload", "error_details"].every((c) => cols.includes(c))) return null;
    const ids = db.prepare("SELECT idx, length(error_details) AS el FROM steps WHERE step_type = ? AND length(step_payload) <= ? ORDER BY idx DESC LIMIT ?").all(MCP_STEP_TYPE, MCP_MAX_PAYLOAD, MCP_SCAN_STEPS);
    const get = db.prepare("SELECT step_payload AS p FROM steps WHERE idx = ?");
    const rows = [];
    for (const r of ids) {
      if (rows.length >= MCP_MAX_CALLS) break;
      const index = Number(r.idx);
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const raw = get.get(index);
      const buf = raw && raw.p instanceof Uint8Array ? raw.p : null;
      if (!buf || mcpText(buf, [5, 4, 2]) !== MCP_PROXY_TOOL) continue;
      const argText = mcpText(buf, [5, 4, 3]);
      let call = null;
      try { call = JSON.parse(argText || ""); } catch { /* 参数 JSON 缺失或损坏：工具名留空，参数按原文脱敏显示 */ }
      const obj = call && typeof call === "object" && !Array.isArray(call) ? call : null;
      const args = mcpClip(obj ? ("Arguments" in obj ? mcpFormatArgs(obj.Arguments) : "") : mcpRedactText(argText || ""));
      const res = mcpText(buf, [140, 2, 6, 2, 3]) ?? mcpText(buf, [140, 2, 6, 2, 4]);
      const result = res === null ? null : mcpClip(mcpRedactText(res));
      rows.push({
        index,
        server: typeof obj?.ServerName === "string" ? obj.ServerName.slice(0, 80) : null,
        tool: typeof obj?.ToolName === "string" ? obj.ToolName.slice(0, 80) : null,
        args: args.text,
        argsTruncated: args.truncated,
        result: result ? result.text : null,
        resultTruncated: result ? result.truncated : false,
        // 错误详情列非空视为出错；探查的会话库里尚未见到失败样本，此判定未经验证
        errored: Number(r.el) > 0,
      });
    }
    return { rows, sampledAt: Date.now() };
  } catch { return null; }
}

// ============================================================
// Token 统计（会话概览的完整统计页）
// ============================================================
// 只读 gen_metadata（逐请求的上下文构成）、steps.metadata（哪些步骤是模型请求）与 steps.step_type（只数个数），不读 step_payload 正文列；唯一例外是技能读取次数（只在内存里比对工具名与是否含 SKILL.md，不返回、不缓存任何正文），它受 clientMcpDetail 控制，关闭时不查询正文列，技能读取次数记为 null（未知）。
// 口径（估算）：每次请求的上下文 = 固定部分（系统提示词、规则、技能、工具定义等，取最近一次请求的明细并视为每次相同）
// + 当时已存在的消息（消息所属步骤序号小于该请求的步骤序号即视为已存在）。逐条消息的 Token 数由宿主给出；
// 一条助手消息里的正文 / 工具调用 / 思考只能按字节占比拆分，所以各项都是近似值。分类名归到哪个统计项是按名称推断的，宿主没有公开文档。
const BD_GROUP = { "System Prompt": "system", Rules: "system", Skills: "skills", Plugins: "skills", Tools: "toolDefs", "Mcp Tools": "toolDefs", Subagents: "toolDefs" };
const BD_KEYS = ["system", "user", "skills", "thinking", "toolDefs", "injected", "toolCalls", "reply", "other"];
const BD_USER_TAG = Buffer.from("<USER_REQUEST>");

/** 严格解析一层 protobuf（含数值字段）：必须恰好读完，否则返回 null；长度前缀字段只保留字节视图，不解码成文本 */
function bdParse(buf) {
  const st = { off: 0 };
  const out = [];
  try {
    while (st.off < buf.length) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, buf.length)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn < 1 || fn > 3000) return null;
      if (wt === 0) out.push({ fn, v: Number(readVarint(buf, st, buf.length)) });
      else if (wt === 2) {
        const len = Number(readVarint(buf, st, buf.length));
        const start = st.off;
        st.off += len;
        if (st.off > buf.length) return null;
        out.push({ fn, sub: buf.subarray(start, st.off) });
      } else if (wt === 1 || wt === 5) { skip(buf, st, wt, buf.length); out.push({ fn }); }
      else return null;
    }
  } catch { return null; }
  return out;
}
const bdAll = (p, fn) => (p ? p.filter((x) => x.fn === fn) : []);
const bdSub = (p, fn) => { const x = bdAll(p, fn).find((e) => e.sub); return x ? bdParse(x.sub) : null; };
const bdNum = (p, fn) => { const x = bdAll(p, fn).find((e) => e.v !== undefined); return x ? x.v : 0; };
const bdLen = (p, fn) => { const x = bdAll(p, fn).find((e) => e.sub); return x ? x.sub.length : 0; };
/** 分类标签：只接受不超过 24 字节的可见 ASCII，其余一律视为未知（返回空串） */
function bdLabel(sub) {
  if (!sub || sub.length === 0 || sub.length > 24) return "";
  let s = "";
  for (const c of sub) { if (c < 32 || c > 126) return ""; s += String.fromCharCode(c); }
  return s;
}
/** 用户消息以固定的 <USER_REQUEST> 标记开头：只比对前 64 字节，不解码、不返回内容 */
const bdIsUser = (sub) => Boolean(sub) && Buffer.from(sub.buffer, sub.byteOffset, Math.min(64, sub.length)).includes(BD_USER_TAG);

/**
 * 读取本会话的 Token 统计。旧库缺表或解不出明细时 categories 为 null（未知，不当作 0）。
 * @param {any} db 已按绑定 ID 只读打开的会话库
 * @param {string} sessionId
 * @param {{ readBodies?: boolean }} [opts] readBodies 为 false 时不读步骤正文列（技能读取次数记为 null）；默认 true
 */
function readTokenBreakdown(db, sessionId, opts = {}) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  try {
    const target = sessionId.toLowerCase();
    const mine = new Set();
    let input = null, cache = null, ctxTotal = 0, last = null;
    // 每次请求实测的上下文占用（按生成序号）与请求所在步骤的生成序号：用来校正压缩过上下文的长会话
    const ctxByGen = new Map();
    const genOf = [];
    // 同一个生成序号可能对应多个步骤（上下文压缩时会重复出现）：每个序号只算一次请求，取最后一个步骤
    const byGen = new Map();
    for (const row of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all()) {
      if (!row || !row.data) continue;
      const idx = Number(row.idx || 0);
      const buf = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
      const d = decodeGenMetadataBlob(buf, idx);
      // 分叉 / 旁路会话克隆来的父会话记录不算本会话
      if (d.originCascadeId && d.originCascadeId !== target) continue;
      mine.add(idx);
      input = add(input, d.inputTokens);
      cache = add(cache, d.cacheReadTokens);
      ctxTotal += d.contextTokens || 0;
      if (d.contextTokens) ctxByGen.set(idx, d.contextTokens);
      last = buf;
    }
    // 模型请求所在的步骤序号（升序）：消息与请求的先后关系据此判断
    const gens = [];
    for (const s of db.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC").all()) {
      const sm = decodeStepMetadata(s.metadata);
      if (sm.isGeneration && mine.has(sm.genIndex)) byGen.set(sm.genIndex, Number(s.idx));
    }
    for (const [genIndex, stepIdx] of [...byGen.entries()].sort((a, b) => a[1] - b[1])) { gens.push(stepIdx); genOf.push(genIndex); }
    // 步骤类型分布：只数 step_type 这一列（不读正文列）；旧库缺这一列时记为 null（未知）
    let stepTypes = null;
    try { stepTypes = db.prepare("SELECT step_type AS t, COUNT(*) AS n FROM steps GROUP BY step_type ORDER BY n DESC LIMIT 32").all().map((r) => ({ type: Number(r.t), count: Number(r.n) })); } catch { /* 旧库没有 step_type 列 */ }
    // 上下文压缩次数：类型 23 的步骤。对真实会话库的探查里它出现在上下文骤降之处，紧邻的消息带压缩摘要标记（宿主没有公开文档，属推断）；缺 step_type 列时为 null（未知）
    const compactions = stepTypes ? (stepTypes.find((x) => x.type === 23) || { count: 0 }).count : null;
    // 技能文件读取次数：工具名为读 / 查看文件、参数里含 SKILL.md 的步骤个数。只在内存里比对，不返回、不缓存任何正文；缺列或读取失败记为 null（未知）
    let skillReads = null;
    // 关闭 clientMcpDetail 时不查询正文列，技能读取次数保持未知
    if (opts.readBodies !== false) try {
      let n = 0;
      const sr = db.prepare("SELECT step_payload AS p FROM steps WHERE step_type = ? AND length(step_payload) <= ? ORDER BY idx DESC LIMIT ?").all(MCP_STEP_TYPE, MCP_MAX_PAYLOAD, 1500);
      for (const r of sr) {
        const b = r && r.p instanceof Uint8Array ? r.p : null;
        if (!b) continue;
        const tool = mcpText(b, [5, 4, 2]);
        if (tool && /^(read|view)[_-]/i.test(tool) && (mcpText(b, [5, 4, 3]) || "").includes("SKILL.md")) n++;
      }
      skillReads = n;
    } catch { skillReads = null; }
    // 缓存命中率保留两位小数，与统计页展示一致（无数据时为 null，不当作 0）
    const hit2 = cache !== null && input !== null && cache + input > 0 ? Math.round((cache / (cache + input)) * 10000) / 100 : null;
    const base = { sampledAt: Date.now(), reqs: gens.length, total: null, measuredContext: ctxTotal || null, categories: null, hitRate: hit2, stepTypes, compactions, skillReads, rulesTokens: null };
    const m = bdSub(last ? bdParse(last) : null, 1);
    const bd = bdSub(bdSub(bdSub(m, 9), 10), 3);
    if (!m || !bd || gens.length === 0) return base;
    const cat = Object.fromEntries(BD_KEYS.map((k) => [k, 0]));
    // 每次请求的固定部分之和，以及每条消息的（所属步骤序号, Token 数），后面用来估算每次请求的上下文
    let fixedSum = 0;
    const msgTok = [];
    // 固定部分里各项的 Token 数（按分类名），用于给 Rules 单独取数
    const fixedBy = Object.create(null);
    // 固定部分：每次请求都带，乘以请求数
    for (const e of bdAll(bd, 1)) {
      const q = e.sub ? bdParse(e.sub) : null;
      if (!q) continue;
      const name = bdLabel(bdAll(q, 1).find((x) => x.sub)?.sub);
      if (name === "Chat Messages") continue;
      const n = bdNum(q, 4);
      fixedSum += n;
      fixedBy[name] = n;
      cat[BD_GROUP[name] || "other"] += n * gens.length;
    }
    // 消息部分：每条消息计入它存在期间的每一次请求
    for (const e of bdAll(m, 2)) {
      const q = e.sub ? bdParse(e.sub) : null;
      if (!q) continue;
      const role = bdNum(q, 2), at = bdNum(q, 18);
      msgTok.push([at, bdNum(q, 4)]);
      let times = 0;
      for (const g of gens) if (at < g) times++;
      const w = bdNum(q, 4) * times;
      if (!w) continue;
      if (role === 1) cat[bdIsUser(bdAll(q, 3).find((x) => x.sub)?.sub) ? "user" : "injected"] += w;
      else if (role === 4) cat.toolCalls += w;
      else if (role === 2) {
        const [b3, b6, b11] = [bdLen(q, 3), bdLen(q, 6), bdLen(q, 11)];
        const sum = b3 + b6 + b11;
        if (!sum) cat.reply += w;
        else { cat.reply += (w * b3) / sum; cat.toolCalls += (w * b6) / sum; cat.thinking += (w * b11) / sum; }
      } else cat.other += w;
    }
    // 校正：宿主压缩过上下文的长会话里，压缩前的请求带的消息已不在最后一次请求的消息列表里，上面的累计会偏低。
    // 以每次请求实测的上下文占用为准，估算缺的部分记入「其他」，不按比例硬摊到别的分类上；差距不超过实测上下文的 2% 与 64 Token 中较大者时视为误差忽略。
    gens.forEach((g, i) => {
      const measured = ctxByGen.get(genOf[i]);
      if (!measured) return;
      let est = fixedSum;
      for (const [at, tk] of msgTok) if (at < g) est += tk;
      const gap = measured - est;
      if (gap > Math.max(64, measured * 0.02)) cat.other += gap;
    });
    let total = 0;
    for (const k of BD_KEYS) { cat[k] = Math.round(cat[k]); total += cat[k]; }
    return { ...base, total, categories: cat, rulesTokens: Number.isFinite(fixedBy.Rules) ? fixedBy.Rules : null };
  } catch { return null; }
}

module.exports = {
  readMcpCalls,
  readTurnTrace,
  readTokenBreakdown,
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
  MAX_SPEED_TURNS,
  MAX_DAY_REQUESTS,
  parseDayKey,
};
