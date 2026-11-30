// @ts-check
/**
 * 桌面 MCP App iframe 通信桥接层（实现 SEP-1865 io.modelcontextprotocol/ui JSON-RPC 2.0 协议）。
 *
 * 职责：
 * - 注入 window.AGPMonitorHost，使共享前端 media/monitor.js 无需感知 VS Code 或 MCP App 差异；
 * - 完成 ui/initialize → ui/notifications/initialized 握手，接收 hostContext 主题/语言/样式变量；
 * - 将 UI 交互转为 app-only tools/call（严格限制并发 <= 4）与 ui/open-link（仅限 HTTPS）；
 * - 遵循默认隔离策略：不依赖 localStorage/IndexedDB，不直连外网。
 */
(function () {
  "use strict";

  const PROTOCOL_VERSION = "2026-01-26";
  const MAX_IN_FLIGHT = 4;
  let nextRpcId = 1;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
  const pending = new Map();
  /** @type {((msg: any) => void)[]} */
  const handlers = [];
  /** @type {Record<string, any>} */
  let hostCapabilities = {};
  /** @type {Record<string, any>} */
  let hostContext = {};
  let activeSelection = { hostSource: "", sessionId: "", paused: false, panelId: "" };
  let inFlightCalls = 0;
  let pollTimer = 0;
  let uiPrefs = { annCollapsed: false };
  /** 握手完成后才能调用服务端工具；握手前页面请求的用量先记下，握手成功再补取 */
  let connected = false;
  let usageWanted = false;
  // 握手前只保留最后一个绑定请求；返回原请求标识，晚到的旧会话响应由前端丢弃。
  let hostMetaWanted = null;

  /** 为当前面板实例生成唯一的 panelId（P1-1 隔离用） */
  function generatePanelId() {
    // 简单的时间戳 + 随机数组合，避免 crypto 依赖
    const hex = Math.random().toString(16).slice(2, 10) + Date.now().toString(16);
    return `panel_${hex}`;
  }

  // 在首次握手前生成 panelId，所有后续快照调用都携带该 panelId
  if (!activeSelection.panelId) {
    activeSelection.panelId = generatePanelId();
  }

  function emitToApp(msg) {
    for (const fn of handlers) {
      try { fn(msg); } catch { /* 忽略单个订阅异常 */ }
    }
  }

  /** 将宿主下发的主题与标准 CSS 变量同步到文档根节点 */
  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    hostContext = Object.assign({}, hostContext, ctx);
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.dataset.theme = ctx.theme;
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [key, val] of Object.entries(vars)) {
        if (typeof key === "string" && key.startsWith("--") && typeof val === "string") {
          document.documentElement.style.setProperty(key, val);
        }
      }
    }
    if (ctx.locale && window.AGPI18n) {
      const lang = window.AGPI18n.resolveLang("auto", ctx.locale);
      emitToApp({ type: "lang", lang });
    }
  }

  function sendRaw(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, "*");
    }
  }

  function rpcRequest(method, params) {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sendRaw({ jsonrpc: "2.0", id, method, params: params || {} });
      setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, 15000);
    });
  }

  function rpcNotify(method, params) {
    sendRaw({ jsonrpc: "2.0", method, params: params || {} });
  }

  /** 调用插件自有 app-only 工具（限制并发 <= 4） */
  async function callServerTool(name, args) {
    if (inFlightCalls >= MAX_IN_FLIGHT) return null;
    inFlightCalls += 1;
    try {
      const res = await rpcRequest("tools/call", { name, arguments: args || {} });
      return res && res.structuredContent ? res.structuredContent : res;
    } finally {
      inFlightCalls = Math.max(0, inFlightCalls - 1);
    }
  }

  function dispatchStructuredResult(sc, isInitial) {
    if (!sc || typeof sc !== "object") return;
    if (sc.monitor && sc.monitor.bound) {
      activeSelection.hostSource = sc.monitor.bound.hostSource || "";
      activeSelection.sessionId = sc.monitor.bound.sessionId || "";
      activeSelection.paused = Boolean(sc.monitor.paused);
    } else if (sc.monitor && sc.monitor.bindState === "unbound") {
      activeSelection.hostSource = "";
      activeSelection.sessionId = "";
      activeSelection.paused = Boolean(sc.monitor.paused);
    }

    if (isInitial) {
      emitToApp({
        type: "init",
        host: "desktop",
        lang: sc.lang || undefined,
        monitor: sc.monitor,
        announcement: sc.announcement,
        proxyHealth: sc.proxyHealth,
        celebration: sc.celebration || null,
      });
      return;
    }

    if (sc.monitor) emitToApp({ type: "monitorUpdate", monitor: sc.monitor });
    if (sc.proxyHealth !== undefined) emitToApp({ type: "proxyHealthUpdate", proxyHealth: sc.proxyHealth });
    if (sc.announcement !== undefined) {
      emitToApp({
        type: "announcementUpdate",
        announcement: sc.announcement,
        celebration: sc.celebration || null,
      });
    }
    if (sc.link !== undefined) {
      emitToApp({ type: "desktopLink", link: sc.link, linkPref: sc.linkPref || null, linkAction: sc.linkAction || null });
    }
    if (sc.proxyInfo !== undefined) {
      emitToApp({ type: "desktopProxyInfo", info: sc.proxyInfo });
    }
    // G 方案监控页：用量视图（只读）与设置 / 价目写入结果
    if (sc.usage !== undefined) emitToApp({ type: "usageUpdate", usage: sc.usage });
    if (sc.configSaved !== undefined) emitToApp({ type: "saveResult", ok: Boolean(sc.configSaved.ok), reason: String(sc.configSaved.reason || "") });
  }

  async function refreshSnapshot(isInitial, extraArgs) {
    try {
      const args = Object.assign({
        panelId: activeSelection.panelId,
        hostSource: activeSelection.hostSource || undefined,
        sessionId: activeSelection.sessionId || undefined,
        paused: activeSelection.paused,
        visible: document.visibilityState !== "hidden",
      }, extraArgs || {});
      const sc = await callServerTool("monitor_get_snapshot", args);
      if (sc) dispatchStructuredResult(sc, isInitial);
    } catch { /* 静默保留上次画面 */ }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = /** @type {any} */ (setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshSnapshot(false);
    }, 5000));
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if (msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || "RPC error"));
      else waiter.resolve(msg.result);
      return;
    }

    const method = String(msg.method || "");
    const params = msg.params || {};
    if (method === "ui/notifications/host-context-changed") {
      applyHostContext(params);
    } else if (method === "ui/notifications/tool-input") {
      const args = params.arguments || {};
      if (args.sessionId) {
        activeSelection.sessionId = String(args.sessionId);
        activeSelection.hostSource = String(args.hostSource || "desktop");
      }
    } else if (method === "ui/notifications/tool-result") {
      if (params.structuredContent) {
        dispatchStructuredResult(params.structuredContent, true);
      }
    } else if (method === "ping" && msg.id !== undefined) {
      sendRaw({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });

  async function connectHost() {
    try {
      const initRes = await rpcRequest("ui/initialize", {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: { name: "antigravity-proxy-monitor", version: "2.6.7" },
        appCapabilities: {},
      });
      if (initRes && typeof initRes === "object") {
        hostCapabilities = initRes.hostCapabilities || {};
        if (initRes.hostContext) applyHostContext(initRes.hostContext);
      }
      rpcNotify("ui/notifications/initialized", {});
      startPolling();
      // P1-8：首次快照必须延迟到前端 ready 之后，否则动效认领可能丢失
      void refreshSnapshot(true);
      connected = true;
      if (usageWanted) void fetchUsage();
      if (hostMetaWanted) void fetchHostMeta(hostMetaWanted);
    } catch {
      // 独立预览或宿主未响应握手时保持安全未关联态
    }
  }

  /** 读取监控页用量视图：失败时给页面一个 available=false，让它显示「暂时读不到」而不是一直转圈 */
  async function fetchUsage() {
    try {
      const sc = await callServerTool("monitor_get_usage", {});
      if (sc) dispatchStructuredResult(sc, false);
    } catch {
      emitToApp({ type: "usageUpdate", usage: { available: false } });
    }
  }

  /** 额度有独立的失败状态，不因全局用量读取成功而填入默认值。 */
  async function fetchHostMeta(selection) {
    let hostMeta = null;
    try { hostMeta = (await callServerTool("monitor_get_host_meta", { ...selection, panelId: activeSelection.panelId }))?.hostMeta || null; } catch { /* 无桥时显示空态 */ }
    if (hostMetaWanted === selection) emitToApp({ type: "hostMetaUpdate", ...selection, hostMeta });
  }

  /** 把设置 / 价目写入转发给宿主工具（再由 IDE 数据桥校验落盘）；结果以 saveResult 告知页面 */
  async function saveConfigViaHost(patch) {
    try {
      const sc = await callServerTool("monitor_save_config", patch);
      if (sc) dispatchStructuredResult(sc, false);
      else emitToApp({ type: "saveResult", ok: false, reason: "busy" });
    } catch {
      emitToApp({ type: "saveResult", ok: false, reason: "rpc" });
    }
  }

  /** @type {any} */ (window).AGPMonitorHost = {
    hostType: "desktop",
    onMessage: (fn) => handlers.push(fn),
    getState: () => uiPrefs,
    setState: (next) => { uiPrefs = Object.assign({}, uiPrefs, next || {}); },
    postMessage: (msg) => {
      if (!msg || typeof msg !== "object") return;
      switch (msg.type) {
        case "ready":
          void connectHost();
          break;
        case "selectSession":
          if (msg.showRequests === true) activeSelection.paused = false;
          activeSelection.hostSource = String(msg.hostSource || "desktop");
          activeSelection.sessionId = String(msg.sessionId || "");
          void refreshSnapshot(false);
          break;
        case "unbindSession":
          activeSelection.hostSource = "";
          activeSelection.sessionId = "";
          // 显式通知 MCP 服务端解除当前绑定，防止服务端保留旧会话
          void refreshSnapshot(false, { unbind: true });
          break;
        case "togglePause":
          activeSelection.paused = !activeSelection.paused;
          void refreshSnapshot(false);
          break;
        case "refreshSessions":
          void refreshSnapshot(false);
          break;
        case "refreshAnnouncement":
          void callServerTool("monitor_refresh_announcement", {
            visible: document.visibilityState !== "hidden",
          }).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "markAnnouncementRead":
          void callServerTool("monitor_mark_announcement_read", {
            claimKey: String(msg.claimKey || ""),
          }).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "openAnnouncementLink":
          if (typeof msg.url === "string" && msg.url.startsWith("https://")) {
            if (hostCapabilities.openLinks !== false) {
              void rpcRequest("ui/open-link", { url: msg.url }).catch(() => {});
            }
          }
          break;
        case "getLinkStatus":
          void callServerTool("monitor_link_status", { auto: msg.auto === true }).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "linkRestoreDll":
          void callServerTool("monitor_link_restore_dll", {}).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "linkInstallIde":
          void callServerTool("monitor_link_install_ide", {}).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "linkOpenIdePage":
          void callServerTool("monitor_link_open_ide_page", {}).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "linkSetPref":
          void callServerTool("monitor_link_set_pref", { autoRestoreDll: msg.autoRestoreDll === true }).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "getProxyInfo":
          void callServerTool("monitor_get_proxy_info", {}).then((sc) => sc && dispatchStructuredResult(sc, false));
          break;
        case "getUsage":
          // 监控页概览 / 价格 / 设置页取数：握手完成前先记下，握手成功后补取
          usageWanted = true;
          if (connected) void fetchUsage();
          break;
        case "getHostMeta":
          hostMetaWanted = { hostSource: String(msg.hostSource || ""), sessionId: String(msg.sessionId || ""), childId: String(msg.childId || "") };
          if (connected) void fetchHostMeta(hostMetaWanted);
          break;
        case "savePrices":
          void saveConfigViaHost({ prices: msg.prices });
          break;
        case "saveSetting":
          void saveConfigViaHost(msg.patch && typeof msg.patch === "object" ? msg.patch : {});
          break;
        default:
          break;
      }
    },
  };
})();
