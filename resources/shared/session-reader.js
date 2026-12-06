// @ts-check
"use strict";

/**
 * 本地 Antigravity 会话只读遥测读取器（零外部依赖，支持 SQLite + Protobuf 与 transcript.jsonl 回退）。
 *
 * 隐私与安全边界（严格遵循方案 E 第 3 节）：
 * - 仅以只读方式读取本地元数据与数值指标（inputTokens / outputTokens / cacheReadTokens / model / 时间戳 / 受限关联键）；
 * - 不读取、不缓存、不下发任何提示词正文、AI 回复正文、工具入参、OAuth 令牌或完整原始轨迹；
 * - 优先使用 Node 22.5+ 内置 `node:sqlite` 读取 `conversation_summaries.db` 与 `conversations/<id>.db`（`gen_metadata`），
 *   不可用时自动降级到 `brain/<id>/.system_generated/logs/transcript.jsonl` 数值提取；
 * - 支持测试/隔离验证注入自定义 `roots` 或 `syntheticProvider`，默认运行绝不写入任何宿主文件。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const MonitorCore = require("./monitor-core");

const MAX_CONVERSATIONS_PER_ROOT = 40;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_PROTO_STRING_BYTES = 2048;

/** @type {any} */
let cachedDatabaseSync;
let sqliteChecked = false;

/** 懒加载 Node 内置 node:sqlite（Electron/Node 22.5+ 可用，旧版本安全回退 null） */
function getDatabaseSync() {
  if (sqliteChecked) return cachedDatabaseSync;
  sqliteChecked = true;
  try {
    // eslint-disable-next-line global-require
    const mod = require("node:sqlite");
    cachedDatabaseSync = mod && typeof mod.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

// ============================================================
// 轻量只读 Protobuf Wire 解码器（仅提取 gen_metadata 数值/模型/时长/originCid）
// ============================================================

const PROTO_STATIC_MODELS = Object.freeze({
  246: "gemini-2.5-pro",
  281: "claude-4-sonnet",
  282: "claude-4-sonnet-thinking",
  290: "claude-4-opus",
  291: "claude-4-opus-thinking",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  333: "claude-4.5-sonnet",
  334: "claude-4.5-sonnet-thinking",
  340: "claude-4.5-haiku",
  341: "claude-4.5-haiku-thinking",
});

/** @param {Uint8Array} buf @param {{ off: number }} st @param {number} end */
function readVarint(buf, st, end) {
  let result = 0n;
  let shift = 0n;
  while (st.off < end && shift < 70n) {
    const b = buf[st.off++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7n;
  }
  st.off = end;
  return result;
}

/** @param {Uint8Array} buf @param {{ off: number }} st @param {number} wt @param {number} end */
function skipField(buf, st, wt, end) {
  if (wt === 0) {
    readVarint(buf, st, end);
  } else if (wt === 1) {
    st.off = Math.min(end, st.off + 8);
  } else if (wt === 2) {
    const len = Number(readVarint(buf, st, end));
    st.off = Math.min(end, st.off + Math.max(0, len));
  } else if (wt === 5) {
    st.off = Math.min(end, st.off + 4);
  } else {
    st.off = end;
  }
}

/** @param {Uint8Array} buf @param {{ off: number }} st @param {number} end */
function readSubEnd(buf, st, end) {
  const len = Number(readVarint(buf, st, end));
  if (!Number.isFinite(len) || len < 0) return end;
  return Math.min(end, st.off + len);
}

/** @param {Uint8Array} buf @param {{ off: number }} st @param {number} end */
function readSafeString(buf, st, end) {
  const subEnd = readSubEnd(buf, st, end);
  const sliceLen = subEnd - st.off;
  if (sliceLen <= 0 || sliceLen > MAX_PROTO_STRING_BYTES) {
    st.off = subEnd;
    return "";
  }
  const text = Buffer.from(buf.buffer, buf.byteOffset + st.off, sliceLen).toString("utf8");
  st.off = subEnd;
  return text;
}

/** 解码 google.protobuf.Duration (f1=seconds, f2=nanos) 为毫秒 */
function decodeDurationMs(buf, st, end) {
  let sec = 0;
  let nanos = 0;
  while (st.off < end) {
    const tag = Number(BigInt.asUintN(32, readVarint(buf, st, end)));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) sec = Number(readVarint(buf, st, end));
    else if (fn === 2 && wt === 0) nanos = Number(readVarint(buf, st, end));
    else skipField(buf, st, wt, end);
  }
  if (!Number.isFinite(sec) || !Number.isFinite(nanos) || sec < 0 || nanos < 0) return null;
  return Math.round((sec * 1000 + nanos / 1e6) * 10) / 10;
}

/** @param {number} enumVal */
function decodeModelEnum(enumVal) {
  const n = Math.trunc(Number(enumVal));
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1000 && n < 100000) return `model-m${n - 1000}`;
  return PROTO_STATIC_MODELS[n] || "";
}

/**
 * 解码 `gen_metadata.data` 单条 Protobuf 二进制块，仅提取 Token 数值、模型名、TTFT/Decode 耗时与来源 cascadeId。
 * @param {Uint8Array | Buffer} rawBytes
 * @param {number} genIndex
 */
function decodeGenMetadataBlob(rawBytes, genIndex = 0) {
  const buf = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || []);
  const out = {
    genIndex,
    originCascadeId: "",
    model: "",
    inputTokens: /** @type {number | null} */ (null),
    outputTokens: /** @type {number | null} */ (null),
    cacheWriteTokens: /** @type {number | null} */ (null),
    cacheReadTokens: /** @type {number | null} */ (null),
    // 输出中的思考 / 正文拆分（usage 字段 9 / 10），缺失为 null
    thinkingTokens: /** @type {number | null} */ (null),
    responseTokens: /** @type {number | null} */ (null),
    // 本轮请求时的上下文占用与模型上下文上限（chatStartMetadata.contextWindowMetadata），缺失为 null
    contextTokens: /** @type {number | null} */ (null),
    contextLimit: /** @type {number | null} */ (null),
    // 宿主展示用模型名（如 "Gemini 4 Neon (XHigh)"），与 model（优先 slug）分开保留
    modelDisplay: "",
    ttftMs: /** @type {number | null} */ (null),
    decodeMs: /** @type {number | null} */ (null),
    latencyMs: /** @type {number | null} */ (null),
    hasError: false,
    hasAnyToken: false,
  };
  if (buf.length === 0) return out;

  const st = { off: 0 };
  const end = buf.length;
  let modelEnum = "";
  let modelDisplay = "";
  let modelSlug = "";

  function decodeUsage(uEnd) {
    let sawField = false;
    while (st.off < uEnd) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, uEnd)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (wt === 0) {
        const v = Number(readVarint(buf, st, uEnd));
        if (fn === 1 && !modelEnum) modelEnum = decodeModelEnum(v);
        else if (fn === 2) { out.inputTokens = v; sawField = true; }
        else if (fn === 3) { out.outputTokens = v; sawField = true; }
        else if (fn === 4) { out.cacheWriteTokens = v; sawField = true; }
        else if (fn === 5) { out.cacheReadTokens = v; sawField = true; }
        else if (fn === 9) out.thinkingTokens = v;
        else if (fn === 10) out.responseTokens = v;
      } else if (fn === 1 && wt === 2) {
        const s = readSafeString(buf, st, uEnd).trim();
        if (s && !modelEnum) modelEnum = s;
      } else {
        skipField(buf, st, wt, uEnd);
      }
    }
    if (sawField) out.hasAnyToken = true;
  }

  function decodeMetaMap(mEnd) {
    let key = "";
    let val = "";
    while (st.off < mEnd) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, mEnd)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 1 && wt === 2) key = readSafeString(buf, st, mEnd).trim().toLowerCase();
      else if (fn === 2 && wt === 2) val = readSafeString(buf, st, mEnd).trim();
      else skipField(buf, st, wt, mEnd);
    }
    if ((key === "cascade_id" || key === "conversation_id") && val && !out.originCascadeId) {
      out.originCascadeId = val.toLowerCase();
    }
  }

  /** 上下文窗口元数据：字段 1 = 本轮上下文占用，字段 4 = 模型上下文上限 */
  function decodeContextWindow(cEnd) {
    while (st.off < cEnd) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, cEnd)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (wt === 0 && fn === 1) out.contextTokens = Number(readVarint(buf, st, cEnd));
      else if (wt === 0 && fn === 4) out.contextLimit = Number(readVarint(buf, st, cEnd));
      else skipField(buf, st, wt, cEnd);
    }
  }

  /** chatStartMetadata：只取字段 10（contextWindowMetadata），其余跳过 */
  function decodeChatStart(sEnd) {
    while (st.off < sEnd) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, sEnd)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 10 && wt === 2) {
        const cEnd = readSubEnd(buf, st, sEnd);
        decodeContextWindow(cEnd);
        st.off = cEnd;
      } else {
        skipField(buf, st, wt, sEnd);
      }
    }
  }

  function decodeInner(iEnd) {
    while (st.off < iEnd) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, iEnd)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 9 && wt === 2) {
        const sEnd = readSubEnd(buf, st, iEnd);
        decodeChatStart(sEnd);
        st.off = sEnd;
      } else if (fn === 3 && wt === 0) {
        const v = Number(readVarint(buf, st, iEnd));
        if (!modelEnum) modelEnum = decodeModelEnum(v);
      } else if (fn === 4 && wt === 2) {
        const uEnd = readSubEnd(buf, st, iEnd);
        decodeUsage(uEnd);
        st.off = uEnd;
      } else if (fn === 11 && wt === 2) {
        const dEnd = readSubEnd(buf, st, iEnd);
        out.ttftMs = decodeDurationMs(buf, st, dEnd);
        st.off = dEnd;
      } else if (fn === 12 && wt === 2) {
        const dEnd = readSubEnd(buf, st, iEnd);
        out.decodeMs = decodeDurationMs(buf, st, dEnd);
        st.off = dEnd;
      } else if (fn === 19 && wt === 2) {
        modelSlug = readSafeString(buf, st, iEnd).trim();
      } else if (fn === 20 && wt === 2) {
        const mEnd = readSubEnd(buf, st, iEnd);
        decodeMetaMap(mEnd);
        st.off = mEnd;
      } else if (fn === 21 && wt === 2) {
        modelDisplay = readSafeString(buf, st, iEnd).trim();
      } else {
        skipField(buf, st, wt, iEnd);
      }
    }
  }

  try {
    while (st.off < end) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, st, end)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 1 && wt === 2) {
        const iEnd = readSubEnd(buf, st, end);
        decodeInner(iEnd);
        st.off = iEnd;
      } else if (fn === 5 && wt === 2) {
        const errLen = readSubEnd(buf, st, end) - st.off;
        st.off += Math.max(0, errLen);
        if (errLen > 0) out.hasError = true;
      } else {
        skipField(buf, st, wt, end);
      }
    }
  } catch {
    // 损坏块容错返回已解析字段
  }

  out.model = modelSlug || modelDisplay || modelEnum || "";
  out.modelDisplay = modelDisplay || modelSlug || modelEnum || "";
  if (out.ttftMs !== null && out.decodeMs !== null) {
    out.latencyMs = Math.round((out.ttftMs + out.decodeMs) * 10) / 10;
  } else if (out.ttftMs !== null) {
    out.latencyMs = out.ttftMs;
  }
  return out;
}

/**
 * 解析 `annotations/<id>.pbtxt` 中的简短标题（不含会话正文）。
 * @param {string} rootDir
 * @param {string} sessionId
 */
function readAnnotationTitle(rootDir, sessionId) {
  const filePath = path.join(rootDir, "annotations", `${sessionId}.pbtxt`);
  try {
    if (!fs.existsSync(filePath)) return "";
    const text = fs.readFileSync(filePath, "utf8").slice(0, 4096);
    const m = text.match(/(?:^|\r?\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!m) return "";
    return m[1].replace(/\\"/g, "\"").replace(/\\\\/g, "\\").trim();
  } catch {
    return "";
  }
}

/** 解析 `workspace_uris` 文本列中的首个工作区名称 */
function extractFirstWorkspaceFromColumn(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let first = "";
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length > 0) first = String(parsed[0] || "");
  } catch {
    first = text.split(/[\r\n,;]+/)[0] || "";
  }
  if (!first) return "";
  try {
    if (first.startsWith("file://")) {
      const u = new URL(first);
      first = decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:)/, "$1");
    }
  } catch { /* ignore */ }
  return MonitorCore.shortWorkspaceName(first);
}

/** 解析 SQLite 日期列为毫秒时间戳 */
function parseTimeMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  const s = String(raw || "").trim();
  if (!s) return null;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 从单个 `transcript.jsonl` 提取纯数值 Token 记录（绝不保留正文/提示词/工具参数）。
 * @param {string} filePath
 */
function readTranscriptMetricsOnly(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const requests = [];
    let inputSum = null;
    let outputSum = null;
    let cacheSum = null;
    let latestModel = "";
    let idx = 0;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== "object") continue;
      const inTok = MonitorCore.toNonNegInt(obj.input_tokens ?? obj.inputTokens);
      const outTok = MonitorCore.toNonNegInt(obj.output_tokens ?? obj.outputTokens);
      const cacheTok = MonitorCore.toNonNegInt(obj.cache_read_tokens ?? obj.cacheReadTokens);
      if (inTok === null && outTok === null && cacheTok === null) continue;
      idx += 1;
      if (inTok !== null) inputSum = (inputSum ?? 0) + inTok;
      if (outTok !== null) outputSum = (outputSum ?? 0) + outTok;
      if (cacheTok !== null) cacheSum = (cacheSum ?? 0) + cacheTok;
      const model = String(obj.response_model || obj.model || obj.generator_model || "").trim();
      if (model) latestModel = model;
      const tsMs = parseTimeMs(obj.created_at || obj.createdAt || obj.timestamp);
      const statusRaw = String(obj.status || "").toUpperCase();
      const status = /ERROR/.test(statusRaw) ? "error" : /CANCEL|INTERRUPT/.test(statusRaw) ? "warn" : "ok";
      requests.push({
        id: `step_${obj.step_index ?? idx}`,
        tsMs,
        model: model || null,
        label: String(obj.type || "model_step").replace(/^CORTEX_STEP_TYPE_/, "").toLowerCase(),
        status,
        inputTokens: inTok,
        outputTokens: outTok,
        cacheReadTokens: cacheTok,
        latencyMs: null,
        ttftMs: null,
      });
    }

    return {
      dataSource: "transcript-jsonl",
      // transcript.jsonl 缺少原生耗时与 TTFT，因此标记为部分覆盖
      coverage: requests.length > 0 ? "partial" : "none",
      cacheIncludedInInput: /** @type {false} */ (false),
      model: latestModel || null,
      sampledAt: Math.trunc(st.mtimeMs),
      totals: {
        inputTokens: inputSum,
        outputTokens: outputSum,
        cacheReadTokens: cacheSum,
        requestCount: requests.length,
        avgLatencyMs: null,
      },
      requests,
    };
  } catch {
    return null;
  }
}

/**
 * 从单个 `conversations/<id>.db` 读取 `gen_metadata` 并解码为纯数值快照。
 * @param {string} dbPath
 * @param {string} sessionId
 */
function readConversationDbMetrics(dbPath, sessionId) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || !fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    const st = fs.statSync(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    // 只复用本次已绑定的只读库；有些版本只有步骤表，没有生成统计。
    const foreignGenerations = new Set();
    let hasGenerationTable = true;
    let rows;
    try { rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all(); }
    catch { hasGenerationTable = false; rows = []; }
    const requests = [];
    let inputSum = null;
    let outputSum = null;
    let cacheSum = null;
    let latencySum = 0;
    let latencyCount = 0;
    let latestModel = "";
    const targetLower = String(sessionId || "").trim().toLowerCase();

    for (const row of rows || []) {
      if (!row || !row.data) continue;
      const decoded = decodeGenMetadataBlob(row.data, Number(row.idx || 0));
      // 过滤分叉/旁路会话克隆自父会话的历史记录
      if (decoded.originCascadeId && targetLower && decoded.originCascadeId !== targetLower) {
        foreignGenerations.add(Number(row.idx));
        continue;
      }
      if (!decoded.hasAnyToken && !decoded.hasError) continue;
      if (decoded.inputTokens !== null) inputSum = (inputSum ?? 0) + decoded.inputTokens;
      if (decoded.outputTokens !== null) outputSum = (outputSum ?? 0) + decoded.outputTokens;
      if (decoded.cacheReadTokens !== null) cacheSum = (cacheSum ?? 0) + decoded.cacheReadTokens;
      if (decoded.latencyMs !== null) {
        latencySum += decoded.latencyMs;
        latencyCount += 1;
      }
      if (decoded.model) latestModel = decoded.model;
      requests.push({
        id: `gen_${decoded.genIndex}`,
        tsMs: null,
        model: decoded.model || null,
        label: decoded.hasError ? "generation_error" : "generation",
        status: decoded.hasError ? "error" : "ok",
        inputTokens: decoded.inputTokens,
        outputTokens: decoded.outputTokens,
        cacheReadTokens: decoded.cacheReadTokens,
        latencyMs: decoded.latencyMs,
        ttftMs: decoded.ttftMs,
      });
    }

    const executionSteps = require("./summary-data").readExecutionSteps(db, sessionId, foreignGenerations);
    if (!hasGenerationTable && !executionSteps) return null;
    const avgLatencyMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : null;
    const hasAllThree = inputSum !== null && outputSum !== null && cacheSum !== null;
    const hasAny = inputSum !== null || outputSum !== null || cacheSum !== null;
    return {
      dataSource: "sqlite-gen-metadata",
      executionSteps,
      coverage: !hasAny ? "none" : (hasAllThree ? "full" : "partial"),
      cacheIncludedInInput: /** @type {false} */ (false),
      model: latestModel || null,
      sampledAt: Math.trunc(st.mtimeMs),
      totals: {
        inputTokens: inputSum,
        outputTokens: outputSum,
        cacheReadTokens: cacheSum,
        requestCount: hasGenerationTable ? requests.length : null,
        avgLatencyMs,
      },
      requests,
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

/**
 * 推导默认的本机 Antigravity 产品数据根目录列表。
 * @param {string} [homeDir]
 */
function defaultProductRoots(homeDir = os.homedir()) {
  const base = path.join(homeDir, ".gemini");
  return [
    { hostSource: "desktop", dir: path.join(base, "antigravity") },
    { hostSource: "ide", dir: path.join(base, "antigravity-ide") },
    { hostSource: "cli", dir: path.join(base, "antigravity-cli") },
  ];
}

/** 将 app_data_dir 归一化为宿主来源标识 */
function normalizeHostSourceFromAppDataDir(appDataDir, fallback) {
  const v = String(appDataDir || "").trim().toLowerCase();
  if (v.includes("antigravity-ide")) return "ide";
  if (v.includes("antigravity-cli")) return "cli";
  if (v.includes("antigravity")) return "desktop";
  return fallback;
}

/**
 * 请求列表按可见会话 ID 批量读标题，不打开 transcript、注释或步骤正文。
 * 独立于 metadataOnly 候选扫描：保留原数值读取器的默认隐私边界。
 * @param {Array<{ dir: string, hostSource?: string }>} roots
 * @param {string[]} sessionIds
 * @returns {Record<string, string>}
 */
function readSessionTitles(roots, sessionIds) {
  const titles = Object.create(null);
  const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .filter((id) => typeof id === "string" && /^[0-9a-z][0-9a-z_-]{0,80}$/i.test(id)))).slice(0, 500);
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync || !ids.length) return titles;
  const updated = new Map();
  for (const root of roots || []) {
    const file = path.join(root.dir, "conversation_summaries.db");
    if (!fs.existsSync(file)) continue;
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const where = " FROM conversation_summaries WHERE conversation_id IN (" + batch.map(() => "?").join(",") + ")";
        let rows;
        try { rows = db.prepare("SELECT conversation_id, title, last_modified_time" + where).all(...batch); }
        catch { rows = db.prepare("SELECT conversation_id, title" + where).all(...batch); }
        for (const row of rows) {
          const id = String(row.conversation_id || "");
          const title = String(row.title || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 160);
          const at = parseTimeMs(row.last_modified_time) || 0;
          if (title && (!titles[id] || at > (updated.get(id) || 0))) { titles[id] = title; updated.set(id, at); }
        }
      }
    } catch { /* 缺表、锁冲突或旧版本结构：标题留空，不扩大读取范围 */ }
    finally { if (db) { try { db.close(); } catch { /* ignore */ } } }
  }
  return titles;
}

class SessionReader {
  /**
   * @param {{
   *   roots?: { hostSource: string, dir: string }[],
   *   homeDir?: string,
   *   syntheticProvider?: { listCandidates: () => any[], readSnapshot: (hostSource: string, sessionId: string) => any } | null,
   *   enabled?: boolean,
   *   metadataOnly?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.roots = Array.isArray(opts.roots) ? opts.roots : defaultProductRoots(opts.homeDir);
    this.syntheticProvider = opts.syntheticProvider || null;
    this.enabled = opts.enabled !== false;
    // 监控面板严格跳过整份聊天日志；保留旧 API 供明确使用兼容读取器的调用方。
    this.metadataOnly = opts.metadataOnly === true;
    /** @type {Map<string, { rootDir: string, meta: any }>} */
    this.index = new Map();
  }

  /** 返回当前环境的能力摘要（供 P0 核验与诊断用） */
  getCapabilities() {
    return {
      sqliteAvailable: Boolean(getDatabaseSync()),
      transcriptFallbackAvailable: !this.metadataOnly,
      syntheticMode: Boolean(this.syntheticProvider),
      roots: this.roots.map((r) => ({
        hostSource: r.hostSource,
        exists: fs.existsSync(r.dir),
        hasSummaryDb: fs.existsSync(path.join(r.dir, "conversation_summaries.db")),
        hasConversationsDir: fs.existsSync(path.join(r.dir, "conversations")),
      })),
    };
  }

  /**
   * 列出当前可见的会话候选项（仅受限元数据：ID、短标题、宿主来源、工作区短名、状态、更新时间）。
   */
  listCandidates() {
    if (!this.enabled) return [];
    if (this.syntheticProvider) {
      const list = this.syntheticProvider.listCandidates() || [];
      return list.map(MonitorCore.normalizeSessionCandidate).filter(Boolean);
    }

    this.index.clear();
    /** @type {Map<string, any>} */
    const byKey = new Map();
    const DatabaseSync = getDatabaseSync();

    for (const root of this.roots) {
      if (!root?.dir || !fs.existsSync(root.dir)) continue;

      // 1) 优先从 conversation_summaries.db 读取轻量摘要行（不读取 preview/正文）
      const summaryDbPath = path.join(root.dir, "conversation_summaries.db");
      if (DatabaseSync && fs.existsSync(summaryDbPath)) {
        let db = null;
        try {
          db = new DatabaseSync(summaryDbPath, { readOnly: true });
          // 数值面板不读取会话标题、工作区路径、预览或注释文件，仅保留路由与状态元数据。
          const labels = this.metadataOnly ? "" : "title, workspace_uris,";
          const rows = db.prepare(
            `SELECT conversation_id, ${labels} status, last_modified_time, not_fully_idle, killed, app_data_dir
             FROM conversation_summaries
             ORDER BY last_modified_time DESC
             LIMIT ?`
          ).all(MAX_CONVERSATIONS_PER_ROOT);

          for (const row of rows || []) {
            const sid = String(row?.conversation_id || "").trim();
            if (!sid) continue;
            // 先按 app_data_dir 推断来源；若当前根目录不含该会话文件，则反查物理归属目录以避免双端跨索引产生重复项
            let ownerRoot = root;
            const fromAppDir = normalizeHostSourceFromAppDataDir(row?.app_data_dir, "");
            const existsInDir = (dir) =>
              fs.existsSync(path.join(dir, "conversations", `${sid}.db`)) ||
              fs.existsSync(path.join(dir, "brain", sid, ".system_generated", "logs", "transcript.jsonl"));
            if (fromAppDir) {
              const matched = this.roots.find((r) => r.hostSource === fromAppDir && r.dir && existsInDir(r.dir));
              if (matched) ownerRoot = matched;
            }
            if (!existsInDir(ownerRoot.dir)) {
              const physical = this.roots.find((r) => r.dir && existsInDir(r.dir));
              if (physical) ownerRoot = physical;
            }
            const hostSource = ownerRoot.hostSource || fromAppDir || root.hostSource;
            const key = MonitorCore.makeBindingKey(hostSource, sid);
            const killed = Boolean(Number(row?.killed));
            const running = !killed && (
              String(row?.status || "").toUpperCase() === "CASCADE_RUN_STATUS_RUNNING" ||
              Boolean(Number(row?.not_fully_idle))
            );
            const title = String(row?.title || "").trim() || (!this.metadataOnly && (readAnnotationTitle(ownerRoot.dir, sid) || readAnnotationTitle(root.dir, sid))) || "";
            const candidate = MonitorCore.normalizeSessionCandidate({
              hostSource,
              sessionId: sid,
              displayName: title,
              workspaceName: extractFirstWorkspaceFromColumn(row?.workspace_uris),
              status: running ? "active" : "idle",
              lastActiveAt: parseTimeMs(row?.last_modified_time),
              sampledAt: Date.now(),
            });
            if (!candidate) continue;
            byKey.set(key, candidate);
            this.index.set(key, { rootDir: ownerRoot.dir, meta: candidate });
          }
        } catch {
          // SQLite 锁冲突或结构差异时静默降级到目录扫描
        } finally {
          if (db) {
            try { db.close(); } catch { /* ignore */ }
          }
        }
      }

      // 2) 补充扫描 conversations/*.db（覆盖 antigravity-ide 无 conversation_summaries.db 的场景）
      const convDir = path.join(root.dir, "conversations");
      if (fs.existsSync(convDir)) {
        try {
          const files = fs.readdirSync(convDir)
            .filter((n) => n.endsWith(".db"))
            .map((n) => {
              const p = path.join(convDir, n);
              try { return { id: n.slice(0, -3), path: p, mtimeMs: fs.statSync(p).mtimeMs }; } catch { return null; }
            })
            .filter(Boolean)
            .sort((a, b) => /** @type {any} */ (b).mtimeMs - /** @type {any} */ (a).mtimeMs)
            .slice(0, MAX_CONVERSATIONS_PER_ROOT);

          for (const f of /** @type {any[]} */ (files)) {
            const key = MonitorCore.makeBindingKey(root.hostSource, f.id);
            if (byKey.has(key)) continue;
            const title = this.metadataOnly ? "" : readAnnotationTitle(root.dir, f.id);
            const candidate = MonitorCore.normalizeSessionCandidate({
              hostSource: root.hostSource,
              sessionId: f.id,
              displayName: title,
              status: "idle",
              lastActiveAt: Math.trunc(f.mtimeMs),
              sampledAt: Math.trunc(f.mtimeMs),
            });
            if (!candidate) continue;
            byKey.set(key, candidate);
            this.index.set(key, { rootDir: root.dir, meta: candidate });
          }
        } catch { /* ignore */ }
      }

      // 3) 兜底扫描 brain/<id>/.system_generated/logs/transcript.jsonl（无 SQLite 时仍可发现会话）
      const brainDir = path.join(root.dir, "brain");
      if (fs.existsSync(brainDir)) {
        try {
          const dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
          const found = [];
          for (const d of dirs) {
            const tPath = path.join(brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
            try {
              const st = fs.statSync(tPath);
              if (st.isFile()) found.push({ id: d.name, mtimeMs: st.mtimeMs });
            } catch { /* ignore */ }
          }
          found.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const f of found.slice(0, MAX_CONVERSATIONS_PER_ROOT)) {
            const key = MonitorCore.makeBindingKey(root.hostSource, f.id);
            if (byKey.has(key)) continue;
            const title = this.metadataOnly ? "" : readAnnotationTitle(root.dir, f.id);
            const candidate = MonitorCore.normalizeSessionCandidate({
              hostSource: root.hostSource,
              sessionId: f.id,
              displayName: title,
              status: "idle",
              lastActiveAt: Math.trunc(f.mtimeMs),
              sampledAt: Math.trunc(f.mtimeMs),
            });
            if (!candidate) continue;
            byKey.set(key, candidate);
            this.index.set(key, { rootDir: root.dir, meta: candidate });
          }
        } catch { /* ignore */ }
      }
    }

    // 按 sessionId 跨目录去重：Antigravity IDE 启动时可能把 antigravity-ide/conversations/<id>.db 迁移复制到 antigravity/，
    // 若同一 sessionId 同时出现在多个根目录，仅保留较新/信息更完整的一份，避免下拉框出现两条重复会话
    /** @type {Map<string, any>} */
    const dedupById = new Map();
    for (const cand of byKey.values()) {
      const sidKey = String(cand.sessionId || "").toLowerCase();
      const prev = dedupById.get(sidKey);
      if (!prev) {
        dedupById.set(sidKey, cand);
        continue;
      }
      const prevHasRealTitle = prev.displayName && prev.displayName !== prev.sessionId && prev.displayName !== prev.shortId;
      const curHasRealTitle = cand.displayName && cand.displayName !== cand.sessionId && cand.displayName !== cand.shortId;
      const preferCur =
        (curHasRealTitle && !prevHasRealTitle) ||
        (curHasRealTitle === prevHasRealTitle && (cand.lastActiveAt || 0) > (prev.lastActiveAt || 0)) ||
        (curHasRealTitle === prevHasRealTitle && (cand.lastActiveAt || 0) === (prev.lastActiveAt || 0) && cand.hostSource === "ide" && prev.hostSource !== "ide");
      if (preferCur) dedupById.set(sidKey, cand);
    }

    return Array.from(dedupById.values()).sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
  }

  /**
   * 按精确的 (hostSource, sessionId) 读取单个会话的只读遥测快照。
   * @param {string} hostSource
   * @param {string} sessionId
   */
  readSessionSnapshot(hostSource, sessionId) {
    if (!this.enabled) return null;
    if (this.metadataOnly && !/^[0-9a-z][0-9a-z_-]{0,80}$/i.test(sessionId)) return null;
    if (this.syntheticProvider) {
      const raw = this.syntheticProvider.readSnapshot(hostSource, sessionId);
      return raw ? MonitorCore.normalizeSessionSnapshot(raw) : null;
    }

    const key = MonitorCore.makeBindingKey(hostSource, sessionId);
    if (!key) return null;
    const indexed = this.index.get(key);
    const candidateRoots = [];
    if (indexed?.rootDir) candidateRoots.push(indexed.rootDir);
    for (const r of this.roots) {
      if (r.hostSource === String(hostSource).toLowerCase() && !candidateRoots.includes(r.dir)) {
        candidateRoots.push(r.dir);
      }
    }
    // 数值视图不接受跨宿主回退，避免同 ID 指向另一宿主的会话。
    if (!this.metadataOnly) for (const r of this.roots) {
      if (!candidateRoots.includes(r.dir)) candidateRoots.push(r.dir);
    }

    let metrics = null;
    let resolvedRoot = candidateRoots[0] || "";
    for (const rootDir of candidateRoots) {
      const convDbPath = path.join(rootDir, "conversations", `${sessionId}.db`);
      if (fs.existsSync(convDbPath)) {
        const fromDb = readConversationDbMetrics(convDbPath, sessionId);
        if (fromDb) {
          metrics = fromDb;
          resolvedRoot = rootDir;
          break;
        }
      }
      const transcriptPath = path.join(rootDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
      if (!this.metadataOnly && fs.existsSync(transcriptPath)) {
        const fromTranscript = readTranscriptMetricsOnly(transcriptPath);
        if (fromTranscript) {
          metrics = fromTranscript;
          resolvedRoot = rootDir;
          break;
        }
      }
    }

    if (!metrics) return null;
    const meta = indexed?.meta || {
      hostSource,
      sessionId,
      displayName: this.metadataOnly ? "" : readAnnotationTitle(resolvedRoot, sessionId),
      workspaceName: "",
      status: "idle",
    };
    return MonitorCore.normalizeSessionSnapshot({
      ...meta,
      ...metrics,
      hostSource,
      sessionId,
    });
  }
}

module.exports = {
  SessionReader,
  decodeGenMetadataBlob,
  readTranscriptMetricsOnly,
  readConversationDbMetrics,
  defaultProductRoots,
  readSessionTitles,
  getDatabaseSync,
};
