// @ts-check
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

function shared(name, dev) {
  const packaged = path.join(__dirname, "shared", name);
  return require(fs.existsSync(packaged) ? packaged : path.join(__dirname, dev, name));
}
const Core = shared("summary-core.js", "../shared");
const { SummaryData } = shared("summary-data.js", "../shared");
const { SummaryBridge } = shared("summaryBridge.js", "../ide-extension/lib");
const { buildUsageView } = shared("usageView.js", "../ide-extension/lib");
const { readSessionActivity } = shared("session-activity.js", "../shared");
// 多账号档案：按脱敏邮箱归档观测到的账号与额度快照（IDE 与客户端共用同一份本地文件）
const AccountArchive = shared("account-archive.js", "../shared");
// 多账号切换保险库：保存 / 切换 / 恢复登录资料（仅 Windows 桌面客户端，资料用 DPAPI 加密）
const AccountVault = shared("account-vault.js", "../shared");
// 语言服务器会话内容：用户输入与助手最终回复（本地库没有助手正文）
const AgentState = shared("agent-state.js", "../shared");
const PriceSync = shared("price-sync.js", "../shared");
const { findClientDirs } = shared("client-patch-core.js", "../shared");
// 界面翻译语言偏好（IDE 与桌面共用的 i18n-pref.json）：面板语言为 auto 时据此决定显示语言
const I18nPref = shared("i18n-pref.js", "../shared");
// 提示词优化：流程核心与 IDE 共用（配置文件同为 ~/.gemini/antigravity-proxy/prompt-optimizer.json）
const PromptOptimizerCore = shared("prompt-optimizer-core.js", "../shared");
const { probeProxy } = shared("proxyProbe.js", "../ide-extension/lib");

// clientUiLang：客户端面板语言（auto / zh / en / ru），与其它设置一起落盘，重启后保留
const KEYS = ["enabled", "style", "unit", "clientPlacement", "clientTitlePlacement", "clientUsagePlacement", "clientTitleFields", "clientUsageFields", "clientTitleFloat", "clientUsageFloat", "clientAutoSide", "clientRailPinned", "clientMcpDetail", "priceSync", "autoRestart", "clientUiLang", "prices"];
const own = (v, key) => Object.prototype.hasOwnProperty.call(v, key);
const root = (home) => path.join(home, ".gemini", "antigravity-proxy");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uid = () => process.pid + "." + crypto.randomBytes(8).toString("hex");
function resolveDataDir(arg, env, home) {
  return [arg, env].find((v) => typeof v === "string" && path.isAbsolute(v) && !v.includes("$" + "{")) || path.join(root(home), "desktop-data");
}
/** %LOCALAPPDATA%\Programs（客户端与 IDE 的默认安装位置） */
const programsDir = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs");
/** 客户端安装目录：优先实际找到的，找不到时用默认位置（提示词优化历史写在它的 logs 下） */
const clientInstallDir = () => findClientDirs()[0] || path.join(programsDir(), "antigravity");

/** 只接受已证实的 Windows 链：本进程 → 同一安装根的 language_server.exe → Antigravity.exe。 */
function matchDesktopOwner(rows, parentPid, dirs) {
  if (!Array.isArray(rows) || rows.length !== 2 || !Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
  const [ls, owner] = rows;
  if (ls?.ProcessId !== parentPid || !Number.isSafeInteger(owner?.ProcessId) || owner.ProcessId <= 0 ||
      owner.ProcessId === ls.ProcessId || ls.ParentProcessId !== owner.ProcessId || owner.ParentProcessId === ls.ProcessId || owner.ParentProcessId === owner.ProcessId ||
      String(ls.Name).toLowerCase() !== "language_server.exe" || String(owner.Name).toLowerCase() !== "antigravity.exe") return null;
  const canon = (p) => typeof p === "string" && path.win32.isAbsolute(p) ? path.win32.normalize(p).toLowerCase() : "";
  return dirs.some((dir) => !!canon(dir) && canon(ls.ExecutablePath) === canon(path.win32.join(dir, "resources", "bin", "language_server.exe")) &&
    canon(owner.ExecutablePath) === canon(path.win32.join(dir, "Antigravity.exe"))) ? owner.ProcessId : null;
}

/** 获取父链只查询两个确切 PID 的四个身份属性，不枚举系统进程、不读命令行。失败只停用摘要桥。 */
async function inspectDesktopOwner() {
  if (process.platform !== "win32" || !process.env.SystemRoot || !Number.isSafeInteger(process.ppid) || process.ppid <= 0) return null;
  const dirs = findClientDirs();
  if (!dirs.length) return null;
  const script = ["$ErrorActionPreference='Stop'", "$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$props=@('ProcessId','ParentProcessId','Name','ExecutablePath')", "$p=Get-CimInstance Win32_Process -Property $props -Filter 'ProcessId=" + process.ppid + "'",
    "if(!$p -or $p.Name -ine 'language_server.exe' -or $p.ParentProcessId -le 0){return}",
    "$g=Get-CimInstance Win32_Process -Property $props -Filter ('ProcessId='+[uint32]$p.ParentProcessId)",
    "if(!$g -or $g.Name -ine 'Antigravity.exe'){return}", "@($p,$g) | Select-Object -Property $props | ConvertTo-Json -Compress"].join(";");
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    require("child_process").execFile(exe, ["-NoProfile", "-NoLogo", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 5000, maxBuffer: 16384, windowsHide: true, encoding: "utf8" }, (err, text) => {
        if (err) return resolve(null);
        try { resolve(matchDesktopOwner(JSON.parse(text), process.ppid, dirs)); } catch { resolve(null); }
      });
  });
}

/** 只接受本宿主的完整补丁；拒绝整笔越域写而非部分成功。空字段数组合法，绝不能回退默认。 */
function validate(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((k) => !KEYS.includes(k))) throw new Error("invalid_setting");
  const out = {};
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (k === "enabled" ? typeof v !== "boolean" : k === "style" ? !Core.STYLES.includes(v) : k === "unit" ? !Core.UNITS.includes(v) : ["clientPlacement", "clientTitlePlacement", "clientUsagePlacement"].includes(k) ? !Core.PLACEMENTS.includes(v) : k === "clientUiLang" ? !Core.UI_LANGS.includes(v) : ["clientTitleFloat", "clientUsageFloat", "clientAutoSide", "clientRailPinned", "clientMcpDetail", "priceSync"].includes(k) ? typeof v !== "boolean" : false) throw new Error("invalid_setting");
    if (k === "clientTitleFields" || k === "clientUsageFields") {
      const kind = k === "clientTitleFields" ? "title" : "usage";
      if (!Array.isArray(v) || v.length > 16 || v.some((x) => !own(Core.FIELDS[kind], typeof x === "string" ? x : x?.id))) throw new Error("invalid_setting");
      out[k] = Core.serializeFields(Core.sanitizeFields(kind, v, Core.CLIENT_DEFAULT_FIELDS));
    } else if (k === "prices") {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid_setting");
      out[k] = Core.sanitizeUserPrices(v);
    } else out[k] = v;
  }
  return out;
}

/**
 * 逐键校验已落盘的设置：单个键损坏（例如升级后字段注册表变化、手工改错）只丢弃该键并回落默认值，其余设置照常生效。
 * 设计意图：原先整份校验失败会让所有读取抛错，页面只能显示默认值且拒绝保存，表现为“设置全部存不住”。
 * 下一次保存会写回去掉坏键后的完整设置，文件随之自愈。
 */
function validateEach(settings) {
  const out = {};
  for (const k of KEYS) if (own(settings, k)) {
    try { Object.assign(out, validate({ [k]: settings[k] })); } catch { /* 丢弃该键，回落默认值 */ }
  }
  return out;
}

/** 系统界面语言（如 zh-CN）；取不到返回空串，由 resolveUiLang 回落中文 */
function osLocale() {
  try { return Intl.DateTimeFormat().resolvedOptions().locale || ""; } catch { return ""; }
}

/** 登记里的价目是内置与用户项的合并值。首次迁移只带差异，避免冻结以后的内置调价。 */
function migrate(home) {
  const file = path.join(root(home), "client-hook.json");
  try {
    if (fs.statSync(file).size > 512 * 1024) return {};
    const c = JSON.parse(fs.readFileSync(file, "utf8"))?.summary?.config;
    if (!c || typeof c !== "object") return {};
    const patch = {};
    for (const k of KEYS) if (own(c, k)) {
      try { Object.assign(patch, validate({ [k]: c[k] })); } catch { /* 单个旧键损坏不丢其余偏好。 */ }
    }
    for (const [k, v] of Object.entries(patch.prices || {})) {
      const builtin = Core.DEFAULT_PRICES[k];
      if (builtin && ["input", "cacheRead", "output"].every((key) => builtin[key] === v[key])) delete patch.prices[k];
    }
    return patch;
  } catch { return {}; }
}

/** 完整内容先写私有临时文件；首次建立用硬链接保证已有设置永不被并发迁移覆盖。 */
function writeAtomic(file, data, initial) {
  const tmp = file + "." + uid() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (initial) {
      try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== "EEXIST") throw e; }
    } else fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function createDesktopSummary(opts = {}) {
  const home = opts.home || os.homedir();
  const dataDir = resolveDataDir(opts.dataDir, opts.pluginData, home);
  const file = path.join(dataDir, "summary-settings.json");
  const priceFile = path.join(dataDir, "price-sync.json");
  const data = opts.data || new SummaryData({ homeDir: home });
  // 多账号档案文件与 IDE 共用（~/.gemini/antigravity-proxy/account-archive.json）
  const accountArchive = AccountArchive.createAccountArchive({ file: path.join(root(home), "account-archive.json") });
  // 切换需要客户端主程序路径与两跳重启器（server.js 注入）；未注入时保险库报告 noClient，界面只显示原因
  const accountVault = opts.accountVault || AccountVault.createAccountVault({ home, host: "desktop", getClientExe: opts.getClientExe, relaunch: opts.relaunch });
  /** 本桥宿主当前登录账号的邮箱（页面同源 GetUserStatus 的观测）；多来源无法确定时为空 */
  const currentEmail = () => {
    try {
      const m = bridge ? bridge.readHostMeta("desktop") : null;
      return String(m?.account?.email || (Array.isArray(m?.accounts) && m.accounts.length === 1 ? m.accounts[0].email : "") || "");
    } catch { return ""; }
  };
  /** 保险库状态：先用当前账号核验上一次切换（重启后首次读到账号时完成） */
  const vaultStatus = async () => {
    const email = currentEmail();
    try { accountVault.verify(email); } catch { /* 核验失败下次再试 */ }
    const st = await accountVault.status(email);
    // 浮层要显示其他账号的名称 / 脱敏邮箱 / 套餐：按短 ID 与账号档案合并（档案本身只存白名单字段）
    let archive = [];
    try { archive = accountArchive.list(); } catch { /* 档案读不到时只给短 ID */ }
    const byId = new Map(archive.map((a) => [a.id, a]));
    return { ...st, accounts: st.saved.map((s) => { const a = byId.get(s.id); return { id: s.id, savedAt: s.savedAt, name: a?.name || "", email: a?.email || "", plan: a?.plan || null }; }) };
  };
  /**
   * 保险库操作（摘要桥与 MCP 工具共用）：save 保存当前登录、switch 切换并重启、restore 恢复切换前登录、remove 移除账号
   * @param {string} action @param {string} [id]
   */
  const vaultAction = async (action, id = "") => {
    const email = currentEmail();
    let result;
    if (action === "save") result = await accountVault.saveCurrent(email);
    else if (action === "switch") result = await accountVault.switchTo(id, email);
    else if (action === "restore") result = await accountVault.restore();
    else if (action === "remove") {
      // 当前登录的账号不能移除（移除后无法切回，也会让账号页与实际登录不一致）
      const current = email ? AccountArchive.accountId(email.trim().toLowerCase()) : "";
      result = id && id === current ? { ok: false, reason: "isCurrent" } : accountVault.remove(id);
      if (result.ok) { try { accountArchive.remove(id); } catch { /* 档案写失败不影响保险库 */ } }
    } else result = { ok: false, reason: "action" };
    return { result, vault: await vaultStatus() };
  };
  function read() {
    // 仅 ENOENT 触发一次性迁移。现有文件损坏时保留现场，不覆盖用户设置。
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeAtomic(file, { v: 1, settings: migrate(home) }, true);
      text = fs.readFileSync(file, "utf8");
    }
    const j = JSON.parse(text);
    if (!j || j.v !== 1 || !j.settings || typeof j.settings !== "object") throw new Error("invalid_store");
    return validateEach(j.settings);
  }
  function getConfig() {
    // 同步价目只读本地缓存文件（不联网）；priceSync 为 false 时 sanitizeConfig 会忽略它
    const full = Core.sanitizeConfig({ ...read(), syncedPrices: PriceSync.loadPrices(priceFile) });
    const out = Object.fromEntries(KEYS.map((k) => [k, full[k]]));
    // 面板语言：显式选择或 auto 的解析结果（zh / en / ru）。摘要页与监控面板据此显示，不再取英文宿主的 html lang / locale
    out.lang = Core.resolveUiLang(full.clientUiLang, I18nPref.readPref(home), osLocale());
    return out;
  }
  async function saveConfig(patch) {
    try {
      const update = validate(patch);
      read();
      // 同一目录可有多个 MCP 进程。持锁后重读再合并，避免不同面板最后一次写覆盖另一键。
      const lock = file + ".lock";
      const ticket = lock + "." + uid();
      fs.writeFileSync(ticket, String(process.pid), { flag: "wx", mode: 0o600 });
      let locked = false;
      try {
        for (let i = 0; i < 50 && !locked; i++) {
          try { fs.linkSync(ticket, lock); locked = true; } catch (e) {
            if (e.code !== "EEXIST") throw e;
            // 只让一个回收者二次核实死进程，绝不按锁龄删除活跃写入者的锁。
            let reaper;
            try {
              reaper = fs.openSync(lock + ".reap", "wx", 0o600);
              const owner = Number(fs.readFileSync(lock, "utf8"));
              if (Number.isSafeInteger(owner) && owner > 0) {
                try { process.kill(owner, 0); } catch (gone) { if (gone.code === "ESRCH") fs.unlinkSync(lock); }
              }
            } catch { /* 正由另一进程持有或已经释放。 */ }
            finally { if (reaper !== undefined) { fs.closeSync(reaper); fs.rmSync(lock + ".reap", { force: true }); } }
            await sleep(12);
          }
        }
        if (!locked) throw new Error("settings_busy");
        writeAtomic(file, { v: 1, settings: { ...read(), ...update } }, false);
      } finally { if (locked) fs.rmSync(lock, { force: true }); fs.rmSync(ticket, { force: true }); }
      return { ok: true };
    } catch (e) { return { ok: false, reason: ["settings_busy", "invalid_setting"].includes(e.message) ? e.message : "settings_io" }; }
  }
  // 语言来自当前打开面板，不落盘；避免两个窗口相互修改偏好或依赖 IDE 语言。
  const getUsage = (lang = "zh-cn") => buildUsageView({ host: "desktop", summaryData: data,
    getSummaryConfig: () => ({ ...getConfig(), lang: Core.resolveLang(lang) }), getUserPrices: () => read().prices || {},
    // 语义优化用量（本机账本，IDE 与客户端共用）：概览的「语义优化」卡与热力图日详情；optimizer 在下方创建，调用时才取值
    getOptimizerUsage: (prices) => optimizer.usageSummary({ prices, days: 140 }) });
  const inspectOwner = opts.inspectOwner || inspectDesktopOwner;
  // 模型价目同步：到期才联网（每天至多成功一次），只取官方价目写入本地缓存；priceSync 关闭、设置损坏或没有 fetcher 时不联网，失败静默，不影响摘要
  const syncPrices = async () => {
    if (closed || !opts.fetcher) return;
    try { if (read().priceSync === false) return; } catch { return; }
    await PriceSync.syncIfDue({ file: priceFile, fetcher: opts.fetcher, proxy: opts.getProxy ? opts.getProxy() : null });
  };
  let start, refresh, bridge, priceTimer;
  // 提示词优化服务：“跟随代理配置”取客户端目录 config.json 的代理（只读）；客户端没有工作区兜底，项目路径只认语言服务器与会话库
  const optimizer = opts.optimizer || PromptOptimizerCore.createOptimizerService({
    home, request: opts.fetcher, probeProxy, getFollowProxy: () => (opts.getProxy ? opts.getProxy() : null),
    // 用量账本的来源：桌面插件宿主发起的优化记为 client
    source: "client",
    // 优化历史：写在客户端安装目录的 DLL 日志目录（写不进时退到 %TEMP%\antigravity-proxy-logs，与 DLL 的 Logger 同一规则）；
    // 「历史优化」页同时读取 IDE 默认安装目录下的历史（存在时）
    historyDirs: {
      own: () => [path.join(clientInstallDir(), "logs", "prompt-optimizer"), path.join(os.tmpdir(), "antigravity-proxy-logs", "prompt-optimizer")],
      peer: () => [path.join(programsDir(), "Antigravity IDE", "logs", "prompt-optimizer")].filter((d) => fs.existsSync(path.dirname(path.dirname(d)))),
    },
    // 用资源管理器打开目录（只会是上面登记的历史目录）
    openPath: (dir) => {
      const child = require("child_process").spawn(path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [dir], { detached: true, stdio: "ignore", windowsHide: false });
      child.on("error", () => {});
      child.unref();
    },
    // 礼物活动的领取链接（服务层已校验为 https）：交给 explorer.exe 用默认浏览器打开
    openUrl: (url) => {
      const child = require("child_process").spawn(path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [url], { detached: true, stdio: "ignore", windowsHide: false });
      child.on("error", () => {});
      child.unref();
    },
  });
  // 摘要桥状态（仅枚举，不含路径或进程号）：pending / running / ownerUnproven / unsupportedPlatform / startFailed
  let bridgeState = "pending";
  let closed = false;
  return { dataDir, getUsage, getConfig, saveConfig, getBridgeState: () => bridgeState, getHostMeta: (id) => {
    if (!bridge) return { quota: { status: "unavailable", groups: [], sampledAt: null }, subagentCalls: null };
    const meta = bridge.readHostMeta("desktop", id);
    // 读到账号即写入多账号档案（只存白名单字段与脱敏邮箱）
    try { const accs = AccountArchive.accountsFromMeta(meta); if (accs.length) accountArchive.record(accs); } catch { /* 档案写失败不影响面板 */ }
    // 切换重启后首次读到账号：核验是否切到了目标账号
    try { accountVault.verify(currentEmail()); } catch { /* 下次再核验 */ }
    return meta;
  },
    // 多账号档案：只读列表与清空（切换登录见下方保险库）
    getAccountArchive: () => { try { return accountArchive.list(); } catch { return []; } },
    clearAccountArchive: () => accountArchive.clear(),
    // 多账号切换保险库：状态与操作（账号页经 MCP 工具调用）
    getAccountVault: vaultStatus,
    accountVaultAction: vaultAction,
    // 「请求事件」：30 天元数据与标题索引；语义优化正文仍只保留 7 天。
    requestsForDay: (date) => { try { return data.requestsForDay(date); } catch { return null; } },
    getRequestsIndex: () => { try { return data.requestIndex(optimizer.requestLogDays?.() || [], optimizer.requestLogCoverage?.()); } catch { return null; } },
    // 单轮轨迹（用户输入、思考摘要、工具调用与错误）：桌面端与 IDE 共用同一份只读解析
    getChatTurn: (sessionId, gen) => { try { return data.turnTrace ? data.turnTrace(sessionId, gen) : null; } catch { return null; } },
    // 语言服务器会话内容：用户输入与助手最终回复；未启动或读取失败时由页面显示不可用
    getAgentState: async (sessionId, startMs, endMs) => {
      const state = await AgentState.fetchAgentState({ home, hostSource: "desktop", conversationId: sessionId });
      if (!state || state.ok !== true) return state;
      const matched = AgentState.matchTurn(state.messages, startMs, endMs);
      return { ok: true, user: matched.user, reply: matched.reply, sampledAt: state.sampledAt };
    },
    requestLogDays: () => { try { return optimizer.requestLogDays ? optimizer.requestLogDays() : null; } catch { return null; } },
    requestLogList: (date, opts) => { try { return optimizer.requestLogList ? optimizer.requestLogList(date, { ...opts, titles: (ids) => data.sessionTitles(ids) }) : null; } catch { return null; } },
    requestLogItem: (date, id) => { try { return optimizer.requestLogItem ? optimizer.requestLogItem(date, id) : null; } catch { return null; } },
    start() {
      if (closed) return Promise.reject(new Error("closed"));
      if (!start) start = Promise.resolve().then(inspectOwner).then(async (desktopOwnerPid) => {
        // 全局插件也能被 IDE/CLI 启动；保留这些宿主的标准 stdio，但绝不把它们登记为桌面窗口的桥。
        if (closed || !Number.isSafeInteger(desktopOwnerPid) || desktopOwnerPid <= 0) {
          // 只记录原因枚举：非 Windows 没有父链校验；其余情况是未能证明由桌面客户端启动（IDE/命令行启动属正常）
          if (!closed) bridgeState = process.platform === "win32" ? "ownerUnproven" : "unsupportedPlatform";
          return 0;
        }
        // 已证实由桌面客户端启动：通知补丁守护检查本次客户端会话（server.js 注入；守护异常不影响摘要桥）
        try { if (typeof opts.onDesktopOwner === "function") opts.onDesktopOwner(desktopOwnerPid); } catch { /* 忽略 */ }
        bridge = new SummaryBridge({ host: "desktop", desktopOwnerPid, registryDir: path.join(root(home), "desktop-summary-bridge"), data, getConfig, getUsage,
          getActivity: (id) => readSessionActivity("desktop", id, { home }), scripts: [], log: () => {}, onAction: () => ({ handled: false }),
          // 联网自检与修复（由 server.js 注入；未注入时桥不提供 /v1/net-* 接口）
          netDoctor: opts.netDoctor,
          // 提示词优化（/v1/optimizer/*）：与摘要开关无关
          optimizer,
          // 多账号切换（/v1/account-vault）：左下角账号浮层用；写操作只接受页面 POST
          accountVault: { status: vaultStatus, action: vaultAction },
          updateConfig: async (p) => { const r = await saveConfig(p); if (!r.ok) throw new Error(r.reason); } });
        const port = await bridge.start();
        if (closed) { bridge.dispose(); return 0; }
        bridgeState = "running";
        refresh = setInterval(() => bridge.writeRegistry(), 60000);
        refresh.unref();
        // 价目同步：启动后稍等再取，之后每小时检查一次是否到期（到期才联网）；任何失败都不抛出
        setTimeout(() => void syncPrices().catch(() => {}), 8000).unref();
        priceTimer = setInterval(() => void syncPrices().catch(() => {}), 3600000);
        priceTimer.unref();
        return port;
      }).catch((e) => { start = null; bridgeState = "startFailed"; throw e; });
      return start;
    },
    dispose() { closed = true; clearInterval(refresh); clearInterval(priceTimer); if (bridge?.server) bridge.dispose(); },
  };
}

module.exports = { createDesktopSummary, resolveDataDir, matchDesktopOwner, KEYS, validateEach };
