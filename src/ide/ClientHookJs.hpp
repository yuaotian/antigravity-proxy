#pragma once

// 桌面客户端：DLL 写入 resources/app/ 的两段脚本（原文以原始字符串保存，单测会提取后用 Node 做语法与行为检查）。
// - 入口 agp-client-entry.cjs：把 AppPath 改回 app.asar → 加载主进程钩子 → 加载 asar 里的原入口；
// - 钩子 agp-client-hook.cjs：客户端主界面加载后注入界面翻译与会话摘要脚本；任何异常都吞掉，绝不影响客户端启动。
// 注意：正文里不要出现 )AGPJS" 字样（原始字符串结束符）。

namespace ClientHook {

// 入口模板：{{MAIN}} 替换为 app.asar 内原入口的相对路径（如 dist/main.js）
inline const char* EntryTemplate() {
    return R"AGPJS(// 桌面客户端入口（antigravity-proxy 的 version.dll 生成，勿手改）
// 先加载主进程钩子，再加载 app.asar 里的原入口；在客户端目录的 config.json 中把 ui.client_hook 设为 false 后重启客户端，
// DLL 会删除整个 resources/app 目录，客户端回到只从 app.asar 启动。
// agp-original-main: {{MAIN}}
"use strict";
const path = require("path");
const asarDir = path.join(process.resourcesPath, "app.asar");
try {
  // Electron 从 resources/app 启动时 app.getAppPath() 指向本目录；改回 app.asar，客户端内部按 AppPath 找资源的逻辑与原来完全一致
  const { app } = require("electron");
  if (app && typeof app.setAppPath === "function") app.setAppPath(asarDir);
} catch { /* 忽略 */ }
try { require("./agp-client-hook.cjs"); } catch { /* 钩子异常不影响客户端启动 */ }
require(path.join(asarDir, "{{MAIN}}"));
)AGPJS";
}

// 方案 B 入口模板：app.asar 内 package.json 的 main 指向 resources/agp-m.cjs（即本文件）；
// {{RAW}} 为 asar 内 main 的原文（还原用），{{MAIN}} 为规范化后的相对路径。Electron 本来就从 app.asar 启动，不需要改 AppPath。
inline const char* AsarEntryTemplate() {
    return R"AGPJS(// 桌面客户端入口（方案 B，antigravity-proxy 的 version.dll 生成，勿手改）
// app.asar 内 package.json 的 main 被等长改写为指向本文件；本文件先加载主进程钩子，再加载 app.asar 里的原入口。
// 在客户端目录的 config.json 中把 ui.client_hook 设为 false 后重启客户端，DLL 会把 main 还原并删除本文件。
// agp-original-main: {{RAW}}
"use strict";
const path = require("path");
try { require("./agp-client-hook.cjs"); } catch { /* 钩子异常不影响客户端启动 */ }
require(path.join(process.resourcesPath, "app.asar", "{{MAIN}}"));
)AGPJS";
}

inline const char* HookScript() {
    return R"AGPJS(// 桌面客户端 · 主进程钩子（antigravity-proxy 的 version.dll 生成，勿手改）
// 作用：客户端主界面（https://127.0.0.1:<端口>/）加载后注入
//   1) 界面翻译：语言取 ~/.gemini/antigravity-proxy/i18n-pref.json（IDE 插件按界面语言写入；zh-cn / ru 注入词典，off 还原英文）；
//   2) 会话摘要：只从已安装桌面插件的固定资源加载，配置和指标仅来自桌面插件自己的桥。
// 约束：只读文件，不联网；只注入主界面，不碰内置浏览器等 webview；任何异常都吞掉，绝不影响客户端启动。
"use strict";
(function () {
  let electron = null;
  try { electron = require("electron"); } catch { return; }
  if (!electron || typeof electron !== "object") return;
  const { app, webContents } = electron;
  if (!app || typeof app.on !== "function" || !webContents) return;

  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  const ROOT = path.join(os.homedir(), ".gemini", "antigravity-proxy");
  const REG = path.join(ROOT, "client-i18n-hook.json");
  const LEGACY_REG = path.join(ROOT, "client-hook.json");
  const PLUGIN = path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-proxy-monitor");
  const CORE_FILE = path.join(PLUGIN, "shared", "summary-core.js");
  const PAGE_FILE = path.join(PLUGIN, "media", "summary-page.js");
  const PREF = path.join(ROOT, "i18n-pref.json");
  const BRIDGE_DIR = path.join(ROOT, "desktop-summary-bridge");
  const LOG = path.join(BRIDGE_DIR, "client-hook.log");
  // 主界面由本机语言服务器经回环 HTTPS 提供；主机必须精确等于 127.0.0.1
  const PAGE_RE = /^https:\/\/127\.0\.0\.1:\d{2,5}\//;
  const LANGS = ["zh-cn", "ru"];
  const MAX_SCRIPT = 1024 * 1024;
  const STOP_I18N = "(function(){try{var e=globalThis.__AGP_I18N_ENGINE__;if(e)e.stopActive(true)}catch(x){}})();";
  const DESTROY_SUMMARY = "if(window.__agpSummary&&typeof window.__agpSummary.destroy==='function'){window.__agpSummary.destroy();}window.__agpSummary=undefined;void 0;";

  function log(msg) {
    try {
      fs.mkdirSync(BRIDGE_DIR, { recursive: true });
      try { if (fs.statSync(LOG).size > 64 * 1024) fs.truncateSync(LOG, 0); } catch { /* 首次写入 */ }
      fs.appendFileSync(LOG, `${new Date().toISOString()} [客户端主进程 ${process.pid}] ${msg}\n`);
    } catch { /* 日志失败不影响功能 */ }
  }

  function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === "EPERM"); }
  }

  function readJson(file) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_SCRIPT) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { return null; }
  }

  /** 只接受插件目录内、文件名在白名单里的绝对路径 */
  function trusted(p, names) {
    return typeof p === "string" && path.isAbsolute(p) && /antigravity-proxy/i.test(p) && names.includes(path.basename(p).toLowerCase());
  }

  /** 读脚本文本，按 mtime + 大小缓存 */
  const cache = new Map();
  function readText(file) {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SCRIPT) throw new Error("脚本过大或不是文件");
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
    const text = fs.readFileSync(file, "utf8");
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
    return text;
  }

  function readLang() {
    const j = readJson(PREF);
    const l = String((j && j.lang) || "").toLowerCase();
    return LANGS.includes(l) ? l : "off";
  }

  /** 界面翻译代码：语言为 off 时下发还原脚本；拼装方式与 IDE 侧 i18n-injector-core 的 buildInjectionSource 一致 */
  function i18nCode(reg) {
    const lang = readLang();
    if (lang === "off") return { code: STOP_I18N, lang };
    const i = reg && reg.i18n;
    const dictOk = Boolean(i) && typeof i.dictDir === "string" && path.isAbsolute(i.dictDir) && /antigravity-proxy/i.test(i.dictDir) && path.basename(i.dictDir).toLowerCase() === "i18n-dict";
    if (!dictOk || !trusted(i.core, ["i18n-engine-core.js"]) || !trusted(i.engine, ["dom-translator.js"])) return { code: "", lang };
    const dict = JSON.parse(readText(path.join(i.dictDir, `${lang}.json`)));
    // key 与 IDE 侧翻译守护相同：多个通道（DLL 钩子 / IDE 守护 / Sidecar）注入同一词典时页面内不重启引擎
    const key = `${lang}:n:${Object.keys((dict && dict.exact) || {}).length}:${((dict && dict.templates) || []).length}`;
    const payload = JSON.stringify({ dict: dict || {}, opts: { collect: false, key } });
    return { code: `(function(){try{\n${readText(i.core)}\n${readText(i.engine)}\nvar p=${payload};\nglobalThis.__AGP_I18N_ENGINE__.start(p.dict,p.opts);\n}catch(e){}})();`, lang };
  }

  /** 仍在运行的插件数据桥（按更新时间倒序）；校验规则与 IDE 主进程钩子相同 */
  function readBridges() {
    let names = [];
    try { names = fs.readdirSync(BRIDGE_DIR); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!/^bridge-\d+\.json$/.test(n)) continue;
      const j = readJson(path.join(BRIDGE_DIR, n));
      // 全局插件也会被 IDE 的 agy 启动；必须属于当前桌面实例，不能挑更新时间最近的进程。
      if (!j || j.v !== 1 || j.kind !== "desktop" || j.desktopOwnerPid !== process.pid || !Number.isInteger(j.pid) || n !== `bridge-${j.pid}.json` || !alive(j.pid)) continue;
      if (!Number.isInteger(j.port) || j.port <= 0 || j.port >= 65536) continue;
      if (typeof j.token !== "string" || !/^[0-9a-f]{16,128}$/.test(j.token)) continue;
      out.push(j);
    }
    return out.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  }

  /** 会话摘要代码：core 必须先于 page；摘要关闭或脚本缺失时只清理旧界面 */
  function summaryCode() {
    const bridges = readBridges().map((b) => ({ kind: "desktop", port: b.port, token: b.token, pid: b.pid }));
    // 安装、启用与运行是不同状态；没有活跃的本端桥时不挂残留脚本，也不尝试 IDE 桥。
    if (!bridges.length || !fs.existsSync(CORE_FILE) || !fs.existsSync(PAGE_FILE)) return { code: DESTROY_SUMMARY, bridges: 0 };
    const host = { kind: "client" };
    const code = `window.__AGP_SUMMARY_HOST=${JSON.stringify(host)};window.__AGP_SUMMARY_BRIDGES=${JSON.stringify(bridges)};\n${readText(CORE_FILE)}\n;\n${readText(PAGE_FILE)}\n;void 0;`;
    return { code, bridges: bridges.length };
  }

  // DLL 加载状态：DLL 把加载结果写进客户端日志目录的 load-status.json，这里读取后在主界面里用页面内 toast 提示（取代原来的 Windows 原生弹窗）。
  // 成功按 DLL 版本标识只提示一次，失败（BYPASS 模式）每个新状态提示一次；已提示记录写在登记目录下，写不进去最多重复提示。
  const SEEN = path.join(ROOT, "client-load-seen.json");
  const TOAST_TEXT = {
    ok: {
      "zh-cn": "Antigravity-Proxy 已加载，代理补丁已生效。同一版本只提示这一次。",
      ru: "Antigravity-Proxy загружен, патч прокси работает. Это уведомление показывается один раз для каждой версии.",
      en: "Antigravity-Proxy loaded successfully and the proxy patch is active. This notice appears once per version.",
    },
    fail: {
      "zh-cn": "Antigravity-Proxy 已加载，但配置读取失败，已进入 BYPASS 模式（代理不会生效）。请检查客户端目录里的 config.json 与 logs 日志。",
      ru: "Antigravity-Proxy загружен, но не удалось прочитать конфигурацию: включён режим BYPASS (прокси не действует). Проверьте config.json и папку logs в каталоге клиента.",
      en: "Antigravity-Proxy loaded, but reading its configuration failed, so it is in BYPASS mode (the proxy has no effect). Check config.json and the logs folder in the client directory.",
    },
  };

  /** 读取客户端日志目录（DLL 同目录的 logs，TEMP 兜底）里的加载状态，多份时取时间最新的；格式不符的一律跳过 */
  function readLoadStatus() {
    const dirs = [path.join(path.dirname(process.execPath), "logs"), path.join(os.tmpdir(), "antigravity-proxy-logs")];
    let best = null;
    for (const d of dirs) {
      const j = readJson(path.join(d, "load-status.json"));
      const valid = j && j.v === 1 && typeof j.identity === "string" && j.identity && typeof j.success === "boolean" && Number.isFinite(j.time);
      if (valid && (!best || j.time > best.time)) best = j;
    }
    return best;
  }

  /** 需要提示时返回页面内 toast 的注入代码（并记下已提示），否则返回空串 */
  function toastCode() {
    const st = readLoadStatus();
    if (!st) return "";
    const seen = readJson(SEEN) || {};
    if (st.success ? seen.identity === st.identity : seen.failTime === st.time) return "";
    try { fs.writeFileSync(SEEN, JSON.stringify(st.success ? { ...seen, identity: st.identity } : { ...seen, failTime: st.time })); } catch { /* 写不进去最多重复提示 */ }
    const l = readLang();
    const text = TOAST_TEXT[st.success ? "ok" : "fail"][l === "off" ? "en" : l];
    const bar = st.success ? "#22c55e" : "#ef4444";
    const auto = st.success ? "setTimeout(function(){d.remove()},8000);" : "";
    return `(function(){try{var o=document.getElementById("agp-load-toast");if(o)o.remove();var d=document.createElement("div");d.id="agp-load-toast";d.setAttribute("role","status");d.style.cssText="position:fixed;right:16px;bottom:16px;max-width:360px;padding:10px 14px;border-radius:8px;border-left:4px solid ${bar};background:#1f2937;color:#f9fafb;font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35);z-index:2147483647;cursor:pointer";d.textContent=${JSON.stringify(text)};d.onclick=function(){d.remove()};(document.body||document.documentElement).appendChild(d);${auto}}catch(e){}})();`;
  }

  function payloads() {
    const reg = readJson(REG) || readJson(LEGACY_REG); // 旧登记仅作翻译兼容，绝不作为桌面摘要配置。
    const out = [];
    try { out.push({ what: "翻译", ...i18nCode(reg) }); } catch (e) { log(`读取翻译脚本失败：${e && e.message}`); }
    try { out.push({ what: "摘要", ...summaryCode() }); } catch (e) { log(`读取摘要脚本失败：${e && e.message}`); }
    try { out.push({ what: "提示", code: toastCode() }); } catch (e) { log(`读取加载状态失败：${e && e.message}`); }
    return out.filter((p) => p.code);
  }

  /** 只认主界面：webview（内置浏览器）一律排除，地址必须是本机回环 HTTPS */
  function isHub(wc) {
    try {
      if (!wc || wc.isDestroyed()) return false;
      if (typeof wc.getType === "function" && wc.getType() === "webview") return false;
      return PAGE_RE.test(wc.getURL());
    } catch { return false; }
  }

  function inject(wc, list) {
    for (const p of list) {
      try {
        const r = wc.mainFrame.executeJavaScript(p.code, false);
        if (r && typeof r.catch === "function") r.catch((e) => log(`${p.what}注入失败：${e && e.message}`));
      } catch (e) {
        log(`${p.what}注入失败：${e && e.message}`);
      }
    }
  }

  const describe = (list) => list.map((p) => (p.what === "翻译" ? `翻译=${p.lang}` : p.what === "提示" ? "加载提示" : `摘要（数据桥 ${p.bridges} 个）`)).join("，");

  function injectAll(reason) {
    const targets = webContents.getAllWebContents().filter(isHub);
    if (targets.length === 0) return;
    const list = payloads();
    for (const wc of targets) inject(wc, list);
    log(`${reason}：已向 ${targets.length} 个主界面下发 ${describe(list)}`);
  }

  /** 登记、语言偏好与数据桥的指纹（数据桥只看文件名、端口与进程存活，定时刷新登记不会重复下发） */
  function signature() {
    const parts = [];
    for (const f of [REG, PREF, CORE_FILE, PAGE_FILE]) {
      try { const st = fs.statSync(f); parts.push(`${st.mtimeMs}:${st.size}`); } catch { parts.push("-"); }
    }
    try {
      for (const n of fs.readdirSync(BRIDGE_DIR).filter((x) => /^bridge-\d+\.json$/.test(x)).sort()) {
        const j = readJson(path.join(BRIDGE_DIR, n));
        parts.push(`${n}:${(j && j.port) || 0}:${alive(Number(n.slice(7, -5))) ? 1 : 0}`);
      }
    } catch { /* 目录不存在 */ }
    return parts.join("|");
  }

  try {
    app.on("web-contents-created", (_e, wc) => {
      // dom-ready：页面每次（重新）加载后注入；语言服务器重启换端口时客户端会整页重载，这里会再次触发
      wc.on("dom-ready", () => {
        if (!isHub(wc)) return;
        const list = payloads();
        inject(wc, list);
        log(`主界面加载完成（类型 ${typeof wc.getType === "function" ? wc.getType() : "?"}），已下发 ${describe(list)}`);
      });
    });

    app.whenReady().then(() => {
      try { if (typeof app.getAppPath === "function") log(`客户端钩子已启动（AppPath=${app.getAppPath()}，版本 ${app.getVersion()}）`); } catch { /* 忽略 */ }
      let timer = null;
      let lastSig = signature();
      const kick = (why) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          const sig = signature();
          if (sig === lastSig) return;
          lastSig = sig;
          injectAll(why);
        }, 300);
      };
      for (const dir of [ROOT, BRIDGE_DIR]) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const w = fs.watch(dir, () => kick("登记或语言偏好变化"));
          if (w && typeof w.on === "function") w.on("error", () => { /* 退回定时检查 */ });
        } catch { /* 退回定时检查 */ }
      }
      const iv = setInterval(() => kick("定时检查"), 15000);
      if (iv && typeof iv.unref === "function") iv.unref();
    }).catch(() => { /* 忽略 */ });
  } catch (e) {
    log(`钩子初始化失败：${e && e.message}`);
  }
})();
)AGPJS";
}

}  // namespace ClientHook
