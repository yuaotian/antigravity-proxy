"use strict";

/**
 * 提示词优化的用量账本：IDE 与桌面客户端共用 ~/.gemini/antigravity-proxy/optimizer-usage.jsonl（每行一条 JSON）。
 *
 * - 只记数值与元数据（时间、会话 ID、来源、模式、模型、调用次数、Token、耗时、结果），不记输入与结果正文；
 * - 来源（ide / client）由宿主进程决定，不采信页面自报；
 * - 新对话还没有会话 ID 时先记空，页面等到该输入框有了会话 ID 再追加一条归属记录（link）；
 * - 文件超过 1 MB 时只保留最近 2000 行。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FILE_NAME = "optimizer-usage.jsonl";
const MAX_BYTES = 1024 * 1024;
const KEEP_LINES = 2000;
const RECENT = 5;
const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const RUN_ID_RE = /^[0-9a-f]{16}$/;
const SOURCES = ["ide", "client"];

/** @param {string} home */
function usageFile(home) {
  return path.join(home, ".gemini", "antigravity-proxy", FILE_NAME);
}

const newRunId = () => crypto.randomBytes(8).toString("hex");
/** @param {any} v */
const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

/** 超限时截断为最近 KEEP_LINES 行（先写临时文件再改名，读者不会读到半截文件） @param {string} file */
function trimFile(file) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size <= MAX_BYTES) return;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-KEEP_LINES);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${lines.join("\n")}\n`);
  fs.renameSync(tmp, file);
}

/** 本地时区当天 0 点 @param {number} now */
function startOfDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 聚合一组运行记录。
 * @param {any[]} runs 按时间升序
 * @param {Record<string, any> | null} prices 与会话摘要同一份价目（为空时不算费用）
 */
function aggregate(runs, prices) {
  if (!runs.length) return null;
  const a = {
    runs: runs.length, normal: 0, deep: 0, ok: 0, failed: 0, cancelled: 0,
    calls: 0, input: 0, output: 0, thinking: 0, cache: 0, total: 0, ms: 0, estimated: false,
    /** @type {number | null} */ cost: null, costPartial: false,
    bySource: { ide: { runs: 0, total: 0 }, client: { runs: 0, total: 0 } },
    /** @type {any[]} */ recent: [],
  };
  for (const r of runs) {
    const total = r.input + r.output + r.cache;
    if (r.mode === "deep") a.deep += 1; else a.normal += 1;
    if (r.result === "ok") a.ok += 1; else if (r.result === "cancelled") a.cancelled += 1; else a.failed += 1;
    a.calls += r.calls; a.input += r.input; a.output += r.output; a.thinking += r.thinking; a.cache += r.cache; a.total += total; a.ms += r.ms;
    if (r.est) a.estimated = true;
    const s = a.bySource[/** @type {"ide" | "client"} */ (r.src)];
    if (s) { s.runs += 1; s.total += total; }
  }
  a.recent = runs.slice(-RECENT).reverse().map((r) => ({ at: r.at, mode: r.mode, src: r.src, provider: r.provider, model: r.model, total: r.input + r.output + r.cache, est: r.est, ms: r.ms, result: r.result }));
  if (prices && typeof prices === "object") {
    // 与会话摘要同一套价目匹配（priceFor）：内置模型标签如 “Gemini 4 Neon (XHigh)” 归一化后命中 gemini-4-neon
    const { costOf } = require("./summary-data");
    const c = costOf(runs.filter((r) => r.calls > 0).map((r) => ({ model: r.model, input: r.input, cache: r.cache, output: r.output })), prices);
    if (c) { a.cost = c.usd; a.costPartial = c.partial; }
  }
  return a;
}

/**
 * @param {{ home: string, now?: () => number, log?: (level: string, text: string) => void }} opts
 */
function createUsageBook(opts) {
  const file = usageFile(opts.home);
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  /** 解析缓存：文件大小与修改时间都没变就复用 */
  let cache = { key: "", runs: /** @type {any[]} */ ([]) };

  /** @param {any} rec */
  const append = (rec) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
      trimFile(file);
    } catch (e) {
      // 记账失败只记日志，不影响优化本身
      log("warn", `提示词优化用量写入失败：${String(/** @type {any} */ (e).message || e)}`);
    }
  };

  /** 读出全部运行记录，并把归属记录（link）应用到会话 ID 为空的运行上 */
  const readRuns = () => {
    let st;
    try { st = fs.statSync(file); } catch { return []; }
    const key = `${st.size}:${st.mtimeMs}`;
    if (cache.key === key) return cache.runs;
    /** @type {Map<string, any>} */
    const byId = new Map();
    /** @type {[string, string][]} */
    const links = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (!j || typeof j !== "object") continue;
      if (j.t === "link" && RUN_ID_RE.test(String(j.id)) && SESSION_ID_RE.test(String(j.sid))) { links.push([j.id, j.sid]); continue; }
      if (j.t !== "run" || !RUN_ID_RE.test(String(j.id))) continue;
      byId.set(j.id, {
        id: j.id, at: n(j.at), sid: SESSION_ID_RE.test(String(j.sid)) ? String(j.sid) : "",
        src: SOURCES.includes(j.src) ? j.src : "", mode: j.mode === "deep" ? "deep" : "normal",
        provider: j.provider === "custom" ? "custom" : "builtin", model: String(j.model || "").slice(0, 120),
        calls: n(j.calls), input: n(j.input), output: n(j.output), thinking: n(j.thinking), cache: n(j.cache),
        est: j.est === true, ms: n(j.ms), result: ["ok", "cancelled"].includes(j.result) ? j.result : "error",
      });
    }
    // 归属只补空白：已有会话 ID 的运行不会被改到别的会话
    for (const [id, sid] of links) { const r = byId.get(id); if (r && !r.sid) r.sid = sid; }
    const runs = [...byId.values()].sort((x, y) => x.at - y.at);
    cache = { key, runs };
    return runs;
  };

  return {
    file,
    newRunId,
    /**
     * 记一次运行（成功、失败、取消都记）。
     * @param {{ id: string, sessionId?: string, source: string, mode: string, provider: string, model?: string,
     *   meter?: { calls: number, input: number, output: number, thinking: number, cache: number, estimated: boolean } | null,
     *   ms: number, result: "ok" | "error" | "cancelled", code?: string }} r
     */
    record(r) {
      if (!RUN_ID_RE.test(r.id)) return;
      const m = r.meter || { calls: 0, input: 0, output: 0, thinking: 0, cache: 0, estimated: false };
      append({
        t: "run", id: r.id, at: now(), sid: SESSION_ID_RE.test(String(r.sessionId || "")) ? r.sessionId : "",
        src: SOURCES.includes(r.source) ? r.source : "", mode: r.mode === "deep" ? "deep" : "normal",
        provider: r.provider === "custom" ? "custom" : "builtin", model: String(r.model || "").slice(0, 120),
        calls: n(m.calls), input: n(m.input), output: n(m.output), thinking: n(m.thinking), cache: n(m.cache), est: m.estimated === true,
        ms: n(r.ms), result: r.result, code: String(r.code || "").slice(0, 40),
      });
    },
    /**
     * 新对话先优化后发送：把还没有会话 ID 的运行归到新会话。
     * @param {string[]} ids @param {string} sessionId
     * @param {(run: { at: number, ms: number }) => boolean} [accept] 额外条件（如：会话创建时间不早于这次运行开始）
     * @returns {number} 实际追加的条数
     */
    link(ids, sessionId, accept) {
      if (!SESSION_ID_RE.test(String(sessionId || ""))) return 0;
      const known = new Map(readRuns().map((r) => [r.id, r]));
      let count = 0;
      for (const id of Array.isArray(ids) ? ids.slice(0, 20) : []) {
        const r = known.get(id);
        if (!r || r.sid || (accept && !accept(r))) continue;
        append({ t: "link", id, sid: sessionId, at: now() });
        count += 1;
      }
      return count;
    },
    /**
     * 汇总：本会话（sessionId 为空时为 null）与今天（本地时区）的全部优化。
     * @param {{ sessionId?: string, prices?: Record<string, any> | null }} [q]
     */
    summary(q = {}) {
      const runs = readRuns();
      const sid = SESSION_ID_RE.test(String(q.sessionId || "")) ? String(q.sessionId) : "";
      const day = startOfDay(now());
      const prices = q.prices || null;
      return {
        session: sid ? aggregate(runs.filter((r) => r.sid === sid), prices) : null,
        today: aggregate(runs.filter((r) => r.at >= day), prices),
      };
    },
  };
}

module.exports = { usageFile, createUsageBook, aggregate, RUN_ID_RE, SESSION_ID_RE };
