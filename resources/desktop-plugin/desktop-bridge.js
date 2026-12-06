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
  let uiLang = "zh-cn";
  // 服务端下发的持久面板语言（zh-cn / en / ru）；拿到后优先于宿主 locale（客户端界面是英文，locale 恒为 en）
  let serverLang = "";
  let activeSelection = { hostSource: "", sessionId: "", paused: false, panelId: "" };
  let inFlightCalls = 0;
  let pollTimer = 0;
  let uiPrefs = { annCollapsed: false };
  // 仅存无敏感数据的界面偏好；隔离 iframe 禁止存储时仍可正常使用内存状态。
  try { const saved = JSON.parse(sessionStorage.getItem("agp-monitor-ui") || "null"); if (saved && typeof saved === "object") uiPrefs = saved; } catch { /* 可选持久化 */ }
  /** 握手完成后才能调用服务端工具；握手前页面请求的用量先记下，握手成功再补取 */
  let connected = false;
  let usageWanted = false;
  // 握手前只保留最后一个绑定请求；返回原请求标识，晚到的旧会话响应由前端丢弃。
  let hostMetaWanted = null;
  // 页面只保存本轮检测凭据；不接收前端自拟提示词，也不自动发送会话消息。
  let checkWanted = false;
  let activeCheck = null;
  let checkBusy = false;
  let sendAttempted = false;
  let activitySeq = 0;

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
    if (ctx.locale && window.AGPI18n && !serverLang) {
      const lang = window.AGPI18n.resolveLang("auto", ctx.locale);
      const changed = lang !== uiLang;
      uiLang = lang;
      emitToApp({ type: "lang", lang });
      if (changed && connected && usageWanted) void fetchUsage();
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

  /**
   * 数据加载进度条：有服务端调用超过 400ms 仍未返回时在 <html> 上置 data-agp-busy（页面顶部显示细进度条），全部返回后撤掉；
   * 快速返回的调用（例如 5 秒一次的轮询）不显示，避免进度条闪烁。
   */
  let busyTimer = 0;
  function syncBusy() {
    const root = document.documentElement;
    // 进度条只是界面提示：拿不到根节点（例如单元测试的精简 document）时直接跳过，绝不影响调用本身
    if (!root || !root.dataset) return;
    if (inFlightCalls > 0) {
      if (!busyTimer) busyTimer = /** @type {any} */ (setTimeout(() => { busyTimer = 0; if (inFlightCalls > 0) root.dataset.agpBusy = "1"; }, 400));
    } else {
      if (busyTimer) clearTimeout(busyTimer);
      busyTimer = 0;
      delete root.dataset.agpBusy;
    }
  }

  /** 调用插件自有 app-only 工具（限制并发 <= 4） */
  async function callServerTool(name, args) {
    if (inFlightCalls >= MAX_IN_FLIGHT) return null;
    inFlightCalls += 1;
    syncBusy();
    try {
      const res = await rpcRequest("tools/call", { name, arguments: args || {} });
      return res && res.structuredContent ? res.structuredContent : res;
    } finally {
      inFlightCalls = Math.max(0, inFlightCalls - 1);
      syncBusy();
    }
  }

  /** 采用服务端下发的持久面板语言；语言变化时返回 true（调用方据此丢弃按旧语言生成的用量视图并重取） */
  function applyServerLang(l, isInitial) {
    if (l !== "zh-cn" && l !== "en" && l !== "ru") return false;
    serverLang = l;
    if (l === uiLang) return false;
    uiLang = l;
    // 首帧由 init 消息携带语言，其余时候单独通知页面重绘
    if (!isInitial) emitToApp({ type: "lang", lang: l });
    if (connected && usageWanted) void fetchUsage();
    return true;
  }

  function dispatchStructuredResult(sc, isInitial) {
    if (!sc || typeof sc !== "object") return;
    if (typeof sc.uiLang === "string" && applyServerLang(sc.uiLang, isInitial) && !isInitial) delete sc.usage;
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
        lang: serverLang || (hostContext.locale ? uiLang : sc.lang || undefined),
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
      emitToApp({ type: "desktopLink", link: sc.link });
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
    if (event.source !== window.parent || !msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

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
    // 首批数据到达前页面显示加载卡：这里上报当前阶段（连接客户端 → 读取会话数据）
    emitToApp({ type: "loadStage", stage: "connect" });
    try {
      const initRes = await rpcRequest("ui/initialize", {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: { name: "antigravity-proxy-monitor", version: document.getElementById?.("app")?.dataset?.version || "unknown" },
        appCapabilities: {},
      });
      if (initRes && typeof initRes === "object") {
        hostCapabilities = initRes.hostCapabilities || {};
        if (initRes.hostContext) applyHostContext(initRes.hostContext);
      }
      rpcNotify("ui/notifications/initialized", {});
      emitToApp({ type: "loadStage", stage: "snapshot" });
      startPolling();
      // P1-8：首次快照必须延迟到前端 ready 之后，否则动效认领可能丢失
      void refreshSnapshot(true);
      connected = true;
      if (usageWanted) void fetchUsage();
      if (hostMetaWanted) void fetchHostMeta(hostMetaWanted);
      if (checkWanted) void inspectCheck("inspect");
    } catch {
      // 独立预览或宿主未响应握手时保持安全未关联态
    }
  }

  /** 读取监控页用量视图：失败时给页面一个 available=false，让它显示「暂时读不到」而不是一直转圈 */
  async function fetchUsage() {
    const lang = uiLang;
    try {
      const sc = await callServerTool("monitor_get_usage", { lang });
      if (sc && lang === uiLang) dispatchStructuredResult(sc, false);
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

  /** 「请求事件」按天取数：聊天请求元数据 + 语义优化请求摘要；失败只回空，不虚构数据。 */
  async function fetchRequestsDay(msg) {
    const date = String(msg.date || ""), q = String(msg.q || "").slice(0, 200);
    const kind = msg.kind === "chat" || msg.kind === "optimizer" ? msg.kind : "";
    const ok = msg.ok === "ok" || msg.ok === "err" ? msg.ok : "";
    let r = null;
    try { r = (await callServerTool("monitor_get_requests_day", { date, q, kind, ok }))?.requestsDay || null; } catch { /* 旧版服务端没有该工具 */ }
    const requestId = Number.isSafeInteger(msg.requestId) ? msg.requestId : undefined;
    emitToApp(r ? { type: "requestsDayUpdate", ...r, requestId } : { type: "requestsDayUpdate", date, q, kind, ok, chat: null, opt: null, days: null, requestId });
  }

  /** 单条语义优化请求的完整请求与响应（宿主已脱敏并限长）。 */
  async function fetchRequestItem(msg) {
    const date = String(msg.date || ""), rid = String(msg.id || "");
    let item = null;
    try { item = (await callServerTool("monitor_get_request_item", { date, id: rid }))?.requestItem?.item || null; } catch { /* 读不到按未知处理 */ }
    emitToApp({ type: "requestItemUpdate", date, id: rid, item });
  }

  /** 单轮聊天轨迹（用户输入、思考摘要、工具调用与错误）：只读本地库，助手最终回复不在库中。 */
  async function fetchChatTurn(msg) {
    const sessionId = String(msg.sessionId || ""), gen = Number(msg.gen);
    let item = null;
    try { item = (await callServerTool("monitor_get_chat_turn", { sessionId, gen }))?.chatTurn?.item || null; } catch { /* 读不到按未知处理 */ }
    emitToApp({ type: "chatTurnUpdate", sessionId, gen, item });
  }

  /** 多账号档案：只读列表与清空；真正切换登录仍需在宿主重新登录。 */
  async function fetchAccountArchive(clear) {
    let archive = [];
    let ok = true;
    try { archive = (await callServerTool(clear ? "monitor_clear_account_archive" : "monitor_get_account_archive", {}))?.accountArchive?.archive || []; } catch { ok = false; }
    emitToApp({ type: "accountArchiveUpdate", archive, ok });
  }

  /**
   * 多账号切换：status 只读状态；save / switch / restore / remove 由服务端保险库校验后执行。
   * 回包不含任何令牌；remove 同时带回最新档案，账号页直接刷新卡片。
   */
  async function accountVault(action, id) {
    let sc = null;
    try { sc = (await callServerTool("monitor_account_vault", id ? { action, id } : { action }))?.accountVault || null; } catch { /* 旧版服务端没有该工具 */ }
    emitToApp({ type: "accountVaultUpdate", action, vault: sc ? sc.vault : null, result: sc ? sc.result || null : { ok: false, reason: "unavailable" } });
    if (sc && Array.isArray(sc.archive)) emitToApp({ type: "accountArchiveUpdate", archive: sc.archive, ok: true });
  }

  /** 语言服务器会话内容：用户输入与助手最终回复；按时间匹配本轮，失败按不可用返回。 */
  async function fetchAgentState(msg) {
    const sessionId = String(msg.sessionId || "");
    const startMs = Number(msg.startMs);
    const endMs = Number(msg.endMs);
    let state = null;
    try {
      state = (await callServerTool("monitor_get_agent_state", {
        sessionId,
        ...(Number.isFinite(startMs) ? { startMs } : {}),
        ...(Number.isFinite(endMs) ? { endMs } : {}),
      }))?.agentState?.state || null;
    } catch { /* 读不到按未知处理 */ }
    emitToApp({ type: "agentStateUpdate", sessionId, state: state || { ok: false, reason: "unavailable" } });
  }

  /** 插件自更新状态：只读本地状态与插件版本；check=true 时立即触发一次检查。 */
  async function fetchUpdateStatus(check) {
    let update = null;
    try { update = (await callServerTool(check ? "monitor_check_update" : "monitor_get_update_status", {}))?.update || null; } catch { /* 旧版服务端没有该工具 */ }
    emitToApp({ type: "updateStatusUpdate", update: update || { current: "", state: null } });
  }

  /** 安装完成后重启客户端：服务端进程会随客户端退出，按「已请求」处理即可。 */
  async function restartClient() {
    try { await callServerTool("monitor_restart_client", {}); } catch { /* 忽略：客户端可能已在退出 */ }
  }

  /** 写入本端设置；结果以 saveResult 告知页面。 */
  async function saveConfigViaHost(patch) {
    try {
      // 语言仅用于本次回包的字段名，不写入本端设置，也不修改宿主语言。
      const lang = uiLang;
      const sc = await callServerTool("monitor_save_config", { ...patch, lang });
      if (sc && lang !== uiLang) { delete sc.usage; void fetchUsage(); }
      if (sc) dispatchStructuredResult(sc, false);
      else emitToApp({ type: "saveResult", ok: false, reason: "busy" });
    } catch {
      emitToApp({ type: "saveResult", ok: false, reason: "rpc" });
    }
  }

  // global 不声明 message；若仅支持图片等非文本模态，也只能让用户手动复制提示词。
  const canStartChat = () => Boolean(connected && hostCapabilities.message?.text);
  function emitCheck(error = false) {
    emitToApp({ type: "selfCheckUpdate", check: activeCheck, canStartChat: canStartChat() && !sendAttempted, busy: checkBusy, error });
  }
  async function inspectCheck(action) {
    if (!connected) { if (action === "inspect") checkWanted = true; return; }
    if (checkBusy || (action === "status" && !activeCheck?.checkId)) return;
    checkBusy = true;
    emitCheck();
    let error = false;
    try {
      const args = action === "status" ? { action, checkId: activeCheck.checkId } : { action };
      const check = (await callServerTool("monitor_self_check", args))?.selfCheck;
      if (!check || (action === "status" && check.checkId !== args.checkId)) throw new Error("missing check");
      if (action !== "status") { activeCheck = check; sendAttempted = false; }
      else activeCheck = { ...activeCheck, ...check };
    } catch { error = true; if (action !== "status") activeCheck = null; }
    finally { checkBusy = false; emitCheck(error); }
  }
  async function startCheckChat() {
    if (!canStartChat() || checkBusy || sendAttempted || !activeCheck?.prompt || !activeCheck.checkId || activeCheck.status === "expired") return;
    // 宿主超时也不重发，避免创建两个新对话；提示词仍可由用户复制。
    sendAttempted = true;
    emitCheck();
    try {
      const res = await rpcRequest("ui/message", { role: "user", content: [{ type: "text", text: activeCheck.prompt }], _meta: { "com.google.antigravity/message": { target: "new" } } });
      emitToApp({ type: "selfCheckDelivery", ok: Boolean(res && !res.isError) });
    } catch { emitToApp({ type: "selfCheckDelivery", ok: false }); }
  }

  async function fetchActivity(hostSource, sessionId) {
    const seq = ++activitySeq;
    let activity = null;
    if (connected && hostSource === "desktop" && sessionId) {
      try { activity = (await callServerTool("monitor_get_session_activity", { hostSource, sessionId, panelId: activeSelection.panelId }))?.activity || null; }
      catch { /* 本端能力缺失或调用失败只表示未知。 */ }
    }
    if (seq === activitySeq) emitToApp({ type: "activityUpdate", hostSource, sessionId, activity });
  }

  /** @type {any} */ (window).AGPMonitorHost = {
    hostType: "desktop",
    onMessage: (fn) => handlers.push(fn),
    getState: () => uiPrefs,
    setState: (next) => {
      uiPrefs = Object.assign({}, uiPrefs, next || {});
      try { sessionStorage.setItem("agp-monitor-ui", JSON.stringify(uiPrefs)); } catch { /* 可选持久化 */ }
    },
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
          void callServerTool("monitor_link_status", {}).then((sc) => sc && dispatchStructuredResult(sc, false)).catch(() => emitToApp({ type: "desktopLink", link: null }));
          break;
        case "inspectCheck": void inspectCheck("inspect"); break;
        case "beginCheck": void inspectCheck("begin"); break;
        case "refreshCheck": void inspectCheck("status"); break;
        case "startCheckChat": void startCheckChat(); break;
        case "getSessionActivity": void fetchActivity(msg.hostSource, msg.sessionId); break;
        case "getRequestsDay": void fetchRequestsDay(msg); break;
        case "getRequestLogItem": void fetchRequestItem(msg); break;
        case "getChatTurn": void fetchChatTurn(msg); break;
        case "getAccountArchive": void fetchAccountArchive(false); break;
        case "clearAccountArchive": void fetchAccountArchive(true); break;
        case "getAccountVault": void accountVault("status", ""); break;
        case "accountVaultAction":
          if (["save", "switch", "restore", "remove"].includes(msg.action)) void accountVault(msg.action, /^[a-f0-9]{16}$/.test(String(msg.id || "")) ? String(msg.id) : "");
          break;
        case "getAgentState": void fetchAgentState(msg); break;
        case "getUpdateStatus": void fetchUpdateStatus(false); break;
        case "checkUpdate": void fetchUpdateStatus(true); break;
        case "restartClient": void restartClient(); break;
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
        case "setTranslation":
          // 客户端界面翻译（zh-cn / ru / off）：写共享偏好，结果按 saveResult 告知页面
          void callServerTool("monitor_set_translation", { lang: String(msg.lang || "") })
            .then((sc) => { if (sc) dispatchStructuredResult(sc, false); else emitToApp({ type: "saveResult", ok: false, reason: "busy" }); })
            .catch(() => emitToApp({ type: "saveResult", ok: false, reason: "rpc" }));
          break;
        default:
          break;
      }
    },
  };
})();
