// @ts-check
"use strict";

/**
 * 客户端补丁守护（桌面插件侧）。
 *
 * 背景：客户端自动更新（electron-builder 的 NSIS 安装器 --updated）会整个重建安装目录，version.dll、config.json、logs 都会被清掉，
 * 更新后客户端第一次启动就没有代理补丁。桌面插件由语言服务器启动、不依赖 DLL，所以由它在每个客户端会话开始时检查并兜底恢复：
 * - 缺 version.dll / config.json：DLL 用插件自带副本（payload/version.dll，与插件同版本、同架构），配置用快照（没有快照写默认配置），
 *   恢复后弹原生提示「需要重启客户端生效」，选「是」由重启器优雅重启；恢复失败时提示原因与手动修复办法；
 * - 文件齐全但当前客户端主进程的模块列表里没有该 DLL（例如刚恢复、手动放回后没重启）：只提示重启；
 *   注意不能用 load-status.json 判断：DLL 对同一版本的成功状态只写一次，其中的 pid 不是当前会话；
 * - 补丁正常：把有效的 config.json 存成快照（内容变化才写），供下次恢复。
 * 每个客户端会话（主进程 PID）只检查、提示一次；任何异常只记日志，绝不影响插件其它功能。
 * 更新过程中的「无感恢复」由 DLL 负责（src/ide/ClientUpdateGuard），本模块是它失败或缺席时的兜底。
 * 限制（实测）：语言服务器拿不到登录用户时不会启动插件的 MCP 服务（日志 "Not reloading plugin MCP servers: cannot get the signed-in user"），
 * 所以客户端完全依赖本 DLL 才能联网时，补丁被清掉后本模块不会运行；它只覆盖「没有 DLL 也能联网」（TUN / 系统代理）的情况。
 */

const fs = require("fs");
const path = require("path");

/** 提示文案（zh-cn / en / ru）；{files} 为恢复的文件，{reason} 为失败原因，{dir} 为客户端目录 */
const TEXT = {
  title: { "zh-cn": "Antigravity Proxy", en: "Antigravity Proxy", ru: "Antigravity Proxy" },
  restored: {
    "zh-cn": "客户端更新清除了代理补丁，已自动恢复（{files}）。\n\n需要重启客户端才能生效。是否立即重启？\n选「否」可稍后手动重启。",
    en: "A client update removed the proxy patch; it has been restored automatically ({files}).\n\nThe client must restart for it to take effect. Restart now?\nChoose \"No\" to restart manually later.",
    ru: "Обновление клиента удалило прокси-патч; он восстановлен автоматически ({files}).\n\nЧтобы он заработал, клиент нужно перезапустить. Перезапустить сейчас?\nВыберите «Нет», чтобы перезапустить позже вручную.",
  },
  notLoaded: {
    "zh-cn": "代理补丁文件已就位，但当前客户端没有加载它（通常是刚更新或刚恢复）。\n\n是否立即重启客户端使其生效？\n选「否」可稍后手动重启。",
    en: "The proxy patch is in place, but the running client has not loaded it (usually right after an update or restore).\n\nRestart the client now so it takes effect?\nChoose \"No\" to restart manually later.",
    ru: "Прокси-патч на месте, но запущенный клиент его не загрузил (обычно сразу после обновления или восстановления).\n\nПерезапустить клиент сейчас, чтобы он заработал?\nВыберите «Нет», чтобы перезапустить позже вручную.",
  },
  failed: {
    "zh-cn": "代理补丁恢复失败：{reason}\n\n客户端目录：{dir}\n请先完全退出客户端，再重新运行一键安装脚本（或 doctor.ps1 -Action Repair）修复。",
    en: "Failed to restore the proxy patch: {reason}\n\nClient folder: {dir}\nQuit the client completely, then run the one-click installer again (or doctor.ps1 -Action Repair).",
    ru: "Не удалось восстановить прокси-патч: {reason}\n\nПапка клиента: {dir}\nПолностью закройте клиент и снова запустите установщик (или doctor.ps1 -Action Repair).",
  },
  reason: {
    noDllSource: { "zh-cn": "插件里没有可用的 version.dll 副本", en: "the plugin has no version.dll copy", ru: "в плагине нет копии version.dll" },
    noConfigSource: { "zh-cn": "没有可用的 config.json（快照与默认配置都写不出来）", en: "no config.json available (snapshot and default both unavailable)", ru: "нет config.json (ни снимка, ни конфигурации по умолчанию)" },
    archMismatch: { "zh-cn": "version.dll 与客户端主程序架构不一致", en: "version.dll does not match the client architecture", ru: "архитектура version.dll не совпадает с клиентом" },
    io: { "zh-cn": "写入客户端目录失败（可能权限不足或文件被占用）", en: "could not write to the client folder (permission denied or file in use)", ru: "не удалось записать в папку клиента (нет прав или файл занят)" },
  },
};

/** @param {string} lang */
const normLang = (lang) => (lang === "en" || lang === "ru" ? lang : "zh-cn");
/** @param {Record<string, string>} m @param {string} lang @param {Record<string, string>} [params] */
const fmt = (m, lang, params = {}) => (m[normLang(lang)] || m["zh-cn"]).replace(/\{(\w+)\}/g, (all, k) => (k in params ? params[k] : all));

/** 读 JSON（容忍 BOM）；读不到或不是对象返回 null */
function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/**
 * 默认的原生提示：Windows 置顶消息框（PowerShell + WinForms）。kind=ask 返回 "yes" / "no"；kind=info 返回 "ok"。
 * 文本经 -EncodedCommand 传入，不经命令行拼接；超时（10 分钟无人响应）按「否」处理。
 * @param {"ask" | "info"} kind @param {string} title @param {string} text
 * @returns {Promise<"yes" | "no" | "ok">}
 */
function nativeDialog(kind, title, text) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.resolve(kind === "ask" ? "no" : "ok");
  const lit = (/** @type {string} */ s) => "'" + s.replace(/'/g, "''") + "'";
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    // 隐藏的置顶窗体作为属主，消息框才会出现在客户端窗口之上
    "$f=New-Object System.Windows.Forms.Form -Property @{TopMost=$true;ShowInTaskbar=$false;Opacity=0}",
    "$f.Show();$f.Activate()",
    `$r=[System.Windows.Forms.MessageBox]::Show($f,${lit(text)},${lit(title)},'${kind === "ask" ? "YesNo" : "OK"}','${kind === "ask" ? "Question" : "Warning"}')`,
    "$f.Close()",
    "[Console]::Out.Write([string]$r)",
  ].join(";");
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    require("child_process").execFile(exe, ["-NoProfile", "-NoLogo", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 600000, windowsHide: true, encoding: "utf8" }, (err, out) => {
        if (kind !== "ask") return resolve("ok");
        resolve(!err && String(out).trim() === "Yes" ? "yes" : "no");
      });
  });
}

/**
 * 默认的加载检测：读取客户端主进程的模块列表，看是否加载了客户端目录里的 version.dll（PowerShell，5 秒超时）。
 * 返回 true / false；查不到（进程已退出、无权限、非 Windows）返回 null，由调用方按「无法确认」处理、不打扰用户。
 * @param {number} pid @param {string} dllPath
 * @returns {Promise<boolean | null>}
 */
function moduleLoaded(pid, dllPath) {
  if (process.platform !== "win32" || !process.env.SystemRoot || !Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(null);
  const lit = (/** @type {string} */ s) => "'" + s.replace(/'/g, "''") + "'";
  const script = [
    "$ErrorActionPreference='Stop'",
    `$t=${lit(dllPath)}`,
    `$m=[Diagnostics.Process]::GetProcessById(${pid}).Modules | Where-Object { [String]::Equals($_.FileName,$t,[StringComparison]::OrdinalIgnoreCase) }`,
    "[Console]::Out.Write([string][bool]$m)",
  ].join(";");
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    require("child_process").execFile(exe, ["-NoProfile", "-NoLogo", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 5000, windowsHide: true, encoding: "utf8", maxBuffer: 4096 }, (err, out) => {
        const v = String(out).trim();
        resolve(err ? null : v === "True" ? true : v === "False" ? false : null);
      });
  });
}

/**
 * @param {{
 *   clientDir: () => string,
 *   payloadDll: string,
 *   guardDir: string,
 *   ClientPatch: { deployClientPatch: Function, checkClientPatch: Function },
 *   defaultConfig: () => object,
 *   restart: (clientDir: string) => Promise<{ ok: boolean, reason?: string }>,
 *   lang?: () => string,
 *   dialog?: typeof nativeDialog,
 *   isDllLoaded?: typeof moduleLoaded,
 *   log?: (msg: string) => void,
 * }} deps
 */
function createPatchGuard(deps) {
  const dialog = deps.dialog || nativeDialog;
  const isDllLoaded = deps.isDllLoaded || moduleLoaded;
  const log = deps.log || (() => {});
  const lang = () => normLang(deps.lang ? deps.lang() : "zh-cn");
  const snapshotPath = path.join(deps.guardDir, "config.json");
  /** 已处理过的客户端会话（主进程 PID）：同一会话只检查、提示一次 */
  const done = new Set();

  /** 补丁正常时保存 config.json 快照（内容变化才写，先写临时文件再改名） */
  function snapshot(dir) {
    const cfg = path.join(dir, "config.json");
    if (!readJson(cfg)) return false;
    const text = fs.readFileSync(cfg);
    try { if (Buffer.compare(fs.readFileSync(snapshotPath), text) === 0) return false; } catch { /* 还没有快照 */ }
    fs.mkdirSync(deps.guardDir, { recursive: true });
    const tmp = `${snapshotPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, snapshotPath);
    return true;
  }

  /** 恢复时可用的配置来源：快照优先；没有快照时在守护目录写一份默认配置作为来源 */
  function configSources() {
    if (readJson(snapshotPath)) return [snapshotPath];
    const def = path.join(deps.guardDir, "default-config.json");
    try {
      fs.mkdirSync(deps.guardDir, { recursive: true });
      fs.writeFileSync(def, JSON.stringify(deps.defaultConfig(), null, 2));
      return [def];
    } catch { return []; }
  }

  /** 询问是否重启；选「是」时调用重启器 */
  async function askRestart(kind, dir, params = {}) {
    const answer = await dialog("ask", TEXT.title[lang()], fmt(TEXT[kind], lang(), params));
    if (answer !== "yes") { log(`用户选择稍后手动重启（${kind}）`); return { prompted: kind, restart: false }; }
    const r = await deps.restart(dir);
    log(r.ok ? "已调用重启器重启客户端" : `重启客户端失败：${r.reason || "unknown"}`);
    return { prompted: kind, restart: true, restartOk: r.ok };
  }

  /**
   * 对一个客户端会话执行一次检查。
   * @param {number} ownerPid 客户端主进程 PID（由桌面摘要的父链校验得出）
   * @returns {Promise<{ action: string, [k: string]: any }>}
   */
  async function run(ownerPid) {
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return { action: "skip", reason: "noOwner" };
    if (done.has(ownerPid)) return { action: "skip", reason: "done" };
    done.add(ownerPid);
    const dir = deps.clientDir();
    if (!dir) return { action: "skip", reason: "noClient" };
    try {
      const status = deps.ClientPatch.checkClientPatch(dir);
      if (status.needsPatch) {
        log(`客户端目录缺少 ${status.missing.join(", ")}，开始恢复`);
        const r = deps.ClientPatch.deployClientPatch(dir, { dll: [deps.payloadDll], config: configSources() });
        if (!r.ok) {
          log(`恢复失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
          const reason = TEXT.reason[r.reason] ? fmt(TEXT.reason[r.reason], lang()) : r.reason;
          await dialog("info", TEXT.title[lang()], fmt(TEXT.failed, lang(), { reason, dir }));
          return { action: "failed", reason: r.reason };
        }
        log(`已恢复 ${r.restored.join(", ")}`);
        return { action: "restored", restored: r.restored, ...(await askRestart("restored", dir, { files: r.restored.join(", ") })) };
      }
      const loaded = await isDllLoaded(ownerPid, path.join(dir, "version.dll"));
      if (loaded === false) {
        log(`补丁文件齐全，但当前客户端（PID ${ownerPid}）没有加载 DLL`);
        return { action: "notLoaded", ...(await askRestart("notLoaded", dir)) };
      }
      // 查不到模块列表时不打扰用户，只记日志；照常保存配置快照
      if (loaded === null) log(`无法确认客户端（PID ${ownerPid}）是否加载了 DLL，跳过重启提示`);
      const saved = snapshot(dir);
      if (saved) log("已更新 config.json 快照");
      return { action: "ok", snapshot: saved };
    } catch (e) {
      log(`检查失败：${e && /** @type {Error} */ (e).message}`);
      return { action: "error" };
    }
  }

  // configSources 供代理设置页的「修复」复用同一套配置来源
  return { run, snapshotPath, configSources };
}

/** 守护日志：写到 %LOCALAPPDATA%\antigravity-proxy\logs\client-guard.log，超过 64 KB 清空重写；写失败不影响功能 */
function fileLogger(file) {
  return (/** @type {string} */ msg) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try { if (fs.statSync(file).size > 64 * 1024) fs.truncateSync(file, 0); } catch { /* 首次写入 */ }
      fs.appendFileSync(file, `${new Date().toISOString()} [插件 ${process.pid}] ${msg}\n`);
    } catch { /* 忽略 */ }
  };
}

module.exports = { createPatchGuard, nativeDialog, moduleLoaded, fileLogger, TEXT };
