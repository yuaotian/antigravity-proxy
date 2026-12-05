"use strict";

/**
 * 提示词优化的用量账本：IDE 与桌面客户端共用 ~/.gemini/antigravity-proxy/optimizer-usage.jsonl（每行一条 JSON）。
 *
 * - 只记数值与元数据（时间、会话 ID、来源、模式、模型、调用次数、Token、耗时、结果），不记输入与结果正文；
 * - 来源（ide / client）由宿主进程决定，不采信页面自报；
 * - 新对话还没有会话 ID 时先记空，页面等到该输入框有了会话 ID 再追加一条归属记录（link）；
 * - 模型来源（provider）区分内置（builtin，经语言服务器调用 Antigravity 内置模型）与第三方（custom，自定义接口）：
 *   降级回退时一次运行可能两者混用，按模型拆开的明细（parts）各自带 pv；
 * - 文件超过 8 MB 时先丢掉 150 天前的记录，仍超限再只保留最近约 6 MB 的行（热力图回看 140 天，需要按天统计）。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FILE_NAME = "optimizer-usage.jsonl";
const MAX_BYTES = 8 * 1024 * 1024;
/** 按时间保留的天数：覆盖概览热力图的 140 天（近 20 周） */
const KEEP_DAYS = 150;
const RECENT = 5;
const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const RUN_ID_RE = /^[0-9a-f]{16}$/;
const SOURCES = ["ide", "client"];
const PROVIDERS = /** @type {const} */ (["builtin", "custom"]);

/** @param {string} home */
function usageFile(home) {
  return path.join(home, ".gemini", "antigravity-proxy", FILE_NAME);
}

const newRunId = () => crypto.randomBytes(8).toString("hex");
/** @param {any} v */
const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
/** 模型来源归一：只认 custom / builtin，其它一律按 fallback 处理 @param {any} v @param {"builtin" | "custom" | ""} [fallback] */
const pvOf = (v, fallback = "") => (v === "custom" || v === "builtin" ? v : fallback);

/**
 * 超限时裁剪（先写临时文件再改名，读者不会读到半截文件）：先按时间丢掉 KEEP_DAYS 天前的行，仍超限再只保留最近 KEEP_LINES 行。
 * @param {string} file @param {number} nowMs
 */
function trimFile(file, nowMs) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size <= MAX_BYTES) return;
  const cutoff = nowMs - KEEP_DAYS * 86400000;
  let lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).filter((line) => {
    // 解析不了的行（半截、损坏）顺手丢掉；没有时间戳的行保留，交给下面的字节兜底
    try { const j = JSON.parse(line); return !(Number(j && j.at) > 0) || Number(j.at) >= cutoff; } catch { return false; }
  });
  // 仍超过上限的四分之三：从最新往回保留到该字节数为止（留出余量，避免之后每次追加都触发整文件重写）
  const budget = MAX_BYTES * 0.75;
  let bytes = lines.reduce((s, l) => s + Buffer.byteLength(l) + 1, 0);
  if (bytes > budget) {
    let keepFrom = lines.length;
    bytes = 0;
    while (keepFrom > 0 && bytes + Buffer.byteLength(lines[keepFrom - 1]) + 1 <= budget) { keepFrom -= 1; bytes += Buffer.byteLength(lines[keepFrom]) + 1; }
    lines = lines.slice(keepFrom);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${lines.join("\n")}\n`);
  fs.renameSync(tmp, file);
}

/** 本地时区当天 0 点（back 为往前推的天数，与 summary-data 的区间口径一致：近 3 天 = 今天 + 前 2 天） @param {number} now @param {number} [back] */
function startOfDay(now, back = 0) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

/** 本地自然日键 YYYY-MM-DD（与 summary-data.daily 的 date 字段同格式，热力图按它对齐） @param {number} ms */
function dayKey(ms) {
  const d = new Date(ms);
  const p2 = (/** @type {number} */ v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/**
 * 一次运行按模型拆开的用量：降级回退时一次运行会用到多个模型（parts），没有 parts 的旧记录整笔记在 r.model 名下。
 * 每段都带 pv（模型来源）；旧记录的 parts 没有 pv 时按整次运行的来源归属。
 * @param {any} r @returns {{ model: string, calls: number, input: number, output: number, cache: number, est: boolean, pv: "builtin" | "custom" }[]}
 */
function partsOf(r) {
  const runPv = pvOf(r.provider, "builtin");
  if (Array.isArray(r.parts) && r.parts.length) return r.parts.map((/** @type {any} */ p) => ({ ...p, pv: pvOf(p.pv, runPv) }));
  return [{ model: r.model || "", calls: r.calls, input: r.input, output: r.output, cache: r.cache, est: r.est, pv: runPv }];
}

/**
 * 价目查找器：内置模型用会话摘要同一份价目表（priceFor）；第三方模型优先用 models.dev 的官方公开价（catalogPrice），
 * 目录未收录时再退回价目表（例如用户经中转调用的官方模型名恰好在价目表里）。
 * @param {Record<string, any> | null} prices
 * @param {((model: string) => ({ input: number, output: number, cacheRead: number, approx?: boolean } | null)) | null} [catalogPrice]
 * @returns {(model: string, pv: string) => ({ input: number, output: number, cacheRead: number, src: "table" | "catalog", approx: boolean } | null)}
 */
function makePricer(prices, catalogPrice) {
  const table = prices && typeof prices === "object" ? prices : null;
  /** @type {any} */
  let priceFor = null;
  return (model, pv) => {
    if (pv === "custom" && typeof catalogPrice === "function") {
      let c = null;
      try { c = catalogPrice(model); } catch { c = null; }
      if (c) return { input: c.input, output: c.output, cacheRead: c.cacheRead, src: "catalog", approx: c.approx === true };
    }
    if (!table) return null;
    if (!priceFor) priceFor = require("./summary-data").priceFor;
    const p = priceFor(table, model);
    return p ? { ...p, src: "table", approx: false } : null;
  };
}

/** 一段用量折算成美元（价目单位：美元 / 百万 Token） @param {{ input: number, cache: number, output: number }} p @param {{ input: number, output: number, cacheRead: number }} pr */
const usdOf = (p, pr) => ((p.input || 0) * pr.input + (p.cache || 0) * pr.cacheRead + (p.output || 0) * pr.output) / 1e6;
const round4 = (/** @type {number} */ v) => Math.round(v * 10000) / 10000;

/**
 * 按模型分组（「额度与用量」的「模型消耗占比」并入语义优化时用；字段与 summary-data 的 byModel 一致，另带 est 估算标记与 pv 来源）。
 * 按 Token 降序；同值按调用数、模型名，顺序稳定。
 * @param {any[]} runs @param {Record<string, any> | null} prices
 * @param {Parameters<typeof makePricer>[1]} [catalogPrice]
 */
function groupRunsByModel(runs, prices, catalogPrice) {
  const pricer = makePricer(prices, catalogPrice);
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const r of runs) {
    for (const p of partsOf(r)) {
      if (!p.calls) continue;
      // 同名模型理论上不会既是内置又是第三方，仍按来源分开，避免价目口径混在一行
      const key = `${p.pv}|${p.model || "unknown"}`;
      const m = map.get(key) || { model: p.model || "unknown", pv: p.pv, reqs: 0, input: 0, cache: 0, output: 0, est: false };
      m.reqs += p.calls; m.input += p.input; m.cache += p.cache; m.output += p.output;
      if (p.est) m.est = true;
      map.set(key, m);
    }
  }
  return [...map.values()].map((m) => {
    const pr = pricer(m.model, m.pv);
    return { ...m, total: m.input + m.cache + m.output, costUsd: pr ? round4(usdOf(m, pr)) : null, costSrc: pr ? pr.src : null, costApprox: Boolean(pr && pr.approx) };
  }).sort((a, b) => (b.total - a.total) || (b.reqs - a.reqs) || String(a.model).localeCompare(String(b.model)));
}

/** 单个来源（内置 / 第三方）的小计 */
function emptySub() {
  return {
    runs: 0, ok: 0, failed: 0, calls: 0, input: 0, output: 0, cache: 0, total: 0, ms: 0, estimated: false,
    /** @type {number | null} */ cost: null, costPartial: false, costCatalog: false, costApprox: false,
    _usd: 0, _priced: 0, _missing: 0,
  };
}

/** 收尾：去掉内部计数，算出费用（全部无价目为 null，部分无价目标 costPartial） @param {ReturnType<typeof emptySub>} s */
function finishSub(s) {
  const { _usd, _priced, _missing, ...out } = s;
  out.cost = _priced > 0 ? round4(_usd) : null;
  out.costPartial = _priced > 0 && _missing > 0;
  return out;
}

/**
 * 聚合一组运行记录。
 * @param {any[]} runs 按时间升序
 * @param {Record<string, any> | null} prices 与会话摘要同一份价目（为空且没有 catalogPrice 时不算费用）
 * @param {Parameters<typeof makePricer>[1]} [catalogPrice] 第三方模型的官方公开价（models.dev）
 */
function aggregate(runs, prices, catalogPrice) {
  if (!runs.length) return null;
  const pricer = makePricer(prices, catalogPrice);
  const canPrice = Boolean(prices && typeof prices === "object") || typeof catalogPrice === "function";
  const a = {
    runs: runs.length, normal: 0, deep: 0, ok: 0, failed: 0, cancelled: 0,
    calls: 0, input: 0, output: 0, thinking: 0, cache: 0, total: 0, ms: 0, estimated: false,
    /** @type {number | null} */ cost: null, costPartial: false,
    bySource: { ide: { runs: 0, total: 0 }, client: { runs: 0, total: 0 } },
    /** @type {Record<"builtin" | "custom", any>} 按模型来源拆开：内置计入会话统计，第三方单独计算 */
    byProvider: { builtin: emptySub(), custom: emptySub() },
    /** @type {any[]} */ recent: [],
    /** @type {any[]} 按模型分组（降级回退时按实际模型拆开） */ byModel: [],
  };
  for (const r of runs) {
    const total = r.input + r.output + r.cache;
    if (r.mode === "deep") a.deep += 1; else a.normal += 1;
    if (r.result === "ok") a.ok += 1; else if (r.result === "cancelled") a.cancelled += 1; else a.failed += 1;
    a.calls += r.calls; a.input += r.input; a.output += r.output; a.thinking += r.thinking; a.cache += r.cache; a.total += total; a.ms += r.ms;
    if (r.est) a.estimated = true;
    const s = a.bySource[/** @type {"ide" | "client"} */ (r.src)];
    if (s) { s.runs += 1; s.total += total; }
    // 次数、成败与耗时按整次运行的来源归属（混用时记在实际主来源下）；Token 与费用按模型段各自归属
    const run = a.byProvider[pvOf(r.provider, "builtin")];
    run.runs += 1; run.ms += r.ms;
    if (r.result === "ok") run.ok += 1; else run.failed += 1;
    for (const p of partsOf(r)) {
      if (!p.calls) continue;
      const sub = a.byProvider[p.pv];
      sub.calls += p.calls; sub.input += p.input; sub.output += p.output; sub.cache += p.cache; sub.total += p.input + p.output + p.cache;
      if (p.est) sub.estimated = true;
      if (!canPrice) continue;
      const pr = pricer(p.model, p.pv);
      if (!pr) { sub._missing += 1; continue; }
      sub._priced += 1; sub._usd += usdOf(p, pr);
      if (pr.src === "catalog") sub.costCatalog = true;
      if (pr.approx) sub.costApprox = true;
    }
  }
  a.recent = runs.slice(-RECENT).reverse().map((r) => ({ at: r.at, mode: r.mode, src: r.src, provider: r.provider, model: r.model, total: r.input + r.output + r.cache, est: r.est, ms: r.ms, result: r.result }));
  a.byModel = groupRunsByModel(runs, prices, catalogPrice);
  const bp = a.byProvider;
  // 合计费用：两个来源都有价目段时相加；任一来源有缺价段即标部分计价
  const priced = bp.builtin._priced + bp.custom._priced;
  if (priced > 0) {
    a.cost = round4(bp.builtin._usd + bp.custom._usd);
    a.costPartial = bp.builtin._missing + bp.custom._missing > 0;
  }
  a.byProvider = { builtin: finishSub(bp.builtin), custom: finishSub(bp.custom) };
  return a;
}

/**
 * 按本地自然日分桶（概览热力图日详情用）：只返回有记录的日子，每天只带合计与按来源的小计（不带最近记录与按模型明细，控制体积）。
 * @param {any[]} runs @param {number} nowMs @param {number} days
 * @param {Record<string, any> | null} prices @param {Parameters<typeof makePricer>[1]} [catalogPrice]
 */
function dailyOf(runs, nowMs, days, prices, catalogPrice) {
  const since = startOfDay(nowMs, Math.max(1, days) - 1);
  /** @type {Map<string, any[]>} */
  const buckets = new Map();
  for (const r of runs) {
    if (r.at < since || r.at > nowMs + 60000) continue;
    const k = dayKey(r.at);
    const list = buckets.get(k) || [];
    list.push(r);
    buckets.set(k, list);
  }
  return [...buckets.entries()].map(([date, list]) => {
    const g = /** @type {any} */ (aggregate(list, prices, catalogPrice));
    return { date, runs: g.runs, total: g.total, cost: g.cost, costPartial: g.costPartial, estimated: g.estimated, byProvider: g.byProvider };
  });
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
      trimFile(file, now());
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
        // 按模型拆开的用量（降级回退用到多个模型时才有）；pv 为该段的模型来源，旧记录没有时由 partsOf 按整次运行补齐
        parts: Array.isArray(j.parts) ? j.parts.slice(0, 12).filter((/** @type {any} */ p) => p && typeof p.m === "string").map((/** @type {any} */ p) => ({
          model: p.m.slice(0, 120), calls: n(p.calls), input: n(p.input), output: n(p.output), cache: n(p.cache), est: p.est === true, pv: pvOf(p.pv),
        })) : [],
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
     *   meter?: { calls: number, input: number, output: number, thinking: number, cache: number, estimated: boolean, byModel?: Record<string, any> } | null,
     *   ms: number, result: "ok" | "error" | "cancelled", code?: string }} r
     */
    record(r) {
      if (!RUN_ID_RE.test(r.id)) return;
      const m = /** @type {any} */ (r.meter || { calls: 0, input: 0, output: 0, thinking: 0, cache: 0, estimated: false });
      const byModel = m.byModel && typeof m.byModel === "object" ? Object.entries(m.byModel) : [];
      // 实际用到的模型来源：回退链切换后可能只用到了备用来源（例如主模型是第三方、实际全由内置完成），以实际为准
      const used = new Set(byModel.map(([, p]) => pvOf(p && p.pv)).filter(Boolean));
      const provider = used.size === 1 ? [...used][0] : pvOf(r.provider, "builtin");
      // 降级回退用到了多个模型时按模型拆开记（「模型消耗占比」按实际模型统计）；只有一个模型时不重复记录
      const parts = byModel.length > 1 ? byModel.slice(0, 12).map(([k, p]) => ({ m: String(k).slice(0, 120), calls: n(p.calls), input: n(p.input), output: n(p.output), cache: n(p.cache), est: p.est === true, ...(pvOf(p.pv) ? { pv: p.pv } : {}) })) : undefined;
      append({
        t: "run", id: r.id, at: now(), sid: SESSION_ID_RE.test(String(r.sessionId || "")) ? r.sessionId : "",
        src: SOURCES.includes(r.source) ? r.source : "", mode: r.mode === "deep" ? "deep" : "normal",
        // 只用到一个模型时以实际记账的模型名为准（回退后 r.model 可能仍是主模型名）
        provider, model: String((byModel.length === 1 ? byModel[0][0] : r.model) || "").slice(0, 120),
        calls: n(m.calls), input: n(m.input), output: n(m.output), thinking: n(m.thinking), cache: n(m.cache), est: m.estimated === true,
        ms: n(r.ms), result: r.result, code: String(r.code || "").slice(0, 40),
        ...(parts ? { parts } : {}),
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
     * 汇总：本会话（sessionId 为空时为 null）与今天（本地时区）的全部优化；days > 0 时另给按天分桶（概览热力图）。
     * @param {{ sessionId?: string, prices?: Record<string, any> | null, catalogPrice?: Parameters<typeof makePricer>[1], days?: number }} [q]
     */
    summary(q = {}) {
      const runs = readRuns();
      const sid = SESSION_ID_RE.test(String(q.sessionId || "")) ? String(q.sessionId) : "";
      const t = now();
      const day = startOfDay(t);
      const prices = q.prices || null;
      const cp = typeof q.catalogPrice === "function" ? q.catalogPrice : null;
      const since = (/** @type {number} */ back) => startOfDay(t, back);
      const days = Math.max(0, Math.min(366, Math.trunc(Number(q.days) || 0)));
      return {
        session: sid ? aggregate(runs.filter((r) => r.sid === sid), prices, cp) : null,
        today: aggregate(runs.filter((r) => r.at >= day), prices, cp),
        // 「额度与用量」的区间（与 /v1/periods 同口径：近 3 / 7 / 30 天含今天）：模型消耗占比并入语义优化的消耗
        ranges: {
          d3: aggregate(runs.filter((r) => r.at >= since(2)), prices, cp),
          d7: aggregate(runs.filter((r) => r.at >= since(6)), prices, cp),
          d30: aggregate(runs.filter((r) => r.at >= since(29)), prices, cp),
        },
        ...(days > 0 ? { daily: dailyOf(runs, t, days, prices, cp) } : {}),
      };
    },
  };
}

module.exports = { usageFile, createUsageBook, aggregate, groupRunsByModel, makePricer, dailyOf, dayKey, partsOf, RUN_ID_RE, SESSION_ID_RE, KEEP_DAYS, MAX_BYTES, PROVIDERS };
