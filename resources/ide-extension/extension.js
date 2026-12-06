// @ts-check
"use strict";

/**
 * Antigravity Proxy IDE 插件入口（组装层：只负责依赖装配、命令注册与生命周期，具体逻辑在 lib/）。
 *
 * 功能：
 * - 底部状态栏：补丁/配置/代理/连通 + 代理出口 IP·运营商 + Gemini 可用性（可分别关闭）
 * - 左侧活动栏 WebviewView：状态卡片、出口 IP、Gemini 三层结论、实时日志、插件更新、快捷操作
 * - 底部面板「代理日志」：级别筛选、关键字搜索高亮、暂停/清空/复制、打开文件/目录
 * - 配置面板：可视化编辑安装目录下的 config.json，保存后一键重启 IDE 生效
 * - 补丁守护：IDE 更新清除 version.dll / config.json 后，启动时自动从插件内置副本恢复
 * - 插件自更新：本地代理 → GitHub 镜像 → 直连，下载后校验 SHA256，再安装并提示重载
 * - 外部编辑器 ACP 代理（Issue #164）：检测 agy acp / agy_acp_server，一键为 JetBrains / Zed / VS Code 配置包装器
 * - 多语言：简体中文 / English / Русский
 */

const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const Core = require("./lib/core");
const I18n = require("./media/i18n");
const { resolveInstallInfo } = require("./lib/installInfo");
const { ConfigStore } = require("./lib/configStore");
const { PatchGuard } = require("./lib/patchGuard");
const { ProxyStatusBar } = require("./lib/statusBar");
const { ProxySidebarProvider } = require("./lib/sidebarView");
const { ConfigPanel } = require("./lib/configPanel");
const { LogService } = require("./lib/logService");
const { LogViewProvider } = require("./lib/logView");
const { IpInfoService } = require("./lib/ipInfo");
const { checkGemini } = require("./lib/geminiCheck");
const { ExtensionUpdater, DEFAULT_MIRRORS } = require("./lib/updater");
const { probeProxy } = require("./lib/proxyProbe");
const { scanLocalProxies } = require("./lib/proxyScan");
// 联网自检与修复：摘要页发现代理链路异常时弹修复浮窗（诊断 / 生成方案 / 写回 config.json / 重启 IDE）
const { createNetDoctor } = require("./lib/netDoctor");
const { restartIde } = require("./lib/restart");
// IDE 自身 version.dll 与插件内置版本比对（旧 DLL 不认识新功能脚本时提示更新并重启）
const { createIdeDllCheck } = require("./lib/ideDllUpdate");
const { findMissingTargets, withTargetsAdded } = require("./lib/configHealth");
const { runAcpSetup, maybeHintAcp, ACP_DEPLOYED_KEY } = require("./lib/acpWizard");
const { findClientDirs, checkClientPatch, deployClientPatch, compareClientDll, updateClientDll } = require("./lib/clientPatch");
const { prepareAgyLaunch, openAgyTerminal, openAgyExternal, resolveAgyCwd, detectShell } = require("./lib/agyTerminal");
const { installPwsh } = require("./lib/pwshInstaller");
const { readLoadStatus, decideNotice } = require("./lib/loadStatus");
const { candidateLogDirs } = require("./lib/logTail");
const { detectDesktopPlugin } = require("./lib/desktopPluginDeploy");
const { createDesktopHub } = require("./lib/desktopHub");
const { userDataDir: desktopUserDataDir } = require("./lib/desktopLauncher");
const { createI18nHost, sharedDir: i18nSharedDir } = require("./lib/desktopI18nHost");
const { previewShortcuts, enableShortcuts, restoreShortcuts } = require("./lib/desktopShortcutManager");
const { enableSidecar, disableSidecar, isSidecarEnabled } = require("./lib/sidecarConfig");
const { MonitorService } = require("./lib/monitorService");
const { MonitorPanel } = require("./lib/monitorPanel");
const { SummaryBridge } = require("./lib/summaryBridge");
const { SummaryDataMod, SummaryCore, SessionActivity, PriceSync, PromptOptimizerCore, AccountArchive, AccountVault, AccountService, AgentState } = require("./lib/monitorShared");
const HttpClient = require("./lib/httpClient");
const { buildUsageView } = require("./lib/usageView");

const CONFIG_SECTION = "antigravityProxy";
// 首次引导只执行一次（全局状态，不随工作区变化）
const ONBOARDED_KEY = "antigravityProxy.onboarded";
// 扩展宿主启动时刻：config.json 修改时间晚于此刻（留 2 秒余量）说明运行中的 DLL 仍在使用旧配置
const HOST_STARTED_AT = Date.now() - process.uptime() * 1000;

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  // ---- 多语言：tr 为稳定引用，语言切换后各模块自动使用新语言 ----
  const currentLang = () => I18n.resolveLang(vscode.workspace.getConfiguration(CONFIG_SECTION).get("language", "auto"), vscode.env.language);
  let t = I18n.createT(currentLang());
  /** @type {(key: string, params?: Record<string, any>) => string} */
  const tr = (key, params) => t(key, params);

  const info = resolveInstallInfo(vscode.env.appRoot);

  if (!info.supported) {
    // 非 Windows：代理补丁为 version.dll 劫持方案，不适用；命令给出明确说明而不是静默失败
    const unsupported = () => vscode.window.showInformationMessage(tr("ext.unsupported"));
    for (const id of ["openSettings", "openMonitor", "testProxy", "repairPatch", "restartIde", "openLogs", "scanProxy", "openLogsWindow", "checkGemini", "refreshIp", "checkUpdate", "focusSidebar", "switchLanguage", "setupAcp", "checkClientPatch", "openAgyTerminal", "installPwsh", "stopDesktopI18n", "enableDesktopShortcuts", "restoreDesktopShortcuts"]) {
      context.subscriptions.push(vscode.commands.registerCommand(`${CONFIG_SECTION}.${id}`, unsupported));
    }
    return;
  }

  const store = new ConfigStore(info.configPath, context.globalStorageUri.fsPath, tr);
  // 用户部署过 ACP 包装器时，IDE 更新清空安装目录后由补丁守护一并恢复（其它编辑器的配置指向它）
  const guard = new PatchGuard(info, store, context.extensionPath, tr, {
    shouldRestoreAcpWrapper: () => !!context.globalState.get(ACP_DEPLOYED_KEY),
  });
  const iconUri = vscode.Uri.joinPath(context.extensionUri, "media", "icon.png");
  const statusBar = new ProxyStatusBar(vscode, tr, iconUri);
  const extVersion = String(context.extension?.packageJSON?.version || "0.0.0");

  // ---- 日志：插件事件 + DLL 文件日志合并成一条可订阅的实时流 ----
  const logService = new LogService({ installDir: info.installDir, t: tr });
  logService.start();
  context.subscriptions.push({ dispose: () => logService.dispose() });
  /** @param {"debug" | "info" | "warn" | "error"} level @param {string} text */
  const log = (level, text) => logService.add(level, text);
  log("info", `插件已激活 v${extVersion}`);

  /** 从 config.json 读取当前代理（缺失/禁用返回 null） */
  const getProxy = () => {
    const read = store.read();
    if (read.status !== "ok") return null;
    const proxy = Core.normalizeForm(read.raw).proxy;
    return proxy && proxy.port > 0 ? proxy : null;
  };

  /** 出口 IP 查询（代理优先，直连兜底） */
  const ipInfo = new IpInfoService({ getProxy, t: tr });
  /** @type {{ checking: boolean, result: any, error: string }} */
  let geminiState = { checking: false, result: null, error: "" };

  /** 插件自更新 */
  const updater = new ExtensionUpdater({ vscode, context, info, t: tr, log, getProxy });

  let sessionPendingRestart = false;
  /** @type {import("./lib/proxyProbe").ProbeResult | null} */
  let lastReach = null;
  /** @type {ProxySidebarProvider | undefined} */
  let sidebar;
  /** @type {LogViewProvider | undefined} */
  let logView;
  /** 会话监控服务（宿主侧只读协调器，与日志流解耦） */
  const monitorService = new MonitorService({
    getProxyHealth: () => ({
      proxy: getProxy(),
      reach: lastReach,
      egress: ipInfo.state,
      gemini: geminiState,
      patch: guard.check(),
      pendingRestart: isPendingRestart(),
    }),
  });
  context.subscriptions.push({ dispose: () => monitorService.dispose() });

  const isPendingRestart = () => {
    if (sessionPendingRestart) return true;
    try {
      return fs.statSync(info.configPath).mtimeMs > HOST_STARTED_AT + 2000;
    } catch {
      return false;
    }
  };

  /**
   * 刷新底部状态栏与左侧视图；probe=true 时顺带做一次轻量 TCP 连通检测并展示探测动效。
   * quiet=true（定时探测）：不渲染「正在探测」中间态，结果出来后直接更新，避免状态栏每分钟转圈一次。
   */
  const refresh = async (probe = false, quiet = false) => {
    const enabled = vscode.workspace.getConfiguration(CONFIG_SECTION).get("statusBar.enabled", true);
    const read = store.read();
    const proxy = read.status === "ok" ? Core.normalizeForm(read.raw).proxy : null;
    const baseModel = () => ({
      patch: guard.check(),
      configStatus: read.status,
      proxy,
      reach: proxy && proxy.port > 0 ? lastReach : null,
      pendingRestart: isPendingRestart(),
      missingTargets: read.status === "ok" ? findMissingTargets(read.raw) : [],
      egress: ipInfo.state,
      gemini: geminiState,
      update: updater.getState(),
      version: extVersion,
    });
    if (probe && proxy && proxy.port > 0) {
      if (!quiet) {
        const probingModel = { ...baseModel(), probing: true };
        sidebar?.render(probingModel);
        if (enabled) statusBar.render(probingModel);
        else statusBar.hide();
      }
      lastReach = await probeProxy(proxy, { tcpOnly: true, timeoutMs: 3000, t: tr });
    }
    const finalModel = baseModel();
    sidebar?.render(finalModel);
    if (enabled) statusBar.render(finalModel);
    else statusBar.hide();
    // 底部日志窗口的环境条与监控页的代理健康卡随状态刷新
    logView?.updateEnv();
    monitorService.notifyProxyHealthChanged();
  };

  /** 状态栏悬浮提示「一键补齐」：把缺少的后端进程写入 target_processes（写前自动备份），提示重启生效 */
  const fixTargets = async () => {
    const read = store.read();
    if (read.status !== "ok") return;
    const missing = findMissingTargets(read.raw);
    if (missing.length === 0) return;
    const r = store.write(withTargetsAdded(read.raw, missing));
    if (!r.ok) {
      void vscode.window.showErrorMessage(tr("ext.targetsFixFailed", { error: r.error }));
      return;
    }
    sessionPendingRestart = true;
    await refresh();
    ConfigPanel.refreshIfOpen();
    const pick = await vscode.window.showInformationMessage(
      tr("ext.targetsFixed", { names: missing.join(", ") }),
      tr("common.restartNow"),
    );
    if (pick === tr("common.restartNow")) await restart();
  };

  const restart = () => restartIde(vscode, info.exePath, tr);

  // IDE 自身 DLL：补丁守护只恢复缺失文件，插件升级后 IDE 目录里可能仍是旧 DLL（不认识新版本的页面脚本）。
  // 比对与客户端同一套 compare/update（旧文件改名保留、失败回滚）；点「更新并重启 IDE」后直接重启生效
  const ideDll = createIdeDllCheck({
    installDir: info.installDir,
    exeName: path.basename(info.exePath || "Antigravity IDE.exe"),
    payloadDll: guard.payloadDll,
    compare: compareClientDll,
    update: updateClientDll,
    state: context.globalState,
    ui: vscode.window,
    t: tr,
    log,
    onUpdated: async () => {
      sessionPendingRestart = true;
      await refresh();
      ConfigPanel.refreshIfOpen();
    },
    restart,
  });

  /** 修复补丁并引导重启；silent=true 时仅在有实际动作时提示 */
  const repair = async (silent = false) => {
    const r = guard.restore();
    if (r.ok && r.restored.length > 0) sessionPendingRestart = true;
    // 先刷新状态栏与面板再弹提示：提示会一直等待用户点击（启动期还可能直接收进通知中心），
    // 若先等提示，状态栏会在用户响应前一直空白
    await refresh();
    ConfigPanel.refreshIfOpen();
    if (!r.ok) {
      void vscode.window.showErrorMessage(tr("ext.repairFailed", { error: r.error }));
    } else if (r.restored.length > 0) {
      const pick = await vscode.window.showWarningMessage(
        tr("ext.repairRestored", { files: r.restored.join(tr("common.listSep")) }),
        tr("common.restartNow"),
        tr("common.later"),
      );
      if (pick === tr("common.restartNow")) await restart();
    } else if (!silent) {
      const s = guard.check();
      if (s.needsRestart || isPendingRestart()) {
        const pick = await vscode.window.showInformationMessage(tr("ext.repairNotLoaded"), tr("common.restartNow"));
        if (pick === tr("common.restartNow")) await restart();
      } else {
        void vscode.window.showInformationMessage(tr("ext.repairAllGood"));
      }
    }
  };

  /** 扫描本机代理：IDE http.proxy 设置由此处读取，扫描模块本身不依赖 vscode API */
  const scan = (/** @type {any} */ current) => scanLocalProxies({
    current,
    ideProxy: vscode.workspace.getConfiguration("http").get("proxy", ""),
    t: tr,
  });

  const openLogsFolder = async () => {
    // DLL 写不进安装目录（如装在 Program Files）时日志在 %TEMP%\antigravity-proxy-logs：按与日志窗口相同的候选顺序取第一个存在的目录
    const dir = candidateLogDirs(info.installDir).find((d) => fs.existsSync(d));
    if (dir) await vscode.env.openExternal(vscode.Uri.file(dir));
    else void vscode.window.showWarningMessage(tr("ext.logsNotFound", { path: info.logsDir }));
  };

  /** 完整隧道探测（命令/面板用） */
  const runTestProxy = async () => {
    const read = store.read();
    if (read.status !== "ok") {
      void vscode.window.showWarningMessage(tr("ext.testConfigBad"), tr("common.openSettings"))
        .then((p) => p && openSettings());
      return;
    }
    const proxy = Core.normalizeForm(read.raw).proxy;
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: tr("ext.testProgress", { url: `${proxy.type}://${proxy.host}:${proxy.port}` }) },
      () => probeProxy(proxy, { t: tr }),
    );
    lastReach = r;
    void refresh();
    if (r.ok) void vscode.window.showInformationMessage(tr("ext.testOk", { message: r.message, ms: r.latencyMs }));
    else void vscode.window.showWarningMessage(tr("ext.testFail", { message: r.message }), tr("common.openSettings")).then((p) => p && openSettings());
  };

  /**
   * 执行一次 Gemini / Antigravity 可用性检测。
   * 说明：三层探测（网络 / Gemini API 区域 / loadCodeAssist + Antigravity 日志证据）见 lib/geminiCheck.js。
   * @param {boolean} [silent]
   */
  const runGeminiCheck = async (silent = true) => {
    if (geminiState.checking) return geminiState.result;
    geminiState = { ...geminiState, checking: true };
    await refresh(false);
    try {
      const result = await checkGemini({ proxy: getProxy(), t: tr, appDataDir: process.env.APPDATA });
      geminiState = { checking: false, result, error: "" };
      // 同时记录 Antigravity 会话层结论与来源（agy 登录日志 / IDE 日志），便于区分"匿名 API 放行"与"账号被拒"
      const anti = result.antigravity || {};
      // cause：被拒原因的排除法诊断（ip / account / unknown），便于从日志直接看出是 IP 还是账号问题
      log(result.state === "blocked" ? "warn" : "info", `Gemini 检测完成：${result.state} · Antigravity 会话：${anti.state}（来源：${anti.source || "无"}${anti.detectedLocation ? `，检测地区 ${anti.detectedLocation}` : ""}${anti.cause ? `，原因诊断 ${anti.cause}` : ""}）`);
    } catch (e) {
      geminiState = { checking: false, result: null, error: /** @type {Error} */ (e).message || String(e) };
      log("warn", `Gemini 检测失败：${geminiState.error}`);
    }
    await refresh(false);
    if (!silent && !geminiState.result) void vscode.window.showWarningMessage(geminiState.error);
    return geminiState.result;
  };

  /** 手动切换界面语言：写 VS Code 全局设置；onDidChangeConfiguration 负责重建各视图 */
  const setLanguage = async (/** @type {string} */ lang) => {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const next = ["auto", "zh-cn", "en", "ru"].includes(lang) ? lang : "auto";
    if (cfg.get("language", "auto") === next) {
      sidebar?.relocalize();
      logView?.relocalize();
      ConfigPanel.relocalizeIfOpen();
      MonitorPanel.relocalizeIfOpen();
      return;
    }
    await cfg.update("language", next, vscode.ConfigurationTarget.Global);
  };

  /** 侧栏/命令面板共用的语言选择器 */
  const pickLanguage = async () => {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const current = cfg.get("language", "auto");
    const items = [
      { value: "auto", label: tr("lang.auto") },
      { value: "zh-cn", label: tr("lang.zh") },
      { value: "en", label: tr("lang.en") },
      { value: "ru", label: tr("lang.ru") },
    ].map((o) => ({
      label: o.label,
      description: o.value === current ? "\u2713" : "",
      value: o.value,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: tr("side2.languageTitle"),
      placeHolder: tr("side2.languageTitle"),
      matchOnDescription: false,
    });
    if (picked) await setLanguage(picked.value);
  };

  /** 头部更新图标：按当前状态检查 / 下载安装 / 重载 */
  const updateClick = async () => {
    const s = updater.getState();
    if (s.status === "available") return updater.downloadAndInstall();
    if (s.status === "installed") return vscode.commands.executeCommand("workbench.action.reloadWindow");
    if (s.status === "checking" || s.status === "downloading" || s.status === "installing") return;
    return updater.check({ manual: true });
  };

  const panelDeps = () => ({
    vscode,
    extensionUri: context.extensionUri,
    info,
    // 配置面板的「打开日志」与命令共用同一套目录查找（含 %TEMP% 回退）
    openLogsFolder,
    store,
    guard,
    isPendingRestart,
    onSaved: () => {
      sessionPendingRestart = true;
      void refresh(true);
    },
    restart,
    repair: () => repair(),
    scan,
    t: tr,
    lang: currentLang,
    languagePref: () => vscode.workspace.getConfiguration(CONFIG_SECTION).get("language", "auto"),
    setLanguage,
    // 「客户端」页签：客户端目录、独立备份目录的 ConfigStore（不与 IDE 共用 last-good-config.json）、插件内置 DLL、经确认的客户端重启
  });
  const openSettings = () => ConfigPanel.show(panelDeps());

  const openLogsWindow = () => logView?.reveal();

  /** 打开会话监控单例标签页（与侧栏摘要入口及命令面板共用） */
  const openMonitor = (/** @type {{ hostSource?: string, sessionId?: string, showRequests?: boolean } | undefined} */ opts) => MonitorPanel.show({
    vscode,
    extensionUri: context.extensionUri,
    monitorService,
    openSettings,
    openLogsWindow,
    pickLanguage,
    // G 方案监控页：用量聚合（只读）与摘要设置读写（价目 / 字段）；这三项在下方创建，openMonitor 调用时才取值
    summaryData,
    getSummaryConfig: summaryConfig,
    updateSummaryConfig,
    // 用户自定义价目（不含内置项）：价格页据此区分「内置 / 覆盖内置 / 自定义」
    getUserPrices: summaryUserPrices,
    // 语义优化用量（本机账本，IDE 与客户端共用）：概览的「语义优化」卡与热力图日详情；optimizer 在下方创建，调用时才取值
    getOptimizerUsage: (/** @type {any} */ prices) => optimizer.usageSummary({ prices, days: 140 }),
    // 「请求事件」按天索引：30 天元数据；语义优化正文仍只保留 7 天。
    getRequestsDay: (/** @type {string} */ date) => summaryData.requestsForDay(date),
    getRequestsIndex: () => summaryData.requestIndex(optimizer.requestLogDays(), optimizer.requestLogCoverage()),
    // 单轮聊天轨迹（用户输入、思考摘要、工具调用与错误）：只读本地库，助手最终回复不在库中
    getChatTurn: (/** @type {string} */ sessionId, /** @type {number} */ gen) => summaryData.turnTrace(sessionId, gen),
    // 语言服务器会话内容：用户输入与助手最终回复（本地库没有助手正文），只读回环接口并按时间匹配本轮
    getAgentState: async (/** @type {string} */ sessionId, /** @type {number|undefined} */ startMs, /** @type {number|undefined} */ endMs) => {
      const state = await AgentState.fetchAgentState({ home: require("os").homedir(), hostSource: "ide", conversationId: sessionId });
      if (!state || state.ok !== true) return state;
      const matched = AgentState.matchTurn(state.messages, startMs, endMs);
      return { ok: true, user: matched.user, reply: matched.reply, sampledAt: state.sampledAt };
    },
    requestLogDays: () => optimizer.requestLogDays(),
    requestLogList: (/** @type {string} */ date, /** @type {any} */ opts) => optimizer.requestLogList(date, { ...opts, titles: (ids) => summaryData.sessionTitles(ids) }),
    requestLogItem: (/** @type {string} */ date, /** @type {string} */ id) => optimizer.requestLogItem(date, id),
    // 当前面板只读本 IDE 来源，额度与会话绑定、历史用量统计独立。
    getHostMeta: () => {
      const meta = summaryBridge.readHostMeta("ide");
      // 读到账号即写入多账号档案（只存白名单字段与脱敏邮箱）、后台补头像，并核验切换后是否切到了目标账号
      accountService.record(meta);
      return meta;
    },
    // 多账号档案：列表（带头像 data: 图片）与清空
    getAccountArchive: () => accountService.archiveList(),
    clearAccountArchive: () => { accountArchive.clear(); },
    // 多账号切换（IDE 与客户端共用登录资料）：状态与操作；切换成功后刷新 IDE 窗口让 agy 后台用新账号重新拉起
    accountVault: accountVaultDep,
    getActivity: (id) => SessionActivity.readSessionActivity("ide", id),
    t: tr,
    lang: currentLang,
    version: extVersion,
  }, opts);

  // ---- 会话摘要位：version.dll 把注入脚本挂进 Agent 聊天页，本插件提供只读数据桥与设置读写 ----
  const summaryData = new SummaryDataMod.SummaryData();
  // 多账号档案：只存白名单字段与脱敏邮箱；IDE 与桌面客户端共用同一份本地文件
  const accountArchive = AccountArchive.createAccountArchive({ file: path.join(require("os").homedir(), ".gemini", "antigravity-proxy", "account-archive.json") });
  // 多账号切换保险库（IDE 宿主）：写入与客户端共用的登录资料后结束 agy 后台；客户端在运行时改去客户端切换
  const programsDir = path.join(process.env.LOCALAPPDATA || path.join(require("os").homedir(), "AppData", "Local"), "Programs");
  const clientInstall = () => findClientDirs({ ideInstallDir: info.installDir })[0] || path.join(programsDir, "antigravity");
  const accountVault = AccountVault.createAccountVault({ host: "ide", getClientExe: () => {
    const exe = path.join(clientInstall(), "Antigravity.exe");
    return fs.existsSync(exe) ? exe : "";
  } });
  /** 本 IDE 当前登录账号的邮箱（聊天页同源 GetUserStatus 的观测）；多来源无法确定时为空 */
  const ideEmail = () => {
    try {
      const m = summaryBridge.readHostMeta("ide");
      return String(m?.account?.email || (Array.isArray(m?.accounts) && m.accounts.length === 1 ? m.accounts[0].email : "") || "");
    } catch { return ""; }
  };
  // 账号服务：与桌面端同一份编排（档案 + 保险库 + 头像缓存 + 浏览器添加账号）；联网走插件代理设置
  const accountService = AccountService.createAccountService({ archive: accountArchive, vault: accountVault, home: require("os").homedir(),
    currentEmail: ideEmail, readMeta: () => summaryBridge.readHostMeta("ide"), request: HttpClient.request, getProxy,
    // client secret 运行时从本 IDE 的 out/main.js 或客户端语言服务器读取，不写进插件
    secretSources: () => ({ ideMain: [path.join(vscode.env.appRoot, "out", "main.js")], lsExe: [path.join(clientInstall(), "resources", "bin", "language_server.exe")] }),
    // 账号额度刷新日志：与客户端写同一个文件（%LOCALAPPDATA%\antigravity-proxy\logs\account-refresh.log），行内标「IDE」
    logFile: path.join(path.dirname(programsDir), "antigravity-proxy", "logs", "account-refresh.log"), logTag: "IDE" });
  context.subscriptions.push({ dispose: () => accountService.dispose() });
  /** 侧栏账号卡：当前账号（名字、套餐、头像、两项周限）+ 保险库状态；操作后回推最新视图 */
  const accountSidebar = {
    view: async () => {
      const vault = await accountService.status();
      const me = AccountService.currentCard(summaryBridge.readHostMeta("ide"));
      return { me: me ? { ...me, avatar: vault.currentAvatar || "" } : null, vault };
    },
    action: async (/** @type {string} */ action, /** @type {string} */ id) => {
      const out = await accountVaultDep.action(action, id);
      return { ...(await accountSidebar.view()), result: out.result };
    },
  };
  /** 账号页 / 侧栏共用的保险库入口；IDE 切换成功（资料已写入、agy 已结束）后稍等刷新窗口 */
  const accountVaultDep = {
    status: () => accountService.status(),
    action: async (/** @type {string} */ action, /** @type {string} */ id) => {
      const out = await accountService.action(action, id);
      if (action === "switch" && out.result?.ok && out.result.reload) {
        log("info", "账号切换：登录资料已写入，刷新窗口以重新拉起 agy 后台");
        setTimeout(() => { void vscode.commands.executeCommand("workbench.action.reloadWindow"); }, 1500);
      }
      return out;
    },
  };
  // 模型价目同步：缓存放在插件全局存储；到期才联网（每天至多成功一次），只取官方价目；关闭 priceSync 后不联网，失败静默
  const priceSyncFile = path.join(context.globalStorageUri.fsPath, "price-sync.json");
  const syncPrices = async () => {
    try {
      if (!vscode.workspace.getConfiguration(`${CONFIG_SECTION}.summary`).get("priceSync", true)) return;
      await PriceSync.syncIfDue({ file: priceSyncFile, fetcher: HttpClient.request, proxy: getProxy() });
    } catch { /* 同步失败不影响摘要，继续使用缓存或内置价目 */ }
  };
  // 启动后由 startupTimers 首次检查，之后每小时检查一次是否到期（到期才联网）
  const priceTimer = setInterval(() => void syncPrices(), 3600000);
  context.subscriptions.push({ dispose: () => clearInterval(priceTimer) });
  /** 用户自定义价目（不含内置项）：监控页价格页据此区分「内置 / 覆盖内置 / 自定义」；监控面板与数据桥共用这一个读取入口 */
  const summaryUserPrices = () => SummaryCore.sanitizeUserPrices(vscode.workspace.getConfiguration(`${CONFIG_SECTION}.summary`).get("prices", {}));
  /** 读取并校验摘要设置（字段、风格、单位、价目），附带当前界面语言 */
  const summaryConfig = () => {
    const c = vscode.workspace.getConfiguration(`${CONFIG_SECTION}.summary`);
    const cfg = SummaryCore.sanitizeConfig({
      enabled: c.get("enabled", true),
      style: c.get("style", "a"),
      unit: c.get("unit", "cn"),
      titleFields: c.get("titleFields"),
      usageFields: c.get("usageFields"),
      prices: c.get("prices", {}),
      // 联网同步价目：开关默认开启；这里只读本地缓存，联网由 syncPrices 负责
      priceSync: c.get("priceSync", true),
      syncedPrices: PriceSync.loadPrices(priceSyncFile),
    });
    // 只投递 IDE 自己的键，客户端旧配置由桌面插件在首次启动时自行迁移。
    const { enabled, style, unit, titleFields, usageFields, prices } = cfg;
    return { enabled, style, unit, titleFields, usageFields, prices, lang: SummaryCore.resolveLang(currentLang()) };
  };
  /** 面板里的自定义写回用户全局设置；写入前再次校验，未知字段一律丢弃；改回默认值时删除该项，保持 settings.json 干净 */
  const updateSummaryConfig = async (/** @type {any} */ patch) => {
    const c = vscode.workspace.getConfiguration(`${CONFIG_SECTION}.summary`);
    const target = vscode.ConfigurationTarget.Global;
    const defaults = SummaryCore.sanitizeConfig({});
    const same = (/** @type {any} */ x, /** @type {any} */ y) => JSON.stringify(x) === JSON.stringify(y);
    const put = (/** @type {string} */ key, /** @type {any} */ value, /** @type {any} */ def) => c.update(key, same(value, def) ? undefined : value, target);
    // 摘要位总开关：只接受布尔值；与默认值（true）相同时删除该项
    if (typeof patch.enabled === "boolean") await put("enabled", patch.enabled, defaults.enabled);
    if (patch.style !== undefined && SummaryCore.STYLES.includes(patch.style)) await put("style", patch.style, defaults.style);
    if (patch.unit !== undefined && SummaryCore.UNITS.includes(patch.unit)) await put("unit", patch.unit, defaults.unit);
    if (patch.titleFields) await put("titleFields", SummaryCore.serializeFields(SummaryCore.sanitizeFields("title", patch.titleFields)), SummaryCore.serializeFields(defaults.titleFields));
    if (patch.usageFields) await put("usageFields", SummaryCore.serializeFields(SummaryCore.sanitizeFields("usage", patch.usageFields)), SummaryCore.serializeFields(defaults.usageFields));
    // 价目：只写用户自定义项（内置默认价目不落盘）；写入前再校验一次，与默认值 {} 相同时删除该项，保持 settings.json 干净
    if (patch.prices && typeof patch.prices === "object") await put("prices", SummaryCore.sanitizeUserPrices(patch.prices), {});
  };
  /** 注入脚本路径：打包后在 media/，仓库内开发时 summary-core.js 位于 resources/shared/ */
  const summaryScripts = () => {
    const packagedCore = path.join(context.extensionPath, "media", "summary-core.js");
    const core = fs.existsSync(packagedCore) ? packagedCore : path.join(context.extensionPath, "..", "shared", "summary-core.js");
    // 账号信息白名单核心：与 summary-core 同源，页面在 core 之后、page 之前加载（旧版钩子会按固定文件名重排）
    const packagedAccount = path.join(context.extensionPath, "media", "account-core.js");
    const accountCore = fs.existsSync(packagedAccount) ? packagedAccount : path.join(context.extensionPath, "..", "shared", "account-core.js");
    // 第三个为提示词优化页面（主进程钩子按“存在才加载”处理，旧版 DLL 只认前两个、忽略它）
    // 第四个为输入框动画皮肤，同样由钩子按“存在才加载”处理
    return [core, accountCore, path.join(context.extensionPath, "media", "summary-page.js"), path.join(context.extensionPath, "media", "prompt-optimizer-page.js"), path.join(context.extensionPath, "media", "input-skins.js")];
  };
  // 提示词优化服务：两端共用 ~/.gemini/antigravity-proxy/prompt-optimizer.json；
  // “跟随代理配置”取 config.json 的代理；项目路径的最后兜底是当前窗口工作区（先活动编辑器所在文件夹，再其余文件夹）
  const optimizer = PromptOptimizerCore.createOptimizerService({
    request: HttpClient.request,
    probeProxy: (p, o) => probeProxy(p, { ...o, t: tr }),
    getFollowProxy: getProxy,
    getFallbackRoots: () => {
      const editor = vscode.window.activeTextEditor;
      const active = editor ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : undefined;
      const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
      return active && active.uri.scheme === "file" ? [active.uri.fsPath, ...folders] : folders;
    },
    log,
    // 用量账本的来源：IDE 扩展宿主发起的优化记为 ide（会话概览据此区分 IDE / 客户端）
    source: "ide",
    // 优化历史：写在 IDE 安装目录的 DLL 日志目录（与 DLL 的 Logger 同一规则：写不进时退到 %TEMP%\antigravity-proxy-logs）；
    // 「历史优化」页同时读取客户端安装目录下的历史（找得到客户端时）
    historyDirs: {
      own: () => [path.join(info.logsDir, "prompt-optimizer"), path.join(require("os").tmpdir(), "antigravity-proxy-logs", "prompt-optimizer")],
      peer: () => findClientDirs({ ideInstallDir: info.installDir }).slice(0, 1).map((d) => path.join(d, "logs", "prompt-optimizer")),
    },
    openPath: (dir) => vscode.env.openExternal(vscode.Uri.file(dir)),
    // 礼物活动的领取链接（服务层已校验为 https）
    openUrl: (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
  });
  // 联网自检与修复（IDE）：诊断安装目录的 version.dll（含本进程是否已加载）/ config.json / 本机代理；
  // DLL 缺失时从插件内置载荷恢复；写配置后标记待重启并刷新状态栏与配置面板
  const netDoctor = createNetDoctor({
    target: "ide",
    getDir: () => info.installDir,
    getStore: () => store,
    dllLoaded: () => guard.check().dllLoaded,
    repairDll: async () => {
      const r = guard.restore();
      if (r.ok && r.restored.length > 0) sessionPendingRestart = true;
      await refresh();
      ConfigPanel.refreshIfOpen();
      return r.ok ? { ok: true } : { ok: false, reason: r.error };
    },
    // 扫描时带上 IDE 的 http.proxy 设置作为候选来源
    scan: (o) => scanLocalProxies({ ...o, ideProxy: vscode.workspace.getConfiguration("http").get("proxy", "") }),
    onWritten: () => {
      sessionPendingRestart = true;
      void refresh();
      ConfigPanel.refreshIfOpen();
    },
    // 重启会退出 IDE：先回应页面，稍后再执行（重启器启动失败时 restartIde 自行提示且不退出 IDE）
    restart: async () => {
      setTimeout(() => void restart(), 400);
      return { ok: true };
    },
  });
  const summaryBridge = new SummaryBridge({
    data: summaryData,
    host: "ide",
    netDoctor,
    optimizer,
    getActivity: (id) => SessionActivity.readSessionActivity("ide", id),
    getConfig: summaryConfig,
    updateConfig: updateSummaryConfig,
    // 两端复用计算逻辑，分别使用自己的数据桥与价目。
    getUsage: () => buildUsageView({ summaryData, getSummaryConfig: summaryConfig, getUserPrices: summaryUserPrices }),
    scripts: summaryScripts(),
    log,
    onAction: async ({ type, id }) => {
      // 桌面动作不进入 IDE。多 IDE 窗口时仅获得焦点的一端导航。
      if (!vscode.window.state.focused) return { handled: false };
      if (type === "openMonitor") {
        // IDE 的 Agent 会话可能落在桌面端数据目录，按会话 ID 在候选里找到真实来源再绑定，避免监控页显示“已失联”
        const cand = id ? monitorService.refreshSessions().find((x) => String(x.sessionId).toLowerCase() === id.toLowerCase()) : undefined;
        openMonitor(id ? { hostSource: cand ? cand.hostSource : "ide", sessionId: id } : undefined);
      } else if (type === "openPrices") {
        await vscode.commands.executeCommand("workbench.action.openSettings", `${CONFIG_SECTION}.summary.prices`);
      } else if (type === "openProxy") {
        // 联网自检浮窗：打开代理配置面板
        await vscode.commands.executeCommand(`${CONFIG_SECTION}.openSettings`);
      } else {
        await vscode.commands.executeCommand("workbench.action.openSettings", `${CONFIG_SECTION}.summary`);
      }
      return { handled: true };
    },
  });
  /** 按设置启停数据桥（会话摘要或提示词优化任一开启即启动）；登记文件每分钟刷新一次，防止被清理后页面找不到数据源 */
  let summaryRegistryTimer;
  const syncSummaryBridge = () => {
    // 摘要关闭而优化开启时桥照常运行：摘要页面读到 enabled=false 会自行隐藏，优化页面不受影响
    if (summaryConfig().enabled || optimizer.isEnabled()) {
      void summaryBridge.start().catch((e) => log("warn", `会话摘要数据桥启动失败：${String(e && e.message || e)}`));
      if (!summaryRegistryTimer) {
        summaryRegistryTimer = setInterval(() => { if (summaryBridge.server) summaryBridge.writeRegistry(); }, 60000);
        if (typeof summaryRegistryTimer.unref === "function") summaryRegistryTimer.unref();
      }
    } else {
      summaryBridge.dispose();
      if (summaryRegistryTimer) clearInterval(summaryRegistryTimer);
      summaryRegistryTimer = undefined;
    }
  };
  syncSummaryBridge();
  context.subscriptions.push({
    dispose: () => {
      if (summaryRegistryTimer) clearInterval(summaryRegistryTimer);
      summaryBridge.dispose();
    },
  });

  // 客户端翻译的常驻登记：IDE 退出后仍可加载词典，与独立的桌面摘要桥无关。
  // 保留旧 client-hook.json 供桌面首次迁移；此后翻译登记不再携带任何摘要配置。
  const clientHookFile = path.join(require("os").homedir(), ".gemini", "antigravity-proxy", "client-i18n-hook.json");
  const writeClientHookRegistry = () => {
    try {
      const shared = i18nSharedDir();
      const body = {
        v: 1,
        updatedAt: Date.now(),
        i18n: { core: path.join(shared, "i18n-engine-core.js"), engine: path.join(shared, "dom-translator.js"), dictDir: path.join(shared, "i18n-dict") },
      };
      fs.mkdirSync(path.dirname(clientHookFile), { recursive: true });
      const tmp = `${clientHookFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(body), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, clientHookFile);
    } catch (e) {
      log("warn", `写入桌面客户端钩子登记失败：${String((e && e.message) || e)}`);
    }
  };

  // ---- 桌面客户端界面翻译默认跟随界面语言：中文 → zh-cn，俄文 → ru，其余 → off；DLL 钩子在客户端打开时读取该偏好 ----
  const I18N_AUTO_KEY = "antigravityProxy.client.i18nAutoLang";
  const syncClientI18nPref = () => {
    try {
      const lang = currentLang();
      const want = lang === "zh-cn" || lang === "ru" ? lang : "off";
      const prev = context.globalState.get(I18N_AUTO_KEY);
      // 只在“按界面语言解析出的结果”发生变化时写入：用户手动执行“停止桌面界面翻译”后，不会在下次激活时被覆盖回去
      if (prev === want) return;
      void context.globalState.update(I18N_AUTO_KEY, want);
      // 首次记录且解析为 off 时不动已有偏好（用户可能早先手动选过中/俄文翻译）
      if (want === "off" && prev === undefined) return;
      require(path.join(i18nSharedDir(), "i18n-pref.js")).writePref(want);
      log("info", `桌面客户端界面翻译偏好已按界面语言设为 ${want}`);
    } catch (e) {
      log("warn", `同步桌面客户端界面翻译偏好失败：${String((e && e.message) || e)}`);
    }
  };
  writeClientHookRegistry();
  syncClientI18nPref();

  /** 外部编辑器 ACP 代理向导：命令面板、侧栏按钮与启动提示共用同一套依赖 */
  const acpDeps = () => ({ vscode, context, guard, t: tr, log });
  const setupAcp = () => runAcpSetup(acpDeps());

  // ---- 桌面客户端补丁（Antigravity.exe）：与 IDE 是两个独立安装目录，各自需要 version.dll + config.json ----
  // 客户端缺补丁时，后端 language_server.exe 会裸直连 Google，表现为 loadCodeAssist 超时（context deadline exceeded）。
  const CLIENT_NEVER_ASK_KEY = "antigravityProxy.client.neverAsk";
  /** 记录每个客户端目录上次提示过的“缺失文件”：同一缺失状态只提示一次；补齐后清除，下次再被自动更新清空时可再次提示 */
  const clientPrompted = new Map();
  let clientChecking = false;

  /** 记录每个客户端目录上次提示过的 DLL 差异（目录 → 内置 DLL 哈希）：同一差异只提示一次；差异消失后清除，下次再出现可再次提示 */
  const clientDllPrompted = new Map();

  /**
   * 比对客户端 version.dll 与插件内置 DLL，不同时提示；只有点击“更新 DLL”才替换（旧 DLL 改名保留，不结束任何进程，下次启动客户端后生效）。
   * 哈希不同不等于客户端版本更旧（也可能是用户自己的 DLL），所以提示文案保持中性。
   * @param {string} dir 客户端目录
   * @param {boolean} manual 命令触发时总是提示；启动/定时触发时同一差异只提示一次
   */
  const checkClientDll = async (dir, manual) => {
    const dirKey = dir.toLowerCase();
    const cmp = compareClientDll(dir, guard.payloadDll);
    if (cmp.status !== "different") { clientDllPrompted.delete(dirKey); return; }
    const diffKey = cmp.payloadSha || "";
    if (!manual && clientDllPrompted.get(dirKey) === diffKey) return;
    clientDllPrompted.set(dirKey, diffKey);
    log("info", `桌面客户端 DLL 与插件内置版本不同：${dir}`);
    const update = tr("client.updateDll");
    const pick = await vscode.window.showWarningMessage(tr("client.dllDiffers"), update, tr("common.later"));
    if (pick !== update) return;
    const r = updateClientDll(dir, guard.payloadDll, tr);
    if (!r.ok) { reportClientDeployFailure(r); return; }
    log("info", `桌面客户端 DLL 已更新：${dir}${r.backupPath ? `（旧文件：${r.backupPath}）` : ""}`);
    if (r.changed) {
      // DLL 已更换：给出「重启客户端」按钮，点击后复用桌面入口的重启流程（先模态确认，只请求正常关闭，不强杀；取消则什么都不动）
      const restartLabel = tr("client.hubRestart");
      void vscode.window.showInformationMessage(tr("client.dllUpdated"), restartLabel).then((choice) => { if (choice === restartLabel) void desktopHub.restart(); });
    } else {
      void vscode.window.showInformationMessage(tr("client.dllUpToDate"));
    }
  };

  /** 复制来源：DLL 优先插件内置副本，其次 IDE 目录；config 优先 IDE 目录（沿用用户端口与规则），其次内置默认模板 */
  const clientPatchSources = () => ({
    dll: [guard.payloadDll, info.dllPath],
    config: [info.configPath, guard.payloadConfig],
  });

  /** @param {{ reason: string, error?: string }} r */
  const reportClientDeployFailure = (r) => {
    const message = r.reason === "noDllSource" || r.reason === "noConfigSource"
      ? tr("client.noSource")
      : r.reason === "archMismatch"
        ? tr("client.archMismatch", { detail: r.error || "" })
        : tr("client.deployFailed", { error: r.error || r.reason });
    log("warn", `客户端补丁复制失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
    void vscode.window.showErrorMessage(message);
  };

  /**
   * 检测桌面客户端补丁，缺失时提示一键复制（只复制缺失文件，不覆盖已有文件，不结束任何进程）。
   * manual=true：命令触发，总是给出结果反馈；manual=false：启动/定时触发，尊重设置与“不再提示”，同一缺失状态只提示一次。
   * @param {boolean} [manual]
   */
  const runClientPatchCheck = async (manual = false) => {
    if (clientChecking) return;
    if (!manual) {
      if (!vscode.workspace.getConfiguration(CONFIG_SECTION).get("client.detectOnStartup", true)) return;
      if (context.globalState.get(CLIENT_NEVER_ASK_KEY)) return;
    }
    clientChecking = true;
    try {
      const dirs = findClientDirs({ ideInstallDir: info.installDir });
      if (dirs.length === 0) {
        if (manual) void vscode.window.showInformationMessage(tr("client.notFound"));
        return;
      }
      for (const dir of dirs) {
        const status = checkClientPatch(dir);
        const dirKey = dir.toLowerCase();
        const missingKey = status.missing.join(",");
        if (!status.needsPatch) {
          clientPrompted.delete(dirKey);
          // 补丁文件齐全时再比对 DLL；提示不 await，避免一条没人点的通知堵住后续复检
          void checkClientDll(dir, manual);
          if (manual) void vscode.window.showInformationMessage(tr("client.allGood"));
          continue;
        }
        if (!manual && clientPrompted.get(dirKey) === missingKey) continue;
        clientPrompted.set(dirKey, missingKey);
        log("warn", `桌面客户端补丁缺失：${dir}（${missingKey}）`);
        // 提示不 await：没人点的通知（收进通知中心 / 勿扰）不能一直占着检测锁，否则手动检测没反应、定时复检也停了
        void promptClientPatch(dir, status.missing);
      }
    } catch (e) {
      log("warn", `桌面客户端补丁检测失败：${/** @type {Error} */ (e).message || String(e)}`);
    } finally {
      clientChecking = false;
    }
  };

  /** 缺补丁提示与用户选择的处理（在检测锁之外进行） @param {string} dir @param {string[]} missing */
  const promptClientPatch = async (dir, missing) => {
    try {
      const pick = await vscode.window.showWarningMessage(
        tr("client.patchMissing", { files: missing.join(tr("common.listSep")) }),
        tr("client.copyPatch"),
        tr("common.later"),
        tr("client.neverAsk"),
      );
      if (pick === tr("client.neverAsk")) {
        await context.globalState.update(CLIENT_NEVER_ASK_KEY, true);
        return;
      }
      if (pick !== tr("client.copyPatch")) return;
      const r = deployClientPatch(dir, clientPatchSources(), tr);
      if (r.ok) {
        log("info", `桌面客户端补丁已复制：${r.restored.join(", ")} → ${dir}`);
        void vscode.window.showInformationMessage(tr("client.deployed", { files: r.restored.join(tr("common.listSep")), dir }));
      } else {
        reportClientDeployFailure(r);
      }
    } catch (e) {
      log("warn", `桌面客户端补丁处理失败：${/** @type {Error} */ (e).message || String(e)}`);
    }
  };

  // 桌面监控插件与原生补丁分别检测，UI 和安装提示使用同一份插件状态。
  const desktopPluginSrc = () => vscode.Uri.joinPath(context.extensionUri, "payload", "desktop-plugin").fsPath;
  const desktopHub = createDesktopHub({
    vscode, context, ideInstallDir: info.installDir, srcDir: desktopPluginSrc(), t: tr, log,
    publish: (settings) => sidebar?.post({ type: "settings", settings }),
  });

  // ---- 桌面界面翻译（中/俄）的 CDP 兜底通道：客户端经快捷方式带调试端口启动时由守护注入词典；默认通道是客户端目录里的 DLL 钩子（打开客户端即按界面语言自动翻译） ----
  const I18N_LANG_KEY = "antigravityProxy.client.i18nLang";
  const i18nHost = createI18nHost({
    userDataDir: desktopUserDataDir(),
    persistPref: true,
    collect: () => Boolean(vscode.workspace.getConfiguration(CONFIG_SECTION).get("client.i18nCollect", false)),
    log,
  });
  context.subscriptions.push({ dispose: () => void i18nHost.stop() });

  /** 选择翻译语言：显式参数优先；侧栏按钮在界面语言为中/俄时直接沿用，其余情况弹出选择 */
  const pickI18nLang = async (/** @type {string | undefined} */ explicit, /** @type {boolean} */ forcePick) => {
    if (explicit === "zh-cn" || explicit === "ru") return explicit;
    const cur = currentLang();
    if (!forcePick && (cur === "zh-cn" || cur === "ru")) return cur;
    const pick = await vscode.window.showQuickPick(
      [{ label: tr("client.i18nLangZh"), lang: "zh-cn" }, { label: tr("client.i18nLangRu"), lang: "ru" }],
      { title: tr("client.i18nPickTitle") },
    );
    return pick ? pick.lang : "";
  };

  /** 停止翻译守护并把页面还原为英文，同时清除“自动附加”偏好 */
  const stopDesktopI18n = async () => {
    await i18nHost.setLang("off");
    await context.globalState.update(I18N_LANG_KEY, "off");
    void vscode.window.showInformationMessage(tr("client.i18nStopped"));
  };

  // ---- 桌面快捷方式：追加调试端口参数，使直接点击快捷方式也能被翻译守护附加；写入前列清单并经用户确认，可一键恢复 ----
  const shortcutName = (/** @type {string} */ p) => String(p).split(/[\\/]/).pop() || String(p);

  /** 桌面插件已安装时，经确认后启用其界面翻译 Sidecar（只合并 config.json 中本插件的一项，修改前备份）；未安装则提示先安装 */
  const ensureI18nSidecar = async () => {
    if (isSidecarEnabled()) return;
    const state = await detectDesktopPlugin();
    if (!state.installed) {
      void vscode.window.showInformationMessage(tr("client.sidecarNeedPlugin"));
      return;
    }
    const apply = tr("client.sidecarApply");
    const pick = await vscode.window.showWarningMessage(tr("client.sidecarConfirm"), { modal: true }, apply);
    if (pick !== apply) return;
    const r = enableSidecar();
    if (r.ok) {
      log("info", "已启用桌面界面翻译 Sidecar");
      void vscode.window.showInformationMessage(tr("client.sidecarEnabled"));
    } else {
      log("warn", `启用 Sidecar 失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
      void vscode.window.showErrorMessage(tr("client.sidecarFailed", { error: r.error || r.reason }));
    }
  };

  /** 选语言 → 预览将改写的快捷方式 → 用户确认 → 写入（桌面缺快捷方式时一并生成）→ 启动翻译守护 */
  const enableDesktopShortcuts = async () => {
    try {
      const dirs = findClientDirs({ ideInstallDir: info.installDir });
      if (dirs.length === 0) {
        void vscode.window.showInformationMessage(tr("client.notFound"));
        return;
      }
      const clientDir = dirs[0];
      const p = await previewShortcuts({ clientDir });
      if (!p.ok) {
        void vscode.window.showErrorMessage(tr("client.shortcutFailed", { error: p.error || p.reason }));
        return;
      }
      const lang = await pickI18nLang(undefined, false);
      if (!lang) return;
      if (p.toPatch.length > 0 || p.needCreate) {
        const list = p.toPatch.map((i) => shortcutName(i.path)).join(tr("common.listSep")) || "—";
        const extra = p.needCreate ? tr("client.shortcutCreateExtra") : "";
        const apply = tr("client.shortcutApply");
        const pick = await vscode.window.showWarningMessage(tr("client.shortcutConfirm", { list, extra }), { modal: true }, apply);
        if (pick !== apply) return;
        const r = await enableShortcuts({ clientDir, createIfMissing: true });
        if (!r.ok) {
          log("warn", `快捷方式写入失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
          void vscode.window.showErrorMessage(tr("client.shortcutFailed", { error: r.error || r.reason }));
          return;
        }
        await ensureI18nSidecar();
        log("info", `已给 ${r.patched.length} 个快捷方式追加调试端口参数${r.created ? `，并在桌面生成 ${r.created}` : ""}`);
        void vscode.window.showInformationMessage(tr("client.shortcutDone", { count: r.patched.length }) + (r.created ? ` ${tr("client.shortcutCreated", { path: r.created })}` : ""));
      } else {
        void vscode.window.showInformationMessage(tr("client.shortcutAllSet"));
        await ensureI18nSidecar();
      }
      await context.globalState.update(I18N_LANG_KEY, lang);
      await i18nHost.setLang(lang);
    } catch (e) {
      log("warn", `启用桌面快捷方式翻译异常：${/** @type {Error} */ (e).message || String(e)}`);
    }
  };

  /** 恢复：只移除本插件追加的参数，只删除本插件生成的快捷方式 */
  const restoreDesktopShortcuts = async () => {
    try {
      const dirs = findClientDirs({ ideInstallDir: info.installDir });
      if (dirs.length === 0) {
        void vscode.window.showInformationMessage(tr("client.notFound"));
        return;
      }
      const r = await restoreShortcuts({ clientDir: dirs[0] });
      if (!r.ok) {
        log("warn", `快捷方式恢复失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
        void vscode.window.showErrorMessage(tr("client.shortcutFailed", { error: r.error || r.reason }));
        return;
      }
      const sc = disableSidecar();
      if (sc.ok && sc.changed) log("info", "已移除桌面界面翻译 Sidecar 的启用项");
      void vscode.window.showInformationMessage(tr("client.shortcutRestored", { restored: r.restored.length, removed: r.removed.length }));
    } catch (e) {
      log("warn", `恢复桌面快捷方式异常：${/** @type {Error} */ (e).message || String(e)}`);
    }
  };

  // ---- PowerShell 7 安装：agy 终端优先使用 pwsh；打开终端后缺失时提示一次，也可由命令 / 侧栏按钮主动安装 ----
  const PWSH_NEVER_KEY = "antigravityProxy.pwshOfferDisabled";
  let pwshInstalling = false;
  let pwshOffered = false;

  /** PowerShell 7 探测（只读，沿用 agy 终端的 shell 探测顺序）：侧栏据此把「安装 PowerShell 7」显示成「✅已安装」并禁用 */
  const pwshSettings = () => {
    const found = detectShell();
    const ok = Boolean(found && found.kind === "pwsh");
    return { pwshInstalled: ok, pwshPath: ok && found ? found.path : "" };
  };

  /** 下载镜像：与插件更新共用 update.mirrors，未设置时回退默认镜像 */
  const pwshMirrors = () => {
    const m = vscode.workspace.getConfiguration(CONFIG_SECTION).get("update.mirrors");
    return Array.isArray(m) && m.length > 0 ? m.map(String) : [...DEFAULT_MIRRORS];
  };

  /** 下载 → 校验 SHA256 → 提权运行 msiexec；同一时间只允许一个安装在跑 */
  const runInstallPwsh = async () => {
    if (pwshInstalling) {
      void vscode.window.showInformationMessage(tr("pwsh.busy"));
      return;
    }
    const present = detectShell();
    if (present && present.kind === "pwsh") {
      void vscode.window.showInformationMessage(tr("pwsh.present", { path: present.path }));
      return;
    }
    pwshInstalling = true;
    try {
      const r = /** @type {any} */ (await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: tr("pwsh.install"), cancellable: false },
        (progress) => installPwsh({
          proxy: getProxy(),
          mirrors: pwshMirrors(),
          onStage: (stage, data) => {
            const d = data || {};
            if (stage === "source") { log("info", `PowerShell 7 下载源：${d.label}`); return; }
            const key = stage === "find" ? "pwsh.stageFind" : stage === "download" ? "pwsh.stageDownload" : "pwsh.stageInstall";
            progress.report({ message: tr(key, { tag: d.tag || "" }) });
            log("info", `PowerShell 7 安装阶段：${stage}${d.tag ? `（${d.tag}）` : ""}`);
          },
        }),
      ));
      if (r.ok) {
        log("info", `PowerShell 7 已安装：${r.tag}${r.reboot ? "（Windows 要求重启）" : ""}`);
        void vscode.window.showInformationMessage(tr(r.reboot ? "pwsh.doneReboot" : "pwsh.done", { tag: r.tag }));
        return;
      }
      log("warn", `PowerShell 7 安装未完成：${r.reason}${r.error ? `（${r.error}）` : ""}`);
      const text = tr(`pwsh.err.${r.reason}`, { error: r.error || r.reason });
      if (r.reason === "cancelled") void vscode.window.showInformationMessage(text);
      else void vscode.window.showErrorMessage(text);
    } catch (e) {
      const msg = /** @type {Error} */ (e).message || String(e);
      log("warn", `PowerShell 7 安装异常：${msg}`);
      void vscode.window.showErrorMessage(tr("pwsh.err.failed", { error: msg }));
    } finally {
      pwshInstalling = false;
      // 安装结束（无论成败）都重新探测一次并推给侧栏，按钮状态以磁盘上的实际结果为准
      sidebar?.post({ type: "settings", settings: pwshSettings() });
    }
  };

  /** 打开 agy 终端后若不是 PS7，每个会话最多提示一次；选“不再提示”后写入全局状态不再出现 */
  const offerPwsh = async (/** @type {string} */ shellName) => {
    if (pwshOffered || context.globalState.get(PWSH_NEVER_KEY)) return;
    pwshOffered = true;
    const install = tr("pwsh.btnInstall");
    const later = tr("pwsh.btnLater");
    const never = tr("pwsh.btnNever");
    const pick = await vscode.window.showInformationMessage(tr("pwsh.offer", { shell: shellName }), install, later, never);
    if (pick === install) await runInstallPwsh();
    else if (pick === never) await context.globalState.update(PWSH_NEVER_KEY, true);
  };

  // ---- 带代理的 agy 终端：代理只通过终端级环境变量生效，不写 $PROFILE、不改系统环境 ----
  /** @param {string} [mode] "external" = 系统独立终端窗口；其它 = 插件内（IDE 集成）终端 */
  const openAgy = (mode) => {
    const launch = prepareAgyLaunch({ proxy: getProxy() });
    if (!launch.ok) {
      void vscode.window.showWarningMessage(launch.reason === "noProxy" ? tr("agy.noProxy") : tr("agy.noAgy"));
      return;
    }
    // 起始目录：有项目时以项目为准（先当前编辑器所在的工作区文件夹，再第一个工作区文件夹）；没有项目才回退用户主目录并提示
    const activeEditor = vscode.window.activeTextEditor;
    const activeFolder = activeEditor ? vscode.workspace.getWorkspaceFolder(activeEditor.document.uri) : undefined;
    const cwd = resolveAgyCwd({
      active: activeFolder && activeFolder.uri.scheme === "file" ? activeFolder.uri.fsPath : "",
      folders: (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath),
      home: require("os").homedir(),
    });
    if (cwd.dir) Object.assign(launch, { cwd: cwd.dir });
    log("info", "agy 终端起始目录：" + (cwd.dir || "（沿用默认）") + "（来源：" + cwd.source + "）");
    if (cwd.source === "home") void vscode.window.showWarningMessage(tr("agy.cwdHome", { dir: cwd.dir }));
    if (mode === "external") {
      // 外部终端：新开系统窗口，临时代理只注入这个窗口；失败只提示，不偷偷改用内置终端
      void openAgyExternal(launch).then((r) => { if (!r.ok) void vscode.window.showWarningMessage(tr("agy.externalFailed", { error: r.error || "" })); });
    } else {
      openAgyTerminal(vscode, launch);
    }
    // shell 为空（一个都没探测到）时终端直接运行 agy.exe
    const shellName = launch.shell ? path.basename(launch.shell.path) : "agy.exe";
    log("info", `已打开 agy 终端（${shellName}）：${launch.agyPath}（临时代理 ${launch.proxyUrl}）`);
    void vscode.window.showInformationMessage(tr(mode === "external" ? "agy.openedExternal" : "agy.opened", { shell: shellName, proxy: launch.proxyUrl }));
    // 终端不是 PowerShell 7 时提示一次安装：不阻塞终端打开，选“安装”才会下载并弹出提权窗口
    if (!launch.shell || launch.shell.kind !== "pwsh") void offerPwsh(shellName).catch(() => {});
  };

  /** 侧边栏动作表：webview 只发 action 名称，具体行为都在宿主侧 */
  const sidebarActions = {
    openMonitor: () => openMonitor(),
    // 兼容旧侧栏发来的动作名，但不再代客户端安装、启用或重启插件。
    desktopMonitorAction: () => desktopHub.refresh(),
    refreshDesktopMonitor: () => desktopHub.refresh(),
    // 侧栏“打开 agy 终端临时代理”按钮（原“翻译界面启动桌面客户端”已并入客户端默认行为）
    openAgyTerminal: (/** @type {string} */ mode) => openAgy(mode),
    installPwsh: runInstallPwsh,
    enableDesktopShortcuts,
    openSettings,
    scanProxy: () => ConfigPanel.show(panelDeps(), { intent: "scan" }),
    testProxy: runTestProxy,
    repairPatch: () => repair(),
    restartIde: restart,
    openLogs: openLogsFolder,
    openLogWindow: openLogsWindow,
    refreshIp: () => ipInfo.get({ force: true }),
    checkGemini: () => runGeminiCheck(false),
    checkUpdate: () => updater.check({ manual: true }),
    applyUpdate: () => updater.downloadAndInstall(),
    updateClick,
    pickLanguage,
    reloadWindow: () => vscode.commands.executeCommand("workbench.action.reloadWindow"),
    refreshLogs: () => logService.rescan(),
    setupAcp,
    // 疑似账号关联地区导致资格被拒时，打开 Google 官方的关联地区更改表单（固定 URL，不接受 webview 传入）
    openCountryAssociation: () => vscode.env.openExternal(vscode.Uri.parse("https://policies.google.com/country-association-form")),
  };

  const getSettings = () => {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    return {
      geminiIntervalSeconds: Number(cfg.get("gemini.intervalSeconds", 300)),
      egressIntervalSeconds: Number(cfg.get("egress.refreshIntervalSeconds", 1800)),
      statusProbeSeconds: Number(cfg.get("statusBar.probeIntervalSeconds", 60)),
      monitorPollSeconds: Number(cfg.get("monitor.pollIntervalSeconds", 5)),
      ...desktopHub.settings(),
      ...pwshSettings(),
      language: currentLang(),
      languagePref: cfg.get("language", "auto"),
    };
  };

  // ---- 左侧栏（WebviewView）与日志窗口（底部面板 WebviewView） ----
  sidebar = new ProxySidebarProvider({
    vscode,
    extensionUri: context.extensionUri,
    logService,
    monitorService,
    t: tr,
    lang: currentLang,
    version: extVersion,
    getSettings,
    actions: sidebarActions,
    openActiveSession: (c) => openMonitor({ hostSource: c.hostSource, sessionId: c.sessionId, showRequests: true }),
    // 侧栏顶部账号卡：个人信息、其他账号切换与浏览器添加账号
    account: accountSidebar,
  });
  logView = new LogViewProvider({
    vscode,
    extensionUri: context.extensionUri,
    logService,
    t: tr,
    lang: currentLang,
    getEnv: () => ({ proxy: getProxy(), egress: ipInfo.state, gemini: geminiState }),
  });

  context.subscriptions.push(
    statusBar,
    sidebar,
    logView,
    vscode.window.registerWebviewViewProvider("antigravityProxy.sidebar", sidebar, { webviewOptions: { retainContextWhenHidden: false } }),
    vscode.window.registerWebviewViewProvider("antigravityProxy.logs", logView, { webviewOptions: { retainContextWhenHidden: false } }),
  );

  // 服务状态变化 → 刷新模型（不触发网络探测）
  context.subscriptions.push(ipInfo.onDidChange(() => void refresh(false)));
  context.subscriptions.push(updater.onDidChange(() => void refresh(false)));
  context.subscriptions.push({ dispose: () => updater.dispose() });

  // ---- 命令 ----
  context.subscriptions.push(
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openMonitor`, openMonitor),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openSettings`, openSettings),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.scanProxy`, () => ConfigPanel.show(panelDeps(), { intent: "scan" })),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.restartIde`, restart),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.repairPatch`, () => repair()),
    // 仅供状态栏悬浮提示链接调用（未在 package.json 声明，不出现在命令面板）
    vscode.commands.registerCommand(`${CONFIG_SECTION}.fixTargets`, fixTargets),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openLogs`, openLogsFolder),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.testProxy`, runTestProxy),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.focusSidebar`, () => vscode.commands.executeCommand("workbench.view.extension.antigravityProxy")),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openLogsWindow`, openLogsWindow),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.checkGemini`, () => runGeminiCheck(false)),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.refreshIp`, () => ipInfo.get({ force: true })),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.checkUpdate`, () => updater.check({ manual: true })),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.applyUpdate`, () => updater.downloadAndInstall()),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.switchLanguage`, pickLanguage),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.setupAcp`, setupAcp),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.checkClientPatch`, () => runClientPatchCheck(true).then(() => desktopHub.refresh())),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openAgyTerminal`, openAgy),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.installPwsh`, runInstallPwsh),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.stopDesktopI18n`, stopDesktopI18n),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.enableDesktopShortcuts`, enableDesktopShortcuts),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.restoreDesktopShortcuts`, restoreDesktopShortcuts),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${CONFIG_SECTION}.language`)) {
        t = I18n.createT(currentLang());
        ConfigPanel.relocalizeIfOpen();
        MonitorPanel.relocalizeIfOpen();
        sidebar?.relocalize();
        logView?.relocalize();
        void refresh(true);
      }
      // 会话摘要位开关变化时启停数据桥（字段/风格变化由页面轮询自动拿到）
      if (e.affectsConfiguration(`${CONFIG_SECTION}.summary.enabled`)) syncSummaryBridge();
      // 桌面翻译仍可跟随语言；改变 IDE 摘要不再写客户端登记。
      if (e.affectsConfiguration(`${CONFIG_SECTION}.language`)) {
        writeClientHookRegistry();
        syncClientI18nPref();
      }
      if (e.affectsConfiguration(CONFIG_SECTION)) {
        // 按配置段触发：聊天页的摘要设置会逐项频繁写入，以前每改一项都会重启自更新（约 20 秒后请求一次 GitHub、侧栏闪「检查中」）
        // 并重置出口 IP / Gemini / 会话轮询定时器，导致这些检测被一直往后推
        const hit = (/** @type {string} */ k) => e.affectsConfiguration(`${CONFIG_SECTION}.${k}`);
        if (["statusBar", "egress", "gemini", "monitor"].some(hit)) scheduleTimers();
        if (hit("update")) {
          updater.stop();
          updater.start();
        }
        if (!hit("summary")) void refresh(false);
      }
    }),
  );

  // ---- 定时任务：状态栏轻量探测 / 出口 IP / Gemini 检测 ----
  /** @type {NodeJS.Timeout | undefined} */
  let statusTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let egressTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let geminiTimer;
  const scheduleTimers = () => {
    if (statusTimer) clearInterval(statusTimer);
    if (egressTimer) clearInterval(egressTimer);
    if (geminiTimer) clearInterval(geminiTimer);
    const s = getSettings();
    // 状态栏端口探测：间隔可配置；0 表示仅启动与保存后检测（保持原有行为）
    statusTimer = s.statusProbeSeconds > 0 ? setInterval(() => void refresh(true, true), Math.max(10, s.statusProbeSeconds) * 1000) : undefined;
    // 出口 IP：免费额度有限，最小 60 秒；0 表示仅手动刷新
    egressTimer = s.egressIntervalSeconds > 0 ? setInterval(() => void ipInfo.get({ force: true }), Math.max(60, s.egressIntervalSeconds) * 1000) : undefined;
    // Gemini：默认 5 分钟，最小 60 秒；0 表示关闭定时检测（仍可手动）
    geminiTimer = s.geminiIntervalSeconds > 0 ? setInterval(() => void runGeminiCheck(), Math.max(60, s.geminiIntervalSeconds) * 1000) : undefined;
    // 会话监控轮询由 MonitorService 统一调度（面板隐藏时自动暂停会话轮询）
    monitorService.configureTimers({ pollSeconds: s.monitorPollSeconds });
    for (const timer of [statusTimer, egressTimer, geminiTimer]) {
      if (timer && typeof timer.unref === "function") timer.unref();
    }
  };
  scheduleTimers();
  context.subscriptions.push({
    dispose: () => {
      if (statusTimer) clearInterval(statusTimer);
      if (egressTimer) clearInterval(egressTimer);
      if (geminiTimer) clearInterval(geminiTimer);
    },
  });

  /**
   * 首次引导（只执行一次）：当前代理可用 → 轻提示；不可用 → 自动打开设置并扫描本机代理。
   * 配置缺失/损坏交给补丁守护与面板空态处理；proxy.port=0 视为用户主动禁用，不打扰。
   */
  const maybeOnboard = async () => {
    if (context.globalState.get(ONBOARDED_KEY)) return;
    const read = store.read();
    if (read.status !== "ok" || !guard.check().dllExists) return;
    const proxy = Core.normalizeForm(read.raw).proxy;
    await context.globalState.update(ONBOARDED_KEY, true);
    if (proxy.port === 0) return;
    const r = await probeProxy(proxy, { timeoutMs: 6000, t: tr });
    if (r.ok) {
      const pick = await vscode.window.showInformationMessage(
        tr("ext.onboardOk", { url: `${proxy.type}://${proxy.host}:${proxy.port}`, ms: r.latencyMs }),
        tr("common.openSettings"),
      );
      if (pick) openSettings();
    } else {
      ConfigPanel.show(panelDeps(), { intent: "onboarding" });
    }
  };

  // ---- 启动时补丁守护（P2）----
  const read = store.read();
  if (read.status === "ok") store.saveLastGood(read.raw); // 记录用户当前配置，供下次更新清空后恢复
  if (guard.isWiped()) {
    const auto = vscode.workspace.getConfiguration(CONFIG_SECTION).get("patchGuard.autoRestore", true);
    if (auto) {
      // repair 的文件恢复是同步完成的，其后的提示不阻塞下方的状态刷新
      void repair(true);
    } else {
      void vscode.window.showWarningMessage(tr("ext.guardWiped"), tr("ext.restoreOneClick"), tr("ext.enableAutoRestore")).then(async (pick) => {
        if (pick === tr("ext.enableAutoRestore")) {
          await vscode.workspace.getConfiguration(CONFIG_SECTION).update("patchGuard.autoRestore", true, vscode.ConfigurationTarget.Global);
        }
        if (pick) await repair(true);
      });
    }
  }
  // 状态栏立即展示（含一次轻量连通检测），不等待任何提示框
  void refresh(true);
  void maybeOnboard();

  // ACP 包装器随插件升级：部署过的用户静默更新到插件内置版本（被编辑器占用时跳过，下次启动再试）
  if (context.globalState.get(ACP_DEPLOYED_KEY) && guard.check().dllExists) {
    const r = guard.deployAcpWrapper();
    if (r.ok && r.changed) log("info", `ACP：包装器已随插件更新 ${r.path}`);
    else if (!r.ok) log("warn", `ACP：包装器更新跳过（${r.error}）`);
  }

  // ---- DLL 加载状态：DLL 把加载结果写进日志目录的 load-status.json，这里用 IDE 内置通知告知（取代原来的 Windows 原生弹窗）。
  //      成功按 DLL 版本只提示一次；失败（BYPASS 模式）每个新状态提示一次，并给出“打开日志目录”按钮 ----
  const LOAD_SEEN_KEY = "antigravityProxy.loadStatus.seen";
  const showLoadStatus = async () => {
    try {
      const status = readLoadStatus(candidateLogDirs(info.installDir));
      const notice = decideNotice(status, context.globalState.get(LOAD_SEEN_KEY));
      if (!status || !notice) return;
      await context.globalState.update(LOAD_SEEN_KEY, notice.seen);
      if (notice.kind === "success") {
        log("info", `DLL 加载状态：加载成功（${status.process || "?"}，PID ${status.pid}）`);
        void vscode.window.showInformationMessage(tr("load.ok"));
        return;
      }
      log("warn", `DLL 加载状态：配置读取失败，已进入 BYPASS 模式（${status.process || "?"}，PID ${status.pid}）`);
      // 进入 BYPASS（代理完全不生效）时给出修复入口：配置面板会显示 JSON 解析错误，并能一键生成默认配置
      const openLogs = tr("load.openLogs");
      const fix = tr("common.openSettings");
      const pick = await vscode.window.showWarningMessage(tr("load.failed"), fix, openLogs);
      if (pick === fix) openSettings();
      else if (pick === openLogs) await openLogsFolder();
    } catch (e) {
      log("warn", `读取 DLL 加载状态失败：${/** @type {Error} */ (e).message || String(e)}`);
    }
  };

  // 出口 IP 与 Gemini 检测延后执行：避开启动高峰，且保证激活流程尽快返回
  const startupTimers = [
    setTimeout(() => void showLoadStatus(), 3000),
    setTimeout(() => void ipInfo.get(), 2500),
    setTimeout(() => void runGeminiCheck(), 4000),
    setTimeout(() => void syncPrices(), 6000),
    // 外部编辑器 ACP 检测放在最后：只读配置文件 + 有界目录扫描，发现未走代理的 Agent 时提示一次
    setTimeout(() => void maybeHintAcp({
      ...acpDeps(),
      version: extVersion,
      enabled: () => vscode.workspace.getConfiguration(CONFIG_SECTION).get("acp.detectOnStartup", true),
    }).catch((e) => log("warn", `ACP 检测失败：${/** @type {Error} */ (e).message || String(e)}`)), 15000),
  ];
  context.subscriptions.push({ dispose: () => { for (const timer of startupTimers) clearTimeout(timer); } });

  // 界面翻译自动附加：用户上次选择了中/俄界面时，IDE 运行期间守护持续等待并附加（无调试端口时指数退避，开销仅读一个文件）
  const savedI18nLang = context.globalState.get(I18N_LANG_KEY);
  if (savedI18nLang === "zh-cn" || savedI18nLang === "ru") {
    const i18nAttachTimer = setTimeout(() => void i18nHost.setLang(savedI18nLang), 8000);
    context.subscriptions.push({ dispose: () => clearTimeout(i18nAttachTimer) });
  }

  // 桌面客户端补丁：启动后延迟检测一次，之后每 10 分钟复检（客户端自动更新可能在 IDE 运行期间清空其安装目录）。
  // 检测只做 stat，开销很小；设置开关与“不再提示”在 runClientPatchCheck 内部每次读取，无需随设置重建定时器。
  // 旧补丁的非模态通知可能一直未回答，监控检测不应排队等待该选择。
  const checkDesktop = (first = false) => {
    // IDE 自身 DLL 也在同一节奏里比对（启动 6 秒后一次、之后每 10 分钟）；提示不 await，避免没人点的通知堵住复检
    void ideDll.check();
    void runClientPatchCheck(); // 独立的代理补丁维护流程不属于监控插件互检。
    if (vscode.workspace.getConfiguration(CONFIG_SECTION).get("client.detectOnStartup", true)) {
      const refreshed = desktopHub.refresh();
      // IDE 启动后的首次自检核对安装包版本：桌面插件版本落后时，客户端没在运行就直接静默升级，在运行才给出「升级」提示（点了才执行，会先确认再关闭）
      if (first === true) void refreshed.then(() => desktopHub.check(false, true)).catch((e) => log("warn", `桌面插件升级检测失败：${/** @type {Error} */ (e).message || String(e)}`));
      // 之后每 10 分钟只做检测与提示（不再自动升级）：客户端会自行升级桌面插件，IDE 只在版本落后时提示，用户点按钮才执行
      else void refreshed.then(() => desktopHub.check(false, true)).catch((e) => log("warn", `桌面插件升级检测失败：${/** @type {Error} */ (e).message || String(e)}`));
    }
  };
  const clientPatchStartup = setTimeout(() => checkDesktop(true), 6000);
  const clientPatchTimer = setInterval(checkDesktop, 10 * 60 * 1000);
  if (typeof clientPatchTimer.unref === "function") clientPatchTimer.unref();
  context.subscriptions.push({ dispose: () => { clearTimeout(clientPatchStartup); clearInterval(clientPatchTimer); } });

  // 插件自更新：每次启动 20s 后检查一次，之后默认每 1 小时；默认自动下载校验安装后提示重载（设置可改回只提示）
  // 重载后新插件若带了不同的 DLL，ideDll 会再提示「更新并重启 IDE」
  updater.start();
}

function deactivate() {}

module.exports = { activate, deactivate };
