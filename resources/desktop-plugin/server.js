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
 * - 代理配置：会话监控只读展示；「Agy-Proxy」代理设置页（proxy-console.js）只在用户保存 / 恢复默认 / 导出时写客户端目录的 config.json（带备份），
 *   重启客户端须经页面内确认。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildDesktopAppHtml, buildProxyConsoleHtml } = require("./ui-builder");
// 「Agy-Proxy」代理设置页的服务端：复用 IDE 配置面板的消息协议，读写客户端（或本机 IDE）目录的 config.json
const { createProxyConsole, relaunchClient, clientExe } = require("./proxy-console");
const { detectIdeActivity } = require("./usage-client");
const { createDesktopSummary, resolveDataDir } = require("./desktop-summary");
const { createAssistantTools } = require("./activity-tools");
const { createPatchGuard, fileLogger, nativeDialog } = require("./patch-guard");
// 客户端自更新（优先级最高）：只在确认由桌面客户端启动后运行，失败静默交给 IDE 提示兜底
const { createSelfUpdate, readPluginVersion } = require("./self-update");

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
// 联网自检与修复（与 IDE 插件共用）：诊断客户端目录的 version.dll / config.json / 本机代理，修复时只改 proxy 三项并备份
const { createNetDoctor } = loadShared("shared/netDoctor.js", "../ide-extension/lib/netDoctor.js");
const { ConfigStore } = loadShared("shared/configStore.js", "../ide-extension/lib/configStore.js");
const I18n = loadShared("media/i18n.js", "../ide-extension/media/i18n.js");
const ClientPatch = loadShared("shared/client-patch-core.js", "../shared/client-patch-core.js");
// 桌面插件更新状态（与 IDE 共享）：自更新进度、release 说明与 DLL 替换结果
const UpdateState = loadShared("shared/desktop-update-state.js", "../shared/desktop-update-state.js");
const LinkCore = loadShared("shared/desktop-link-core.js", "../shared/desktop-link-core.js");
// 界面翻译语言偏好（与 IDE 插件共用 ~/.gemini/antigravity-proxy/i18n-pref.json）
const I18nPref = loadShared("shared/i18n-pref.js", "../shared/i18n-pref.js");

const APP_RESOURCE_URI = "ui://antigravity-proxy-monitor/app.html";
// 「Agy-Proxy」代理设置页（global 全页视图；侧栏「Agy-Proxy」菜单经宿主路由 /view/mcp-app/<服务名>/open_agy_proxy 打开）
const CONSOLE_RESOURCE_URI = "ui://antigravity-proxy-monitor/agy-proxy.html";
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
/**
 * 客户端界面翻译的常驻登记（client-i18n-hook.json）：DLL 生成的客户端主进程钩子按它找到翻译引擎与词典。
 * 原先只有 IDE 插件会写，且路径指向带版本号的插件目录（插件升级后旧目录被删即失效），只装客户端时翻译永远不生效。
 * 这里仅在登记缺失或指向的文件已不存在时，改写为本插件自带的同名文件；登记有效时不动（IDE 插件写的保持原样）。
 * @param {string} home
 * @param {string} pluginDir
 * @returns {"kept" | "written" | "missing" | "failed"}
 */
function ensureClientI18nRegistry(home, pluginDir) {
  const file = path.join(home, ".gemini", "antigravity-proxy", "client-i18n-hook.json");
  try {
    const cur = JSON.parse(fs.readFileSync(file, "utf8"));
    const i = cur && cur.i18n;
    if (i && [i.core, i.engine, i.dictDir].every((x) => typeof x === "string" && path.isAbsolute(x) && fs.existsSync(x))) return "kept";
  } catch { /* 缺失或损坏：由本插件补写 */ }
  const shared = path.join(pluginDir, "shared");
  const i18n = { core: path.join(shared, "i18n-engine-core.js"), engine: path.join(shared, "dom-translator.js"), dictDir: path.join(shared, "i18n-dict") };
  // 开发态（未打包）没有这些文件：不写，避免登记指向不存在的路径
  if (![i18n.core, i18n.engine, i18n.dictDir].every((x) => fs.existsSync(x))) return "missing";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: Date.now(), source: "desktop-plugin", i18n }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    return "written";
  } catch { return "failed"; }
}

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
  // 联网自检与修复（客户端）：摘要页发现代理链路异常时弹修复浮窗，经桌面数据桥调用；备份与「Agy-Proxy」设置页共用同一目录
  const netClientDir = () => ClientPatch.findClientDirs()[0] || "";
  const netDoctor = opts.netDoctor || createNetDoctor({
    target: "client",
    getDir: netClientDir,
    getStore: (dir) => new ConfigStore(path.join(dir, "config.json"), path.join(home, ".gemini", "antigravity-proxy", "config-backups", "client")),
    // 重启器两跳启动、活过插件进程退出，正常关闭后经资源管理器重新打开（见 proxy-console.js relaunchClient）
    restart: async () => { const exe = clientExe(netClientDir()); return exe ? relaunchClient(exe) : { ok: false, reason: "noClient" }; },
  });
  // 客户端补丁守护：客户端更新会清掉 version.dll / config.json；确认由桌面客户端启动后稍等 3 秒检查一次，
  // 用插件自带的 DLL 副本与配置快照恢复，并弹原生提示询问是否重启（见 patch-guard.js）
  const payloadDll = path.join(__dirname, "payload", "version.dll");
  const guardRoot = path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "antigravity-proxy");
  const patchGuard = opts.patchGuard || createPatchGuard({
    clientDir: netClientDir,
    payloadDll,
    guardDir: path.join(guardRoot, "client-guard"),
    ClientPatch,
    defaultConfig: () => ConfigCore.exportObject(ConfigCore.defaultForm(), {}),
    restart: async (dir) => { const exe = clientExe(dir); return exe ? relaunchClient(exe) : { ok: false, reason: "noClient" }; },
    // 面板语言在下方定义；守护运行时（客户端会话开始后）早已可用
    lang: () => panelUiLang() || "zh-cn",
    log: fileLogger(path.join(guardRoot, "logs", "client-guard.log")),
  });
  // 桌面插件自更新：客户端自己检测到新版本时优先下载、备份并替换，再询问是否重启。
  // 只有 onDesktopOwner 证实由桌面客户端启动才启动；进行中会写共享状态，IDE 侧据此不再重复提示。
  const selfUpdate = opts.selfUpdate || createSelfUpdate({
    home,
    pluginDir: __dirname,
    request: HttpClient.request,
    download: HttpClient.downloadToFile,
    getProxy: () => getProxyInfo()?.proxy || null,
    log: fileLogger(path.join(guardRoot, "logs", "desktop-self-update.log")),
    dialog: nativeDialog,
    // 重启复用代理设置页的重启器：两跳拉起、活过插件进程退出，正常关闭后重新打开
    restart: async () => { const exe = clientExe(netClientDir()); return exe ? relaunchClient(exe) : { ok: false, reason: "noClient" }; },
    // 设置页的「安装后自动重启」：usageClient 在下方创建，调用发生在客户端会话开始后
    getAutoRestart: () => { try { return usageClient.getConfig().autoRestart === true; } catch { return false; } },
    lang: () => panelUiLang() || "zh-cn",
  });
  /** 自更新状态快照：当前插件版本 + 共享状态文件（含进度、release 说明与 DLL 替换结果） */
  const updateSnapshot = () => {
    let current = "";
    try { current = readPluginVersion(__dirname) || ""; } catch { current = ""; }
    let state = null;
    try { state = UpdateState.read(home) || null; } catch { state = null; }
    return { current, state };
  };
  const onDesktopOwner = (/** @type {number} */ pid) => {
    const timer = setTimeout(() => { void patchGuard.run(pid).catch(() => {}); }, 3000);
    if (typeof timer.unref === "function") timer.unref();
    // 自更新与补丁守护分开计时：补丁先恢复，更新晚 20 秒再查，避免与客户端启动争抢文件
    selfUpdate.start();
  };
  const usageClient = opts.usageClient || createDesktopSummary({ home, dataDir, inspectOwner: opts.inspectOwner, fetcher, getProxy: () => getProxyInfo()?.proxy || null, netDoctor, onDesktopOwner,
    // 多账号切换：客户端主程序路径与带钩子的两跳重启器（登录资料在客户端完全退出后才写入）
    getClientExe: () => clientExe(netClientDir()), relaunch: (exe, hooks) => relaunchClient(exe, hooks) });
  const assistant = createAssistantTools({ home, dataDir, pluginDir: __dirname, now, getHostMeta: (id) => usageClient.getHostMeta(id), getBridgeState: () => usageClient.getBridgeState?.() });
  // 只装客户端（没有 IDE 插件）时也能用界面翻译：登记失效才补写，失败不影响其它功能
  try { ensureClientI18nRegistry(home, __dirname); } catch { /* 忽略 */ }
  /**
   * 监控面板语言（zh-cn / en / ru）：取桌面设置里持久保存的面板语言（auto 已按翻译语言 → 系统语言解析）。
   * 客户端界面本身是英文，宿主下发的 locale 恒为 en，不能作为默认语言；取不到时返回 null，由面板沿用原逻辑。
   */
  const panelUiLang = () => {
    try {
      const l = typeof usageClient.getConfig === "function" ? usageClient.getConfig().lang : null;
      return l === "zh" ? "zh-cn" : l === "en" || l === "ru" ? l : null;
    } catch { return null; }
  };
  // 「Agy-Proxy」代理设置页：语言与摘要弹层 / 监控面板共用桌面设置 clientUiLang；目录取本机客户端与 IDE 安装目录
  const proxyConsole = opts.proxyConsole || createProxyConsole({
    home,
    getClientDir: () => ClientPatch.findClientDirs()[0] || "",
    getUiLang: () => { try { return usageClient.getConfig().lang || "zh"; } catch { return "zh"; } },
    getUiLangPref: () => { try { return usageClient.getConfig().clientUiLang || "auto"; } catch { return "auto"; } },
    setUiLangPref: async (pref) => Boolean((await usageClient.saveConfig({ clientUiLang: pref }))?.ok),
    // 「修复 / 更新 DLL」与补丁守护同源：随附 DLL + 配置快照（无快照时写出默认配置）
    payloadDll,
    configSources: () => (typeof patchGuard.configSources === "function" ? patchGuard.configSources() : []),
  });
  /** 设置页需要当前的界面翻译语言（zh-cn / ru / off）；只读本地偏好文件 */
  const withTranslation = (usage) => {
    if (usage && typeof usage === "object") usage.translation = I18nPref.readPref(home);
    return usage;
  };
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
      name: "monitor_get_requests_day",
      title: "Read One Day of Request Events",
      description: "App-only read of chat request metadata and optimizer request summaries for one local day. No conversation bodies except optimizer requests you sent.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", maxLength: 10 },
          q: { type: "string", maxLength: 200 },
          kind: { enum: ["", "chat", "optimizer"] },
          ok: { enum: ["", "ok", "err"] },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_request_item",
      title: "Read One Optimizer Request",
      description: "App-only read of a single optimizer request and its response (already redacted and capped).",
      inputSchema: { type: "object", properties: { date: { type: "string", maxLength: 10 }, id: { type: "string", maxLength: 16 } }, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_chat_turn",
      title: "Read One Chat Turn Trace",
      description: "App-only read of one chat turn's locally stored trace: user input, thinking summary, tool calls and errors. The assistant's final reply is not stored locally.",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string", maxLength: 64 }, gen: { type: "number" } },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_agent_state",
      title: "Read Conversation Content",
      description: "App-only read of the local language server's conversation content: user inputs and the assistant's final replies (plus thinking), matched to one turn by start/end time. Loopback only; nothing is stored.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", maxLength: 64 },
          startMs: { type: "number" },
          endMs: { type: "number" },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_account_archive",
      title: "Read Account Archive",
      description: "App-only read of locally archived account snapshots (masked email, plan, last quota sample).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_clear_account_archive",
      title: "Clear Account Archive",
      description: "App-only deletion of the local account archive file contents.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_account_vault",
      title: "Account Switching",
      description: "App-only multi-account switching for the desktop client: read status, save the current sign-in (DPAPI-encrypted locally), switch to a saved account and restart, restore the pre-switch sign-in, or remove a saved account. Never returns tokens.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "save", "switch", "restore", "remove"] },
          id: { type: "string", pattern: "^[a-f0-9]{16}$" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_get_update_status",
      title: "Read Plugin Update Status",
      description: "App-only read of the desktop plugin's self-update state: phase, download progress, release notes and DLL replacement result. No network access.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_check_update",
      title: "Check for Plugin Update",
      description: "App-only trigger of the desktop plugin self-update check. May download and install a newer release; restart follows the autoRestart setting.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_restart_client",
      title: "Restart Desktop Client",
      description: "App-only restart of the desktop client after an update; the MCP server exits with the client.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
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
          autoRestart: { type: "boolean" },
          clientTitleFloat: { type: "boolean" },
          clientUsageFloat: { type: "boolean" },
          clientAutoSide: { type: "boolean" },
          clientRailPinned: { type: "boolean" },
          clientMcpDetail: { type: "boolean" },
          priceSync: { type: "boolean" },
          clientUiLang: { enum: ["auto", "zh", "en", "ru"] },
          clientTitleFields: { type: "array" },
          clientUsageFields: { type: "array" },
          prices: { type: "object" },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "open_agy_proxy",
      title: "Agy-Proxy",
      description: "Open the Agy-Proxy settings page (proxy host/port/protocol, FakeIP, routing rules and DLL options of the desktop client's config.json) in a full page or the side panel. Takes no arguments.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: {
        ui: { resourceUri: CONSOLE_RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "global", title: "Agy-Proxy" },
            { type: "aux_pane", title: "Agy-Proxy" },
          ],
        },
      },
    },
    {
      name: "agy_proxy_call",
      title: "Agy-Proxy Settings Action",
      description: "App-only bridge for the Agy-Proxy settings page: read/validate/save config.json, probe or scan local proxies, restart the client after confirmation.",
      inputSchema: { type: "object", properties: { msg: { type: "object" } }, required: ["msg"], additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "monitor_set_translation",
      title: "Set Client UI Translation",
      description: "App-only tool writing the shared UI translation preference (zh-cn / ru / off) used by the desktop client hook.",
      inputSchema: { type: "object", properties: { lang: { enum: ["zh-cn", "ru", "off"] } }, required: ["lang"], additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];

  const resources = [
    {
      uri: CONSOLE_RESOURCE_URI,
      name: "Agy-Proxy Settings",
      description: "Self-contained proxy settings page for the desktop client (same UI as the IDE extension settings).",
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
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
      if (uri === CONSOLE_RESOURCE_URI) {
        // 首帧语言：桌面设置里持久保存的面板语言（与摘要弹层、监控面板一致）
        const html = buildProxyConsoleHtml({ baseDir: __dirname, version, lang: panelUiLang() || "zh-cn" });
        return { jsonrpc: "2.0", id, result: { contents: [{ uri: CONSOLE_RESOURCE_URI, mimeType: APP_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: false } } }] } };
      }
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

      if (name === "open_agy_proxy") {
        // 页面加载后自行发 ready 拉取配置；这里只给非 UI 客户端一段说明文字
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Agy-Proxy settings page opened." }], structuredContent: { opened: true } } };
      }

      if (name === "agy_proxy_call") {
        const m = args && typeof args.msg === "object" && args.msg && !Array.isArray(args.msg) ? args.msg : null;
        if (!m || typeof m.type !== "string") return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid Agy-Proxy message" } };
        const messages = await proxyConsole.handle(m);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${m.type}: ${messages.length} message(s)` }], structuredContent: { messages } } };
      }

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
              // 持久保存的面板语言：面板优先使用它（见 desktop-bridge.js）
              uiLang: panelUiLang(),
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
              // 轮询时一并下发持久语言：在别处（摘要弹层、设置页）改了语言，面板随之切换
              uiLang: panelUiLang(),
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
        const usage = withTranslation(await usageClient.getUsage(args.lang));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: usage && usage.available ? "Usage view ready" : "Desktop usage unavailable" }],
            structuredContent: { usage, uiLang: panelUiLang() },
          },
        };
      }

      if (name === "monitor_get_requests_day") {
        // 「请求事件」：30 天元数据索引与精确标题读取；正文仍经单条接口按 7 天边界获取。
        const date = String(args.date || "").replace(/-/g, "").slice(0, 8);
        const q = String(args.q || "").slice(0, 200);
        const kind = args.kind === "chat" || args.kind === "optimizer" ? args.kind : "";
        const ok = args.ok === "ok" ? true : args.ok === "err" ? false : undefined;
        const chat = kind === "optimizer" ? null : usageClient.requestsForDay ? usageClient.requestsForDay(date) : null;
        const opt = kind === "chat" ? null : usageClient.requestLogList ? usageClient.requestLogList(date, { q, ok, limit: 500 }) : null;
        const index = usageClient.getRequestsIndex ? usageClient.getRequestsIndex() : null;
        const days = index?.days || (usageClient.requestLogDays ? usageClient.requestLogDays() : null);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [], structuredContent: { requestsDay: { date, q, kind, ok: args.ok || "", chat, opt, days,
            daysPartial: !index || index.truncated === true, optTruncated: opt?.length >= 500 } } },
        };
      }

      if (name === "monitor_get_request_item") {
        const date = String(args.date || "").replace(/-/g, "").slice(0, 8);
        const rid = String(args.id || "").slice(0, 16);
        const item = usageClient.requestLogItem ? usageClient.requestLogItem(date, rid) : null;
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { requestItem: { date, id: rid, item } } } };
      }

      if (name === "monitor_get_chat_turn") {
        // 单轮轨迹：只读本地会话库，字段已在解析层脱敏限长；助手最终回复不在库中
        const sessionId = String(args.sessionId || "").slice(0, 64);
        const gen = Number(args.gen);
        const item = Number.isSafeInteger(gen) && gen >= 0 && usageClient.getChatTurn ? usageClient.getChatTurn(sessionId, gen) : null;
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { chatTurn: { sessionId, gen: Number.isSafeInteger(gen) ? gen : null, item } } } };
      }

      if (name === "monitor_get_agent_state") {
        // 语言服务器会话内容：只读回环，按时间匹配本轮；失败按不可用返回，不填假数据
        const sessionId = String(args.sessionId || "").slice(0, 64);
        const startMs = Number(args.startMs);
        const endMs = Number(args.endMs);
        let state = null;
        try {
          state = (await usageClient.getAgentState?.(sessionId,
            Number.isFinite(startMs) ? startMs : undefined,
            Number.isFinite(endMs) ? endMs : undefined)) || null;
        } catch { state = null; }
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { agentState: { sessionId, state: state || { ok: false, reason: "unavailable" } } } } };
      }

      if (name === "monitor_get_update_status") {
        // 只读本地状态文件与插件版本，不联网
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { update: updateSnapshot() } } };
      }

      if (name === "monitor_check_update") {
        // 立即检查：force 跳过 6 小时节流；失败由状态文件反映，不抛给界面
        try { if (selfUpdate && typeof selfUpdate.run === "function") await selfUpdate.run({ force: true }); } catch { /* 失败由状态反映 */ }
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { update: updateSnapshot() } } };
      }

      if (name === "monitor_restart_client") {
        // 重启器脱离客户端进程树；响应可能来不及返回，前端按「已请求重启」处理
        setTimeout(() => {
          try { const exe = clientExe(netClientDir()); if (exe) void relaunchClient(exe); } catch { /* 忽略 */ }
        }, 200);
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { restarting: true } } };
      }

      if (name === "monitor_get_account_archive") {
        const archive = usageClient.getAccountArchive ? usageClient.getAccountArchive() : [];
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { accountArchive: { archive } } } };
      }

      if (name === "monitor_clear_account_archive") {
        if (usageClient.clearAccountArchive) usageClient.clearAccountArchive();
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { accountArchive: { archive: [] } } } };
      }

      if (name === "monitor_account_vault") {
        // 账号切换：状态只含短 ID、阶段与时间；写操作由保险库自行校验（版本门禁、身份一致、进行中保护）
        const action = ["status", "save", "switch", "restore", "remove"].includes(args.action) ? args.action : "status";
        const aid = /^[a-f0-9]{16}$/.test(String(args.id || "")) ? String(args.id) : "";
        let out;
        try {
          out = action === "status" ? { vault: usageClient.getAccountVault ? await usageClient.getAccountVault() : null }
            : usageClient.accountVaultAction ? await usageClient.accountVaultAction(action, aid) : { result: { ok: false, reason: "unsupported" }, vault: null };
        } catch { out = { result: { ok: false, reason: "internal" }, vault: null }; }
        // remove 会同步改动账号档案：一并返回最新档案，账号页不必再取一次
        if (action === "remove" && usageClient.getAccountArchive) out.archive = usageClient.getAccountArchive();
        return { jsonrpc: "2.0", id, result: { content: [], structuredContent: { accountVault: { action, ...out } } } };
      }

      if (name === "monitor_save_config") {
        // 只允许当前宿主的键；保存后回读使前端呈现实际落盘状态。
        const { lang, ...patch } = args;
        const saved = await usageClient.saveConfig(patch);
        const ok = Boolean(saved && saved.ok);
        const usage = ok ? withTranslation(await usageClient.getUsage(lang)) : undefined;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: ok ? "saved" : `save failed: ${(saved && saved.reason) || "unknown"}` }],
            structuredContent: { configSaved: { ok, reason: (saved && saved.reason) || "" }, usage, uiLang: panelUiLang() },
          },
        };
      }

      if (name === "monitor_set_translation") {
        // 写入共享的界面翻译偏好；客户端主进程钩子监视该文件并立即重新下发翻译。auto 面板语言随之变化，回包带上新语言
        const want = String(args.lang || "");
        if (Array.isArray(args) || Object.keys(args).some((k) => k !== "lang") || !["zh-cn", "ru", "off"].includes(want)) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid translation language" } };
        }
        const ok = I18nPref.writePref(want, home);
        if (ok && want !== "off") { try { ensureClientI18nRegistry(home, __dirname); } catch { /* 忽略 */ } }
        const uiLang = panelUiLang();
        const usage = withTranslation(await usageClient.getUsage(uiLang || "zh-cn"));
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: ok ? `translation ${want}` : "save failed: settings_io" }],
            structuredContent: { configSaved: { ok, reason: ok ? "" : "settings_io" }, usage, uiLang },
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
  ensureClientI18nRegistry,
  APP_RESOURCE_URI,
  APP_MIME_TYPE,
  createDesktopMcpServer,
  readDesktopProxyReadOnly,
};
