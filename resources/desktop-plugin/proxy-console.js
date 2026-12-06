// @ts-check
"use strict";

/**
 * 「Agy-Proxy」代理设置页的服务端（运行在桌面插件的 MCP 进程里）。
 *
 * 页面直接复用 IDE 插件的配置面板（media/panel.js + panel.css），这里把它的消息协议映射到客户端目录（或本机 IDE 目录）的 config.json：
 * - 页面 → 宿主：ready / reload / save / setLanguage / probe / scan / restart / repair / updateDll / createDefault / openConfigFile / openLogs / export（setTarget 忽略：只配置客户端）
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
const ClientPatch = load("shared/client-patch-core.js", "../shared/client-patch-core.js");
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
 * 生成重启器的两段 PowerShell 脚本（拆出来便于单测，不实际执行）。
 * - restarter（B）：只认同一会话、映像路径精确匹配的客户端进程，正常关闭（CloseMainWindow，最多等 30 秒，不强杀；
 *   超时则放弃重开，例如用户在关闭确认框里取消），再经 explorer.exe 打开客户端：用资源管理器的干净环境，
 *   不把插件进程（由 language_server 启动）的环境变量带进客户端，与更新器自身重新打开客户端的方式一致；
 * - launcher（A）：用 Start-Process 以隐藏窗口拉起 B，输出 B 的 PID 后立即退出。
 * - hooks（可选，账号切换用）：apply 在客户端完全退出后、重新打开前执行；cancel 在客户端没能关闭（放弃重开）时执行。
 *   钩子出错不影响重开（脚本级 SilentlyContinue），客户端总会被重新打开。
 * @param {string} exe 客户端主程序绝对路径
 * @param {string} ps powershell.exe 绝对路径
 * @param {{ apply?: string, cancel?: string }} [hooks]
 */
function relaunchScripts(exe, ps, hooks = {}) {
  const lit = (/** @type {string} */ s) => "'" + s.replace(/'/g, "''") + "'";
  const restarter = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$exe=${lit(exe)}`,
    "$session=[Diagnostics.Process]::GetCurrentProcess().SessionId",
    "function Find-Client { foreach($p in [Diagnostics.Process]::GetProcessesByName('Antigravity')){ try { if($p.SessionId -eq $session -and [String]::Equals($p.MainModule.FileName,$exe,[StringComparison]::OrdinalIgnoreCase)){ $p } } catch {} } }",
    "foreach($p in @(Find-Client | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })){ [void]$p.CloseMainWindow() }",
    "$t=[Diagnostics.Stopwatch]::StartNew()",
    "while(@(Find-Client).Count -gt 0 -and $t.ElapsedMilliseconds -lt 30000){ Start-Sleep -Milliseconds 400 }",
    `if(@(Find-Client).Count -gt 0){ ${hooks.cancel ? hooks.cancel + "; " : ""}exit 1 }`,
    "Start-Sleep -Milliseconds 800",
    // 客户端已完全退出：此时写入登录资料，运行中的语言服务器不会吸收或覆盖它
    hooks.apply || "",
    "Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('\"' + $exe + '\"')",
  ].filter(Boolean).join(";");
  const encoded = Buffer.from(restarter, "utf16le").toString("base64");
  const launcher = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `$b=Start-Process -FilePath ${lit(ps)} -WindowStyle Hidden -PassThru -ArgumentList '-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'`,
    "[Console]::Out.Write([string]$b.Id)",
  ].join(";");
  return { restarter, launcher };
}

/**
 * 重启桌面客户端：两跳启动 PowerShell 重启器（插件 → 隐藏的 A → Start-Process 拉起隐藏的 B，A 立即退出）。
 * 为什么要两跳：本进程是客户端的孙进程（客户端 → language_server → MCP 服务），直接子进程会随本进程一起被结束；
 * 实测 B 作为再下一级进程能活过插件进程退出，并能看到客户端主窗口。
 * 不再经 WMI（Win32_Process.Create）：实测部分机器上 WMI 拉起的 PowerShell 被拒绝访问，而 WMI 仍返回成功，重启静默失效；
 * 也不用 node 的 detached：DETACHED_PROCESS 没有控制台，PowerShell 会立即退出。
 * @param {string} exe 客户端主程序绝对路径（调用方已核对）
 * @param {{ apply?: string, cancel?: string }} [hooks] 见 relaunchScripts
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
function relaunchClient(exe, hooks) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.resolve({ ok: false, reason: "unsupported" });
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { launcher } = relaunchScripts(exe, ps, hooks);
  return new Promise((resolve) => {
    execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(launcher, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15000, maxBuffer: 4096 }, (err, stdout) => {
        // 成功时 A 输出 B 的 PID（正整数）
        const pid = Number(String(stdout).trim());
        resolve(!err && Number.isSafeInteger(pid) && pid > 0 ? { ok: true } : { ok: false, reason: err ? "spawnFailed" : "noRestarter" });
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
 *   getUiLang: () => string,            // 当前面板语言（zh / en / ru）
 *   getUiLangPref: () => string,        // 设置里的 clientUiLang（auto / zh / en / ru）
 *   setUiLangPref: (pref: string) => Promise<boolean>,
 *   relaunch?: (exe: string) => Promise<{ ok: boolean, reason?: string }>,
 *   reveal?: (target: string, select: boolean) => void,
 *   probe?: typeof probeProxy,
 *   scan?: typeof scanLocalProxies,
 *   now?: () => number,
 *   payloadDll?: string,                // 插件随附的 version.dll；缺省时「修复 / 更新 DLL」退回 doctor.bat 提示
 *   configSources?: () => string[],     // 修复缺失 config.json 时的来源（补丁守护的快照 / 默认配置）
 * }} deps
 */
function createProxyConsole(deps) {
  const home = deps.home || os.homedir();
  const relaunch = deps.relaunch || relaunchClient;
  const reveal = deps.reveal || revealPath;
  const probe = deps.probe || probeProxy;
  const scan = deps.scan || scanLocalProxies;
  const now = deps.now || Date.now;
  /** 只配置当前入口：本页在客户端里打开，只读写客户端目录的配置（IDE 的配置在 IDE 插件里改），不显示「IDE / 客户端」页签 */
  const target = "client";
  /** 「已保存、待重启」标记：DLL 只在进程启动时读配置 */
  let pending = false;
  /** @type {any} */
  let st = null;
  let stDir = "";

  const lang = () => toPanelLang(deps.getUiLang());
  const t = (/** @type {string} */ key, /** @type {any} */ params) => I18n.createT(lang())(key, params);
  const dir = () => deps.getClientDir() || "";
  /** 随附 DLL 的路径；文件不在（开发环境 / 安装包不完整）时返回空串 */
  const payload = () => (deps.payloadDll && fs.existsSync(deps.payloadDll) ? deps.payloadDll : "");

  /** 客户端配置的 ConfigStore；备份放在 ~/.gemini/antigravity-proxy/config-backups/client，与 IDE 插件的备份互不干扰 */
  function store() {
    const d = dir();
    if (!st || stDir !== d.toLowerCase()) {
      st = new ConfigStore(path.join(d, "config.json"), path.join(home, ".gemini", "antigravity-proxy", "config-backups", target), t);
      stDir = d.toLowerCase();
    }
    st.t = t;
    return st;
  }

  function meta() {
    const d = dir();
    return {
      target,
      // 只有一个入口：页签条不显示
      clientAvailable: false,
      installDir: d,
      configPath: d ? path.join(d, "config.json") : "",
      // 与插件随附的 DLL 比对（same / different / missing）；无法判断 DLL 是否已被客户端加载，dllLoaded 恒为 null
      patch: { dllExists: Boolean(d) && fs.existsSync(path.join(d, "version.dll")), dllLoaded: null, dllStatus: d && payload() ? ClientPatch.compareClientDll(d, payload()).status : "noPayload" },
      pendingRestart: pending,
    };
  }

  /** 补丁复制 / 更新失败的提示文案（与 IDE 侧 reportClientDeployFailure 同一套键） */
  function patchFailText(/** @type {{ reason: string, error?: string }} */ r) {
    if (r.reason === "noDllSource" || r.reason === "noConfigSource") return t("client.noSource");
    if (r.reason === "archMismatch") return t("client.archMismatch", { detail: r.error || "" });
    return t("client.deployFailed", { error: r.error || r.reason });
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
          if (!dir()) return [{ type: "saved", ok: false, error: t("client.notFound") }];
          const r = store().write(msg.raw);
          if (!r.ok) return [{ type: "saved", ok: false, error: r.error }];
          pending = true;
          return [{ type: "saved", ok: true, meta: meta() }];
        }
        case "setLanguage": {
          // 面板语言与摘要弹层、监控面板共用桌面设置 clientUiLang（持久保存）
          await deps.setUiLangPref(toUiLang(String(msg.lang || "auto")));
          return [{ type: "lang", lang: lang(), languagePref: toPanelPref(deps.getUiLangPref()) }];
        }
        case "setTarget":
          // 只配置当前入口（客户端）：不切换到 IDE
          return [];
        case "probe":
          return [{ type: "probeResult", result: await probe(msg.proxy, { timeoutMs: 6000, t }) }];
        case "scan":
          return [{ type: "scanResult", result: await scan({ current: msg.proxy && typeof msg.proxy === "object" ? msg.proxy : null, t }) }];
        case "restart": {
          const exe = clientExe(dir());
          if (!exe) return [{ type: "toast", kind: "error", text: t("client.notFound") }];
          const r = await relaunch(exe);
          if (!r.ok) return [{ type: "toast", kind: "error", text: t("agp.restartFailed", { reason: r.reason || "" }) }];
          pending = false;
          return [{ type: "toast", kind: "info", text: t("agp.restartScheduled") }, { type: "meta", meta: meta() }];
        }
        case "repair": {
          // 用插件随附的 version.dll（与补丁守护同一来源）补回缺失文件；没有随附 DLL（开发环境）时退回 doctor.bat 提示
          const d = dir();
          if (!d) return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          if (!payload()) return [{ type: "toast", kind: "warn", text: t("agp.repairHint") }];
          const r = ClientPatch.deployClientPatch(d, { dll: [payload()], config: deps.configSources ? deps.configSources() : [] }, t);
          if (!r.ok) return [{ type: "toast", kind: "error", text: patchFailText(r) }, { type: "meta", meta: meta() }];
          if (r.restored.length) pending = true;
          const text = r.restored.length ? t("client.deployed", { files: r.restored.join(t("common.listSep")), dir: d }) : t("client.allGood");
          return [init(), { type: "toast", kind: "info", text }];
        }
        case "updateDll": {
          // 用户点击才执行：旧 DLL 改名保留、新文件换入，客户端下次启动才加载（见 client-patch-core updateClientDll）
          const d = dir();
          if (!d) return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          if (!payload()) return [{ type: "toast", kind: "warn", text: t("client.dllNoPayload") }];
          const r = ClientPatch.updateClientDll(d, payload(), t);
          if (!r.ok) return [{ type: "toast", kind: "error", text: patchFailText(r) }, { type: "meta", meta: meta() }];
          if (r.changed) pending = true;
          return [{ type: "toast", kind: "info", text: t(r.changed ? "client.dllUpdated" : "client.dllUpToDate") }, { type: "meta", meta: meta() }];
        }
        case "createDefault": {
          if (!dir()) return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          const r = store().write(ConfigCore.exportObject(ConfigCore.defaultForm(), {}));
          if (!r.ok) return [{ type: "toast", kind: "error", text: r.error }];
          pending = true;
          return [init()];
        }
        case "openConfigFile": {
          const file = path.join(dir(), "config.json");
          if (!dir() || !fs.existsSync(file)) return [{ type: "toast", kind: "warn", text: t("host.configNotExist") }];
          reveal(file, true);
          return [];
        }
        case "openLogs": {
          const logs = path.join(dir(), "logs");
          if (!dir() || !fs.existsSync(logs)) return [{ type: "toast", kind: "warn", text: t("ext.logsNotFound", { path: logs }) }];
          reveal(logs, false);
          return [];
        }
        case "export": {
          // 沙箱页面里无法弹保存对话框：导出到 ~/.gemini/antigravity-proxy/config-exports（客户端更新会重建安装目录，不能放那里），
          // 带时间戳、不覆盖现有文件，并在资源管理器中定位
          const d0 = dir();
          if (!d0 || !msg.raw || typeof msg.raw !== "object") return [{ type: "toast", kind: "warn", text: t("client.notFound") }];
          const d = new Date(now());
          const p2 = (/** @type {number} */ n) => String(n).padStart(2, "0");
          const outDir = path.join(home, ".gemini", "antigravity-proxy", "config-exports");
          fs.mkdirSync(outDir, { recursive: true });
          const file = path.join(outDir, `config.export-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`);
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

module.exports = { createProxyConsole, relaunchClient, relaunchScripts, clientExe, toUiLang, toPanelPref };
