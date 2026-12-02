/*
 * Antigravity-Proxy 会话监控共享核心（纯函数、零依赖、UMD 导出）
 *
 * 设计意图：
 * - 单一事实源：供 IDE 宿主、IDE Webview、桌面 MCP Server 与桌面 MCP App 前端共用；
 * - 指标不补猜：实测零值为 0，缺失为 null（展示为 "—"），部分覆盖显式标注；
 * - 口径不混算：缓存读取是否计入输入由 cacheIncludedInInput 决定；口径未知时禁止相加，趋势改为并列系列；
 * - D2 绑定规则：每个面板独立维护 (hostSource, sessionId) 绑定；不猜测当前窗口、不自动取第一条/最近活跃，
 *   后台其他会话更新绝不抢占当前已选会话；暂停/失联保留上次快照与采样时间。
 * - 隐私边界：只保留必要的数字、模型、时间戳与受限关联键，不存储提示词、回复正文、令牌或原始轨迹。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.AGPMonitorCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_TITLE_LEN = 48;
  const MAX_REQUESTS = 30;
  const MAX_TREND_BUCKETS = 12;

  /**
   * 规范化非负整数指标：区分真实 0 与缺失 null（绝不把缺失猜成 0）。
   * @param {unknown} value
   * @returns {number | null}
   */
  function toNonNegInt(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.trunc(n);
  }

  /**
   * 规范化非负数值指标（如毫秒耗时）：区分真实 0 与缺失 null。
   * @param {unknown} value
   * @returns {number | null}
   */
  function toNonNegNum(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n * 10) / 10;
  }

  /**
   * 格式化整数字段：null 展示 "—"，0 展示 "0"，正数带千分位分隔。
   * @param {number | null | undefined} value
   * @returns {string}
   */
  function formatCount(value) {
    const n = toNonNegInt(value);
    if (n === null) return "—";
    if (n === 0) return "0";
    return n.toLocaleString("en-US");
  }

  /**
   * 紧凑格式化（用于窄侧栏与坐标轴）：null 返回 "—"，0 返回 "0"。
   * @param {number | null | undefined} value
   * @returns {string}
   */
  function formatCompact(value) {
    const n = toNonNegInt(value);
    if (n === null) return "—";
    if (n === 0) return "0";
    if (n < 1000) return String(n);
    if (n < 1000000) {
      const k = n / 1000;
      return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
    }
    const m = n / 1000000;
    return `${m >= 100 ? Math.round(m) : Number(m.toFixed(2))}M`;
  }

  /**
   * 格式化毫秒耗时：null 返回 "—"，0 返回 "0 ms"。
   * @param {number | null | undefined} value
   * @returns {string}
   */
  function formatMs(value) {
    const n = toNonNegNum(value);
    if (n === null) return "—";
    return `${Math.round(n)} ms`;
  }

  /**
   * 规范化「缓存是否已计入输入」口径标记。
   * @param {unknown} value
   * @returns {false | true | "unknown"}
   */
  function normalizeCacheAccounting(value) {
    if (value === false) return false;
    if (value === true) return true;
    return "unknown";
  }

  /**
   * 按口径安全计算缓存命中率（百分比 0~100）；口径未知或字段缺失时返回 null（不猜测）。
   * @param {number | null} inputTokens
   * @param {number | null} cacheReadTokens
   * @param {false | true | "unknown"} cacheIncludedInInput
   * @returns {number | null}
   */
  function computeCacheHitRate(inputTokens, cacheReadTokens, cacheIncludedInInput) {
    const inp = toNonNegInt(inputTokens);
    const cache = toNonNegInt(cacheReadTokens);
    if (inp === null || cache === null) return null;
    const mode = normalizeCacheAccounting(cacheIncludedInInput);
    if (mode === "unknown") return null;
    if (mode === false) {
      const denom = inp + cache;
      if (denom <= 0) return null;
      return Math.round((cache / denom) * 1000) / 10;
    }
    // mode === true：缓存已包含在 input 内
    if (inp <= 0 || cache > inp) return null;
    return Math.round((cache / inp) * 1000) / 10;
  }

  /**
   * 决定趋势图渲染模式：
   * - 仅当明确 cacheIncludedInInput === false（三者互斥）时才允许堆叠；
   * - 口径为 true 或 unknown 时使用并列系列（grouped），严禁将三值相加当作总量。
   * @param {false | true | "unknown"} cacheIncludedInInput
   * @returns {"stacked" | "grouped"}
   */
  function resolveTrendMode(cacheIncludedInInput) {
    return normalizeCacheAccounting(cacheIncludedInInput) === false ? "stacked" : "grouped";
  }

  /**
   * 提取路径末段作为简短工作区名（不让长绝对路径占主位置）。
   * @param {unknown} rawPath
   * @returns {string}
   */
  function shortWorkspaceName(rawPath) {
    const text = String(rawPath || "").trim().replace(/[\\/]+$/, "");
    if (!text) return "";
    const parts = text.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : text;
  }

  /**
   * 生成简短的会话展示标题：优先短标题，次选工作区名，最后回退 8 位短 ID。
   * @param {unknown} title
   * @param {unknown} sessionId
   * @param {unknown} workspaceName
   * @returns {string}
   */
  function shortenSessionName(title, sessionId, workspaceName) {
    const clean = String(title || "").replace(/\s+/g, " ").trim();
    if (clean) {
      return clean.length > MAX_TITLE_LEN ? `${clean.slice(0, MAX_TITLE_LEN - 1)}…` : clean;
    }
    const ws = shortWorkspaceName(workspaceName);
    if (ws) return ws;
    const id = String(sessionId || "").trim();
    if (!id) return "—";
    return id.length > 12 ? id.slice(0, 8) : id;
  }

  /**
   * 生成用于跨宿主严格匹配的稳定关联键。
   * @param {unknown} hostSource
   * @param {unknown} sessionId
   * @returns {string}
   */
  function makeBindingKey(hostSource, sessionId) {
    const h = String(hostSource || "").trim().toLowerCase();
    const s = String(sessionId || "").trim().toLowerCase();
    if (!h || !s) return "";
    return `${h}::${s}`;
  }

  /**
   * 规范化会话候选项（用于「选择会话」列表，仅保留受限元数据，不含提示词/正文）。
   * @param {any} raw
   */
  function normalizeSessionCandidate(raw) {
    if (!raw || typeof raw !== "object") return null;
    const hostSource = String(raw.hostSource || "").trim().toLowerCase();
    const sessionId = String(raw.sessionId || raw.id || "").trim();
    if (!hostSource || !sessionId) return null;
    const workspaceName = shortWorkspaceName(raw.workspaceName || raw.workspace || "");
    const displayName = shortenSessionName(raw.displayName || raw.title, sessionId, workspaceName);
    const rawStatus = String(raw.status || "idle").trim().toLowerCase();
    const status = ["active", "idle", "offline"].includes(rawStatus) ? rawStatus : "idle";
    const sampledAt = Number.isFinite(Number(raw.sampledAt)) && Number(raw.sampledAt) > 0
      ? Math.trunc(Number(raw.sampledAt))
      : null;
    const lastActiveAt = Number.isFinite(Number(raw.lastActiveAt)) && Number(raw.lastActiveAt) > 0
      ? Math.trunc(Number(raw.lastActiveAt))
      : raw.lastActiveAt === null ? null : sampledAt;
    return {
      key: makeBindingKey(hostSource, sessionId),
      hostSource,
      sessionId,
      shortId: sessionId.length > 10 ? sessionId.slice(0, 8) : sessionId,
      displayName,
      workspaceName,
      model: String(raw.model || "").trim() || null,
      status,
      sampledAt,
      lastActiveAt,
    };
  }

  /**
   * 规范化单条近期请求记录：不补猜 TTFT、费用、HTTP 状态或个人余额。
   * @param {any} raw
   * @param {number} idx
   */
  function normalizeRequestRecord(raw, idx) {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || `req_${idx + 1}`).trim();
    const tsMs = Number.isFinite(Number(raw.tsMs)) && Number(raw.tsMs) > 0
      ? Math.trunc(Number(raw.tsMs))
      : (raw.ts && Number.isFinite(Date.parse(String(raw.ts))) ? Date.parse(String(raw.ts)) : null);
    const shortTime = String(raw.shortTime || "").trim() || formatShortTime(tsMs);
    const statusRaw = String(raw.status || "unknown").toLowerCase();
    const status = ["ok", "warn", "error", "unknown"].includes(statusRaw) ? statusRaw : "unknown";
    const inputTokens = toNonNegInt(raw.inputTokens);
    const outputTokens = toNonNegInt(raw.outputTokens);
    const cacheReadTokens = toNonNegInt(raw.cacheReadTokens);
    const cacheWriteTokens = toNonNegInt(raw.cacheWriteTokens);
    const decodeMs = toNonNegNum(raw.decodeMs);
    const latencyMs = toNonNegNum(raw.latencyMs);
    // 仅保留来源明确测得的 TTFT（绝不用代理探活耗时替代）
    const ttftMs = toNonNegNum(raw.ttftMs);
    const model = String(raw.model || "").trim() || null;
    const label = String(raw.label || raw.summary || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return {
      id,
      tsMs,
      shortTime,
      model,
      label,
      status,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      decodeMs,
      latencyMs,
      ttftMs,
    };
  }

  /**
   * 格式化毫秒时间戳为 "HH:MM:SS"；缺失返回 "—"。
   * @param {number | null | undefined} ms
   * @returns {string}
   */
  function formatShortTime(ms) {
    if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return "—";
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  /**
   * 格式化毫秒时间戳为 "HH:MM"（趋势槽标签）。
   * @param {number | null | undefined} ms
   * @returns {string}
   */
  function formatSlotLabel(ms) {
    if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return "—";
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /**
   * 规范化趋势桶数组：保留 null 区分缺失与真实 0，不填充假样本。
   * @param {any} list
   */
  function normalizeTrend(list) {
    if (!Array.isArray(list) || list.length === 0) return [];
    const out = [];
    for (const item of list.slice(-MAX_TREND_BUCKETS)) {
      if (!item || typeof item !== "object") continue;
      const slot = String(item.slot || "").trim() || formatSlotLabel(item.tsMs);
      const input = toNonNegInt(item.input);
      const output = toNonNegInt(item.output);
      const cacheRead = toNonNegInt(item.cacheRead);
      const reqs = toNonNegInt(item.reqs);
      if (input === null && output === null && cacheRead === null && reqs === null) continue;
      out.push({ slot, input, output, cacheRead, reqs });
    }
    return out;
  }

  /**
   * 由带时间戳的真实请求聚合成趋势时间片（最多 8~12 槽）；无有效请求时返回空数组。
   * @param {ReturnType<typeof normalizeRequestRecord>[]} requests
   * @param {number} [maxBuckets=8]
   */
  function buildTrendFromRequests(requests, maxBuckets = 8) {
    const valid = (requests || []).filter((r) => r && (r.inputTokens !== null || r.outputTokens !== null || r.cacheReadTokens !== null));
    if (valid.length === 0) return [];
    // 按时间升序排列（若无时间戳则按列表顺序）
    const ordered = valid.slice().sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0));
    const bucketCount = Math.max(1, Math.min(maxBuckets, ordered.length));
    const chunkSize = Math.ceil(ordered.length / bucketCount);
    const buckets = [];
    for (let i = 0; i < ordered.length; i += chunkSize) {
      const slice = ordered.slice(i, i + chunkSize);
      let input = null;
      let output = null;
      let cacheRead = null;
      for (const r of slice) {
        if (r.inputTokens !== null) input = (input ?? 0) + r.inputTokens;
        if (r.outputTokens !== null) output = (output ?? 0) + r.outputTokens;
        if (r.cacheReadTokens !== null) cacheRead = (cacheRead ?? 0) + r.cacheReadTokens;
      }
      const last = slice[slice.length - 1];
      const slot = last.tsMs ? formatSlotLabel(last.tsMs) : `#${buckets.length + 1}`;
      buckets.push({ slot, input, output, cacheRead, reqs: slice.length });
    }
    return buckets;
  }

  /**
   * 规范化完整会话快照（统一只读模型）。
   * 严格区分：实测 0、缺失 null、部分覆盖 coverage="partial"、缓存口径未知 cacheIncludedInInput="unknown"。
   * @param {any} raw
   */
  function normalizeSessionSnapshot(raw) {
    const base = normalizeSessionCandidate(raw);
    if (!base) return null;

    const cacheIncludedInInput = normalizeCacheAccounting(raw.cacheIncludedInInput);
    const rawReqs = Array.isArray(raw.requests) ? raw.requests : [];
    const requests = rawReqs
      .slice(-MAX_REQUESTS)
      .map((r, i) => normalizeRequestRecord(r, i))
      .filter(Boolean);

    const rawTotals = raw.totals && typeof raw.totals === "object" ? raw.totals : {};
    const inputTokens = toNonNegInt(rawTotals.inputTokens);
    const outputTokens = toNonNegInt(rawTotals.outputTokens);
    const cacheReadTokens = toNonNegInt(rawTotals.cacheReadTokens);
    const cacheWriteTokens = toNonNegInt(rawTotals.cacheWriteTokens);
    const requestCount = toNonNegInt(rawTotals.requestCount ?? (requests.length > 0 ? requests.length : null));
    const errorCount = toNonNegInt(rawTotals.errorCount);
    const avgLatencyMs = toNonNegNum(rawTotals.avgLatencyMs);
    const cacheHitRate = computeCacheHitRate(inputTokens, cacheReadTokens, cacheIncludedInInput);

    // 覆盖度：显式指定优先，否则根据三项关键指标的完备性推断
    let coverage = String(raw.coverage || "").toLowerCase();
    if (!["full", "partial", "none"].includes(coverage)) {
      const presentCount = [inputTokens, outputTokens, cacheReadTokens].filter((x) => x !== null).length;
      if (presentCount === 0) coverage = "none";
      else if (presentCount < 3 || cacheIncludedInInput === "unknown") coverage = "partial";
      else coverage = "full";
    }

    const trend = Array.isArray(raw.trend)
      ? normalizeTrend(raw.trend)
      : buildTrendFromRequests(requests);

    return {
      ...base,
      dataSource: String(raw.dataSource || "unknown").trim(),
      // 步骤快照只转发序号与时间，不把宿主的整行（可能含正文）传到 Webview。
      executionSteps: Array.isArray(raw.executionSteps?.rows) ? {
        sampledAt: toNonNegInt(raw.executionSteps.sampledAt),
        truncated: raw.executionSteps.truncated === true || raw.executionSteps.rows.length > 48,
        rows: raw.executionSteps.rows.slice(-48).filter((r) => Number.isSafeInteger(r?.index) && r.index >= 0)
          .map((r) => ({ index: r.index, createdMs: toNonNegInt(r.createdMs), startedMs: toNonNegInt(r.startedMs), completedMs: toNonNegInt(r.completedMs), running: r.running === true })),
      } : null,
      coverage,
      cacheIncludedInInput,
      trendMode: resolveTrendMode(cacheIncludedInInput),
      totals: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        requestCount,
        errorCount,
        avgLatencyMs,
        cacheHitRate,
      },
      trend,
      // 近期请求按时间倒序展示（最新在最前）
      requests: requests.slice().reverse(),
    };
  }

  /**
   * D2 会话绑定控制器（每个面板独立实例化）。
   * 规则：
   * - 必须由明确参数 (hostSource, sessionId) 或用户选择建立绑定，空参/多候选绝不自动猜第一条；
   * - 后台其他会话更新不会抢占已绑定会话；
   * - 暂停时保留上次快照，不再覆盖；
   * - 绑定会话离线/消失时进入 stale 态并保留上次快照与采样时间。
   */
  function createBindingController(initial = {}) {
    /** @type {{ hostSource: string, sessionId: string, key: string } | null} */
    let bound = null;
    let paused = !!initial.paused;
    /** @type {ReturnType<typeof normalizeSessionSnapshot> | null} */
    let lastSnapshot = null;
    /** @type {"unbound" | "bound" | "stale" | "paused"} */
    let bindState = "unbound";
    /** @type {ReturnType<typeof normalizeSessionCandidate>[]} */
    let lastCandidates = [];

    function bind(hostSource, sessionId) {
      const key = makeBindingKey(hostSource, sessionId);
      if (!key) {
        unbind();
        return getState();
      }
      const nextHost = String(hostSource).trim().toLowerCase();
      const nextId = String(sessionId).trim();
      const changed = !bound || bound.key !== key;
      bound = { hostSource: nextHost, sessionId: nextId, key };
      if (changed) {
        lastSnapshot = null;
      }
      bindState = paused ? "paused" : "bound";
      return getState();
    }

    function unbind() {
      bound = null;
      lastSnapshot = null;
      bindState = "unbound";
      return getState();
    }

    /**
     * 处理启动/工具入参：仅当 sessionId 明确非空时才绑定；空对象 {} 保持未关联态。
     * @param {{ hostSource?: string, sessionId?: string } | null | undefined} params
     * @param {string} [defaultHostSource]
     */
    function applyLaunchParams(params, defaultHostSource = "") {
      if (!params || typeof params !== "object") {
        return getState();
      }
      const sid = String(params.sessionId || "").trim();
      const host = String(params.hostSource || defaultHostSource || "").trim().toLowerCase();
      if (!sid || !host) {
        // 手动打开入参为空时不猜测，保持未关联态
        return getState();
      }
      return bind(host, sid);
    }

    function setPaused(nextPaused) {
      paused = !!nextPaused;
      if (paused) {
        bindState = bound ? "paused" : "unbound";
      } else {
        bindState = bound ? (lastSnapshot ? "bound" : "stale") : "unbound";
      }
      return getState();
    }

    /**
     * 接收数据源最新候选列表，并严格按当前绑定键更新本面板快照。
     * @param {{
     *   candidates: any[],
     *   resolveSnapshot: (hostSource: string, sessionId: string) => any,
     * }} input
     */
    function reconcile(input) {
      const normalizedCandidates = (Array.isArray(input?.candidates) ? input.candidates : [])
        .map(normalizeSessionCandidate)
        .filter(Boolean);
      lastCandidates = normalizedCandidates;

      if (paused) {
        bindState = bound ? "paused" : "unbound";
        return getState();
      }

      if (!bound) {
        // M1/D2：未关联或有多候选时绝不取第一条或最近活跃
        bindState = "unbound";
        lastSnapshot = null;
        return getState();
      }

      const matched = normalizedCandidates.find((c) => c.key === bound.key);
      if (!matched) {
        // 已绑定会话当前不在活跃候选列表：保留上次快照与采样时间，不跳转到其它会话
        bindState = "stale";
        return getState();
      }

      const rawSnap = typeof input?.resolveSnapshot === "function"
        ? input.resolveSnapshot(matched.hostSource, matched.sessionId)
        : null;
      const normalizedSnap = rawSnap ? normalizeSessionSnapshot(rawSnap) : null;
      if (!normalizedSnap || normalizedSnap.key !== bound.key) {
        bindState = "stale";
        return getState();
      }

      lastSnapshot = normalizedSnap;
      bindState = normalizedSnap.status === "offline" ? "stale" : "bound";
      return getState();
    }

    function getState() {
      return {
        bindState,
        paused,
        bound: bound ? { hostSource: bound.hostSource, sessionId: bound.sessionId, key: bound.key } : null,
        snapshot: lastSnapshot,
        candidates: lastCandidates.slice(),
      };
    }

    return {
      bind,
      unbind,
      applyLaunchParams,
      setPaused,
      reconcile,
      getState,
    };
  }

  /**
   * 标出「缓存骤降」请求：同一模型上一条成功请求的命中率 >= 50%，本条 < 20%，且本条输入加缓存读取 >= 4000。
   * requests 为最新在前（与 normalizeSessionSnapshot 输出一致）；只在缓存口径明确为「不计入输入」时判定，口径未知不误报。
   * gap 为两条请求的时间间隔（秒）；任一条没有时间戳时为 null，不猜测。
   * @param {any[]} requests
   * @param {false | true | "unknown"} cacheIncludedInInput
   * @returns {Map<number, { prev: number, cur: number, gap: number | null }>}
   */
  function annotateCacheDrops(requests, cacheIncludedInInput) {
    const out = new Map();
    if (!Array.isArray(requests) || normalizeCacheAccounting(cacheIncludedInInput) !== false) return out;
    const hit = (r) => computeCacheHitRate(r.inputTokens, r.cacheReadTokens, false);
    requests.forEach((r, k) => {
      if (!r || r.status !== "ok") return;
      const cur = hit(r);
      if (cur === null) return;
      const prev = requests.slice(k + 1).find((x) => x && x.status === "ok" && x.model === r.model);
      if (!prev) return;
      const before = hit(prev);
      if (before === null) return;
      if (before >= 50 && cur < 20 && (r.inputTokens || 0) + (r.cacheReadTokens || 0) >= 4000) {
        const gap = r.tsMs && prev.tsMs ? Math.max(0, Math.round((r.tsMs - prev.tsMs) / 1000)) : null;
        out.set(k, { prev: before, cur, gap });
      }
    });
    return out;
  }

  return Object.freeze({
    annotateCacheDrops,
    MAX_TITLE_LEN,
    MAX_REQUESTS,
    MAX_TREND_BUCKETS,
    toNonNegInt,
    toNonNegNum,
    formatCount,
    formatCompact,
    formatMs,
    normalizeCacheAccounting,
    computeCacheHitRate,
    resolveTrendMode,
    shortWorkspaceName,
    shortenSessionName,
    makeBindingKey,
    formatShortTime,
    formatSlotLabel,
    normalizeSessionCandidate,
    normalizeRequestRecord,
    normalizeTrend,
    buildTrendFromRequests,
    normalizeSessionSnapshot,
    createBindingController,
  });
});
