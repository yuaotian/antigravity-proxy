// @ts-check
"use strict";

/**
 * 请求级日志（「请求事件」页）：按天保存语义优化的每一次真实模型调用，供回溯排错。
 *
 * - 目录：~/.gemini/antigravity-proxy/request-log/，文件名 YYYYMMDD.jsonl（本地时区，与 optimizer-history 的日期键一致）；
 *   每行一条 JSON，字段固定（见 normalizeEntry），多余字段丢弃；
 * - 脱敏：req.body / req.system / req.messages[].content / res.text 一律先过 redact()，凭据键值与 Bearer / sk- 密钥整条替换；
 *   请求头一律不记（Key 只在请求头里，正文里不会再出现）；
 * - res.truncated 表示响应被接口截断（结束原因 length / max_tokens / incomplete），便于一眼看出「结果不完整」；
 *   正文本身的长度上限见 MAX_TEXT / MAX_SYSTEM / MAX_BODY（超长直接截掉）；
 * - 正文保留 7 天；白名单摘要另存 request-meta/，保留滚动 30 个自然日。旧日志在写入或清理时补齐摘要；
 *   列表兼容未迁移的旧日志，过期正文不下发。单日文件上限 20 MB，超出时只保留最新的部分（先写临时文件再 rename，
 *   与 optimizer-usage.trimFile 同一手法，读者不会读到半截文件）；append 后顺带清理，最多每 10 分钟一次；
 * - 写入失败只记日志，绝不影响优化本身；读取按行容错（坏行跳过）。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const SUBDIR = "request-log";
const FILE_RE = /^(\d{8})\.jsonl$/;
const DATE_RE = /^\d{8}$/;
const ID_RE = /^[0-9a-f]{16}$/;
/** 保留天数（今天算第 1 天） */
const KEEP_DAYS = 7;
const METADATA_DAYS = 30;
/** 单日文件上限 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 清理的最小间隔（append 后顺带执行） */
const PRUNE_GAP_MS = 10 * 60 * 1000;
const MAX_SYSTEM = 200000;
const MAX_BODY = 400000;
const MAX_TEXT = 200000;
const MAX_MSG = 40000;
const MAX_MSGS = 32;
const MAX_MODEL = 120;
const MAX_HOST = 120;
const MAX_ERR = 40;
const MAX_SID = 80;
const LIMIT_DEFAULT = 200;
const LIMIT_MAX = 500;
const SOURCES = ["ide", "client"];
const PROVIDERS = ["builtin", "custom"];
const PROTOCOLS = ["builtin", "openai", "anthropic", "responses"];
/** 关键字搜索覆盖的字段（不搜正文片段，只搜这几处） */
const QUERY_MAX = 200;

const pad2 = (/** @type {number} */ n) => String(n).padStart(2, "0");

/** 本地时区日期键 YYYYMMDD @param {number} ms */
function dateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

/** @param {number} ms */
function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 超过上限时截断（按字符数，与字段说明一致） @param {any} v @param {number} max */
function clip(v, max) {
  const s = typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

/** @param {any} v */
const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0);

/** @param {string} s */
function redactText(s) {
  // Cookie 有多组键值：整条头被引号包裹时保留下一个参数，否则遮到行尾。
  s = s.replace(/(["'])(?:set-)?cookie[ \t]*[:=](?:\\.|(?!\1)[^\\\r\n])*\1/gi, "$1[已脱敏]$1");
  s = s.replace(/\b(?:set-)?cookie[ \t]*[:=][^\r\n]*/gi, "[已脱敏]");
  // 认证类型与令牌一起匹配，否则通用键值规则只会遮掉类型。普通 Basic 文本不算认证。
  s = s.replace(/(["']?)\b(?:x-api-key|api[\s_-]?key|(?:proxy-)?authorization|access[\s_-]?token|secret[\s_-]?key|password|(?:set-)?cookie)\1\s*[:=]\s*(?:(?:Bearer|Basic)[ \t]+)?(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s,;}"']+)/gi, "[已脱敏]");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "[已脱敏]");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{3,}/gi, "sk-[已脱敏]");
  return s;
}

/** @param {any} text */
function redact(text) {
  let s = typeof text === "string" ? text : text === null || text === undefined ? "" : String(text);
  // 已序列化的请求体里可能有转义的多行头或内嵌 JSON；只解开一层字符串，不重写无关字段。
  if (s.includes('"')) {
    s = s.replace(/(?<!\\)"((?:\\.|[^"\\\r\n])*)"?/g, (literal, body) => {
      if (!literal.includes("\\") && !literal.includes(":") && !literal.includes("=")) return literal;
      try {
        // 上游错误响应可能在字符串内部被截断；补齐结束引号后再解转义。
        const value = JSON.parse('"' + body + '"');
        const safe = redactText(value);
        return value === safe ? literal : JSON.stringify(safe);
      } catch { return literal; }
    });
  }
  return redactText(s);
}

/** 消息列表规整：角色与正文都限长，正文脱敏 @param {any} list */
function normalizeMessages(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_MSGS).map((m) => ({
    role: clip(m && typeof m.role === "string" ? m.role : "user", 20),
    content: clip(redact(m && m.content), MAX_MSG),
  }));
}

/** SSE 统计（事件数、首 / 末事件时间、是否收到 [DONE]）；没有流式时为 null @param {any} s */
function normalizeSse(s) {
  if (!s || typeof s !== "object") return null;
  return { events: num(s.events), firstAt: num(s.firstAt), lastAt: num(s.lastAt), done: s.done === true };
}

/**
 * 严格规整一条记录：字段与顺序固定，多余字段丢弃，长文本先脱敏再限长。
 * @param {any} e @param {string} id @param {number} fallbackAt
 */
function normalizeEntry(e, id, fallbackAt) {
  const r = e && typeof e === "object" ? e : {};
  const req = r.req && typeof r.req === "object" ? r.req : {};
  const res = r.res && typeof r.res === "object" ? r.res : null;
  const usage = r.usage && typeof r.usage === "object" ? r.usage : {};
  const at = num(r.at);
  const endAt = r.endAt === null || r.endAt === undefined ? null : num(r.endAt) || null;
  return {
    v: 1,
    t: "req",
    id,
    at: at > 0 ? at : fallbackAt,
    endAt,
    sid: clip(r.sid, MAX_SID),
    src: SOURCES.includes(r.src) ? r.src : "",
    kind: "optimizer",
    provider: PROVIDERS.includes(r.provider) ? r.provider : "",
    model: clip(r.model, MAX_MODEL),
    protocol: PROTOCOLS.includes(r.protocol) ? r.protocol : "",
    host: clip(r.host, MAX_HOST),
    status: num(r.status),
    ok: r.ok === true,
    err: clip(r.err, MAX_ERR),
    req: {
      system: clip(redact(req.system), MAX_SYSTEM),
      messages: normalizeMessages(req.messages),
      body: clip(redact(req.body), MAX_BODY),
    },
    res: res ? { text: clip(redact(res.text), MAX_TEXT), truncated: res.truncated === true, sse: normalizeSse(res.sse) } : null,
    usage: { input: num(usage.input), output: num(usage.output), cache: num(usage.cache), thinking: num(usage.thinking) },
    conv: clip(r.conv, MAX_SID),
    turn: num(r.turn),
  };
}

/**
 * 列表行：只给排查需要的摘要，不含 req / res 正文（只给长度与 SSE 统计）。
 * @param {any} e 规整后的记录（缺字段时按空处理，不抛）
 */
function summarize(e) {
  const r = e && typeof e === "object" ? e : {};
  const metadata = r.t === "req-meta";
  const req = r.req && typeof r.req === "object" ? r.req : {};
  const res = r.res && typeof r.res === "object" ? r.res : null;
  const usage = r.usage && typeof r.usage === "object" ? r.usage : {};
  const at = num(r.at);
  const endAt = r.endAt === null || r.endAt === undefined ? null : num(r.endAt) || null;
  return {
    v: 1,
    t: "req",
    id: clip(r.id, 32),
    at,
    endAt,
    ms: endAt !== null ? Math.max(0, endAt - at) : null,
    sid: clip(r.sid, MAX_SID),
    src: SOURCES.includes(r.src) ? r.src : "",
    kind: "optimizer",
    provider: PROVIDERS.includes(r.provider) ? r.provider : "",
    model: clip(r.model, MAX_MODEL),
    protocol: PROTOCOLS.includes(r.protocol) ? r.protocol : "",
    host: clip(r.host, MAX_HOST),
    status: num(r.status),
    ok: r.ok === true,
    err: clip(r.err, MAX_ERR),
    req: {
      systemChars: metadata ? Math.min(MAX_SYSTEM, num(req.systemChars)) : clip(req.system, MAX_SYSTEM).length,
      messages: metadata ? Math.min(MAX_MSGS, num(req.messages)) : Array.isArray(req.messages) ? req.messages.length : 0,
      bodyChars: metadata ? Math.min(MAX_BODY, num(req.bodyChars)) : clip(req.body, MAX_BODY).length,
    },
    res: res ? { chars: metadata ? Math.min(MAX_TEXT, num(res.chars)) : clip(res.text, MAX_TEXT).length, truncated: res.truncated === true, sse: normalizeSse(res.sse) } : null,
    usage: { input: num(usage.input), output: num(usage.output), cache: num(usage.cache), thinking: num(usage.thinking) },
    conv: clip(r.conv, MAX_SID),
    turn: num(r.turn),
  };
}

/** 关键字是否命中（model / host / sid / err / res.text / req.system，不区分大小写） @param {any} e @param {string} q */
function matches(e, q) {
  const needle = String(q).toLowerCase();
  if (!needle) return true;
  const text = [
    e.model,
    e.host,
    e.sid,
    e.err,
    e.res && e.res.text,
    e.req && e.req.system,
  ];
  return text.some((v) => String(v === null || v === undefined ? "" : v).toLowerCase().includes(needle));
}

/**
 * @param {{ home?: string, now?: () => number, log?: (level: string, text: string) => void,
 *   maxBytes?: number, keepDays?: number, metadataDays?: number }} [opts] 保留期与大小参数只供测试缩小
 */
function createRequestLog(opts = {}) {
  const home = opts.home || os.homedir();
  const dir = path.join(home, ".gemini", "antigravity-proxy", SUBDIR);
  const metadataDir = path.join(home, ".gemini", "antigravity-proxy", "request-meta");
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || MAX_FILE_BYTES);
  const keepDays = Math.min(30, Math.max(1, Math.round(Number(opts.keepDays) || KEEP_DAYS) || KEEP_DAYS));
  const metadataDays = Math.min(METADATA_DAYS, Math.max(keepDays, Math.round(Number(opts.metadataDays) || METADATA_DAYS)));
  /** 上次清理时间（最多每 10 分钟清理一次） */
  let lastPrune = 0;

  /** 保留窗口的起点（本地时区当天 0 点向前 keepDays - 1 天） */
  const cutoff = (days = keepDays) => {
    const d = new Date(startOfDay(now()));
    d.setDate(d.getDate() - days + 1);
    return d.getTime();
  };
  const metaFileOf = (date) => path.join(metadataDir, date + ".jsonl");
  const coverageFile = path.join(metadataDir, "coverage.json");
  /** @param {string} date */
  const fileOf = (date) => path.join(dir, `${date}.jsonl`);

  /** 删除超出保留天数的整天文件 */
  const prune = () => {
    const oldest = dateKey(cutoff());
    const metaOldest = dateKey(cutoff(metadataDays));
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* 正文目录可能尚未创建 */ }
    for (const n of names) {
      const m = FILE_RE.exec(n);
      if (m && m[1] < oldest) {
        try {
          // 删正文前迁移旧版/并存旧进程的摘要；迁移失败时保留文件，下一次重试。
          if (m[1] >= metaOldest) ensureMetadata(m[1]);
          fs.unlinkSync(path.join(dir, n));
        } catch { /* 被占用时下次再处理；item() 仍按 7 天边界过滤 */ }
      }
    }
    try { names = fs.readdirSync(metadataDir); } catch { names = []; }
    for (const n of names) {
      const m = FILE_RE.exec(n);
      if (m && m[1] < metaOldest) { try { fs.unlinkSync(path.join(metadataDir, n)); } catch { /* 下次再删 */ } }
    }
    countCache.clear();
  };

  /**
   * 单日文件超限时只保留最新的部分：从末尾往回累计字节，先写临时文件再改名（读者不会读到半截文件）。
   * 至少保留最后一行（单行本身超限时也只能留着）。
   * @param {string} file
   */
  const trim = (file) => {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size <= maxBytes) return;
    const budget = Math.floor(maxBytes * 0.8);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    let keep = lines.length;
    let bytes = 0;
    while (keep > 0) {
      const b = Buffer.byteLength(lines[keep - 1]) + 1;
      if (bytes + b > budget && keep < lines.length) break;
      keep -= 1;
      bytes += b;
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, `${lines.slice(keep).join("\n")}\n`);
    fs.renameSync(tmp, file);
  };

  /** 读一天的记录（逐行容错解析）；读不到返回 null @param {string} date */
  const readDay = (date, metadata = false) => {
    if (!DATE_RE.test(String(date))) return null;
    let text = "";
    try { text = fs.readFileSync(metadata ? metaFileOf(String(date)) : fileOf(String(date)), "utf8"); } catch { return null; }
    /** @type {any[]} */
    const out = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j && typeof j === "object" && j.t === (metadata ? "req-meta" : "req") && ID_RE.test(String(j.id))) out.push(j);
      } catch { /* 坏行跳过 */ }
    }
    return out;
  };

  /** 只迁移白名单摘要，避免延长请求或响应正文的保存时间。 */
  const ensureMetadata = (date) => {
    const seen = new Set((readDay(date, true) || []).map((e) => e.id));
    const added = [];
    for (const e of readDay(date) || []) {
      if (seen.has(e.id) || num(e.at) < cutoff(metadataDays) || dateKey(num(e.at)) !== date) continue;
      seen.add(e.id);
      added.push(JSON.stringify({ ...summarize(e), t: "req-meta" }));
    }
    if (!added.length) return;
    fs.mkdirSync(metadataDir, { recursive: true });
    fs.appendFileSync(metaFileOf(date), added.join("\n") + "\n", { mode: 0o600 });
    trim(metaFileOf(date));
  };

  /** 合并新摘要和仍在 7 天内的旧正文；按 ID 去重，不因升级丢掉当天旧记录。 */
  const readRows = (date) => {
    if (!DATE_RE.test(String(date)) || date < dateKey(cutoff(metadataDays))) return [];
    const rows = new Map();
    for (const e of readDay(date, true) || []) rows.set(e.id, e);
    const bodyKept = date >= dateKey(cutoff());
    for (const e of readDay(date) || []) {
      if (bodyKept) rows.set(e.id, e);
      // 正文已超 7 天但还没被清理迁移（清理只在写入时触发）：只取白名单摘要补齐缺行，
      // 避免这些行在下次写入前「消失」，也不让超期正文参与关键字搜索
      else if (!rows.has(e.id)) rows.set(e.id, { ...summarize(e), t: "req-meta" });
    }
    return Array.from(rows.values()).filter((e) => num(e.at) >= cutoff(metadataDays) && dateKey(num(e.at)) === date)
      .sort((a, b) => num(a.at) - num(b.at));
  };

  /** 摘要条数缓存：两类文件都未变化时不重复解析，坏行与重复 ID 不计数。 */
  const countCache = new Map();
  const countRows = (date) => {
    let bytes = 0;
    const stamps = [fileOf(date), metaFileOf(date)].map((file) => {
      try { const st = fs.statSync(file); bytes += st.size; return st.size + ":" + st.mtimeMs; }
      catch { return ""; }
    });
    const key = stamps.join("|") + "|" + dateKey(cutoff());
    const hit = countCache.get(date);
    if (hit && hit.key === key) return { count: hit.count, bytes };
    const count = readRows(date).length;
    countCache.set(date, { key, count });
    if (countCache.size > METADATA_DAYS + 2) countCache.delete(countCache.keys().next().value);
    return { count, bytes };
  };

  return {
    dir,
    metadataDir,

    /** 首次启用摘要留存的自然日；此前缺少文件表示未采集，不冒充零请求。 */
    coverage() {
      try {
        const value = JSON.parse(fs.readFileSync(coverageFile, "utf8"));
        return value.v === 1 && DATE_RE.test(value.since) && value.since <= dateKey(now()) ? { since: value.since } : null;
      } catch { return null; }
    },

    /**
     * 记一次请求：成功、失败都记（返回写入的 id；失败只记日志，不抛）。
     * @param {any} entry
     * @returns {string}
     */
    append(entry) {
      const id = entry && ID_RE.test(String(entry.id || "")) ? String(entry.id) : crypto.randomBytes(8).toString("hex");
      try {
        const rec = normalizeEntry(entry, id, now());
        // 超出保留窗口的记录不再写入（读时也会按 at 过滤）
        if (rec.at < cutoff(metadataDays)) return id;
        const day = dateKey(rec.at);
        if (!fs.existsSync(metaFileOf(day))) ensureMetadata(day);
        fs.mkdirSync(metadataDir, { recursive: true });
        try { fs.writeFileSync(coverageFile, JSON.stringify({ v: 1, since: dateKey(now()) }), { flag: "wx", mode: 0o600 }); }
        catch (e) { if (e.code !== "EEXIST") throw e; }
        fs.appendFileSync(metaFileOf(day), JSON.stringify({ ...summarize(rec), t: "req-meta" }) + "\n", { mode: 0o600 });
        trim(metaFileOf(day));
        if (rec.at >= cutoff()) {
        fs.mkdirSync(dir, { recursive: true });
        const file = fileOf(dateKey(rec.at));
        fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
        trim(file);
        }
        const t = now();
        if (t - lastPrune >= PRUNE_GAP_MS) { lastPrune = t; prune(); }
      } catch (e) {
        log("warn", `请求日志写入失败：${String(/** @type {any} */ (e).message || e)}`);
      }
      return id;
    },

    /**
     * 有记录的日期键（新到旧，带条数与字节，最多保留天数项）。
     * @returns {{ date: string, count: number, bytes: number }[]}
     */
    days() {
      const dates = new Set();
      for (const root of [dir, metadataDir]) {
        let names = [];
        try { names = fs.readdirSync(root); } catch { continue; }
        for (const name of names) { const m = FILE_RE.exec(name); if (m) dates.add(m[1]); }
      }
      const oldest = dateKey(cutoff(metadataDays));
      const today = dateKey(now());
      return Array.from(dates).filter((date) => date >= oldest && date <= today).sort().reverse()
        .map((date) => ({ date, ...countRows(date) })).filter((d) => d.count > 0).slice(0, metadataDays);
    },

    /**
     * 某天的摘要列表（新的在前）。q 在 model / host / sid / err / res.text / req.system 里不区分大小写匹配；
     * 返回的是摘要行，不含 req / res 正文。
     * @param {string} date @param {{ q?: string, sid?: string, kind?: string, ok?: boolean, limit?: number, titles?: (ids: string[]) => Record<string, string> }} [q]
     */
    list(date, q = {}) {
      const all = readRows(date);
      const kw = clip(q.q, QUERY_MAX).trim();
      const sid = clip(q.sid, MAX_SID);
      const kind = clip(q.kind, 40);
      const ok = typeof q.ok === "boolean" ? q.ok : null;
      const limit = Math.max(1, Math.min(LIMIT_MAX, Math.trunc(Number(q.limit)) || LIMIT_DEFAULT));
      const from = cutoff(metadataDays);
      /** @type {any[]} */
      const rows = [];
      for (let i = all.length - 1; i >= 0 && rows.length < limit; i -= 1) {
        const e = all[i];
        if (!e || num(e.at) < from) continue;
        if (sid && e.sid !== sid) continue;
        if (kind && e.kind !== kind) continue;
        if (ok !== null && (e.ok === true) !== ok) continue;
        if (!matches(e, kw)) continue;
        rows.push({ ...summarize(e), bodyAvailable: e.t !== "req-meta" && num(e.at) >= cutoff() });
      }
      if (typeof q.titles === "function") {
        const titles = q.titles(rows.map((e) => e.sid));
        for (const row of rows) row.title = titles[row.sid] || "";
      }
      return rows;
    },

    /**
     * 一条完整记录（含 req / res 正文）；日期或 id 非法、找不到时返回 null。
     * @param {string} date @param {string} id
     */
    item(date, id) {
      if (!DATE_RE.test(String(date)) || !ID_RE.test(String(id))) return null;
      const all = readDay(String(date));
      if (!all) return null;
      const from = cutoff();
      for (let i = all.length - 1; i >= 0; i -= 1) {
        // 读时也按 at 过滤：文件还没来得及清理时，超期记录同样看不到
        if (all[i] && all[i].id === id) return num(all[i].at) < from ? null : all[i];
      }
      return null;
    },
  };
}

module.exports = {
  SUBDIR,
  KEEP_DAYS,
  METADATA_DAYS,
  MAX_FILE_BYTES,
  PRUNE_GAP_MS,
  DATE_RE,
  ID_RE,
  dateKey,
  startOfDay,
  redact,
  normalizeEntry,
  normalizeMessages,
  summarize,
  createRequestLog,
};
