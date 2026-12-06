// @ts-check
/* global acquireVsCodeApi */
/**
 * 方案 E「静谧工坊·彩笺版」会话监控前端（IDE 单例标签页与桌面 MCP App 辅助栏共用）。
 *
 * 严格约束：
 * - 零内联脚本、零 style="" 属性（全部样式由 monitor.css 类控制，图表用 SVG 属性，动效用 Canvas）；
 * - 固定板块顺序（M1）：会话选择 → 4 格核心指标 → 可折叠公开公告 → 用量趋势 → 可展开近期请求；
 * - D2 规则：空参/未关联显示「选择会话」，不猜测当前窗口、不展示假数据；
 * - N1/N2/N3 规则：区分公告发布时间与上次检查时间；banked 提示查阅领取说明；
 *   预览动效与查看详情绝不修改通知认领记录；弹窗关闭时键盘焦点返回原触发按钮。
 */
(function () {
  "use strict";

  /** @type {any} */
  const win = window;
  const I18n = win.AGPI18n;
  const Core = win.AGPMonitorCore;
  const Celebration = win.AGPCelebration;
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));

  /** 宿主通信适配器：优先采用桌面 MCP 桥接 (window.AGPMonitorHost)，否则使用 VS Code Webview API */
  const hostBridge = (() => {
    if (win.AGPMonitorHost && typeof win.AGPMonitorHost.postMessage === "function") {
      return win.AGPMonitorHost;
    }
    const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
    return {
      hostType: "ide",
      postMessage: (msg) => vscode && vscode.postMessage(msg),
      onMessage: (handler) => {
        window.addEventListener("message", (e) => handler(e.data || {}));
      },
      getState: () => {
        try { return vscode ? vscode.getState() : null; } catch { return null; }
      },
      setState: (s) => {
        try { if (vscode) vscode.setState(s); } catch { /* ignore */ }
      },
    };
  })();

  const HOST_TYPE = String(app.dataset.host || hostBridge.hostType || "ide");
  const ICON = app.dataset.icon || "";
  const VERSION = app.dataset.version || "";

  let LANG = app.dataset.lang || "zh-cn";
  /** @type {(key: string, params?: Record<string, any>) => string} */
  let T = I18n ? I18n.createT(LANG) : (k) => k;

  const state = {
    initialized: false,
    /** 首批数据到达前的加载阶段（桌面数据桥上报：connect / snapshot；IDE 不上报，加载卡只显示通用文字） */
    loadStage: "",
    /** 页面启动时刻：首批数据迟迟不到时，加载卡补一句「仍在等待」 */
    bootAt: Date.now(),
    /** @type {any} */
    monitor: { bindState: "unbound", paused: false, bound: null, snapshot: null, candidates: [] },
    /** @type {any} */
    announcement: null,
    /** @type {any} */
    proxyHealth: null,
    /** 桌面端只读代理/日志摘要面板 */
    desktopSubView: "monitor", // "monitor" | "proxy"
    /** 当前页按图标轨切换；宿主额度与本地用量的可用性分别判断。 */
    page: "ov",
    hostMeta: /** @type {any} */ (null),
    accountMetaFailed: false,
    accountArchiveError: false,
    /** 多账号切换状态（只含短 ID / 阶段 / 时间，不含令牌）；IDE 面板回 supported=false */
    accountVault: /** @type {any} */ (undefined),
    /** 最近一次切换操作的回执（保存 / 切换 / 恢复 / 移除） */
    accountVaultResult: /** @type {any} */ (null),
    activity: null,
    selfCheck: null,
    checkBusy: false,
    checkError: false,
    checkDelivery: null,
    canStartChat: false,
    selectedChildId: "",
    /** @type {any} */
    desktopProxyInfo: null,
    desktopLink: null,
    annCollapsed: false,
    /** 仅 IDE 将手动选择关联到一条公告；桌面仍沿用宿主原有的折叠偏好。 */
    annPreference: /** @type {{key:string,collapsed:boolean}|null} */ (null),
    modalOpen: false,
    /** 键盘无障碍：打开公告详情前的原触发元素 */
    /** @type {HTMLElement | null} */
    modalReturnFocusEl: null,
    activeTrendIdx: -1,
    expandedRequestId: "",
    previewEffectId: "ribbons",
    /** 公告动态播报条（存语义键而非定死翻译，切换语言时实时重译） */
    liveNotice: { kind: "", effectId: "" },
    toastText: "",
    toastKind: "info",
  };

  // 恢复面板 UI 折叠偏好（不含任何认领游标）
  const persisted = hostBridge.getState ? hostBridge.getState() : null;
  if (persisted && typeof persisted === "object") {
    // 只恢复页面选择，不持久化实时额度、账号明文或会话正文。
    if (["ov", "rq", "ac", "pr", "st", "mo", "sm", "tk", "sa", "sd"].includes(persisted.page)) state.page = persisted.page;
    if (HOST_TYPE !== "ide") state.annCollapsed = Boolean(persisted.annCollapsed);
    else if (typeof persisted.annPreference?.key === "string" && typeof persisted.annPreference.collapsed === "boolean") {
      state.annPreference = persisted.annPreference;
    }
  }

  const post = (msg) => hostBridge.postMessage(msg);

  function persistUi(patch) {
    hostBridge.setState?.({ ...(hostBridge.getState?.() || {}), ...patch });
  }

  /** @param {string} tag @param {Record<string, any>} [props] @param {...any} children */
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, /** @type {any} */ (fn));
      else if (k === "value") /** @type {any} */ (el).value = v;
      else if (k === "hidden") /** @type {any} */ (el).hidden = v;
      else if (k === "disabled") /** @type {any} */ (el).disabled = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    // 递归展开嵌套数组：页面渲染里会把多个节点放进数组再作为一个子项传入，只展开一层会把内层数组当成文本显示成 [object HTMLParagraphElement]
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /** 创建 SVG 元素（严格不使用 style 属性） */
  function svgEl(tag, attrs = {}, ...children) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      el.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /** 桌面 MCP App 内置轻量几何 SVG 图标（零外部字体、零 Emoji、零 style 属性） */
  const DESKTOP_SVG_PATHS = {
    pulse: ["M2 8h2.5l1.8-4.5 2.4 9 1.8-4.5H14"],
    "settings-gear": ["M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z", "M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"],
    output: ["M2.5 3h11v10h-11Z", "M5 6h6M5 8.5h6M5 11h3.5"],
    refresh: ["M13 8a5 5 0 1 1-1.3-3.4", "M13 2.8v2.8h-2.8"],
    "debug-pause": ["M5.5 3.5v9", "M10.5 3.5v9"],
    "debug-continue": ["M5 3.5l7 4.5-7 4.5Z"],
    bell: ["M8 2.2a3.6 3.6 0 0 0-3.6 3.6v2.6L3 10.5h10l-1.4-2.1V5.8A3.6 3.6 0 0 0 8 2.2Z", "M6.5 12.5a1.6 1.6 0 0 0 3 0"],
    sparkle: ["M8 2l1.4 4.1L13.5 7.5 9.4 8.9 8 13 6.6 8.9 2.5 7.5 6.6 6.1Z"],
    "link-external": ["M9.5 2.5h4v4", "M13.5 2.5L7.5 8.5", "M12 9v4H3V4h4"],
    "chevron-right": ["M6 3.5L10.5 8 6 12.5"],
    "chevron-down": ["M3.5 6L8 10.5 12.5 6"],
  };

  const icon = (name) => {
    if (HOST_TYPE === "ide") {
      return h("i", { class: `codicon codicon-${name}`, "aria-hidden": "true" });
    }
    const paths = DESKTOP_SVG_PATHS[name] || DESKTOP_SVG_PATHS.pulse;
    return svgEl(
      "svg",
      { class: "mon-svg-ico", viewBox: "0 0 16 16", "aria-hidden": "true" },
      paths.map((d) => svgEl("path", { d })),
    );
  };

  /** 根据当前语言动态生成公告动态播报条文案 */
  function getLiveNoticeText() {
    if (!state.liveNotice || !state.liveNotice.kind) return "";
    if (state.liveNotice.kind === "sync") return T("ann.syncToast");
    if (state.liveNotice.kind === "preview") {
      return T("ann.previewStatus", { name: effectName(state.liveNotice.effectId) });
    }
    return "";
  }

  /** @param {number | string | null | undefined} value */
  function formatDateTime(value) {
    if (!value) return "—";
    const ms = typeof value === "number" ? value : Date.parse(String(value));
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /** @param {string} hostSource */
  function hostSourceLabel(hostSource) {
    const s = String(hostSource || "").toLowerCase();
    if (s === "ide") return T("mon.sourceIde");
    if (s === "desktop") return T("mon.sourceDesktop");
    if (s === "cli") return T("mon.sourceCli");
    if (s === "synthetic") return T("mon.sourceSynthetic");
    return s || "—";
  }

  /** 依据当前语言提取公告摘要 */
  function localizedAnnouncementText(item) {
    if (!item || typeof item !== "object") return "";
    const sum = item.summary || {};
    const i18n = item.textI18n || {};
    if (LANG.startsWith("zh")) return sum["zh-CN"] || i18n["zh-CN"] || sum.en || item.quoteText || "";
    if (LANG.startsWith("ru")) return sum.ru || i18n.ru || sum.en || item.quoteText || "";
    return sum.en || item.quoteText || "";
  }

  /** @param {string} effectId */
  function effectName(effectId) {
    const map = {
      ribbons: "ann.eggRibbons",
      stars: "ann.eggStars",
      planes: "ann.eggPlanes",
      prism: "ann.eggPrism",
      origami: "ann.eggOrigami",
      burst: "ann.eggBurst",
    };
    return T(map[effectId] || "ann.eggRibbons");
  }

  /** 若后台轮询恰逢 0.8s 动效播放期间到达，延后至动效结束后再整页重绘，避免中断 Canvas 帧 */
  let pendingBackgroundRender = false;
  function scheduleBackgroundRender() {
    if (celebrationPlayer.isPlaying && celebrationPlayer.isPlaying()) {
      pendingBackgroundRender = true;
      return;
    }
    render();
  }

  /** 局部公告动效播放器（挂载在公告卡片内部，绝不遮挡输入也不抢焦点） */
  const celebrationPlayer = Celebration
    ? Celebration.createCelebrationPlayer({
        cardEl: () => document.getElementById("ann-card"),
        canvasEl: () => /** @type {HTMLCanvasElement | null} */ (document.getElementById("ann-canvas")),
        liveEl: () => document.getElementById("ann-live-region"),
        onEnd: () => {
          if (pendingBackgroundRender) {
            pendingBackgroundRender = false;
            render();
          }
        },
      })
    : { play: () => ({}), stop: () => {}, isPlaying: () => false };

  let toastTimer = 0;
  function showToast(kind, text) {
    state.toastKind = kind || "info";
    state.toastText = String(text || "");
    const el = document.getElementById("mon-toast");
    if (el) {
      el.hidden = !state.toastText;
      el.className = `toast ${state.toastKind}`;
      el.textContent = state.toastText;
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = /** @type {any} */ (setTimeout(() => {
      state.toastText = "";
      const tEl = document.getElementById("mon-toast");
      if (tEl) tEl.hidden = true;
    }, 3200));
  }

  // ============================================================
  // 渲染：左侧导轨（宽页显示，窄栏自动隐藏避免双层导航）
  // ============================================================
  function buildRail() {
    const navItems = [
      {
        id: "monitor",
        iconName: "pulse",
        label: T("mon.navMonitor"),
        active: state.desktopSubView === "monitor",
        onClick: () => {
          state.desktopSubView = "monitor";
          render();
        },
      },
      {
        id: "settings",
        iconName: "settings-gear",
        label: T("mon.navSettings"),
        active: HOST_TYPE === "desktop" && state.desktopSubView === "proxy",
        onClick: () => {
          if (HOST_TYPE === "ide") post({ type: "openSettings" });
          else {
            state.desktopSubView = "proxy";
            post({ type: "getProxyInfo" });
            render();
          }
        },
      },
      {
        id: "logs",
        iconName: "output",
        label: T("mon.navLogs"),
        active: false,
        onClick: () => {
          if (HOST_TYPE === "ide") post({ type: "openLogs" });
          else {
            state.desktopSubView = "proxy";
            post({ type: "getProxyInfo" });
            render();
          }
        },
      },
    ];

    return h("aside", { class: "mon-rail", "aria-label": T("mon.navAria") },
      h("div", { class: "rail-brand" },
        ICON ? h("img", { class: "rail-logo-img", src: ICON, alt: "" }) : h("div", { class: "rail-logo" }, icon("pulse")),
        h("div", { class: "rail-brand-text" },
          h("span", { class: "rail-title", text: "Antigravity" }),
          h("span", { class: "rail-sub mono", text: VERSION ? `v${VERSION}` : T("mon.panelTitle") }),
        ),
      ),
      h("nav", { class: "rail-nav" },
        navItems.map((it) => h("button", {
          type: "button",
          class: `rail-item${it.active ? " active" : ""}`,
          on: { click: it.onClick },
        }, icon(it.iconName), h("span", { text: it.label }))),
      ),
      h("div", { class: "rail-foot" },
        h("div", { class: "rail-meta", text: T("mon.readOnlyFoot") }),
        HOST_TYPE === "ide"
          ? h("button", {
              type: "button",
              class: "btn sm",
              on: { click: () => post({ type: "pickLanguage" }) },
            }, icon("globe"), h("span", { text: T("side2.languageTitle") }))
          : null,
      ),
    );
  }

  // ============================================================
  // 渲染：顶栏（窄栏下提供直接切回设置/日志的入口，无双层导航）
  // ============================================================
  function buildTopbar() {
    const mon = state.monitor || {};
    const statusMap = {
      bound: { cls: "ok", text: T("mon.stateBound") },
      unbound: { cls: "primary", text: T("mon.stateUnbound") },
      stale: { cls: "warn", text: T("mon.stateStale") },
      paused: { cls: "warn", text: T("mon.statePaused") },
    };
    const st = statusMap[mon.bindState] || statusMap.unbound;

    return h("header", { class: "mon-topbar" },
      h("div", { class: "topbar-left" },
        h("h1", { class: "topbar-title", text: state.desktopSubView === "proxy" ? T("mon.desktopProxyTitle") : T("mon.panelTitle") }),
        h("span", { class: `badge ${st.cls}`, text: st.text }),
      ),
      h("div", { class: "topbar-right" },
        HOST_TYPE === "desktop" && state.desktopSubView === "proxy"
          ? h("button", { type: "button", class: "btn sm primary", on: { click: () => { state.desktopSubView = "monitor"; render(); } } }, T("mon.navMonitor"))
          : null,
        h("button", {
          type: "button",
          class: "btn sm",
          title: T("mon.refreshAll"),
          on: { click: () => { post({ type: "refreshSessions" }); post({ type: "refreshAnnouncement" }); } },
        }, icon("refresh"), h("span", { text: T("mon.refresh") })),
        HOST_TYPE === "ide"
          ? h("button", { type: "button", class: "btn sm", on: { click: () => post({ type: "openSettings" }) } }, icon("settings-gear"), h("span", { text: T("mon.navSettings") }))
          : h("button", { type: "button", class: "btn sm", on: { click: () => { state.desktopSubView = "proxy"; post({ type: "getProxyInfo" }); render(); } } }, h("span", { text: T("mon.desktopProxyBtn") })),
        HOST_TYPE === "ide"
          ? h("button", { type: "button", class: "btn sm", on: { click: () => post({ type: "openLogs" }) } }, icon("output"), h("span", { text: T("mon.navLogs") }))
          : null,
      ),
    );
  }

  // ============================================================
  // 1) 会话选择与绑定卡
  // ============================================================
  function buildSessionCard() {
    const mon = state.monitor || {};
    const snap = mon.snapshot || null;
    const candidates = Array.isArray(mon.candidates) ? mon.candidates : [];

    const hasBoundInCandidates = Boolean(mon.bound && candidates.some((c) => c.key === mon.bound.key));
    const select = /** @type {HTMLSelectElement} */ (h("select", {
      class: "select-ctrl session-picker",
      id: "session-select",
      "aria-label": T("mon.selectSession"),
    },
      h("option", { value: "", text: candidates.length > 0 ? T("mon.selectSessionPlaceholder", { count: candidates.length }) : T("mon.noCandidates") }),
      !hasBoundInCandidates && mon.bound
        ? h("option", {
            value: mon.bound.key,
            text: `[${hostSourceLabel(mon.bound.hostSource)}] ${snap ? snap.displayName : mon.bound.sessionId}`,
          })
        : null,
      candidates.map((c) => h("option", {
        value: c.key,
        text: `[${hostSourceLabel(c.hostSource)}] ${c.displayName}`,
      })),
    ));
    select.value = mon.bound ? mon.bound.key : "";
    select.addEventListener("change", () => {
      const val = select.value;
      if (!val) {
        post({ type: "unbindSession" });
        return;
      }
      const picked = candidates.find((c) => c.key === val);
      if (picked) {
        state.activeTrendIdx = -1;
        state.expandedRequestId = "";
        post({ type: "selectSession", hostSource: picked.hostSource, sessionId: picked.sessionId });
      }
    });

    const badges = [];
    if (snap) {
      badges.push(h("span", { class: "badge primary", text: hostSourceLabel(snap.hostSource) }));
      if (snap.model) badges.push(h("span", { class: "badge mono", text: snap.model }));
      if (snap.coverage === "partial") badges.push(h("span", { class: "badge warn", text: T("mon.partialCoverage") }));
      if (snap.cacheIncludedInInput === "unknown") badges.push(h("span", { class: "badge warn", text: T("mon.cacheAccountingUnknown") }));
    } else if (!state.initialized) {
      badges.push(h("span", { class: "badge", text: T("mon.loading") }));
    } else {
      badges.push(h("span", { class: "badge", text: T("mon.stateUnbound") }));
    }

    const titleText = !state.initialized
      ? T("mon.loading")
      : snap
        ? snap.displayName
        : T("mon.unboundTitle");

    const metaParts = [];
    if (snap) {
      if (snap.workspaceName) metaParts.push(`${T("mon.workspace")}: ${snap.workspaceName}`);
      metaParts.push(`${T("mon.sampledAt")}: ${formatDateTime(snap.sampledAt)}`);
      if (mon.bindState === "stale") metaParts.push(T("mon.staleHint"));
      if (mon.bindState === "paused") metaParts.push(T("mon.pausedHint"));
    } else if (state.initialized) {
      metaParts.push(T("mon.unboundDesc"));
    }

    return h("section", { class: "card session-card", "aria-label": T("mon.sessionSection") },
      h("div", { class: "session-info" },
        h("div", { class: "session-badges" }, badges),
        h("div", { class: "session-name", title: snap ? `${snap.displayName} (${snap.shortId})` : titleText, text: titleText }),
        h("div", { class: "session-meta" }, metaParts.map((m) => h("span", { text: m }))),
      ),
      h("div", { class: "session-controls" },
        select,
        mon.bound
          ? h("button", {
              type: "button",
              class: "btn sm",
              on: { click: () => post({ type: "togglePause" }) },
            }, icon(mon.paused ? "debug-continue" : "debug-pause"), h("span", { text: mon.paused ? T("mon.resume") : T("mon.pause") }))
          : null,
        mon.bound
          ? h("button", {
              type: "button",
              class: "btn sm",
              on: { click: () => post({ type: "unbindSession" }) },
            }, h("span", { text: T("mon.unbind") }))
          : null,
      ),
    );
  }

  // ============================================================
  // 2) 四格指标带：输入 / 输出 / 缓存读取 / 代理状态
  // ============================================================
  function buildStatStrip() {
    const snap = state.monitor?.snapshot || null;
    const totals = snap?.totals || {};
    const ph = state.proxyHealth || null;

    const inText = snap ? Core.formatCount(totals.inputTokens) : "—";
    const outText = snap ? Core.formatCount(totals.outputTokens) : "—";
    const cacheText = snap ? Core.formatCount(totals.cacheReadTokens) : "—";

    const reqSub = snap && totals.requestCount !== null
      ? T("mon.requestCount", { count: totals.requestCount })
      : T("mon.noData");
    const outSub = snap && totals.avgLatencyMs !== null
      ? T("mon.sessionLatency", { ms: Math.round(totals.avgLatencyMs) })
      : T("mon.latencyUnavailable");
    const cacheSub = !snap
      ? T("mon.noData")
      : snap.cacheIncludedInInput === "unknown"
        ? T("mon.cacheAccountingUnknown")
        : totals.cacheHitRate !== null
          ? T("mon.cacheHitRate", { rate: totals.cacheHitRate })
          : T("mon.cacheRateUnavailable");

    // 代理健康与会话性能严格分开标注（代理探测耗时绝不称作首字延迟 TTFT）
    let proxyVal = T("mon.proxyNotProbed");
    let proxySub = T("mon.proxyProbeLabel");
    if (ph) {
      if (!ph.proxy || !ph.proxy.port) {
        proxyVal = T("sb.disabled");
        proxySub = T("mon.proxyProbeLabel");
      } else {
        proxyVal = `${ph.proxy.host}:${ph.proxy.port}`;
        const parts = [];
        if (ph.reach && ph.reach.ok && Number(ph.reach.latencyMs) > 0) {
          parts.push(T("mon.proxyProbeLatency", { ms: ph.reach.latencyMs }));
        } else if (ph.reach && ph.reach.ok === false) {
          parts.push(T("mon.proxyUnreachable"));
        } else {
          parts.push(T("mon.proxyNotProbed"));
        }
        const country = ph.egress?.status === "ok" ? ph.egress?.data?.country : "";
        if (country) parts.push(country);
        proxySub = parts.join(" · ");
      }
    }

    return h("section", { class: "stat-strip nums", "aria-label": T("mon.metricsSection") },
      h("div", { class: "stat-box" },
        h("div", { class: "stat-k", text: T("mon.inputTokens") }),
        h("div", { class: "stat-v tone-primary", text: inText }),
        h("div", { class: "stat-sub", text: reqSub }),
      ),
      h("div", { class: "stat-box" },
        h("div", { class: "stat-k", text: T("mon.outputTokens") }),
        h("div", { class: "stat-v tone-warn", text: outText }),
        h("div", { class: "stat-sub", text: outSub }),
      ),
      h("div", { class: "stat-box" },
        h("div", { class: "stat-k", text: T("mon.cacheRead") }),
        h("div", { class: "stat-v tone-ok", text: cacheText }),
        h("div", { class: "stat-sub", text: cacheSub }),
      ),
      h("div", { class: "stat-box" },
        h("div", { class: "stat-k", text: T("mon.proxyStatus") }),
        h("div", { class: "stat-v stat-v-sm mono", title: proxyVal, text: proxyVal }),
        h("div", { class: "stat-sub", title: proxySub, text: proxySub }),
      ),
    );
  }

  // ============================================================
  // 3) 会话中置公开公告卡（严格位于指标与趋势之间，可折叠）
  // ============================================================
  function buildAnnouncementCard() {
    const ann = state.announcement;
    const latest = ann && ann.latest ? ann.latest : null;
    const hasTrusted = Boolean(ann && ann.hasAnnouncement && latest);
    const isBanked = Boolean(latest && latest.type === "banked");
    const key = hasTrusted ? latest.claimKey : "";
    if (HOST_TYPE === "ide") {
      // 忽略旧版无公告标识的布尔值，避免把上一条公告的手动选择带给新公告。
      state.annCollapsed = state.annPreference && state.annPreference.key === key
        ? state.annPreference.collapsed : Boolean(ann?.defaultCollapsed);
    }

    const previewBtn = h("button", {
      type: "button",
      class: "btn sm fest",
      id: "ann-preview-btn",
      title: T("ann.previewTip"),
      on: {
        click: () => {
          // 预览动效：纯前端演示，绝不通知宿主修改已读或认领状态
          state.previewEffectId = Celebration
            ? Celebration.nextPreviewEffect(state.previewEffectId)
            : "ribbons";
          state.liveNotice = { kind: "preview", effectId: state.previewEffectId };
          const liveText = getLiveNoticeText();
          const banner = document.getElementById("ann-live-banner");
          if (banner) {
            banner.hidden = false;
            banner.textContent = liveText;
          }
          celebrationPlayer.play({
            effectId: state.previewEffectId,
            announceText: liveText,
          });
        },
      },
    }, icon("sparkle"), h("span", { text: T("ann.previewEffect") }));

    const detailBtn = h("button", {
      type: "button",
      class: "btn sm",
      id: "ann-detail-btn",
      disabled: !hasTrusted,
      on: {
        click: (ev) => {
          state.modalReturnFocusEl = /** @type {HTMLElement} */ (ev.currentTarget);
          state.modalOpen = true;
          // 查看详情仅记录已读态，不改认领记录
          if (latest && latest.claimKey && !latest.isRead) {
            post({ type: "markAnnouncementRead", claimKey: latest.claimKey });
          }
          render();
          const closeBtn = document.getElementById("ann-modal-close");
          if (closeBtn) closeBtn.focus();
        },
      },
    }, h("span", { text: T("ui.details") }));

    const collapseBtn = h("button", {
      type: "button",
      id: "ann-toggle",
      class: "btn sm",
      "aria-expanded": state.annCollapsed ? "false" : "true",
      on: {
        click: () => {
          state.annCollapsed = !state.annCollapsed;
          if (HOST_TYPE === "ide") {
            state.annPreference = { key, collapsed: state.annCollapsed };
            if (key) persistUi({ annPreference: state.annPreference });
          } else {
            persistUi({ annCollapsed: state.annCollapsed });
          }
          render();
          if (HOST_TYPE === "ide") document.getElementById("ann-toggle")?.focus();
        },
      },
    }, h("span", { text: state.annCollapsed ? T("ui.expand") : T("ui.collapse") }));

    const summaryText = hasTrusted
      ? (localizedAnnouncementText(latest) || T("ann.defaultSummary"))
      : T("ann.empty");

    const liveText = getLiveNoticeText();

    return h("section", { class: "ann-card", id: "ann-card", "aria-label": T("ann.sectionTitle") },
      h("canvas", { class: "ann-canvas", id: "ann-canvas", "aria-hidden": "true", hidden: true }),
      h("div", { class: "sr-only", id: "ann-live-region", role: "status", "aria-live": "polite", text: liveText }),
      h("div", { class: "ann-inner" },
        h("div", { class: "ann-hd" },
          h("div", { class: "ann-title-grp" },
            icon("bell"),
            h("strong", { text: T("ann.sectionTitle") }),
            h("span", { class: "badge primary", text: T("ann.publicIndexTag") }),
            hasTrusted && isBanked ? h("span", { class: "badge warn", text: T("ann.typeBanked") }) : null,
            hasTrusted && !isBanked ? h("span", { class: "badge ok", text: T("ann.typeRegular") }) : null,
            hasTrusted && !latest.isRead ? h("span", { class: "badge fest", text: T("ann.unreadTag") }) : null,
          ),
          h("div", { class: "ann-actions" },
            previewBtn,
            detailBtn,
            collapseBtn,
          ),
        ),
        h("div", {
          class: "ann-live-banner",
          id: "ann-live-banner",
          hidden: !liveText,
          text: liveText,
        }),
        state.annCollapsed
          ? null
          : h("div", { class: "ann-body-wrap" },
              ann && ann.offline
                ? h("div", { class: "ann-offline", text: T("ann.offlineHint") })
                : null,
              h("p", { class: "ann-summary", text: summaryText }),
              isBanked
                ? h("div", { class: "ann-banked", text: T("ann.bankedNotice") })
                : null,
              ann && ann.upcoming
                ? h("div", { class: "ann-banked", text: T("ann.upcomingHint") })
                : null,
              h("div", { class: "ann-times nums" },
                h("span", { text: `${T("ann.publishedAt")}: ${hasTrusted ? formatDateTime(latest.publishedAtMs || latest.publishedAt) : "—"}` }),
                h("span", { text: `${T("ann.checkedAt")}: ${ann && ann.lastCheckedAt ? formatDateTime(ann.lastCheckedAt) : "—"}` }),
                hasTrusted && latest.url
                  ? h("button", {
                      type: "button",
                      class: "btn sm",
                      on: { click: () => post({ type: "openAnnouncementLink", url: latest.url }) },
                    }, icon("link-external"), h("span", { text: T("ann.openSource") }))
                  : null,
              ),
              h("div", { class: "ann-boundary" },
                h("strong", { text: T("ann.scopeTitle") }),
                " ",
                T("ann.scopeDesc"),
              ),
            ),
      ),
    );
  }

  // ============================================================
  // 4) 用量趋势卡片（口径明确则堆叠，口径未知则并列，绝不伪造总量）
  // ============================================================
  function buildTrendCard() {
    const snap = state.monitor?.snapshot || null;
    const trend = snap && Array.isArray(snap.trend) ? snap.trend : [];
    const mode = snap ? snap.trendMode : "grouped";

    const bodyChildren = [];
    if (!snap || trend.length === 0) {
      bodyChildren.push(h("div", { class: "empty-box", text: snap ? T("mon.trendEmpty") : T("mon.unboundChartEmpty") }));
    } else {
      const W = 560;
      const H = 164;
      const padL = 42;
      const padR = 12;
      const padT = 14;
      const padB = 24;
      const innerW = W - padL - padR;
      const innerH = H - padT - padB;

      // 计算安全纵轴上限：stacked 仅在互斥口径下求和；grouped 取三者单列最大值，绝不把未知口径相加
      const maxVal = Math.max(
        10,
        ...trend.map((d) => {
          const a = d.input ?? 0;
          const b = d.output ?? 0;
          const c = d.cacheRead ?? 0;
          return mode === "stacked" ? (a + b + c) : Math.max(a, b, c);
        }),
      );
      const scaleH = (v) => (v > 0 ? Math.max(2, (v / maxVal) * innerH) : 0);
      const slotW = innerW / trend.length;
      const activeIdx = state.activeTrendIdx >= 0 && state.activeTrendIdx < trend.length
        ? state.activeTrendIdx
        : trend.length - 1;

      const svg = svgEl("svg", {
        class: "chart-svg",
        viewBox: `0 0 ${W} ${H}`,
        role: "img",
        "aria-label": T("mon.trendTitle"),
      });

      for (const ratio of [0, 0.5, 1]) {
        const y = Math.round(padT + innerH - ratio * innerH);
        const val = Math.round(maxVal * ratio);
        svg.append(
          svgEl("line", { class: "chart-grid", x1: padL, y1: y, x2: W - padR, y2: y }),
          svgEl("text", { class: "chart-axis-text", x: padL - 6, y: y + 3, "text-anchor": "end" }, Core.formatCompact(val)),
        );
      }

      trend.forEach((d, idx) => {
        const g = svgEl("g", { class: "chart-slot-group", tabindex: "0", role: "button", "aria-label": d.slot });
        const slotX = padL + idx * slotW;
        const isActive = idx === activeIdx;
        if (isActive) {
          g.append(svgEl("rect", { class: "chart-slot-bg", x: slotX + 2, y: padT, width: Math.max(6, slotW - 4), height: innerH, rx: 4 }));
        }

        if (mode === "stacked") {
          const barW = Math.max(10, Math.min(30, slotW * 0.52));
          const x = slotX + (slotW - barW) / 2;
          const hCache = scaleH(d.cacheRead ?? 0);
          const hIn = scaleH(d.input ?? 0);
          const hOut = scaleH(d.output ?? 0);
          const yCache = padT + innerH - hCache;
          const yIn = yCache - hIn;
          const yOut = yIn - hOut;
          if (hCache > 0) g.append(svgEl("rect", { class: "chart-bar-cache", x, y: yCache, width: barW, height: hCache, rx: 2 }));
          if (hIn > 0) g.append(svgEl("rect", { class: "chart-bar-input", x, y: yIn, width: barW, height: hIn }));
          if (hOut > 0) g.append(svgEl("rect", { class: "chart-bar-output", x, y: yOut, width: barW, height: hOut, rx: 2 }));
        } else {
          // 并列系列：口径未知时不叠加
          const groupW = Math.max(12, Math.min(36, slotW * 0.72));
          const singleW = Math.max(3, (groupW - 4) / 3);
          const x0 = slotX + (slotW - groupW) / 2;
          const series = [
            { cls: "chart-bar-cache", v: d.cacheRead ?? 0 },
            { cls: "chart-bar-input", v: d.input ?? 0 },
            { cls: "chart-bar-output", v: d.output ?? 0 },
          ];
          series.forEach((s, si) => {
            const bh = scaleH(s.v);
            if (bh > 0) {
              g.append(svgEl("rect", {
                class: s.cls,
                x: x0 + si * (singleW + 2),
                y: padT + innerH - bh,
                width: singleW,
                height: bh,
                rx: 1.5,
              }));
            }
          });
        }

        g.append(svgEl("text", {
          class: `chart-axis-text${isActive ? " is-active" : ""}`,
          x: slotX + slotW / 2,
          y: H - 6,
          "text-anchor": "middle",
        }, d.slot));

        const selectBar = () => {
          state.activeTrendIdx = idx;
          render();
        };
        g.addEventListener("click", selectBar);
        g.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectBar();
          }
        });
        svg.append(g);
      });

      const cur = trend[activeIdx];
      bodyChildren.push(
        h("div", { class: "chart-wrap" },
          svg,
          h("div", { class: "chart-legend nums" },
            h("strong", { text: cur.slot }),
            h("span", { class: "legend-item" }, h("span", { class: "legend-dot cache" }), `${T("mon.cacheRead")}: ${Core.formatCount(cur.cacheRead)}`),
            h("span", { class: "legend-item" }, h("span", { class: "legend-dot input" }), `${T("mon.inputTokens")}: ${Core.formatCount(cur.input)}`),
            h("span", { class: "legend-item" }, h("span", { class: "legend-dot output" }), `${T("mon.outputTokens")}: ${Core.formatCount(cur.output)}`),
          ),
          mode === "grouped"
            ? h("div", { class: "chart-note", text: T("mon.groupedTrendNote") })
            : null,
        ),
      );
    }

    return h("section", { class: "card", "aria-label": T("mon.trendTitle") },
      h("div", { class: "card-hd" },
        h("h2", { text: T("mon.trendTitle") }),
        h("span", { class: "card-sub", text: mode === "stacked" ? T("mon.trendModeStacked") : T("mon.trendModeGrouped") }),
      ),
      h("div", { class: "card-bd" }, bodyChildren),
    );
  }

  // ============================================================
  // 5) 可展开近期请求列表（不伪造 TTFT、费用、HTTP 状态或个人余额）
  // ============================================================
  function buildRequestsCard() {
    const snap = state.monitor?.snapshot || null;
    const reqs = snap && Array.isArray(snap.requests) ? snap.requests : [];

    return h("section", { class: "card", "aria-label": T("mon.recentRequests") },
      h("div", { class: "card-hd" },
        h("h2", { text: T("mon.recentRequests") }),
        h("span", { class: "card-sub", text: T("mon.recentHint") }),
      ),
      reqs.length === 0
        ? h("div", { class: "empty-box", text: snap ? T("mon.requestsEmpty") : T("mon.unboundChartEmpty") })
        : h("div", { class: "req-list" },
            reqs.map((r) => {
              const isOpen = state.expandedRequestId === r.id;
              const statusCls = r.status === "ok" ? "ok" : r.status === "warn" ? "warn" : r.status === "error" ? "err" : "";
              const badgeText = r.latencyMs !== null ? Core.formatMs(r.latencyMs) : (r.status || "—");
              const detailFields = [
                `${T("mon.inputTokens")}: ${Core.formatCount(r.inputTokens)}`,
                `${T("mon.outputTokens")}: ${Core.formatCount(r.outputTokens)}`,
                `${T("mon.cacheRead")}: ${Core.formatCount(r.cacheReadTokens)}`,
              ];
              if (r.ttftMs !== null) detailFields.push(`TTFT: ${Core.formatMs(r.ttftMs)}`);
              if (r.model) detailFields.push(`${T("mon.model")}: ${r.model}`);

              return h("div", { class: `req-row${isOpen ? " open" : ""}` },
                h("button", {
                  type: "button",
                  class: "req-trigger",
                  "aria-expanded": isOpen ? "true" : "false",
                  on: {
                    click: () => {
                      state.expandedRequestId = isOpen ? "" : r.id;
                      render();
                    },
                  },
                },
                  icon(isOpen ? "chevron-down" : "chevron-right"),
                  h("span", { class: "req-time mono card-sub", text: r.shortTime || "—" }),
                  h("span", { class: "req-label", text: r.label || r.id }),
                  h("span", { class: `badge ${statusCls} nums`, text: badgeText }),
                ),
                isOpen
                  ? h("div", { class: "req-detail nums" },
                      h("div", { class: "req-kv-grid" }, detailFields.map((text) => h("span", { text }))),
                      h("div", { class: "card-sub mono", text: `ID: ${r.id}` }),
                    )
                  : null,
              );
            }),
          ),
    );
  }

  // ============================================================
  // 桌面端只读代理与日志概览子视图（不重写第二套配置表单）
  // ============================================================
  /** 与对端只交换状态；CLI 安装清单没有启用证据时保留未知。 */
  function buildDesktopLinkCard() {
    const ide = state.desktopLink?.ide;
    const status = ide?.installed === true ? T("mon.linkIdeInstalled", { version: ide.version || "—" }) : ide?.installed === false ? T("mon.g.peerMissing") : T("mon.linkIdeUnknown");
    return h("section", { class: "card" },
      h("div", { class: "card-hd" },
        h("h2", { text: T("mon.g.peerTitle") }),
        h("button", { type: "button", class: "btn sm", on: { click: () => post({ type: "getLinkStatus" }) } }, T("mon.refresh")),
      ),
      h("div", { class: "card-bd" },
        h("div", { text: status }), h("div", { class: "card-sub", text: T(ide?.active === true ? "mon.g.peerActive" : "mon.g.peerUnknown") }),
      ),
    );
  }

  function buildDesktopProxyView() {
    const info = state.desktopProxyInfo;
    return h("div", { class: "desktop-proxy-wrap" }, h("section", { class: "card" },
      h("div", { class: "card-hd" },
        h("h2", { text: T("mon.desktopProxyTitle") }),
        h("button", { type: "button", class: "btn sm", on: { click: () => post({ type: "getProxyInfo" }) } }, T("mon.refresh")),
      ),
      h("div", { class: "card-bd desktop-info-list" },
        !info
          ? h("div", { class: "empty-box", text: T("mon.loading") })
          : [
              h("div", { text: `${T("sb.rowProxy")}: ${info.proxySummary || "—"}` }),
              h("div", { class: "card-sub mono", text: `${T("mon.desktopConfigPath")}: ${info.configPath || "—"}` }),
              h("div", { class: "card-sub", text: T("mon.desktopReadOnlyNote") }),
              h("pre", { class: "desktop-log-pre", text: (info.recentLogs && info.recentLogs.length > 0) ? info.recentLogs.join("\n") : T("logs.noFile") }),
            ],
      ),
    ), buildDesktopLinkCard());
  }

  // ============================================================
  // 公告详情弹窗（Esc/关闭自动恢复原焦点）
  // ============================================================
  function closeModal() {
    state.modalOpen = false;
    const returnEl = state.modalReturnFocusEl;
    state.modalReturnFocusEl = null;
    render();
    if (returnEl && typeof returnEl.focus === "function" && document.contains(returnEl)) {
      returnEl.focus();
    } else {
      const fallback = document.getElementById("ann-detail-btn");
      if (fallback) fallback.focus();
    }
  }

  function buildAnnouncementModal() {
    if (!state.modalOpen) return null;
    const ann = state.announcement;
    const latest = ann?.latest;
    if (!latest) return null;

    return h("div", {
      class: "modal-backdrop",
      on: {
        click: (ev) => {
          if (ev.target === ev.currentTarget) closeModal();
        },
      },
    },
      h("div", { class: "modal-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "ann-modal-title" },
        h("div", { class: "modal-hd" },
          h("h2", { class: "modal-title", id: "ann-modal-title", text: T("ann.modalTitle") }),
          h("button", { type: "button", class: "btn sm", id: "ann-modal-close", on: { click: closeModal } }, T("common.close")),
        ),
        h("div", { class: "modal-compare" },
          h("div", { class: "modal-col scope-public" },
            h("strong", { text: T("ann.publicIndexTag") }),
            h("p", { text: localizedAnnouncementText(latest) || T("ann.defaultSummary") }),
            h("div", { class: "card-sub nums", text: `${T("ann.publishedAt")}: ${formatDateTime(latest.publishedAtMs || latest.publishedAt)}` }),
            h("div", { class: "card-sub nums", text: `${T("ann.checkedAt")}: ${formatDateTime(ann.lastCheckedAt)}` }),
            latest.authorHandle ? h("div", { class: "card-sub mono", text: `${latest.authorName || ""} (${latest.authorHandle})` }) : null,
          ),
          h("div", { class: "modal-col scope-warn" },
            h("strong", { text: T("ann.scopeTitle") }),
            h("p", { text: T("ann.scopeDetail") }),
            latest.type === "banked" ? h("p", { text: T("ann.bankedNotice") }) : null,
          ),
        ),
        h("div", { class: "modal-ft" },
          h("span", { class: "card-sub mono", text: `${latest.source} · ${latest.id}` }),
          h("div", { class: "ann-actions" },
            latest.url
              ? h("button", {
                  type: "button",
                  class: "btn sm",
                  on: { click: () => post({ type: "openAnnouncementLink", url: latest.url }) },
                }, icon("link-external"), h("span", { text: T("ann.openSource") }))
              : null,
            h("button", { type: "button", class: "btn sm primary", on: { click: closeModal } }, T("ann.gotIt")),
          ),
        ),
      ),
    );
  }

  // ============================================================
  // 整体渲染
  // ============================================================
  // ============================================================
  // G 方案「极光图标轨」外壳：悬浮图标轨 + 页头 + 页面容器
  // ============================================================
  /** 页面顺序也是键盘导航顺序；错误筛选已并入请求页。 */
  const G_NAV = [
    ["ov", "grid", () => T("mon.g.nav.ov"), () => T("mon.g.navS.ov")],
    ["rq", "list", () => T("mon.g.nav.rq"), () => T("mon.g.navS.rq")],
    ["ac", "user", () => T("mon.g.nav.ac"), () => T("mon.g.navS.ac")],
    ["pr", "tag", () => T("mon.g.nav.pr"), () => T("mon.g.navS.pr")],
    ["st", "gear", () => T("mon.g.nav.st"), () => T("mon.g.navS.st")],
    ["mo", "ring", () => T("mon.g.nav.mo"), () => T("mon.g.navS.mo")],
    ["sm", "dual", () => T("mon.g.nav.sm"), () => T("mon.g.navS.sm")],
    ["tk", "layers", () => T("mon.g.nav.tk"), () => T("mon.g.navS.tk")],
    ["sa", "bot", () => T("mon.g.nav.sa"), () => T("mon.g.navS.sa")],
    ["sd", "folder", () => T("mon.g.nav.sd"), () => T("mon.g.navS.sd")],
  ];

  /** 各页面渲染（monitor-pages.js）；t 用包装函数，语言切换后自动取最新的 T */
  const Pages = win.AGPMonitorPages
    ? win.AGPMonitorPages.create({ h, svgEl, t: (k, p) => T(k, p), state, post, Core, host: HOST_TYPE, rerender: () => render(), openSession, selectSubagent })
    : null;
  const gIcon = (name) => (Pages ? Pages.ic(name) : null);

  // 点击不等于已跳转：仅在宿主确认相同键且取得其快照后切页。
  let pendingDetail = "";
  let lastMetaRead = 0;
  let lastActivityRead = 0;
  // 展开才取一个子会话的指标；列表变动、换绑和离开页面都不能复用旧明细。
  function selectSubagent(childId) {
    if (HOST_TYPE !== "desktop" || state.page !== "sa") return;
    state.selectedChildId = state.hostMeta?.subagentCalls?.rows.some((r) => r.id === childId) ? childId : "";
    requestMeta(true);
  }
  function openSession(candidate) {
    pendingDetail = candidate.key;
    post({ type: "selectSession", hostSource: candidate.hostSource, sessionId: candidate.sessionId, showRequests: true });
  }

  function requestMeta(force = false) {
    if (!["ac", "sa"].includes(state.page) || document.visibilityState === "hidden") return;
    if (!force && Date.now() - lastMetaRead < 10000) return;
    const b = state.monitor?.bound;
    lastMetaRead = Date.now();
    post({ type: "getHostMeta", hostSource: b?.hostSource || "", sessionId: b?.sessionId || "", childId: state.selectedChildId });
  }

  function receiveMonitor(mon, targetKey) {
    if (!mon) return;
    const changed = (state.monitor?.bound?.key || "") !== (mon.bound?.key || "");
    state.monitor = mon;
    if (changed || mon.bindState !== "bound") {
      // 账号属于宿主而非会话；换绑只丢弃会话相关分片，避免刷新未关联面板时账号瞬间消失。
      if (state.hostMeta) state.hostMeta = { ...state.hostMeta, subagentCalls: null };
      state.activity = null; state.selectedChildId = "";
    }
    // IDE 窄栏可以打开一个全新面板，也可以复用已经存在的面板。
    if (targetKey) pendingDetail = targetKey;
    if (pendingDetail && mon.bound?.key === pendingDetail) {
      const found = mon.candidates.some((c) => c.key === pendingDetail && c.status === "active");
      pendingDetail = "";
      if (found && mon.snapshot?.key === mon.bound.key && mon.bindState === "bound") { Pages?.openRqMode(false, false); gotoPage("rq"); }
      else showToast("info", T("mon.g.sdChanged"));
    }
    requestMeta(changed);
    requestActivity(changed);
  }

  // 仅在展示本次采样的页上读取，并始终回传明确绑定的来源和会话。
  function requestActivity(force) {
    const b = state.monitor?.bound;
    // 「当前会话活动」卡只留在浮层页（mo），概览已不再显示，不再为概览轮询
    if (!b || state.monitor.bindState !== "bound" || state.page !== "mo" || document.visibilityState === "hidden") return;
    if (!force && Date.now() - lastActivityRead < 10000) return;
    lastActivityRead = Date.now();
    post({ type: "getSessionActivity", hostSource: b.hostSource, sessionId: b.sessionId });
  }

  // 插件自更新：设置页可见且处于进行中阶段时轮询状态，展示下载进度；同一时刻只保留一个定时器
  let updatePollTimer = null;
  function scheduleUpdatePoll() {
    if (updatePollTimer) return;
    const active = ["checking", "downloading", "extracting", "installing"];
    updatePollTimer = setTimeout(() => {
      updatePollTimer = null;
      const phase = state.updateStatus?.state?.phase;
      if (state.page === "st" && HOST_TYPE === "desktop" && active.includes(phase)) post({ type: "getUpdateStatus" });
    }, 900);
  }

  /** 切换页面：概览 / 价格 / 设置依赖本机用量，切进来时向宿主要一次最新数据（只读） */
  function gotoPage(id) {
    state.page = G_NAV.some((n) => n[0] === id) ? id : "ov";
    persistUi({ page: state.page });
    if (state.page !== "sa") state.selectedChildId = "";
    pendingDetail = "";
    state.desktopSubView = "monitor";
    if (["ov", "pr", "st", "mo", "sm"].includes(state.page)) post({ type: "getUsage" });
    if (state.page === "st" && HOST_TYPE === "desktop") post({ type: "getUpdateStatus" });
    if (state.page === "ac") { post({ type: "getAccountArchive" }); post({ type: "getAccountVault" }); }
    requestMeta(true);
    requestActivity(true);
    if (id === "st" && HOST_TYPE === "desktop" && !state.selfCheck && !state.checkBusy) post({ type: "inspectCheck" });
    render();
    window.scrollTo(0, 0);
    const a = document.querySelector(`.g-rail a[data-v="${state.page}"]`);
    if (a) a.focus({ preventScroll: true });
  }

  /** 左侧悬浮图标轨：图标加小标签，当前页 aria-current=page */
  function buildGRail() {
    return h("nav", { class: "g-rail", "aria-label": T("mon.g.pageAria") },
      h("span", { class: "g-logo" }, gIcon("bolt")),
      G_NAV.map((it) => h("a", {
        href: `#${it[0]}`,
        title: it[2](),
        "aria-label": it[2](),
        "data-v": it[0],
        "aria-current": state.page === it[0] ? "page" : null,
        on: { click: (ev) => { ev.preventDefault(); gotoPage(it[0]); } },
      }, gIcon(it[1]), h("span", { text: it[3]() }))),
    );
  }

  /** 页头：页面标题 + 绑定状态徽标 + 操作按钮；IDE 主题跟随 VS Code，只有桌面端提供浅 / 深色切换 */
  function buildGTop() {
    const mon = state.monitor || {};
    const statusMap = {
      bound: { cls: "ok", text: T("mon.stateBound") },
      unbound: { cls: "primary", text: T("mon.stateUnbound") },
      stale: { cls: "warn", text: T("mon.stateStale") },
      paused: { cls: "warn", text: T("mon.statePaused") },
    };
    // 首批数据到达前还不知道绑定状态：显示「加载中」，不能先说「未关联会话」
    const st = !state.initialized ? { cls: "", text: T("mon.stateLoading") } : statusMap[mon.bindState] || statusMap.unbound;
    const inProxy = HOST_TYPE === "desktop" && state.desktopSubView === "proxy";
    const cur = G_NAV.find((n) => n[0] === state.page) || G_NAV[0];
    const btn = (iconName, label, onClick) => h("button", { type: "button", class: "g-tbtn", title: label, on: { click: onClick } }, gIcon(iconName), h("span", { text: label }));
    return h("header", { class: "g-top" },
      h("h1", { id: "g-title", text: inProxy ? T("mon.desktopProxyTitle") : cur[2]() }),
      state.page === "ac" || (state.page === "rq" && Pages?.requestsAll()) ? null : h("span", { class: `badge ${st.cls}`, text: st.text }),
      h("span", { class: "g-sp" }),
      inProxy ? btn("grid", T("mon.navMonitor"), () => { state.desktopSubView = "monitor"; render(); }) : null,
      btn("refresh", T("mon.refresh"), () => { post({ type: "refreshSessions" }); post({ type: "refreshAnnouncement" }); if (["ov", "pr", "st", "mo", "sm"].includes(state.page)) post({ type: "getUsage" }); if (state.page === "st" && HOST_TYPE === "desktop") post({ type: "getUpdateStatus" }); if (state.page === "rq") Pages?.reloadRequests(); requestMeta(true); }),
      HOST_TYPE === "ide"
        ? btn("gear", T("mon.navSettings"), () => post({ type: "openSettings" }))
        : btn("gear", T("mon.desktopProxyBtn"), () => { state.desktopSubView = "proxy"; post({ type: "getProxyInfo" }); render(); }),
      HOST_TYPE === "ide" ? btn("list", T("mon.navLogs"), () => post({ type: "openLogs" })) : null,
      HOST_TYPE === "ide" ? btn("info", T("side2.languageTitle"), () => post({ type: "pickLanguage" })) : null,
      HOST_TYPE === "desktop" ? btn("theme", T("mon.g.themeToggle"), () => { const r = document.documentElement; r.dataset.theme = r.dataset.theme === "dark" ? "light" : "dark"; }) : null,
    );
  }

  /** 原有的会话监控板块（会话选择、核心指标、公告、趋势、近期请求）；尚未登记新页面的入口暂时回落到这里，保证不丢功能 */
  function buildGLegacy() {
    return h("div", { class: "g-legacy" },
      buildSessionCard(),
      buildStatStrip(),
      buildAnnouncementCard(),
      buildTrendCard(),
      buildRequestsCard(),
    );
  }

  /** 加载卡：首批数据到达前代替页面内容（静态 HTML 里有同款占位，ui-builder.js）；超过 12 秒补一句仍在等待，避免看起来卡死 */
  function buildBoot() {
    const stageKey = { connect: "mon.loadConnect", snapshot: "mon.loadSnapshot" }[state.loadStage];
    return h("div", { class: "g-boot", role: "status", "aria-live": "polite", "aria-busy": "true" },
      h("div", { class: "g-boot-title" }, h("span", { class: "g-spin", "aria-hidden": "true" }), h("span", { text: T("mon.loading") })),
      h("div", { class: "g-boot-stage", text: stageKey ? T(stageKey) : "" }),
      h("div", { class: "g-boot-bar", "aria-hidden": "true" }, h("i")),
      Date.now() - state.bootAt > 12000 ? h("div", { class: "g-boot-slow", text: T("mon.loadSlow") }) : null);
  }

  /** 当前页内容：首批数据到达前显示加载卡；桌面代理子视图优先；其次取 monitor-pages.js 登记的页面；否则回落到旧板块 */
  function buildGPage() {
    if (!state.initialized) return buildBoot();
    if (HOST_TYPE === "desktop" && state.desktopSubView === "proxy") return buildDesktopProxyView();
    const builder = Pages && Pages.builders[state.page];
    if (!builder) return buildGLegacy();
    // 概览页顶部保留公开公告卡（庆祝动效挂载在 #ann-card 上）；与会话相关的页面顶部放会话选择条，否则没法关联会话
    const head = [];
    if (state.page === "ov") head.push(buildAnnouncementCard());
    if (["mo", "tk", "sa"].includes(state.page) || (state.page === "rq" && !Pages?.requestsAll())) head.push(buildSessionCard());
    return [head.length ? h("div", { class: "g-head" }, head) : null, builder()];
  }

  function buildGLayout() {
    return h("div", { class: "g-layout", "data-page": state.page, "data-requests-all": state.page === "rq" && Pages?.requestsAll() ? "true" : null },
      buildGRail(),
      h("div", { class: "g-shell" },
        buildGTop(),
        h("main", { class: "g-main", id: "g-page" }, buildGPage()),
      ),
    );
  }

  function render() {
    document.documentElement.lang = (I18n && I18n.HTML_LANG[LANG]) || "en";
    // 重绘前记下当前焦点控件（带 data-f 标记的），重绘后还原：后台轮询、设置回推都会整页重绘，不还原会丢掉键盘焦点和输入框光标
    const ae = document.activeElement;
    const focusKey = ae && ae.getAttribute ? ae.getAttribute("data-f") : null;
    const caret = focusKey && typeof ae.selectionStart === "number" ? [ae.selectionStart, ae.selectionEnd] : null;
    // 刷新重新构建卡片时保留各工作区的滚动位置，不让轮询把用户拉回首屏。
    const scroll = Array.from(app.querySelectorAll("[data-scroll-key]")).map((el) => [el.getAttribute("data-scroll-key"), el.scrollTop]);
    app.textContent = "";

    app.append(
      // 顶部细进度条：数据桥在服务端调用超过 400ms 时给 <html> 置 data-agp-busy 才显示（monitor.css）
      h("div", { class: "g-busybar", "aria-hidden": "true" }, h("i")),
      buildGLayout(),
      // 弹窗没打开时返回 null：不能直接传给 append，否则页面底部会多出一个文本节点“null”
      ...[buildAnnouncementModal()].filter(Boolean),
      h("div", {
        class: `toast ${state.toastKind}`,
        id: "mon-toast",
        hidden: !state.toastText,
        text: state.toastText,
      }),
    );
    for (const modal of app.querySelectorAll("dialog[data-modal]")) {
      if (!modal.open && typeof modal.showModal === "function") modal.showModal();
    }
    for (const [key, top] of scroll) {
      const el = Array.from(app.querySelectorAll("[data-scroll-key]")).find((el) => el.getAttribute("data-scroll-key") === key);
      if (el) el.scrollTop = top;
    }
    if (focusKey) {
      const el = document.querySelector(`[data-f="${focusKey}"]`);
      if (el && el !== document.activeElement && typeof el.focus === "function") {
        el.focus({ preventScroll: true });
        if (caret && typeof el.setSelectionRange === "function") {
          try { el.setSelectionRange(caret[0], caret[1]); } catch { /* 个别输入类型不支持，忽略 */ }
        }
      }
    }
  }

  // Esc 关闭公告详情弹窗并返回原焦点
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.modalOpen) {
      ev.preventDefault();
      closeModal();
    }
  });

  /** 收到真实合格公告认领事件时播放一次轻庆祝（仅在窗口收到宿主下发的 celebration 时触发） */
  function handleCelebration(celebration) {
    if (!celebration || !celebration.effectId) return;
    state.previewEffectId = celebration.effectId;
    state.liveNotice = { kind: "sync", effectId: celebration.effectId };
    render();
    celebrationPlayer.play({
      effectId: celebration.effectId,
      announceText: getLiveNoticeText(),
    });
  }

  hostBridge.onMessage((msg) => {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "loadStage":
        // 只在首批数据到达前更新加载卡的阶段文字
        if (!state.initialized && typeof msg.stage === "string" && msg.stage !== state.loadStage) {
          state.loadStage = msg.stage;
          render();
        }
        break;
      case "init":
        if (msg.lang) LANG = msg.lang;
        T = I18n ? I18n.createT(LANG) : T;
        state.initialized = true;
        receiveMonitor(msg.monitor, msg.detailKey);
        if (msg.announcement !== undefined) state.announcement = msg.announcement;
        if (msg.proxyHealth !== undefined) state.proxyHealth = msg.proxyHealth;
        render();
        if (msg.celebration) handleCelebration(msg.celebration);
        break;
      case "monitorUpdate":
        state.initialized = true;
        receiveMonitor(msg.monitor, msg.detailKey);
        scheduleBackgroundRender();
        break;
      case "hostMetaUpdate": {
        // 旧会话或旧宿主的异步回包不能出现在新会话页上。
        const b = state.monitor?.bound;
        if ((msg.hostSource || "") !== (b?.hostSource || "") || (msg.sessionId || "") !== (b?.sessionId || "") || (msg.childId || "") !== state.selectedChildId) break;
        // 取数失败保留最近有效宿主快照；真实空结果仍由宿主的明确空对象表达。
        state.accountMetaFailed = !msg.hostMeta;
        if (msg.hostMeta) state.hostMeta = msg.hostMeta;
        else if (state.hostMeta) state.hostMeta = { ...state.hostMeta, subagentCalls: null };
        if (state.page === "ac") post({ type: "getAccountArchive" });
        if (state.selectedChildId && !state.hostMeta?.subagentCalls?.rows.some((r) => r.id === state.selectedChildId)) state.selectedChildId = "";
        scheduleBackgroundRender();
        break;
      }
      case "activityUpdate": {
        const b = state.monitor?.bound;
        if (!b || state.monitor.bindState !== "bound" || msg.hostSource !== b.hostSource || msg.sessionId !== b.sessionId) break;
        const a = msg.activity;
        state.activity = a?.hostSource === b.hostSource && a?.sessionId === b.sessionId ? a : null;
        scheduleBackgroundRender();
        break;
      }
      case "selfCheckUpdate":
        if (state.selfCheck?.checkId !== msg.check?.checkId) state.checkDelivery = null;
        state.selfCheck = msg.check || null;
        state.canStartChat = msg.canStartChat === true;
        state.checkBusy = msg.busy === true;
        state.checkError = msg.error === true;
        render();
        break;
      case "selfCheckDelivery": state.checkDelivery = msg.ok === true; render(); break;
      case "announcementUpdate":
        state.announcement = msg.announcement || null;
        if (msg.celebration) {
          handleCelebration(msg.celebration);
        } else {
          scheduleBackgroundRender();
        }
        break;
      case "proxyHealthUpdate":
        state.proxyHealth = msg.proxyHealth || null;
        scheduleBackgroundRender();
        break;
      case "desktopProxyInfo":
        state.desktopProxyInfo = msg.info || null;
        if (!state.desktopLink) post({ type: "getLinkStatus" });
        render();
        break;
      case "desktopLink":
        state.desktopLink = msg.link || null;
        render();
        break;
      case "lang":
        if (msg.lang) {
          LANG = msg.lang;
          T = I18n ? I18n.createT(LANG) : T;
          render();
        }
        break;
      case "saveResult":
        // 本端写入失败就重新读取，撤销乐观更新。
        if (msg.ok) {
          showToast("info", T("mon.g.saved"));
        } else {
          showToast("error", T("mon.g.saveFailed"));
          // 页面上的乐观改动没写进去：重新取一次，让界面回到真实状态
          post({ type: "getUsage" });
        }
        break;
      case "usageUpdate":
        // G 方案概览 / 价格 / 设置页的只读用量数据（按天、区间、价目）；读库失败时 usage.available=false，页面显示「暂时读不到」，不填假数据
        state.usage = msg.usage || null;
        scheduleBackgroundRender();
        break;
      case "requestsDayUpdate":
        // 「全部请求·按天」回包：页面自行丢弃迟到或已切走的日期
        if (Pages && Pages.applyRequestsDay) Pages.applyRequestsDay(msg);
        break;
      case "requestItemUpdate":
        // 单条语义优化请求详情（已脱敏、限长）
        if (Pages && Pages.applyRequestItem) Pages.applyRequestItem(msg);
        break;
      case "chatTurnUpdate":
        // 单轮聊天轨迹（用户输入、思考摘要、工具调用与错误）；页面按当前行丢弃迟到结果
        if (Pages && Pages.applyChatTurn) Pages.applyChatTurn(msg);
        break;
      case "agentStateUpdate":
        // 语言服务器会话内容（用户输入与助手最终回复）；页面按当前行丢弃迟到结果
        if (Pages && Pages.applyAgentState) Pages.applyAgentState(msg);
        break;
      case "updateStatusUpdate":
        // 客户端插件自更新状态：阶段、进度与 release 说明；进行中时按需轮询
        state.updateStatus = msg.update || null;
        scheduleBackgroundRender();
        scheduleUpdatePoll();
        break;
      case "accountArchiveUpdate":
        // 多账号档案（只读快照）；账号页直接读 state
        state.accountArchiveError = msg.ok === false;
        if (msg.ok !== false) state.accountArchive = Array.isArray(msg.archive) ? msg.archive : [];
        scheduleBackgroundRender();
        break;
      case "accountVaultUpdate":
        // 切换状态取不到（旧版服务端）时保留上一份；回执只保留最近一次操作的
        if (msg.vault && typeof msg.vault === "object") state.accountVault = msg.vault;
        else if (state.accountVault === undefined) state.accountVault = null;
        if (msg.result) state.accountVaultResult = { action: String(msg.action || ""), ok: msg.result.ok === true, reason: String(msg.result.reason || "") };
        Pages?.onAccountVault?.(msg);
        scheduleBackgroundRender();
        break;
      case "toast":
        showToast(msg.kind, msg.text);
        break;
      default:
        break;
    }
  });

  // 首帧骨架立即以 data-lang 渲染（等待宿主 init，绝不混入示例数据）
  render();
  // 首批数据 12 秒后仍未到达：重绘一次，加载卡补上「仍在等待」提示
  setTimeout(() => { if (!state.initialized) render(); }, 12500);
  post({ type: "ready" });
  // 紧跟 ready 再要一次用量：消息按顺序处理，宿主先完成 init，再推送 usageUpdate
  post({ type: "getUsage" });
})();
