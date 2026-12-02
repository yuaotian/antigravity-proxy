// @ts-check
"use strict";

/**
 * 「Agy-Proxy」代理设置页的服务端（运行在桌面插件的 MCP 进程里）。
 *
 * 页面直接复用 IDE 插件的配置面板（media/panel.js + panel.css），这里把它的消息协议映射到客户端目录（或本机 IDE 目录）的 config.json：
 * - 页面 → 宿主：ready / reload / save / setLanguage / setTarget / probe / scan / restart / repair / updateDll / createDefault / openConfigFile / openLogs / export
 *   （import / copy 在页面内完成，不经过这里）；
 * - 宿主 → 页面：init / lang / meta / saved / probeResult / scanResult / toast（与 IDE 侧 lib/configPanel.js 同构）。
 * 写文件只发生在用户操作时（保存、恢复默认、导出）；写入走 ConfigStore：原子写 + 10 份备份 + 最后一次可用配置。
 * 重启客户端：经页面内确认后，由脱离客户端进程树的重启器优雅关闭并重新打开（见 relaunchClient）。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

/** 打包后从 shared/ 加载；仓库内开发与单测从源目录加载 */
function load(packagedRel, devRel) {
  const packaged = path.join(__dirname, packagedRel);
  // eslint-disable-next-line global-require
  return require(fs.existsSync(packaged) ? packaged : path.join(__dirname, devRel));
}
const { ConfigStore } = load("shared/configStore.js", "../ide-extension/lib/configStore.js");
const { probeProxy } = load("shared/proxyProbe.js", "../ide-extension/lib/proxyProbe.js");
const { scanLocalProxies } = load("shared/proxyScan.js", "../ide-extension/lib/proxyScan.js");
const ConfigCore = load("shared/config-core.js", "../shared/config-core.js");
const I18n = load("media/i18n.js", "../ide-extension/media/i18n.js");

/** 面板语言偏好（auto / zh-cn / en / ru）与桌面设置 clientUiLang（auto / zh / en / ru）互转 */
const toUiLang = (/** @type {string} */ pref) => (pref === "zh-cn" ? "zh" : pref === "en" || pref === "ru" ? pref : "auto");
const toPanelPref = (/** @type {string} */ ui) => (ui === "zh" ? "zh-cn" : ui === "en" || ui === "ru" ? ui : "auto");
const toPanelLang = (/** @type {string} */ l) => (l === "en" || l === "ru" ? l : "zh-cn");

/** 只接受「绝对路径、目录里确有 Antigravity.exe」的客户端目录，返回主程序路径；否则空串 */
function clientExe(dir) {
  if (!dir || !path.isAbsolute(dir)) return "";
  const exe = path.join(dir, "Antigravity.exe");
  try { return fs.statSync(exe).isFile() ? exe : ""; } catch { return ""; }
}

/**
 * 重启桌面客户端：用 WMI（Win32_Process.Create）启动一个 PowerShell 重启器。
 * 为什么不直接 spawn：本进程是客户端的孙进程（客户端 → language_server → MCP 服务），客户端退出时会连带结束整棵进程树；
 * 经 WMI 创建的进程父进程是 WmiPrvSE，不在客户端的作业对象里，能活过客户端退出，再把它重新打开。
 * 重启器只做正常关闭（CloseMainWindow，最多等 30 秒），不强杀；超时则放弃重开（例如用户在关闭确认框里取消）。
 * @param {string} exe 客户端主程序绝对路径（调用方已核对）
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
function relaunchClient(exe) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.resolve({ ok: false, reason: "unsupported" });
  const lit = (/** @type {string} */ s) => "'" + s.replace(/'/g, "''") + "'";
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$exe=${lit(exe)}`,
    "$session=[Diagnostics.Process]::GetCurrentProcess().SessionId",
    // 只认同一会话、映像路径精确匹配的客户端进程
    "function Find-Client { foreach($p in [Diagnostics.Process]::GetProcessesByName('Antigravity')){ try { if($p.SessionId -eq $session -and [String]::Equals($p.MainModule.FileName,$exe,[StringComparison]::OrdinalIgnoreCase)){ $p } } catch {} } }",
    "foreach($p in @(Find-Client | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })){ [void]$p.CloseMainWindow() }",
    "$t=[Diagnostics.Stopwatch]::StartNew()",
    "while(@(Find-Client).Count -gt 0 -and $t.ElapsedMilliseconds -lt 30000){ Start-Sleep -Milliseconds 400 }",
    "if(@(Find-Client).Count -gt 0){ exit 1 }",
    "Start-Sleep -Milliseconds 800",
    "Start-Process -FilePath $exe -WorkingDirectory ([IO.Path]::GetDirectoryName($exe))",
  ].join(";");
  const inner = `powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
  const outer = `$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${lit(inner)} }; [Console]::Out.Write([int]$r.ReturnValue)`;
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(outer, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15000, maxBuffer: 4096 }, (err, stdout) => {
        resolve(!err && String(stdout).trim() === "0" ? { ok: true } : { ok: false, reason: err ? "spawnFailed" : "wmi:" + String(stdout).trim().slice(0, 20) });
      });
  });
}

/** 在资源管理器中定位文件 / 打开目录（用户点击才执行） */
function revealPath(target, select) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return;
  const explorer = path.join(process.env.SystemRoot, "explorer.exe");
  execFile(explorer, select ? [`/select,${target}`] : [target], { windowsHide: false }, () => { /* explorer 退出码不可靠，忽略 */ });
}

/**
 * @param {{
 *   home?: string,
 *   getClientDir: () => string,
 *   getIdeDir?: () => string,
 *   getUiLang: () => string,            // 当前面板语言（zh / en / ru）
 *   getUiLangPref: () => string,        // 设置里的 clientUiLang（auto / zh / en / ru）
 *   setUiLangPref: (pref: string) => Promise<boolean>,
 *   relaunch?: (exe: string) => Promise<{ ok: boolean, reason?: string }>,
 *   reveal?: (target: string, select: boolean) => void,
 *   probe?: typeof probeProxy,
 *   scan?: typeof scanLocalProxies,
 *   now?: () => number,
 * }} deps
 */
function createProxyConsole(deps) {
  const home = deps.home || os.homedir();
  const relaunch = deps.relaunch || relaunchClient;
  const reveal = deps.reveal || revealPath;
  const probe = deps.probe || probeProxy;
  const scan = deps.scan || scanLocalProxies;
  const now = deps.now || Date.now;
  /** 当前页签：客户端页面默认编辑客户端目录的配置；本机装有 IDE 时可切到 IDE 页签 */
  let target = "client";
  /** 各页签「已保存、待重启」标记：DLL 只在进程启动时读配置 */
  const pending = { client: false, ide: false };
  /** @type {Map<string, any>} */
  const stores = new Map();

  const lang = () => toPanelLang(deps.getUiLang());
  const t = (/** @type {string} */ key, /** @type {any} */ params) => I18n.createT(lang())(key, params);
  const ideDir = () => (deps.getIdeDir ? deps.getIdeDir() || "" : "");
  const dirOf = (/** @type {string} */ tg) => (tg === "ide" ? ideDir() : deps.getClientDir() || "");

  /** 页签目录不可用时回落：客户端缺失 → IDE；都缺失时保持客户端（界面显示配置缺失） */
  function normalizeTarget() {
    if (target === "ide" && !ideDir()) target = "client";
    if (target === "client" && !deps.getClientDir() && ideDir()) target = "ide";
  }

  /** 每个页签一套 ConfigStore；备份放在 ~/.gemini/antigravity-proxy/config-backups/<页签>，与 IDE 插件的备份互不干扰 */
  function store() {
    const dir = dirOf(target);
    const key = `${target}|${dir.toLowerCase()}`;
    if (!stores.has(key)) stores.set(key, new ConfigStore(path.join(dir, "config.json"), path.join(home, ".gemini", "antigravity-proxy", "config-backups", target), t));
    const s = stores.get(key);
    s.t = t;
    return s;
  }

  function meta() {
    normalizeTarget();
    const dir = dirOf(target);
    const dllName = "version.dll";
    return {
      target,
      // 面板只在 clientAvailable 时显示「IDE / 客户端」页签条：本页在客户端里打开，只有本机也装了 IDE 时才需要页签
      clientAvailable: Boolean(deps.getClientDir() && ideDir()),
      installDir: dir,
      configPath: dir ? path.join(dir, "config.json") : "",
      // 本页拿不到插件内置 DLL，也无法判断 DLL 是否已被客户端加载：只报告文件是否存在
      patch: { dllExists: Boolean(dir) && fs.existsSync(path.join(dir, dllName)), dllLoaded: null, dllStatus: "noPayload" },
      pendingRestart: pending[/** @type {"client"|"ide"} */ (target)],
    };
  }

  function init(intent) {
    const m = meta();
    const read = m.installDir ? store().read() : { status: "missing", raw: null, error: t("client.notFound") };
    return { type: "init", lang: lang(), languagePref: toPanelPref(deps.getUiLangPref()), intent, read: { status: read.status, raw: read.raw, error: read.error }, meta: m };
  }

  /**
   * 处理一条页面消息，返回要回发给页面的消息列表。
   * @param {any} msg
   * @returns {Promise<any[]>}
   */
  async function handle(msg) {
    const type = String(msg && msg.type || "");
    normalizeTarget();
    try {
      switch (type) {
        case "ready":
        case "reload":
          return [init(msg.intent === "scan" || msg.intent === "onboarding" ? msg.intent : undefined)];
        case "save": {
          // 宿主侧二次校验：页面被篡改或版本不一致时也不会写出非法配置
          const { errors } = ConfigCore.validateForm(ConfigCore.normalizeForm(msg.raw), lang());
          const count = Object.keys(errors).length;
          if (count > 0) return [{ type: "saved", ok: false, error: t("host.saveHasErrors", { count }) }];
          if (!dirOf(target)) return [{ type: "saved", ok: false, error: t("client.notFound") }];
          const r = store().write(msg.raw);
          if (!r.ok) return [{ type: "saved", ok: false, error: r.error }];
          pending[/** @type {"client"|"ide"} */ (target)] = true;
          return [{ type: "saved", ok: true, meta: meta() }];
        }
        case "setLanguage": {
          // 面板语言与摘要弹层、监控面板共用桌面设置 clientUiLang（持久保存）
          await deps.setUiLangPref(toUiLang(String(msg.lang || "auto")));
          return [{ type: "lang", lang: lang(), languagePref: toPanelPref(deps.getUiLangPref()) }];
        }
        case "setTarget": {
          const next = msg.target === "ide" ? "ide" : "client";
          if (!dirOf(next)) return [{ type: "toast", kind: "warn", text: t(next === "ide" ? "agp.ideNotFound" : "client.notFound") }];
          target = next;
          return [init()];
        }
        case "probe":
          return [{ type: "probeResult", result: await probe(msg.proxy, { timeoutMs: 6000, t }) }];
        case "scan":
          return [{ type: "scanResult", result: await scan({ current: msg.proxy && typeof msg.proxy === "object" ? msg.proxy : null, t }) }];
        case "restart": {
          if (target === "ide") return [{ type: "toast", kind: "info", text: t("agp.ideRestartHint") }];
          const exe = clientExe(deps.getClientDir());
          if (!exe) return [{ type: "toast", kind: "error", text: t("client.notFound") }];
          const r = await relaunch(exe);
          if (!r.ok) return [{ type: "toast", kind: "error", text: t("agp.restartFailed", { reason: r.reason || "" }) }];
          pending.client = false;
          return [{ type: "toast", kind: "info", text: t("agp.restartScheduled") }, { type: "meta", meta: meta() }];
        }
        case "repair":
        case "updateDll":
          // 桌面插件不随附 DLL：补回 / 更新 DLL 交给发布包里的 doctor.bat 或 IDE 插件
          return [{ type: "toast", kind: "warn", text: t("agp.repairHint") }];
        case "createDefault": {
          if (!dirOf(target)) return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          const r = store().write(ConfigCore.exportObject(ConfigCore.defaultForm(), {}));
          if (!r.ok) return [{ type: "toast", kind: "error", text: r.error }];
          pending[/** @type {"client"|"ide"} */ (target)] = true;
          return [init()];
        }
        case "openConfigFile": {
          const file = path.join(dirOf(target), "config.json");
          if (!dirOf(target) || !fs.existsSync(file)) return [{ type: "toast", kind: "warn", text: t("host.configNotExist") }];
          reveal(file, true);
          return [];
        }
        case "openLogs": {
          const logs = path.join(dirOf(target), "logs");
          if (!dirOf(target) || !fs.existsSync(logs)) return [{ type: "toast", kind: "warn", text: t("ext.logsNotFound", { path: logs }) }];
          reveal(logs, false);
          return [];
        }
        case "export": {
          // 沙箱页面里无法弹保存对话框：导出到配置同目录（带时间戳，不覆盖现有文件）并在资源管理器中定位
          const dir = dirOf(target);
          if (!dir || !msg.raw || typeof msg.raw !== "object") return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          const d = new Date(now());
          const p2 = (/** @type {number} */ n) => String(n).padStart(2, "0");
          const file = path.join(dir, `config.export-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`);
          fs.writeFileSync(file, JSON.stringify(msg.raw, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
          reveal(file, true);
          return [{ type: "toast", kind: "info", text: t("host.exported", { path: file }) }];
        }
        default:
          return [];
      }
    } catch (e) {
      return [{ type: "toast", kind: "error", text: /** @type {Error} */ (e).message || String(e) }];
    }
  }

  return { handle, meta, getTarget: () => target };
}

module.exports = { createProxyConsole, relaunchClient, clientExe, toUiLang, toPanelPref };
