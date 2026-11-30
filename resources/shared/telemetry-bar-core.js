/*
 * Antigravity-Proxy 输入框内嵌遥测状态栏计算核心（纯函数、零依赖、UMD 导出）
 *
 * 严格遵循 antigravity-proxy 口径与隐私原则：
 * - 只处理数字、模型名、时间戳与受限关联键，绝不接触提示词或正文；
 * - 实测 0 与缺失 null（展示 "—"）严格区分，不伪造缺失指标；
 * - 支持 zh-cn / en / ru 三语文案。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.__AGP_TELEMETRY_CORE__ = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const I18N = {
    "zh-cn": {
      tabOverview: "概览",
      tabCalls: "调用明细",
      tabNetwork: "网络流量",
      latestTitle: "最近一次调用",
      sessionTitle: "会话累计",
      speed: "生成速度",
      stream: "流式",
      e2e: "端到端",
      latency: "响应耗时",
      ttft: "TTFT",
      decode: "流式",
      total: "总计",
      tokens: "本次 Token",
      inTok: "新输入",
      cacheRead: "缓存读",
      cacheWrite: "缓存写",
      outTok: "输出",
      cacheRate: "缓存率",
      ctxDelta: "上下文变化",
      contextBar: "当前上下文",
      pillCtxUsed: "上下文已使用",
      pillTraffic: "流量",
      calls: "次调用",
      errors: "异常",
      avgTtft: "均值/P50 TTFT",
      avgPeakSpeed: "均值/峰值速率",
      totalIn: "累计输入",
      totalCache: "累计缓存读",
      totalOut: "累计输出",
      avgCache: "全会话缓存率",
      sparkTitle: "近期生成速率趋势 (tok/s)",
      colIdx: "#",
      colTtft: "TTFT",
      colDecode: "流式",
      colSpeed: "tok/s",
      colCtx: "上下文",
      colOut: "输出",
      colCache: "缓存%",
      pinTip: "固定浮窗",
      unpinTip: "取消固定",
      copyTip: "复制汇总",
      copied: "已复制",
      closeTip: "关闭",
      hint: "鼠标停留在卡片内不消失 · 点击胶囊/图钉可固定",
      noData: "等待本次会话产生模型调用…",
      active: "运行中",
      idle: "空闲",
      srcSqlite: "SQLite 原生遥测",
      srcJsonl: "Transcript 回退",
      netSessionTitle: "当前会话流量",
      netTotalTitle: "进程累计流量",
      netProxied: "代理流量",
      netDirect: "非代理直连",
      netLocal: "本地回环",
      netGrandTotal: "外网总计",
      netRate: "实时速率",
      netConns: "连接路由",
      netConnProxy: "代理",
      netConnDirect: "直连",
      netConnBlock: "已阻断",
      netExitIp: "出口 IP",
      netTopHosts: "活跃目标",
      netRenderer: "桌面渲染层实测流量",
      netRendererExt: "外部请求",
      netRendererLoc: "本地 IPC",
      netResetSession: "重置会话流量",
      netUpgradeHint: "内核级代理/非代理字节统计需启用新版 version.dll 流量快照；当前已展示实测路由连接与桌面渲染层流量。",
    },
    en: {
      tabOverview: "Overview",
      tabCalls: "Calls",
      tabNetwork: "Network",
      latestTitle: "Latest Call",
      sessionTitle: "Session Totals",
      speed: "Throughput",
      stream: "Stream",
      e2e: "E2E",
      latency: "Latency",
      ttft: "TTFT",
      decode: "Decode",
      total: "Total",
      tokens: "Call Tokens",
      inTok: "Input",
      cacheRead: "Cache R",
      cacheWrite: "Cache W",
      outTok: "Output",
      cacheRate: "Cache",
      ctxDelta: "Context Delta",
      contextBar: "Context Footprint",
      pillCtxUsed: "Context",
      pillTraffic: "Traffic",
      calls: "calls",
      errors: "err",
      avgTtft: "Avg / P50 TTFT",
      avgPeakSpeed: "Avg / Peak Speed",
      totalIn: "Total Input",
      totalCache: "Total Cache R",
      totalOut: "Total Output",
      avgCache: "Avg Cache Rate",
      sparkTitle: "Recent Speed Trend (tok/s)",
      colIdx: "#",
      colTtft: "TTFT",
      colDecode: "Dec",
      colSpeed: "tok/s",
      colCtx: "Ctx",
      colOut: "Out",
      colCache: "Cache%",
      pinTip: "Pin popover",
      unpinTip: "Unpin popover",
      copyTip: "Copy summary",
      copied: "Copied",
      closeTip: "Close",
      hint: "Stays open while hovering card · Click pill or pin to lock",
      noData: "Waiting for model generation metrics…",
      active: "Active",
      idle: "Idle",
      srcSqlite: "SQLite telemetry",
      srcJsonl: "Transcript fallback",
      netSessionTitle: "Session Traffic",
      netTotalTitle: "Process Cumulative",
      netProxied: "Proxied",
      netDirect: "Direct (Non-Proxy)",
      netLocal: "Loopback",
      netGrandTotal: "External Total",
      netRate: "Live Rate",
      netConns: "Routed Connections",
      netConnProxy: "Proxied",
      netConnDirect: "Direct",
      netConnBlock: "Blocked",
      netExitIp: "Exit IP",
      netTopHosts: "Active Targets",
      netRenderer: "Renderer Network (Measured)",
      netRendererExt: "External",
      netRendererLoc: "Local IPC",
      netResetSession: "Reset Session",
      netUpgradeHint: "Full proxy/direct byte counters require TrafficMonitor stats from updated version.dll; showing measured routing counts & renderer traffic.",
    },
    ru: {
      tabOverview: "Обзор",
      tabCalls: "Вызовы",
      tabNetwork: "Трафик",
      latestTitle: "Последний вызов",
      sessionTitle: "Итого за сессию",
      speed: "Скорость",
      stream: "Поток",
      e2e: "Итого",
      latency: "Задержка",
      ttft: "TTFT",
      decode: "Декод",
      total: "Всего",
      tokens: "Токены вызова",
      inTok: "Вход",
      cacheRead: "Кэш Чт",
      cacheWrite: "Кэш Зп",
      outTok: "Выход",
      cacheRate: "Кэш",
      ctxDelta: "Дельта контекста",
      contextBar: "Окно контекста",
      pillCtxUsed: "Контекст",
      pillTraffic: "Трафик",
      calls: "вызовов",
      errors: "ошиб.",
      avgTtft: "Сред./P50 TTFT",
      avgPeakSpeed: "Сред./Пик скор.",
      totalIn: "Всего вход",
      totalCache: "Всего кэш чт.",
      totalOut: "Всего выход",
      avgCache: "Средн. кэш",
      sparkTitle: "Тренд скорости (tok/s)",
      colIdx: "#",
      colTtft: "TTFT",
      colDecode: "Дек",
      colSpeed: "tok/s",
      colCtx: "Конт",
      colOut: "Вых",
      colCache: "Кэш%",
      pinTip: "Закрепить",
      unpinTip: "Открепить",
      copyTip: "Копировать сводку",
      copied: "Скопировано",
      closeTip: "Закрыть",
      hint: "Не исчезает при наведении на карточку · Клик закрепляет",
      noData: "Ожидание метрик генерации модели…",
      active: "Активна",
      idle: "Ожидание",
      srcSqlite: "SQLite телеметрия",
      srcJsonl: "Резерв Transcript",
      netSessionTitle: "Трафик сессии",
      netTotalTitle: "Всего по процессу",
      netProxied: "Через прокси",
      netDirect: "Напрямую",
      netLocal: "Локальный",
      netGrandTotal: "Всего внешний",
      netRate: "Скорость",
      netConns: "Маршруты",
      netConnProxy: "Прокси",
      netConnDirect: "Прямой",
      netConnBlock: "Блок",
      netExitIp: "Выходной IP",
      netTopHosts: "Активные узлы",
      netRenderer: "Трафик интерфейса (измер.)",
      netRendererExt: "Внешний",
      netRendererLoc: "Лок. IPC",
      netResetSession: "Сбросить сессию",
      netUpgradeHint: "Точный учёт байтов прокси/прямой требует TrafficMonitor из обновлённой version.dll; показаны измеренные маршруты и трафик интерфейса.",
    },
  };

  function resolveStrings(lang) {
    const k = String(lang || "zh-cn").toLowerCase();
    if (k.startsWith("zh")) return I18N["zh-cn"];
    if (k.startsWith("ru")) return I18N.ru;
    return I18N.en;
  }

  function toNum(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function inferContextWindow(model) {
    const m = String(model || "").toLowerCase();
    if (!m) return null;
    if (/gemini/.test(m)) return 1000000;
    if (/claude/.test(m)) return 200000;
    if (/gpt-oss|gpt-4|gpt-5|o1|o3|o4/.test(m)) return 200000;
    return null;
  }

  function calcRate(tokens, ms) {
    const t = toNum(tokens);
    const d = toNum(ms);
    if (t === null || d === null || d < 50) return null;
    if (t === 0) return 0;
    return Math.round((t / (d / 1000)) * 10) / 10;
  }

  function calcCachePct(inputTokens, cacheReadTokens, cacheIncludedInInput) {
    const inp = toNum(inputTokens);
    const cache = toNum(cacheReadTokens);
    if (inp === null || cache === null) return null;
    if (cacheIncludedInInput === "unknown") return null;
    if (cacheIncludedInInput === true) {
      if (inp <= 0 || cache > inp) return null;
      return Math.round((cache / inp) * 1000) / 10;
    }
    const denom = inp + cache;
    if (denom <= 0) return null;
    return Math.round((cache / denom) * 1000) / 10;
  }

  function calcPromptFootprint(req, cacheIncludedInInput) {
    if (!req) return null;
    const inp = toNum(req.inputTokens);
    const cr = toNum(req.cacheReadTokens);
    const cw = toNum(req.cacheWriteTokens);
    if (inp === null && cr === null && cw === null) return null;
    if (cacheIncludedInInput === true) return inp;
    return (inp || 0) + (cr || 0) + (cw || 0);
  }

  function median(values) {
    const list = values.filter((v) => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
    if (!list.length) return null;
    const mid = Math.floor(list.length / 2);
    const val = list.length % 2 === 1 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
    return Math.round(val * 10) / 10;
  }

  function mean(values) {
    const list = values.filter((v) => v !== null && Number.isFinite(v));
    if (!list.length) return null;
    return Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10;
  }

  function formatCompact(n) {
    const v = toNum(n);
    if (v === null) return "—";
    if (v === 0) return "0";
    if (v < 1000) return String(Math.round(v));
    if (v < 1000000) {
      const k = v / 1000;
      return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
    }
    const m = v / 1000000;
    return `${m >= 100 ? Math.round(m) : Number(m.toFixed(2))}M`;
  }

  function formatSignedCompact(delta) {
    if (delta === null || !Number.isFinite(delta)) return "—";
    if (delta === 0) return "0";
    const sign = delta > 0 ? "+" : "-";
    return sign + formatCompact(Math.abs(delta));
  }

  function formatDuration(ms) {
    const v = toNum(ms);
    if (v === null) return "—";
    if (v < 1000) return `${Math.round(v)}ms`;
    if (v < 60000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}s`;
    const m = Math.floor(v / 60000);
    const s = Math.round((v % 60000) / 1000);
    return `${m}m ${s}s`;
  }

  function formatTps(tps) {
    const v = toNum(tps);
    if (v === null) return "—";
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} tok/s`;
  }

  function formatPct(pct) {
    const v = toNum(pct);
    if (v === null) return "—";
    return `${v.toFixed(1)}%`;
  }

  function formatClock(ms) {
    const v = toNum(ms);
    if (!v) return "—";
    const d = new Date(v);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatBytes(bytes) {
    const v = toNum(bytes);
    if (v === null) return "—";
    if (v === 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let val = v;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return idx === 0 ? `${Math.round(val)} B` : `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
  }

  function formatBytesRate(bps) {
    const v = toNum(bps);
    if (v === null) return "—";
    return `${formatBytes(v)}/s`;
  }

  /**
   * 将 SessionReader 快照与 TrafficTracker 流量快照转换为内嵌状态栏与悬浮详情卡视图模型。
   * @param {any} snapshot
   * @param {{ lang?: string, active?: boolean, modelOverride?: string, traffic?: any }} [opts]
   */
  function buildTelemetryViewModel(snapshot, opts = {}) {
    const lang = String(opts.lang || "zh-cn");
    const t = resolveStrings(lang);
    const traffic = opts.traffic && typeof opts.traffic === "object" ? opts.traffic : null;
    if (!snapshot || typeof snapshot !== "object") {
      return {
        hasData: Boolean(traffic && traffic.available),
        lang,
        status: opts.active ? "active" : "idle",
        model: opts.modelOverride || "—",
        dataSource: "none",
        sampledAtText: "—",
        pill: null,
        latest: null,
        session: null,
        recent: [],
        traffic,
        summaryMarkdown: "",
      };
    }

    const cacheMode = snapshot.cacheIncludedInInput ?? false;
    const reqs = Array.isArray(snapshot.requests) ? snapshot.requests : [];
    const enriched = reqs.slice(0, 15).map((r) => {
      const decodeMs = toNum(r.decodeMs) !== null
        ? toNum(r.decodeMs)
        : (toNum(r.latencyMs) !== null && toNum(r.ttftMs) !== null && toNum(r.latencyMs) >= toNum(r.ttftMs)
          ? Math.round((toNum(r.latencyMs) - toNum(r.ttftMs)) * 10) / 10
          : null);
      const streamTps = calcRate(r.outputTokens, decodeMs);
      const e2eTps = calcRate(r.outputTokens, r.latencyMs);
      const cacheHitRate = calcCachePct(r.inputTokens, r.cacheReadTokens, cacheMode);
      const contextTokens = calcPromptFootprint(r, cacheMode);
      return {
        id: String(r.id || "—"),
        model: r.model || snapshot.model || "—",
        status: r.status || "ok",
        inputTokens: toNum(r.inputTokens),
        cacheReadTokens: toNum(r.cacheReadTokens),
        cacheWriteTokens: toNum(r.cacheWriteTokens),
        outputTokens: toNum(r.outputTokens),
        contextTokens,
        ttftMs: toNum(r.ttftMs),
        decodeMs,
        latencyMs: toNum(r.latencyMs),
        streamTps,
        e2eTps,
        cacheHitRate,
      };
    });

    const latest = enriched[0] || null;
    const prev = enriched[1] || null;
    const contextDelta = latest && prev && latest.contextTokens !== null && prev.contextTokens !== null
      ? latest.contextTokens - prev.contextTokens
      : null;

    const model = opts.modelOverride || (latest && latest.model !== "—" ? latest.model : "") || snapshot.model || "—";
    const contextLimit = inferContextWindow(model);
    const contextTokens = latest ? latest.contextTokens : null;
    const contextPct = contextTokens !== null && contextLimit
      ? Math.min(100, Math.round((contextTokens / contextLimit) * 1000) / 10)
      : null;

    const ttftList = enriched.map((r) => r.ttftMs);
    const streamTpsList = enriched.map((r) => r.streamTps).filter((v) => v !== null && v > 0);
    const avgTtftMs = mean(ttftList);
    const p50TtftMs = median(ttftList);
    const avgStreamTps = mean(streamTpsList);
    const peakStreamTps = streamTpsList.length ? Math.max(...streamTpsList) : null;

    const totals = snapshot.totals || {};
    const status = opts.active || snapshot.status === "active" ? "active" : "idle";
    const sampledAtText = formatClock(snapshot.sampledAt || Date.now());

    const session = {
      requestCount: toNum(totals.requestCount) ?? reqs.length,
      errorCount: toNum(totals.errorCount) ?? 0,
      inputTokens: toNum(totals.inputTokens),
      cacheReadTokens: toNum(totals.cacheReadTokens),
      cacheWriteTokens: toNum(totals.cacheWriteTokens),
      outputTokens: toNum(totals.outputTokens),
      avgLatencyMs: toNum(totals.avgLatencyMs),
      avgCacheHitRate: toNum(totals.cacheHitRate),
      avgTtftMs,
      p50TtftMs,
      avgStreamTps,
      peakStreamTps,
      contextTokens,
      contextLimit,
      contextPct,
    };

    const pill = {
      streamTps: latest ? latest.streamTps : null,
      ttftMs: latest ? latest.ttftMs : null,
      cacheHitRate: latest && latest.cacheHitRate !== null ? latest.cacheHitRate : session.avgCacheHitRate,
      contextTokens,
      contextLimit,
      contextPct,
      status,
    };

    const summaryLines = [
      `### Antigravity Telemetry (${model})`,
      `- **${t.latestTitle} (${latest ? latest.id : "—"})**: ${t.stream} ${formatTps(latest?.streamTps)} | ${t.e2e} ${formatTps(latest?.e2eTps)} | ${t.ttft} ${formatDuration(latest?.ttftMs)} | ${t.decode} ${formatDuration(latest?.decodeMs)} | ${t.total} ${formatDuration(latest?.latencyMs)}`,
      `- **${t.tokens}**: ${t.inTok} ${formatCompact(latest?.inputTokens)} | ${t.cacheRead} ${formatCompact(latest?.cacheReadTokens)} | ${t.outTok} ${formatCompact(latest?.outputTokens)} | ${t.cacheRate} ${formatPct(latest?.cacheHitRate)}`,
      `- **${t.sessionTitle}**: ${session.requestCount} ${t.calls} | ${t.totalIn} ${formatCompact(session.inputTokens)} | ${t.totalCache} ${formatCompact(session.cacheReadTokens)} | ${t.totalOut} ${formatCompact(session.outputTokens)} | ${t.avgCache} ${formatPct(session.avgCacheHitRate)}`,
      `- **${t.contextBar}**: ${formatCompact(contextTokens)}${contextLimit ? ` / ${formatCompact(contextLimit)} (${formatPct(contextPct)})` : ""}`,
    ];

    if (traffic && traffic.available) {
      if (traffic.hasByteStats && traffic.total) {
        summaryLines.push(
          `- **${t.tabNetwork} (${t.netTotalTitle})**: ${t.netProxied} ${formatBytes(traffic.total.proxiedTotal)} | ${t.netDirect} ${formatBytes(traffic.total.directTotal)} | ${t.netGrandTotal} ${formatBytes(traffic.total.grandTotal)}`,
        );
        if (traffic.session) {
          summaryLines.push(
            `- **${t.netSessionTitle}**: ${t.netProxied} ${formatBytes(traffic.session.proxiedTotal)} | ${t.netDirect} ${formatBytes(traffic.session.directTotal)} | ${t.netGrandTotal} ${formatBytes(traffic.session.grandTotal)}`,
          );
        }
      } else {
        summaryLines.push(
          `- **${t.netConns}**: ${t.netConnProxy} ${traffic.conns?.proxied ?? 0} | ${t.netConnDirect} ${traffic.conns?.direct ?? 0} | ${t.netConnBlock} ${traffic.conns?.blocked ?? 0}`,
        );
      }
    }

    return {
      hasData: Boolean(latest || (session.requestCount && session.requestCount > 0) || (traffic && traffic.available)),
      lang,
      status,
      model,
      dataSource: snapshot.dataSource || "unknown",
      sampledAtText,
      pill,
      latest: latest ? { ...latest, contextDelta } : null,
      session,
      recent: enriched,
      traffic,
      summaryMarkdown: summaryLines.join("\n"),
    };
  }

  return {
    I18N,
    resolveStrings,
    inferContextWindow,
    calcRate,
    calcCachePct,
    calcPromptFootprint,
    formatCompact,
    formatSignedCompact,
    formatDuration,
    formatTps,
    formatPct,
    formatClock,
    formatBytes,
    formatBytesRate,
    buildTelemetryViewModel,
  };
});
