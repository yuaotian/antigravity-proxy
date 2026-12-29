#pragma once

// 桌面客户端：DLL 写入 resources/app/ 的两段脚本（原文以原始字符串保存，单测会提取后用 Node 做语法与行为检查）。
// - 入口 agp-client-entry.cjs：把 AppPath 改回 app.asar → 加载主进程钩子 → 加载 asar 里的原入口；
// - 钩子 agp-client-hook.cjs：客户端主界面加载后注入界面翻译与会话摘要脚本；任何异常都吞掉，绝不影响客户端启动。
// 注意：正文里不要出现 )AGPJS" 字样（原始字符串结束符）。
// 注意：MSVC 单个字符串字面量上限约 16 KB（C2026），长脚本拆成多个相邻的原始字符串（编译期自动拼接），每段保持在 16000 字节以内（单测会检查）。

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
// 作用：客户端主界面（http(s)://127.0.0.1:<端口>/；2.40 起为 http，此前为 https）加载后注入
//   1) 界面翻译：语言取 ~/.gemini/antigravity-proxy/i18n-pref.json（IDE 插件按界面语言写入；zh-cn / ru 注入词典，off 还原英文）；
//   2) 会话摘要：只从已安装桌面插件的固定资源加载，配置和指标仅来自桌面插件自己的桥；
//   3) 渲染端代理：客户端就绪前按客户端目录的 config.json 给 Chromium 加代理开关（见 applyChromiumProxy）。
// 约束：只读文件，自身不联网；只注入主界面，不碰内置浏览器等 webview；任何异常都吞掉，绝不影响客户端启动。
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
  // 账号信息白名单核心（可选）：存在才加载，旧版插件没有这个文件时摘要照常工作（只是不显示账号条）
  const ACCOUNT_FILE = path.join(PLUGIN, "shared", "account-core.js");
  const PAGE_FILE = path.join(PLUGIN, "media", "summary-page.js");
  // 输入框动画皮肤（可选）：与摘要同一份插件资源，存在才加载
  const SKIN_FILE = path.join(PLUGIN, "media", "input-skins.js");
  // 提示词优化页面（可选）：存在才加载，缺失时只清理旧界面，不影响摘要
  const OPT_FILE = path.join(PLUGIN, "media", "prompt-optimizer-page.js");
  const PREF = path.join(ROOT, "i18n-pref.json");
  const BRIDGE_DIR = path.join(ROOT, "desktop-summary-bridge");
  const LOG = path.join(BRIDGE_DIR, "client-hook.log");
  // 主界面由本机语言服务器经回环地址提供：2.39 及更早为 HTTPS，2.40 起改为 HTTP（#221），两者都认；
  // 主机必须精确等于 127.0.0.1，内置浏览器等 webview 由 isHub 另行排除
  const PAGE_RE = /^https?:\/\/127\.0\.0\.1:\d{2,5}\//;
  const LANGS = ["zh-cn", "ru"];
  const MAX_SCRIPT = 1024 * 1024;
  const STOP_I18N = "(function(){try{var e=globalThis.__AGP_I18N_ENGINE__;if(e)e.stopActive(true)}catch(x){}})();";
  const DESTROY_OPT = "if(window.__agpOptimizer&&typeof window.__agpOptimizer.destroy==='function'){window.__agpOptimizer.destroy();}window.__agpOptimizer=undefined;";
  const DESTROY_SUMMARY = DESTROY_OPT + "if(window.__agpSummary&&typeof window.__agpSummary.destroy==='function'){window.__agpSummary.destroy();}window.__agpSummary=undefined;void 0;";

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

  // ---------------- 渲染端代理 ----------------
  // DLL 对 Chromium 网络服务进程是旁路模式（避免干扰宿主与语言服务器之间的本地自签名 TLS），渲染端请求因此直连；
  // MCP App 视图要先加载远端沙箱 *.scf.usercontent.goog，直连不通时宿主等 15 秒才降级，表现为「代理设置 / 会话监控」首次打开很慢。
  // 这里在客户端就绪前给 Chromium 加 proxy-server 开关；回环地址（127.0.0.1 / localhost / ::1）Chromium 默认直连，本地 TLS 不受影响；
  // 客户端自己用 setProxy 的会话（SSH 远程连接）仍按它自己的设置走。
  /** 与 DLL 默认私网规则一致（src/core/Config.hpp），路由开启且 use_default_private 未关闭时直连 */
  const PRIVATE_BYPASS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "fc00::/7", "fe80::/10", "::1/128"];
  /** 直连名单单项只允许主机名 / 通配 / CIDR 字符，防止分隔符注入 */
  const BYPASS_ITEM = /^[A-Za-z0-9.*:\/\[\]_-]{1,253}$/;

  /** 路由规则里的直连域名按 DLL 语义转成 Chromium 写法：.a.com = a.com 及其子域；a.com 只匹配自身；含 ? 的通配 Chromium 不支持，跳过 */
  function bypassDomain(d) {
    const s = String(d || "").trim().toLowerCase().replace(/\.$/, "");
    if (!s || s.includes("?")) return [];
    if (s.startsWith(".") && !s.includes("*")) return [s.slice(1), `*${s}`];
    return [s];
  }

  /**
   * 由客户端 config.json 推出 Chromium 代理设置；不适用时返回 { skip: 原因 }。
   * @returns {{ server: string, bypass: string, auth: null | { host: string, port: number, username: string, password: string } } | { skip: string }}
   */
  function chromiumProxy(cfg) {
    const p = cfg && cfg.proxy;
    if (!p || typeof p !== "object") return { skip: "config.json 里没有 proxy" };
    const host = String(p.host || "").trim();
    const port = Number(p.port);
    const type = String(p.type || "socks5").toLowerCase();
    if (!host || !BYPASS_ITEM.test(host)) return { skip: "代理地址为空或无效" };
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { skip: "代理端口为 0 或无效（已禁用代理）" };
    if (type !== "socks5" && type !== "http") return { skip: `不支持的代理类型 ${type}` };
    const username = typeof p.username === "string" ? p.username : "";
    const password = typeof p.password === "string" ? p.password : "";
    if (type === "socks5" && (username || password)) return { skip: "SOCKS5 代理带认证，Chromium 不支持" };
    const rt = cfg.proxy_rules && cfg.proxy_rules.routing;
    const routing = rt && typeof rt === "object" && rt.enabled !== false ? rt : null;
    if (routing && routing.default_action === "direct") return { skip: "路由默认动作为直连" };
    const bypass = ["<local>"];
    if (routing && routing.use_default_private !== false) bypass.push(...PRIVATE_BYPASS);
    for (const r of (routing && Array.isArray(routing.rules) ? routing.rules : [])) {
      if (!r || typeof r !== "object" || r.enabled === false || r.action !== "direct") continue;
      for (const d of Array.isArray(r.domains) ? r.domains : []) bypass.push(...bypassDomain(d));
      for (const c of [].concat(r.ip_cidrs_v4 || [], r.ip_cidrs_v6 || [])) bypass.push(String(c).trim());
    }
    const server = `${type}://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
    const auth = type === "http" && (username || password) ? { host: host.replace(/^\[|\]$/g, ""), port, username, password } : null;
    return { server, bypass: [...new Set(bypass.filter((x) => BYPASS_ITEM.test(x) || x === "<local>"))].join(";"), auth };
  }

  /** 客户端就绪前调用：启动参数里已手动指定代理时不覆盖；只记录决策，不记录账号密码 */
  function applyChromiumProxy() {
    try {
      const cl = app.commandLine;
      if (!cl || typeof cl.appendSwitch !== "function") return;
      if (typeof app.isReady === "function" && app.isReady()) { log("代理：客户端已就绪，无法再设置渲染端代理"); return; }
      if (typeof cl.hasSwitch === "function" && ["proxy-server", "proxy-pac-url", "no-proxy-server"].some((s) => cl.hasSwitch(s))) { log("代理：启动参数已指定代理，保持不变"); return; }
      const file = path.join(path.dirname(process.execPath), "config.json");
      let cfg = null;
      try { cfg = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (e) { log(`代理：读取 ${file} 失败（${e && e.message}），渲染端保持直连`); return; }
      const r = chromiumProxy(cfg);
      if (r.skip) { log(`代理：${r.skip}，渲染端保持直连`); return; }
      cl.appendSwitch("proxy-server", r.server);
      cl.appendSwitch("proxy-bypass-list", r.bypass);
      if (r.auth) {
        const a = r.auth;
        // 只应答本代理的认证质询，其它站点的登录框不碰
        app.on("login", (event, _wc, _details, info, callback) => {
          if (!info || !info.isProxy || String(info.host) !== a.host || Number(info.port) !== a.port) return;
          event.preventDefault();
          callback(a.username, a.password);
        });
      }
      log(`代理：渲染端网络经 ${r.server}（直连名单 ${r.bypass.split(";").length} 项${r.auth ? "，含代理认证" : ""}）`);
    } catch (e) {
      log(`代理：设置失败：${e && e.message}`);
    }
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

  /** 会话摘要代码：core 必须先于 page（账号核心插在两者之间，缺失时跳过）；摘要关闭或脚本缺失时只清理旧界面 */
  function summaryCode() {
    const bridges = readBridges().map((b) => ({ kind: "desktop", port: b.port, token: b.token, pid: b.pid }));
    // 安装、启用与运行是不同状态；没有活跃的本端桥时不挂残留脚本，也不尝试 IDE 桥。
    // #216：资源缺失与未找到本实例的桥都要清理界面，但诊断不能把两者都报成零桥。
    const reason = !bridges.length ? "无本端数据桥" : !fs.existsSync(CORE_FILE) ? "摘要核心缺失" : !fs.existsSync(PAGE_FILE) ? "摘要页面缺失" : "";
    if (reason) return { code: DESTROY_SUMMARY, bridges: bridges.length, reason };
    const host = { kind: "client" };
    // 提示词优化页面排在摘要之前、单独 try 包住，并用自己的全局变量（摘要页面启动时会删除摘要的两个全局变量）；两者出错互不影响
    const opt = fs.existsSync(OPT_FILE) ? `window.__AGP_OPT_HOST=${JSON.stringify(host)};window.__AGP_OPT_BRIDGES=${JSON.stringify(bridges)};try{\n${readText(OPT_FILE)}\n}catch(e){}\n` : DESTROY_OPT;
    // 账号白名单核心：页面启动时就地读取 window.AGPAccountCore，所以必须排在 page 之前
    let account = "";
    try { if (fs.existsSync(ACCOUNT_FILE)) account = `${readText(ACCOUNT_FILE)}\n;\n`; } catch { /* 缺失不影响摘要 */ }
    const code = `${opt}window.__AGP_SUMMARY_HOST=${JSON.stringify(host)};window.__AGP_SUMMARY_BRIDGES=${JSON.stringify(bridges)};\n${readText(CORE_FILE)}\n;\n${account}${readText(PAGE_FILE)}\n;void 0;`;
    return { code, bridges: bridges.length };
  }

)AGPJS"
    // 第二段（与上一段在编译期拼接成同一份脚本；分段只是为了避开 MSVC 单个字符串字面量约 16 KB 的上限）
    R"AGPJS(  // DLL 加载状态：DLL 把加载结果写进客户端日志目录的 load-status.json，这里读取后在主界面里用页面内 toast 提示（取代原来的 Windows 原生弹窗）。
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
    try { out.push({ what: "皮肤", code: readText(SKIN_FILE) }); } catch (e) { /* 未安装皮肤资源时跳过，不影响摘要 */ }
    try { out.push({ what: "提示", code: toastCode() }); } catch (e) { log(`读取加载状态失败：${e && e.message}`); }
    return out.filter((p) => p.code);
  }

  /** 只认主界面：webview（内置浏览器）一律排除，地址必须是本机回环 HTTP(S) */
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

  const describe = (list) => list.map((p) => (p.what === "翻译" ? `翻译=${p.lang}` : p.what === "提示" ? "加载提示" : p.what === "皮肤" ? "输入框皮肤" : `摘要（数据桥 ${p.bridges} 个${p.reason ? "，" + p.reason : ""}）`)).join("，");

  function injectAll(reason) {
    const targets = webContents.getAllWebContents().filter(isHub);
    if (targets.length === 0) return;
    const list = payloads();
    for (const wc of targets) inject(wc, list);
    log(`${reason}：已向 ${targets.length} 个主界面下发 ${describe(list)}`);
  }

  /** 登记、语言偏好与本窗口有效数据桥的指纹，不包含心跳时间。 */
  function signature() {
    const parts = [];
    for (const f of [REG, PREF, CORE_FILE, ACCOUNT_FILE, PAGE_FILE, OPT_FILE, SKIN_FILE]) {
      try { const st = fs.statSync(f); parts.push(`${st.mtimeMs}:${st.size}`); } catch { parts.push("-"); }
    }
    // #216：同端口也可能更换归属或令牌。按 PID 稳定排序，仅在内存中比对摘要，不记录认证信息。
    const active = readBridges().sort((a, b) => a.pid - b.pid).map((b) => [b.pid, b.port, b.token]);
    parts.push(require("crypto").createHash("sha256").update(JSON.stringify(active)).digest("hex"));
    return parts.join("|");
  }

  // 渲染端代理必须在客户端就绪前设置（钩子由入口在原入口之前同步加载，此时尚未就绪）
  applyChromiumProxy();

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
