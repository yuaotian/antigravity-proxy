#pragma once

// 会话摘要位：DLL 写入 IDE 安装目录的两段脚本（原文以原始字符串保存，单测会提取后用 Node 做语法与行为检查）。
// - 入口 agp-summary-entry.mjs：先静态导入主进程钩子，再静态导入 IDE 原入口（静态导入保证都在 app ready 之前执行）；
// - 钩子 agp-summary-hook.cjs：Agent 聊天页加载后，把配套插件登记的摘要脚本注入页面；任何异常都吞掉，绝不影响 IDE 启动。
// 注意：钩子正文里不要出现 )AGPJS" 字样（原始字符串结束符）。

namespace ConversationSummary {

// 入口文件模板：{{ORIGINAL}} 替换为原入口相对 out/ 的文件名（如 main.js）
inline const char* EntryTemplate() {
    return R"AGPJS(// 会话摘要位入口（antigravity-proxy 的 version.dll 生成，勿手改）
// 先加载主进程钩子，再加载 IDE 原入口；在 config.json 中把 ui.conversation_summary 设为 false 后重启 IDE 即自动还原。
// agp-original-main: ./out/{{ORIGINAL}}
import "./agp-summary-hook.cjs";
import "./{{ORIGINAL}}";
)AGPJS";
}

inline const char* HookScript() {
    return R"AGPJS(// 会话摘要位 · IDE 主进程钩子（antigravity-proxy 的 version.dll 生成，勿手改）
// 作用：Agent 聊天页（http://127.0.0.1:<端口>/…?extensionView=true）加载完成后，
//       读取配套插件写在 ~/.gemini/antigravity-proxy/summary-bridge/ 的登记文件，把其中的摘要脚本注入页面。
//       另：设置页（/settings-standalone）加载后，按 ~/.gemini/antigravity-proxy/i18n-pref.json 的语言注入界面翻译（zh-cn / ru；off 时还原英文），
//       翻译引擎与词典路径取自插件常驻登记 client-i18n-hook.json（新文件缺失时回退旧版 client-hook.json）；只翻译设置页，聊天页不翻译。
// 约束：只读登记文件、语言偏好与插件目录里的固定文件名脚本（摘要两个 + 可选的提示词优化页面，翻译引擎与词典）；不联网；任何异常都吞掉，绝不影响 IDE 启动。
"use strict";
(function () {
  let electron = null;
  try { electron = require("electron"); } catch { return; }
  if (!electron || typeof electron !== "object") return;
  const { app, webContents, webFrameMain } = electron;
  if (!app || typeof app.on !== "function" || !webContents || !webFrameMain) return;

  const fs = require("fs");
  const path = require("path");
  const os = require("os");
  const DIR = path.join(os.homedir(), ".gemini", "antigravity-proxy", "summary-bridge");
  const LOG = path.join(DIR, "main-hook.log");
  // 只注入宿主本机聊天页；其它网页、编辑器、Webview 一律不碰
  const PAGE_RE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[^#]*[?&]extensionView=true(?:[&#]|$)/;
  const SCRIPT_NAMES = ["summary-core.js", "summary-page.js"];
  // 提示词优化页面（可选第三个脚本）：登记里有且文件存在才加载；旧版插件不登记它时照常只注入摘要
  const OPT_NAME = "prompt-optimizer-page.js";
  // 账号信息白名单核心（可选）：排在 summary-core 之后、summary-page 之前；旧版插件不登记时页面自行降级（不显示账号条）
  const ACCOUNT_NAME = "account-core.js";
  // 输入框动画皮肤（可选第四个脚本）：同样按「存在才加载」，旧版插件不登记时摘要不受影响
  const SKIN_NAME = "input-skins.js";
  const MAX_SCRIPT = 1024 * 1024;
  // 设置页翻译：设置页（路由 /settings-standalone）与聊天页同属本机 hub 页面；翻译只注入设置页，聊天正文里相同的短词不会被改
  const SETTINGS_RE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/settings-standalone(?:[\/?#]|$)/;
  const ROOT = path.join(os.homedir(), ".gemini", "antigravity-proxy");
  // 翻译登记已改名为 client-i18n-hook.json；旧版 client-hook.json 仅作回退，兼容尚未重写登记的旧扩展
  const REG = path.join(ROOT, "client-i18n-hook.json");
  const LEGACY_REG = path.join(ROOT, "client-hook.json");
  const PREF = path.join(ROOT, "i18n-pref.json");
  const LANGS = ["zh-cn", "ru"];
  const STOP_I18N = "(function(){try{var e=globalThis.__AGP_I18N_ENGINE__;if(e)e.stopActive(true)}catch(x){}})();";

  function log(msg) {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      try { if (fs.statSync(LOG).size > 64 * 1024) fs.truncateSync(LOG, 0); } catch { /* 首次写入 */ }
      fs.appendFileSync(LOG, `${new Date().toISOString()} [主进程 ${process.pid}] ${msg}\n`);
    } catch { /* 日志失败不影响功能 */ }
  }

  function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === "EPERM"); }
  }

  /** 读取仍在运行的插件数据桥（按更新时间倒序） */
  function readBridges() {
    let names = [];
    try { names = fs.readdirSync(DIR); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!/^bridge-\d+\.json$/.test(n)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(DIR, n), "utf8"));
        if (!j || j.v !== 1 || !Number.isInteger(j.pid) || !alive(j.pid)) continue;
        if (!Number.isInteger(j.port) || j.port <= 0 || j.port >= 65536) continue;
        if (typeof j.token !== "string" || !/^[0-9a-f]{16,128}$/.test(j.token) || !Array.isArray(j.scripts)) continue;
        out.push(j);
      } catch { /* 写入中或已损坏的登记文件跳过 */ }
    }
    return out.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  }

  /** 摘要脚本只接受插件目录内的两个固定文件名，按 core → page 顺序拼接；账号核心（可选）插在 page 之前；按 mtime 缓存 */
  const scriptCache = new Map();
  /** 读一个脚本；不合规或读不到返回 null */
  function readOne(file) {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SCRIPT) return null;
    const hit = scriptCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
    const text = fs.readFileSync(file, "utf8");
    scriptCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
    return text;
  }
  function readScripts(list, accountText) {
    const picked = new Map();
    for (const p of list) {
      if (typeof p !== "string" || !path.isAbsolute(p) || !/antigravity-proxy/i.test(p)) continue;
      const base = path.basename(p).toLowerCase();
      if (SCRIPT_NAMES.includes(base) && !picked.has(base)) picked.set(base, p);
    }
    if (!SCRIPT_NAMES.every((name) => picked.has(name))) return "";
    const parts = [];
    for (const name of SCRIPT_NAMES) {
      // 账号核心必须在页面之前（页面启动时就地读取 window.AGPAccountCore）
      if (name === "summary-page.js" && accountText) parts.push(accountText);
      const text = readOne(picked.get(name));
      if (text === null) return "";
      parts.push(text);
    }
    return parts.join("\n;\n");
  }

  /** 账号白名单核心：与优化页面同一信任规则（插件目录内绝对路径 + 固定文件名）；缺失或不合规返回空串 */
  function readAccountScript(list) {
    const p = list.find((x) => typeof x === "string" && path.isAbsolute(x) && /antigravity-proxy/i.test(x) && path.basename(x).toLowerCase() === ACCOUNT_NAME);
    if (!p) return "";
    try {
      const text = readOne(p);
      return text === null ? "" : text;
    } catch { return ""; }
  }

  /** 提示词优化页面：与摘要脚本同一信任规则（插件目录内绝对路径 + 固定文件名）；缺失或不合规返回空串 */
  function readOptScript(list) {
    const p = list.find((x) => typeof x === "string" && path.isAbsolute(x) && /antigravity-proxy/i.test(x) && path.basename(x).toLowerCase() === OPT_NAME);
    if (!p) return "";
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > MAX_SCRIPT) return "";
      const hit = scriptCache.get(p);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
      const text = fs.readFileSync(p, "utf8");
      scriptCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, text });
      return text;
    } catch { return ""; }
  }

  /** 输入框动画皮肤：与优化页面同一信任规则（插件目录内绝对路径 + 固定文件名）；缺失或不合规返回空串 */
  function readSkinScript(list) {
    const p = list.find((x) => typeof x === "string" && path.isAbsolute(x) && /antigravity-proxy/i.test(x) && path.basename(x).toLowerCase() === SKIN_NAME);
    if (!p) return "";
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > MAX_SCRIPT) return "";
      const hit = scriptCache.get(p);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
      const text = fs.readFileSync(p, "utf8");
      scriptCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, text });
      return text;
    } catch { return ""; }
  }

  const DESTROY_OPT = "if(window.__agpOptimizer&&typeof window.__agpOptimizer.destroy==='function'){window.__agpOptimizer.destroy();}window.__agpOptimizer=undefined;";
  const DESTROY = DESTROY_OPT + "if(window.__agpSummary&&typeof window.__agpSummary.destroy==='function'){window.__agpSummary.destroy();}window.__agpSummary=undefined;void 0;";

  function readJson(file) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_SCRIPT) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { return null; }
  }

)AGPJS"
    // 第二段（与上一段在编译期拼接成同一份脚本；分段只是为了避开 MSVC 单个字符串字面量约 16 KB 的上限，单测会检查每段长度）
    R"AGPJS(  /** 只接受插件目录内、文件名在白名单里的绝对路径（与桌面客户端钩子同一规则） */
  function trusted(p, names) {
    return typeof p === "string" && path.isAbsolute(p) && /antigravity-proxy/i.test(p) && names.includes(path.basename(p).toLowerCase());
  }

  /** 读脚本文本，按 mtime + 大小缓存 */
  const textCache = new Map();
  function readText(file) {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SCRIPT) throw new Error("脚本过大或不是文件");
    const hit = textCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
    const text = fs.readFileSync(file, "utf8");
    textCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
    return text;
  }

  /** 界面翻译语言：只认 zh-cn / ru，其余（含文件缺失）一律视为 off */
  function readLang() {
    const j = readJson(PREF);
    const l = String((j && j.lang) || "").toLowerCase();
    return LANGS.includes(l) ? l : "off";
  }

  /** 设置页翻译代码：语言为 off 时下发还原脚本；拼装方式与桌面客户端钩子一致，三个通道注入同一词典时页面内不重启引擎 */
  function i18nCode() {
    const lang = readLang();
    if (lang === "off") return { code: STOP_I18N, lang };
    // 新登记优先，读不到再回退旧版登记
    const reg = readJson(REG) || readJson(LEGACY_REG);
    const i = reg && reg.i18n;
    const dictOk = Boolean(i) && typeof i.dictDir === "string" && path.isAbsolute(i.dictDir) && /antigravity-proxy/i.test(i.dictDir) && path.basename(i.dictDir).toLowerCase() === "i18n-dict";
    if (!dictOk || !trusted(i.core, ["i18n-engine-core.js"]) || !trusted(i.engine, ["dom-translator.js"])) return { code: "", lang };
    const dict = JSON.parse(readText(path.join(i.dictDir, `${lang}.json`)));
    const key = `${lang}:n:${Object.keys((dict && dict.exact) || {}).length}:${((dict && dict.templates) || []).length}`;
    const body = JSON.stringify({ dict: dict || {}, opts: { collect: false, key } });
    return { code: `(function(){try{\n${readText(i.core)}\n${readText(i.engine)}\nvar p=${body};\nglobalThis.__AGP_I18N_ENGINE__.start(p.dict,p.opts);\n}catch(e){}})();`, lang };
  }

  /** 生成要在聊天页执行的代码：没有可用数据桥时只清理旧界面 */
  function payload() {
    try {
      const bridges = readBridges();
      if (bridges.length === 0) return { code: DESTROY, bridges: 0 };
      // 账号核心（可选）：任一在线数据桥登记了它即可加载；缺失时摘要页自动不显示账号条
      let accountText = "";
      for (const b of bridges) { accountText = readAccountScript(b.scripts); if (accountText) break; }
      const scripts = readScripts(bridges[0].scripts, accountText);
      if (!scripts) return { code: DESTROY, bridges: bridges.length };
      const list = JSON.stringify(bridges.map((b) => ({ port: b.port, token: b.token, pid: b.pid })));
      // 优化页面排在摘要之前、单独 try 包住并使用自己的全局变量（摘要页面启动时会删除摘要的全局变量）；两者出错互不影响
      // 新旧版本插件窗口并存时，任一在线数据桥登记了优化页面即可加载（页面会自行跳过不支持优化接口的旧桥）
      let optText = "";
      for (const b of bridges) { optText = readOptScript(b.scripts); if (optText) break; }
      const opt = optText ? `window.__AGP_OPT_HOST={"kind":"ide"};window.__AGP_OPT_BRIDGES=${list};try{\n${optText}\n}catch(e){}\n` : DESTROY_OPT;
      // 输入框动画皮肤与摘要互不影响：单独 try 包住，旧版插件没登记时为空串
      let skinText = "";
      for (const b of bridges) { skinText = readSkinScript(b.scripts); if (skinText) break; }
      const skin = skinText ? `try{\n${skinText}\n}catch(e){}\n` : "";
      return { code: `${opt}${skin}window.__AGP_SUMMARY_BRIDGES=${list};\n${scripts}\n;void 0;`, bridges: bridges.length };
    } catch (e) {
      log(`读取登记失败：${e && e.message}`);
      return { code: "", bridges: 0 };
    }
  }

  function inject(frame, p) {
    if (!p.code) return;
    try {
      const r = frame.executeJavaScript(p.code, false);
      if (r && typeof r.catch === "function") r.catch((e) => log(`注入失败：${e && e.message}`));
    } catch (e) {
      log(`注入失败：${e && e.message}`);
    }
  }

  /** 按页面地址正则收集所有匹配的帧；不传正则时取聊天页 */
  function pageFrames(re) {
    const out = [];
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (wc.isDestroyed() || !wc.mainFrame) continue;
        for (const f of wc.mainFrame.framesInSubtree) if ((re || PAGE_RE).test(f.url)) out.push(f);
      } catch { /* 页面正在关闭 */ }
    }
    return out;
  }

  /** 向所有已打开的设置页下发翻译（语言为 off 时下发还原脚本）；读取失败只记日志，不影响摘要 */
  function injectSettings(reason) {
    const frames = pageFrames(SETTINGS_RE);
    if (frames.length === 0) return;
    let p;
    try { p = i18nCode(); } catch (e) { log(`读取翻译脚本失败：${e && e.message}`); return; }
    for (const f of frames) inject(f, p);
    log(`${reason}：已向 ${frames.length} 个设置页下发翻译=${p.lang}`);
  }

  function injectAll(reason) {
    const p = payload();
    const frames = pageFrames();
    for (const f of frames) inject(f, p);
    if (frames.length > 0) log(`${reason}：已向 ${frames.length} 个聊天页下发（数据桥 ${p.bridges} 个）`);
    injectSettings(reason);
  }

  /** 指纹 = 翻译登记与语言偏好文件（修改时间 + 大小）+ 数据桥登记（文件名 + 端口 + 进程存活）；数据桥部分不含修改时间，插件定时刷新登记时不会重复下发 */
  function registrySig() {
    const parts = [];
    for (const f of [REG, LEGACY_REG, PREF]) {
      try { const st = fs.statSync(f); parts.push(`${st.mtimeMs}:${st.size}`); } catch { parts.push("-"); }
    }
    try {
      for (const n of fs.readdirSync(DIR).filter((x) => /^bridge-\d+\.json$/.test(x)).sort()) {
        const pid = Number(n.slice(7, -5));
        let port = 0;
        try { port = Number(JSON.parse(fs.readFileSync(path.join(DIR, n), "utf8")).port) || 0; } catch { /* 写入中或已删除 */ }
        parts.push(`${n}:${port}:${alive(pid) ? 1 : 0}`);
      }
    } catch { /* 目录不存在 */ }
    return parts.join("|");
  }

  try {
    app.on("web-contents-created", (_e, wc) => {
      wc.on("did-frame-finish-load", (_ev, _isMain, processId, routingId) => {
        try {
          const f = webFrameMain.fromId(processId, routingId);
          if (!f) return;
          if (PAGE_RE.test(f.url)) { inject(f, payload()); log("聊天页加载完成，已注入摘要脚本"); }
          // 设置页的地址同样带 extensionView=true，会同时命中上面的聊天页规则，所以这里不用 else，两条各自独立判断
          if (SETTINGS_RE.test(f.url)) {
            try { const p = i18nCode(); inject(f, p); log(`设置页加载完成，已下发翻译=${p.lang}`); } catch (e) { log(`读取翻译脚本失败：${e && e.message}`); }
          }
        } catch { /* 帧已销毁 */ }
      });
    });

    app.whenReady().then(() => {
      try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* 目录不可写时只靠定时检查 */ }
      let timer = null;
      let lastSig = registrySig();
      const kick = (why) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          const sig = registrySig();
          if (sig === lastSig) return;
          lastSig = sig;
          injectAll(why);
        }, 300);
      };
      // 翻译登记与语言偏好在上一层目录，数据桥登记在 summary-bridge 子目录；fs.watch 不递归，两层都要监听
      for (const dir of [ROOT, DIR]) {
        try {
          const w = fs.watch(dir, () => kick("插件登记或语言偏好变化"));
          if (w && typeof w.on === "function") w.on("error", () => { /* 退回定时检查 */ });
        } catch { /* 退回定时检查 */ }
      }
      const iv = setInterval(() => kick("定时检查"), 15000);
      if (iv && typeof iv.unref === "function") iv.unref();
      log("会话摘要主进程钩子已启动");
    }).catch(() => { /* 忽略 */ });
  } catch (e) {
    log(`钩子初始化失败：${e && e.message}`);
  }
})();
)AGPJS";
}

}  // namespace ConversationSummary
