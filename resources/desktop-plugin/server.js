// @ts-check
"use strict";

/**
 * Antigravity Desktop MCP App Stdio 服务端（零外部依赖，支持 aux_pane + global 入口）。
 *
 * 架构边界：
 * - 复用共享只读核心：monitor-core.js / announcement-core.js / session-reader.js；
 * - 与 IDE 扩展共享同一套跨进程公告认领目录（~/.gemini/antigravity-proxy/monitor-state），
 *   通过 OS 原子锁 (wx) 保证同一设备双宿主并发收到新公告时至多一个可见窗口庆祝；
 * - 手动从桌面 "+" 菜单 / Plugins 打开时入参为 {}，严格返回未关联态（不猜测当前窗口）；
 * - 代理配置与日志仅作只读展示，不写 config.json、不改客户端安装目录。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildDesktopAppHtml } = require("./ui-builder");
const { detectIdeActivity } = require("./usage-client");
const { createDesktopSummary, resolveDataDir } = require("./desktop-summary");
const { createAssistantTools } = require("./activity-tools");

function loadShared(relPackaged, relDev) {
  const packaged = path.join(__dirname, relPackaged);
  if (fs.existsSync(packaged)) {
    // eslint-disable-next-line global-require
    return require(packaged);
  }
  // eslint-disable-next-line global-require
  return require(path.join(__dirname, relDev));
}

const MonitorCore = loadShared("shared/monitor-core.js", "../shared/monitor-core.js");
const AnnouncementCore = loadShared("shared/announcement-core.js", "../shared/announcement-core.js");
const SessionReaderMod = loadShared("shared/session-reader.js", "../shared/session-reader.js");
const ConfigCore = loadShared("shared/config-core.js", "../shared/config-core.js");
const HttpClient = loadShared("shared/httpClient.js", "../ide-extension/lib/httpClient.js");
const I18n = loadShared("media/i18n.js", "../ide-extension/media/i18n.js");
const ClientPatch = loadShared("shared/client-patch-core.js", "../shared/client-patch-core.js");
const LinkCore = loadShared("shared/desktop-link-core.js", "../shared/desktop-link-core.js");

const APP_RESOURCE_URI = "ui://antigravity-proxy-monitor/app.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";
// 子智能体直系清单的有效期（毫秒）；hostObservations.js、summary-core.js、activity-tools.js 各有同名常量，改动时须一起改
const SUBAGENT_CALLS_TTL_MS = 35000;
// 会话 ID 的合法形态，与摘要桥、摘要数据层口径一致
const SESSION_ID_PATTERN = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

/** 读取桌面客户端同级 config.json 的只读代理摘要与近期日志行（不写盘、不改安装目录） */
function readDesktopProxyReadOnly(opts = {}) {
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const clientDir = opts.clientDir || path.join(localAppData, "Programs", "antigravity");
  const configPath = path.join(clientDir, "config.json");
  let proxy = null;
  let proxySummary = "—";
  if (fs.existsSync(configPath)) {
    try {
      const raw = ConfigCore.parseJsonc(fs.readFileSync(configPath, "utf8"));
      const form = ConfigCore.normalizeForm(raw);
      proxy = form.proxy && form.proxy.port > 0 ? form.proxy : null;
      proxySummary = proxy ? `${proxy.type}://${proxy.host}:${proxy.port}` : "disabled (port=0)";
    } catch {
      proxySummary = "invalid config.json";
    }
  } else {
    proxySummary = "config.json not found";
  }

  /** @type {string[]} */
  let recentLogs = [];
  const logsDir = path.join(clientDir, "logs");
  if (fs.existsSync(logsDir)) {
    try {
      const logFile = fs.readdirSync(logsDir)
        .filter((f) => /^proxy-.*\.log$/i.test(f))
        .map((f) => {
          const p = path.join(logsDir, f);
          try { return { p, mtimeMs: fs.statSync(p).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => /** @type {any} */ (b).mtimeMs - /** @type {any} */ (a).mtimeMs)[0];
      if (logFile) {
        const text = fs.readFileSync(/** @type {any} */ (logFile).p, "utf8");
        recentLogs = text.split(/\r?\n/).filter(Boolean).slice(-24);
      }
    } catch { /* ignore */ }
  }

  return {
    configPath: fs.existsSync(configPath) ? configPath : "",
    proxy,
    proxySummary,
    recentLogs,
  };
}

/**
 * 创建可测试的桌面 MCP App 服务端实例。
 * @param {{
 *   stateDir?: string,
 *   dataDir?: string,
 *   usageClient?: any,
 *   inspectOwner?: () => Promise<number|null>,
 *   sessionReader?: any,
 *   fetcher?: (url: string, opts: any) => Promise<any>,
 *   proxyInfoProvider?: () => any,
 *   hostId?: string,
 *   now?: () => number,
 *   version?: string,
 *   linkContextProvider?: () => any,
 *   home?: string,
 * }} [opts]
 */
function createDesktopMcpServer(opts = {}) {
  // 自检和资源展示统一报告实际打包清单版本，而不是源码模板的旧版本号。
  const version = String(opts.version || require("./plugin.json").version);
  const now = opts.now || Date.now;
  const fetcher = opts.fetcher || HttpClient.request;
  const reader = opts.sessionReader || new SessionReaderMod.SessionReader({ metadataOnly: true });
  const announcements = new AnnouncementCore.AnnouncementStore({
    stateDir: opts.stateDir,
    hostId: opts.hostId || `desktop-${process.pid}`,
    now,
  });
  const getProxyInfo = opts.proxyInfoProvider || (() => readDesktopProxyReadOnly());
  // 公告继续按设备共享，桌面设置、指标和自检只归本插件；实例创建不启动监听。
  const home = opts.home || os.homedir();
  const dataDir = resolveDataDir(opts.dataDir, process.env.PLUGIN_DATA, home);
  const usageClient = opts.usageClient || createDesktopSummary({ home, dataDir, inspectOwner: opts.inspectOwner, fetcher, getProxy: () => getProxyInfo()?.proxy || null });
  const assistant = createAssistantTools({ home, dataDir, pluginDir: __dirname, now, getHostMeta: (id) => usageClient.getHostMeta(id), getBridgeState: () => usageClient.getBridgeState?.() });
  /** 只列出本机两个宿主的安装状态，不下载文件、不安装或修复对端。 */
  const getLinkContext = opts.linkContextProvider || (() => ({
    clientDir: ClientPatch.findClientDirs()[0] || "",
    ideDir: LinkCore.findIdeDir(),
  }));

  // P1-1：按面板隔离绑定（Map<panelId, BindingController>）
  // 每个面板实例持有独立的绑定状态，空闲 TTL 300s 后自动回收
  /** @type {Map<string, { binding: any, lastUsedAt: number }>} */
  const panelBindings = new Map();
  const PANEL_TTL_MS = 300 * 1000;

  function getOrCreatePanelBinding(panelId) {
    const now = Date.now();
    if (panelBindings.has(panelId)) {
      const entry = panelBindings.get(panelId);
      entry.lastUsedAt = now;
      return entry.binding;
    }
    // 新面板：创建独立的 BindingController
    const binding = MonitorCore.createBindingController();
    panelBindings.set(panelId, { binding, lastUsedAt: now });
    return binding;
  }

  function cleanupStaleBindings() {
    const now = Date.now();
    for (const [panelId, entry] of panelBindings.entries()) {
      if (now - entry.lastUsedAt > PANEL_TTL_MS) {
        panelBindings.delete(panelId);
      }
    }
  }

  // P1-4：桌面端公告拉取节流（900 秒）
  const ANNOUNCEMENT_FETCH_THROTTLE_MS = 900 * 1000;
  let lastAnnouncementFetchAt = 0;
  let fetchPromise = null;

  async function maybeAutoFetchAnnouncement(isVisible) {
    if (!isVisible) return;
    const now = Date.now();
    if (now - lastAnnouncementFetchAt < ANNOUNCEMENT_FETCH_THROTTLE_MS) return;
    lastAnnouncementFetchAt = now;
    // 后台异步拉取，不阻塞快照返回
    if (!fetchPromise) {
      fetchPromise = fetchFreshAnnouncement(true)
        .catch(() => {})
        .finally(() => { fetchPromise = null; });
    }
  }

  const clientState = {
    supportsUi: false,
    entrypoints: /** @type {string[]} */ ([]),
  };

  function getProxyHealth() {
    const info = getProxyInfo();
    return {
      proxy: info?.proxy || null,
      reach: null,
      egress: null,
      gemini: null,
    };
  }

  function buildMonitorSnapshot(args = {}) {
    // P1-1：每个面板实例独立绑定状态
    const panelId = String(args.panelId || "default");
    const binding = getOrCreatePanelBinding(panelId);
    if (args.paused !== undefined) {
      binding.setPaused(Boolean(args.paused));
    }
    if (args.sessionId) {
      binding.bind(args.hostSource || "desktop", args.sessionId);
    } else if (args.sessionId === "" || args.unbind === true) {
      binding.unbind();
    }
    const candidates = reader.listCandidates();
    return binding.reconcile({
      candidates,
      resolveSnapshot: (hostSource, sessionId) => reader.readSessionSnapshot(hostSource, sessionId),
    });
  }

  function buildPlainTextSummary(monitor, announcement) {
    const lines = [];
    if (monitor.snapshot) {
      const t = monitor.snapshot.totals;
      lines.push(`Session: ${monitor.snapshot.displayName} (${monitor.snapshot.hostSource})`);
      lines.push(`Input: ${MonitorCore.formatCount(t.inputTokens)} | Output: ${MonitorCore.formatCount(t.outputTokens)} | Cache Read: ${MonitorCore.formatCount(t.cacheReadTokens)}`);
    } else {
      lines.push(`Session Monitor: unbound (${monitor.candidates.length} local session(s) available).`);
    }
    if (announcement && announcement.hasAnnouncement && announcement.latest) {
      lines.push(`Public reset notice (${announcement.latest.type}): ${announcement.latest.publishedAt} [${announcement.latest.url}]`);
    }
    return lines.join("\n");
  }

  async function fetchFreshAnnouncement(visible) {
    const info = getProxyInfo();
    const proxy = info?.proxy || null;
    const url = AnnouncementCore.RESETS_API_URL;
    let rawJson = null;
    let lastErr = "";

    const tryOnce = async (useProxy) => {
      const res = await fetcher(url, {
        proxy: useProxy ? proxy : null,
        timeoutMs: 10000,
        maxBytes: 256 * 1024,
        headers: { accept: "application/json" },
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const bodyText = Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "");
      return JSON.parse(bodyText);
    };

    try {
      if (proxy && proxy.port > 0) {
        try { rawJson = await tryOnce(true); } catch (e) {
          lastErr = String(/** @type {Error} */ (e).message || e);
          rawJson = await tryOnce(false);
        }
      } else {
        rawJson = await tryOnce(false);
      }
    } catch (e) {
      const errText = lastErr ? `${lastErr}; ${/** @type {Error} */ (e).message || e}` : String(/** @type {Error} */ (e).message || e);
      return announcements.recordFetchFailure(errText);
    }

    return announcements.ingestPayload({
      payload: rawJson,
      isPanelVisible: Boolean(visible),
      hostId: announcements.hostId,
    });
  }

  const tools = [
    ...assistant.tools,
    {
      name: "open_session_monitor",
      title: "Session Monitor",
      description: "Open the Antigravity Proxy session monitor and public quota reset notice board in the side panel or global view. All arguments are optional; passing {} opens in unbound state.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Optional explicit conversation/session ID to bind." },
          hostSource: { type: "string", description: "Optional host source ('desktop', 'ide', 'cli')." },
          lang: { type: "string", description: "Optional UI language ('zh-cn', 'en', 'ru')." },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: APP_RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Session Monitor" },
            { type: "global", title: "Session Monitor" },
          ],
        },
      },
    },
    {
      name: "monitor_get_snapshot",
      title: "Get Session Monitor Snapshot",
      description: "App-only read tool returning current session snapshot, announcement state, and proxy health.",
      inputSchema: {
        type: "object",
        properties: {
          panelId: { type: "string" },
          hostSource: { type: "string" },
          sessionId: { type: "string" },
          paused: { type: "boolean" },
          visible: { type: "boolean" },
          unbind: { type: "boolean" },
          lang: { type: "string" },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "monitor_refresh_announcement",
      title: "Refresh Public Reset Announcement",
      description: "App-only tool that fetches the Antigravity Resets public status feed and evaluates cross-host claim dedup.",
      inputSchema: {
        type: "object",
        properties: {
          visible: { type: "boolean" },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "monitor_mark_announcement_read",
      title: "Mark Public Reset Announcement Read",
      description: "App-only tool that marks an announcement as read without altering claim dedup state.",
      inputSchema: {
        type: "object",
        properties: {
          claimKey: { type: "string" },
        },
        required: ["claimKey"],
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "monitor_get_proxy_info",
      title: "Get Desktop Proxy Info (Read-Only)",
      description: "App-only read tool returning desktop config.json summary and recent proxy log lines.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "monitor_link_status",
      title: "Get Link Status (Read-Only)",
      description: "App-only read of companion installation and observed activity. An unavailable signal does not prove the extension is disabled.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_host_meta",
      title: "Read Host Measurements",
      description: "App-only read of recent numeric quota and optional direct subagent metadata. No conversation text.",
      inputSchema: { type: "object", properties: { panelId: { type: "string", maxLength: 96 }, hostSource: { type: "string", enum: ["ide", "desktop", ""] }, sessionId: { type: "string", maxLength: 81 }, childId: { type: "string", maxLength: 81 } }, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_usage",
      title: "Get Usage View (Read-Only)",
      description: "App-only read of local usage, prices and desktop-owned summary settings.",
      inputSchema: { type: "object", properties: { lang: { enum: ["zh-cn", "en", "ru"] } }, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_save_config",
      title: "Save Summary Settings and Prices",
      description: "App-only tool saving desktop summary settings and user prices in this plugin's own data directory.",
      inputSchema: {
        type: "object",
        properties: {
          lang: { enum: ["zh-cn", "en", "ru"] },
          enabled: { type: "boolean" },
          style: { type: "string" },
          unit: { type: "string" },
          clientPlacement: { type: "string" },
          clientTitlePlacement: { type: "string" },
          clientUsagePlacement: { type: "string" },
          // 步骤内 MCP 详情与价目同步开关：此前漏列，additionalProperties:false 会让监控页保存这两个键被拒
          clientMcpDetail: { type: "boolean" },
          priceSync: { type: "boolean" },
          clientTitleFloat: { type: "boolean" },
          clientUsageFloat: { type: "boolean" },
          clientAutoSide: { type: "boolean" },
          clientRailPinned: { type: "boolean" },
          clientTitleFields: { type: "array" },
          clientUsageFields: { type: "array" },
          prices: { type: "object" },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];

  const resources = [
    {
      uri: APP_RESOURCE_URI,
      name: "Antigravity Proxy Monitor App",
      description: "Self-contained Scheme E session monitor and public quota reset announcement UI.",
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ];

  /**
   * 处理单条 MCP JSON-RPC 2.0 请求；任何异常都必须回包 -32603，
   * 否则前端只能等 15 秒 RPC 超时并静默停留旧画面（审计 P1-2）。
   */
  async function handleMessage(msg) {
    try {
      return await handleMessageInner(msg);
    } catch (e) {
      if (!msg || typeof msg !== "object" || msg.id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: `Internal error: ${String(/** @type {any} */ (e)?.message || e)}` },
      };
    }
  }

  /** 单条请求的实际分发（异常由 handleMessage 统一兜底） */
  async function handleMessageInner(msg) {
    if (!msg || typeof msg !== "object") return null;
    if (msg.id === undefined) return null; // 通知类消息不返回
    const id = msg.id;
    const method = String(msg.method || "");
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    if (method === "initialize") {
      const requested = String(params.protocolVersion || "").trim();
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
      const exts = params.capabilities?.extensions || {};
      clientState.supportsUi = Boolean(exts["io.modelcontextprotocol/ui"]);
      const agyUi = exts["com.google.antigravity/ui"];
      clientState.entrypoints = Array.isArray(agyUi?.entrypoints) ? agyUi.entrypoints.slice() : [];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "antigravity-proxy-monitor",
            version,
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources } };
    }

    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }

    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }

    if (method === "resources/read") {
      const uri = String(params.uri || "").trim();
      if (uri !== APP_RESOURCE_URI) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Resource not found: ${uri}` },
        };
      }
      const html = buildDesktopAppHtml({ baseDir: __dirname, version });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_RESOURCE_URI,
              mimeType: APP_MIME_TYPE,
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      };
    }

    if (method === "tools/call") {
      const name = String(params.name || "").trim();
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};

      if (name === "open_session_monitor") {
        // 模型可见的打开工具不接受面板 ID，避免未知参数劫持已打开的 App 面板。
        if (Array.isArray(args) || Object.keys(args).some((k) => !["sessionId", "hostSource", "lang"].includes(k))) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid monitor launch parameters" } };
        }
        const binding = getOrCreatePanelBinding("default");
        if (args.sessionId) {
          binding.applyLaunchParams(args, "desktop");
        } else {
          binding.unbind();
        }
        const monitor = buildMonitorSnapshot(args || {});
        const claim = announcements.claimVisibleIfPending({ isPanelVisible: true, hostId: announcements.hostId });
        const announcement = claim.viewModel;
        const celebration = claim.shouldCelebrate
          ? { effectId: claim.effectId, claimKey: claim.claimKey }
          : null;
        const lang = args.lang ? I18n.resolveLang(args.lang, "zh-cn") : "zh-cn";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: buildPlainTextSummary(monitor, announcement) }],
            structuredContent: {
              lang,
              monitor,
              announcement,
              proxyHealth: getProxyHealth(),
              celebration,
            },
          },
        };
      }

      if (name === "monitor_get_snapshot") {
        cleanupStaleBindings();
        maybeAutoFetchAnnouncement(args.visible === true);
        const monitor = buildMonitorSnapshot(args);
        const claim = args.visible
          ? announcements.claimVisibleIfPending({ isPanelVisible: true, hostId: announcements.hostId })
          : { shouldCelebrate: false, effectId: null, claimKey: "", viewModel: announcements.getViewModel() };
        const celebration = claim.shouldCelebrate
          ? { effectId: claim.effectId, claimKey: claim.claimKey }
          : null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: buildPlainTextSummary(monitor, claim.viewModel) }],
            structuredContent: {
              monitor,
              announcement: claim.viewModel,
              proxyHealth: getProxyHealth(),
              celebration,
            },
          },
        };
      }

      if (name === "monitor_refresh_announcement") {
        const res = await fetchFreshAnnouncement(Boolean(args.visible));
        const celebration = res.shouldCelebrate
          ? { effectId: res.effectId, claimKey: res.claimKey }
          : null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: res.reason }],
            structuredContent: {
              announcement: res.viewModel,
              celebration,
              reason: res.reason,
            },
          },
        };
      }

      if (name === "monitor_mark_announcement_read") {
        const viewModel = announcements.markRead(String(args.claimKey || ""));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "marked_read" }],
            structuredContent: {
              announcement: viewModel,
              celebration: null,
            },
          },
        };
      }

      if (name === "monitor_get_proxy_info") {
        const proxyInfo = getProxyInfo();
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Proxy: ${proxyInfo.proxySummary}` }],
            structuredContent: { proxyInfo },
          },
        };
      }

      if (name === "monitor_get_host_meta") {
        // 额度属于桌面账户；子调用只对明确绑定的桌面会话返回。
        const sessionId = args.hostSource === "desktop" && typeof args.sessionId === "string" && SESSION_ID_PATTERN.test(args.sessionId) ? args.sessionId : "";
        let hostMeta = usageClient.getHostMeta ? await usageClient.getHostMeta(sessionId) : null;
        const childId = typeof args.childId === "string" && SESSION_ID_PATTERN.test(args.childId) ? args.childId : "";
        const calls = hostMeta?.subagentCalls;
        if (calls) {
          // 读取子库前同时核对本面板实际绑定、宿主来源及本次有效父子清单；任意 ID、过期响应均不读库。
          const owner = typeof args.panelId === "string" ? panelBindings.get(args.panelId) : null;
          const bound = owner && Date.now() - owner.lastUsedAt <= PANEL_TTL_MS ? owner.binding.getState().bound : null;
          const age = Number.isFinite(calls.sampledAt) ? Date.now() - calls.sampledAt : Infinity;
          const valid = !!sessionId && calls.hostSource === "desktop" && calls.sessionId === sessionId && bound?.hostSource === "desktop" && bound.sessionId === sessionId && age >= 0 && age < SUBAGENT_CALLS_TTL_MS && Array.isArray(calls.rows);
          let metrics = null;
          if (valid && reader.metadataOnly === true && childId && childId !== sessionId && calls.rows.some((row) => row?.id === childId)) {
            try {
              const snap = reader.readSessionSnapshot("desktop", childId);
              if (snap?.hostSource === "desktop" && snap.sessionId === childId) {
                const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
                metrics = { childId, model: typeof snap.model === "string" ? snap.model.trim().slice(0, 128) || null : null,
                  input: count(snap.totals?.inputTokens), output: count(snap.totals?.outputTokens), cache: count(snap.totals?.cacheReadTokens) };
              }
            } catch { /* 单个子库关闭或损坏时仍保留已证实的调用清单。 */ }
          }
          hostMeta = { ...hostMeta, subagentCalls: valid ? { ...calls, metrics } : null };
        }
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { hostMeta } } };
      }

      if (name === "monitor_get_usage") {
        // 直接读取桌面自己的聚合器与设置，IDE 关闭不影响配置读写。
        const usage = await usageClient.getUsage(args.lang);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: usage && usage.available ? "Usage view ready" : "Desktop usage unavailable" }],
            structuredContent: { usage },
          },
        };
      }

      if (name === "monitor_save_config") {
        // 只允许当前宿主的键；保存后回读使前端呈现实际落盘状态。
        const { lang, ...patch } = args;
        const saved = await usageClient.saveConfig(patch);
        const ok = Boolean(saved && saved.ok);
        const usage = ok ? await usageClient.getUsage(lang) : undefined;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: ok ? "saved" : `save failed: ${(saved && saved.reason) || "unknown"}` }],
            structuredContent: { configSaved: { ok, reason: (saved && saved.reason) || "" }, usage },
          },
        };
      }

      if (name === "monitor_link_status") {
        // 旧面板即使仍发送 auto 标志，也只读；安装与活跃是两个独立证据。
        const [link, active] = await Promise.all([LinkCore.linkStatus(getLinkContext()), detectIdeActivity(home)]);
        link.ide.active = active;
        const ideText = link.ide.installed === null ? "unknown" : (link.ide.installed ? "installed" : "missing");
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Link: client patch ${link.client.needsPatch ? "missing " + link.client.missing.join(",") : "ok"}; IDE extension ${ideText}` }],
            structuredContent: { link },
          },
        };
      }

      if (name === "monitor_get_session_activity") {
        // MCP App 的入参并非绑定凭据。只有本面板刚刚确认的桌面会话可查询。
        const owner = typeof args.panelId === "string" && args.panelId !== "default" && panelBindings.get(args.panelId);
        const view = owner && Date.now() - owner.lastUsedAt <= PANEL_TTL_MS ? owner.binding.getState() : null;
        // bind() 会先记下请求的 ID；没有实际匹配候选及快照时 reconcile() 将其标为 stale，不能视为已证实绑定。
        if (!view || view.bindState !== "bound" || !view.snapshot || args.hostSource !== "desktop" || view.bound?.hostSource !== "desktop" ||
            view.bound.sessionId !== args.sessionId || view.snapshot.hostSource !== "desktop" || view.snapshot.sessionId !== args.sessionId) {
          return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { activity: null } } };
        }
      }
      const extra = await assistant.call(name, args);
      if (extra) return { jsonrpc: "2.0", id, result: extra };

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return {
    handleMessage,
    start: () => usageClient.start?.(),
    dispose: () => usageClient.dispose?.(),
    getClientState: () => ({ ...clientState }),
    announcements,
    binding: getOrCreatePanelBinding("default"),
    tools,
    resources,
  };
}

/** 启动 stdio MCP 传输循环（兼容换行 JSON 与 Content-Length 帧） */
function startStdioServer() {
  const args = process.argv.slice(2);
  let stateDir;
  let dataDir;
  for (const arg of args) {
    if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length).trim() || undefined;
    }
    if (arg.startsWith("--data-dir=")) dataDir = arg.slice("--data-dir=".length).trim();
  }
  const server = createDesktopMcpServer({ stateDir, dataDir });
  // 摘要传输失败不影响 MCP 本身；仅写 stderr，不污染 JSON-RPC stdout。
  Promise.resolve(server.start()).catch(() => process.stderr.write("桌面摘要数据桥启动失败。\n"));
  process.once("exit", () => server.dispose());
  process.once("SIGTERM", () => process.exit(0));
  process.once("SIGINT", () => process.exit(0));
  let framingMode = "line";
  let rawBuffer = Buffer.alloc(0);

  function writeResponse(payload, mode) {
    const body = JSON.stringify(payload);
    if (mode === "lsp") {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  }

  function dispatch(parsed, mode) {
    if (Array.isArray(parsed)) {
      Promise.all(parsed.map((item) => server.handleMessage(item))).then((list) => {
        const out = list.filter(Boolean);
        if (out.length > 0) writeResponse(out, mode);
      }).catch(() => {});
      return;
    }
    Promise.resolve(server.handleMessage(parsed)).then((res) => {
      if (res) writeResponse(res, mode);
    }).catch(() => {});
  }

  function drain() {
    while (rawBuffer.length > 0) {
      const head = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString("utf8");
      if (/^Content-Length:/i.test(head.trimStart())) {
        framingMode = "lsp";
        const sep = rawBuffer.indexOf("\r\n\r\n");
        const lfSep = sep < 0 ? rawBuffer.indexOf("\n\n") : -1;
        const headerEnd = sep >= 0 ? sep : lfSep;
        const sepLen = sep >= 0 ? 4 : 2;
        if (headerEnd < 0) return;
        const header = rawBuffer.subarray(0, headerEnd).toString("utf8");
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(m[1]);
        const total = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < total) return;
        const text = rawBuffer.subarray(headerEnd + sepLen, total).toString("utf8");
        rawBuffer = rawBuffer.subarray(total);
        try { dispatch(JSON.parse(text), "lsp"); } catch { /* ignore */ }
        continue;
      }

      const nl = rawBuffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = rawBuffer.subarray(0, nl).toString("utf8").trim();
      rawBuffer = rawBuffer.subarray(nl + 1);
      if (!line) continue;
      try { dispatch(JSON.parse(line), framingMode); } catch { /* ignore */ }
    }
  }

  process.stdin.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drain();
  });
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  process.stdin.resume();
}

if (require.main === module) {
  startStdioServer();
}

module.exports = {
  APP_RESOURCE_URI,
  APP_MIME_TYPE,
  createDesktopMcpServer,
  readDesktopProxyReadOnly,
};
