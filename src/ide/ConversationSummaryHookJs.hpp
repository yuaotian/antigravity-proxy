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
// 约束：只读登记文件与插件目录里的两个脚本；不联网；任何异常都吞掉，绝不影响 IDE 启动。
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
  const MAX_SCRIPT = 1024 * 1024;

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

  /** 摘要脚本只接受插件目录内的两个固定文件名，按 core → page 顺序拼接；按 mtime 缓存 */
  const scriptCache = new Map();
  function readScripts(list) {
    const picked = new Map();
    for (const p of list) {
      if (typeof p !== "string" || !path.isAbsolute(p) || !/antigravity-proxy/i.test(p)) continue;
      const base = path.basename(p).toLowerCase();
      if (SCRIPT_NAMES.includes(base) && !picked.has(base)) picked.set(base, p);
    }
    if (picked.size !== SCRIPT_NAMES.length) return "";
    const parts = [];
    for (const name of SCRIPT_NAMES) {
      const file = picked.get(name);
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_SCRIPT) return "";
      const hit = scriptCache.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { parts.push(hit.text); continue; }
      const text = fs.readFileSync(file, "utf8");
      scriptCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
      parts.push(text);
    }
    return parts.join("\n;\n");
  }

  const DESTROY = "if(window.__agpSummary&&typeof window.__agpSummary.destroy==='function'){window.__agpSummary.destroy();}window.__agpSummary=undefined;void 0;";

  /** 生成要在聊天页执行的代码：没有可用数据桥时只清理旧界面 */
  function payload() {
    try {
      const bridges = readBridges();
      if (bridges.length === 0) return { code: DESTROY, bridges: 0 };
      const scripts = readScripts(bridges[0].scripts);
      if (!scripts) return { code: DESTROY, bridges: bridges.length };
      const list = JSON.stringify(bridges.map((b) => ({ port: b.port, token: b.token, pid: b.pid })));
      return { code: `window.__AGP_SUMMARY_BRIDGES=${list};\n${scripts}\n;void 0;`, bridges: bridges.length };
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

  function pageFrames() {
    const out = [];
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (wc.isDestroyed() || !wc.mainFrame) continue;
        for (const f of wc.mainFrame.framesInSubtree) if (PAGE_RE.test(f.url)) out.push(f);
      } catch { /* 页面正在关闭 */ }
    }
    return out;
  }

  function injectAll(reason) {
    const p = payload();
    const frames = pageFrames();
    for (const f of frames) inject(f, p);
    if (frames.length > 0) log(`${reason}：已向 ${frames.length} 个聊天页下发（数据桥 ${p.bridges} 个）`);
  }

  /** 登记目录指纹：文件名 + 端口 + 进程存活（不含修改时间，插件定时刷新登记时不会重复下发） */
  function registrySig() {
    try {
      return fs.readdirSync(DIR).filter((n) => /^bridge-\d+\.json$/.test(n)).map((n) => {
        const pid = Number(n.slice(7, -5));
        let port = 0;
        try { port = Number(JSON.parse(fs.readFileSync(path.join(DIR, n), "utf8")).port) || 0; } catch { /* 写入中或已删除 */ }
        return `${n}:${port}:${alive(pid) ? 1 : 0}`;
      }).sort().join("|");
    } catch {
      return "";
    }
  }

  try {
    app.on("web-contents-created", (_e, wc) => {
      wc.on("did-frame-finish-load", (_ev, _isMain, processId, routingId) => {
        try {
          const f = webFrameMain.fromId(processId, routingId);
          if (f && PAGE_RE.test(f.url)) { inject(f, payload()); log("聊天页加载完成，已注入摘要脚本"); }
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
      try {
        const w = fs.watch(DIR, () => kick("插件登记变化"));
        if (w && typeof w.on === "function") w.on("error", () => { /* 退回定时检查 */ });
      } catch { /* 退回定时检查 */ }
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
