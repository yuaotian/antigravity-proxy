// 客户端「Agy-Proxy」代理设置页：服务端控制台（proxy-console.js）、单文件 HTML 组装与 MCP 工具声明。
// 全部在临时目录里进行：不触碰真实客户端安装目录、不启动或关闭任何进程（重启器、资源管理器与网络探测均注入替身）。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createProxyConsole, toUiLang, toPanelPref } = require("../../desktop-plugin/proxy-console");
const { buildProxyConsoleHtml, MAX_MCP_APP_HTML_BYTES } = require("../../desktop-plugin/ui-builder");
const { createDesktopMcpServer } = require("../../desktop-plugin/server");
const ConfigCore = require("../../shared/config-core");

function fixture(t, { withIde = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-console-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const client = path.join(root, "client");
  const ide = path.join(root, "ide");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, "Antigravity.exe"), "MZ");
  fs.writeFileSync(path.join(client, "version.dll"), "MZ");
  const raw = ConfigCore.exportObject(ConfigCore.defaultForm(), {});
  fs.writeFileSync(path.join(client, "config.json"), JSON.stringify(raw, null, 2));
  if (withIde) {
    fs.mkdirSync(ide, { recursive: true });
    fs.writeFileSync(path.join(ide, "config.json"), JSON.stringify(raw, null, 2));
  }
  const calls = { relaunch: [], reveal: [], pref: [] };
  let pref = "auto";
  const deps = {
    home,
    getClientDir: () => client,
    getIdeDir: () => (withIde ? ide : ""),
    getUiLang: () => "zh",
    getUiLangPref: () => pref,
    setUiLangPref: async (p) => { calls.pref.push(p); pref = p; return true; },
    relaunch: async (exe) => { calls.relaunch.push(exe); return { ok: true }; },
    reveal: (target, select) => { calls.reveal.push([target, select]); },
    probe: async (proxy) => ({ ok: true, proxy }),
    scan: async (opts) => ({ candidates: [], current: opts.current }),
    now: () => new Date(2026, 11, 2, 9, 5, 7).getTime(),
  };
  return { root, home, client, ide, raw, calls, deps, console: createProxyConsole(deps) };
}

test("ready：读取客户端目录的 config.json，默认客户端页签；本机没有 IDE 时不显示页签条", async (t) => {
  const f = fixture(t);
  const [m] = await f.console.handle({ type: "ready" });
  assert.equal(m.type, "init");
  assert.equal(m.lang, "zh-cn");
  assert.equal(m.languagePref, "auto");
  assert.equal(m.read.status, "ok");
  assert.equal(m.read.raw.proxy.port, f.raw.proxy.port);
  assert.equal(m.meta.target, "client");
  assert.equal(m.meta.clientAvailable, false);
  assert.equal(m.meta.installDir, f.client);
  assert.equal(m.meta.patch.dllExists, true);
  assert.equal(m.meta.pendingRestart, false);
});

test("save：非法配置被宿主二次校验拦截且文件不变；合法配置原子写入、留备份并标记待重启", async (t) => {
  const f = fixture(t);
  const file = path.join(f.client, "config.json");
  const before = fs.readFileSync(file, "utf8");
  const bad = JSON.parse(JSON.stringify(f.raw));
  // 端口越界会被规范化回退为默认值；用校验器必拒的非法 CIDR 构造错误配置
  bad.fake_ip = { ...bad.fake_ip, cidr: "999.1.1.1/40" };
  const [r1] = await f.console.handle({ type: "save", raw: bad });
  assert.equal(r1.type, "saved");
  assert.equal(r1.ok, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  const good = JSON.parse(JSON.stringify(f.raw));
  good.proxy.type = "http";
  good.proxy.port = 7897;
  const [r2] = await f.console.handle({ type: "save", raw: good });
  assert.equal(r2.ok, true);
  assert.equal(r2.meta.pendingRestart, true);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.proxy.type, "http");
  assert.equal(saved.proxy.port, 7897);
  // 备份写在插件自己的目录里，不放进客户端安装目录
  const backups = path.join(f.home, ".gemini", "antigravity-proxy", "config-backups", "client");
  assert.ok(fs.existsSync(backups) && fs.readdirSync(backups).length > 0);
});

test("restart：客户端页签调用重启器（传入客户端主程序路径）并清除待重启；失败如实提示；IDE 页签只给提示", async (t) => {
  const f = fixture(t, { withIde: true });
  await f.console.handle({ type: "save", raw: f.raw });
  const out = await f.console.handle({ type: "restart" });
  assert.deepEqual(f.calls.relaunch, [path.join(f.client, "Antigravity.exe")]);
  assert.equal(out[0].type, "toast");
  assert.equal(out[1].meta.pendingRestart, false);

  const g = fixture(t);
  g.deps.relaunch = async () => ({ ok: false, reason: "spawnFailed" });
  const failing = createProxyConsole(g.deps);
  const [e] = await failing.handle({ type: "restart" });
  assert.equal(e.kind, "error");
  assert.match(e.text, /spawnFailed/);

  // 切到 IDE 页签后重启只提示，不调用重启器
  const [init] = await f.console.handle({ type: "setTarget", target: "ide" });
  assert.equal(init.meta.target, "ide");
  assert.equal(init.meta.clientAvailable, true);
  const before = f.calls.relaunch.length;
  const [hint] = await f.console.handle({ type: "restart" });
  assert.equal(hint.kind, "info");
  assert.equal(f.calls.relaunch.length, before);
});

test("setTarget：本机没有 IDE 时拒绝切换并提示；setLanguage 写回桌面设置的 clientUiLang", async (t) => {
  const f = fixture(t);
  const [warn] = await f.console.handle({ type: "setTarget", target: "ide" });
  assert.equal(warn.type, "toast");
  assert.equal(f.console.getTarget(), "client");
  const [lang] = await f.console.handle({ type: "setLanguage", lang: "ru" });
  assert.deepEqual(f.calls.pref, ["ru"]);
  assert.equal(lang.type, "lang");
  assert.equal(lang.languagePref, "ru");
  assert.equal(toUiLang("zh-cn"), "zh");
  assert.equal(toUiLang("auto"), "auto");
  assert.equal(toPanelPref("zh"), "zh-cn");
});

test("probe / scan / export / 打开文件：探测与扫描转交注入的实现；导出写带时间戳的新文件且不覆盖；定位文件走资源管理器替身", async (t) => {
  const f = fixture(t);
  const [p] = await f.console.handle({ type: "probe", proxy: { host: "127.0.0.1", port: 7890, type: "socks5" } });
  assert.equal(p.type, "probeResult");
  assert.equal(p.result.ok, true);
  const [s] = await f.console.handle({ type: "scan", proxy: { host: "127.0.0.1", port: 7890 } });
  assert.equal(s.type, "scanResult");
  assert.equal(s.result.current.port, 7890);
  const [ex] = await f.console.handle({ type: "export", raw: f.raw });
  const exported = path.join(f.client, "config.export-20261202-090507.json");
  assert.ok(fs.existsSync(exported));
  assert.match(ex.text, /config\.export-20261202-090507\.json/);
  // 同一秒再导出不会覆盖已有文件
  const [again] = await f.console.handle({ type: "export", raw: f.raw });
  assert.equal(again.kind, "error");
  await f.console.handle({ type: "openConfigFile" });
  assert.deepEqual(f.calls.reveal.at(-1), [path.join(f.client, "config.json"), true]);
  const [nologs] = await f.console.handle({ type: "openLogs" });
  assert.equal(nologs.kind, "warn");
  const [unk] = [await f.console.handle({ type: "unknown" })];
  assert.deepEqual(unk, []);
});

test("buildProxyConsoleHtml：单文件、字体内联、VS Code 接口替身先于面板脚本加载", () => {
  const html = buildProxyConsoleHtml({ lang: "en", version: "9.9.9" });
  assert.ok(Buffer.byteLength(html) < MAX_MCP_APP_HTML_BYTES);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /data:font\/ttf;base64,/);
  assert.doesNotMatch(html, /\.\/codicon\.ttf/);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.ok(html.indexOf("acquireVsCodeApi = () =>") < html.indexOf("const vscode = acquireVsCodeApi()"));
  assert.ok(html.indexOf("AGPConfigCore") < html.indexOf("const vscode = acquireVsCodeApi()"));
});

test("MCP：open_agy_proxy 声明 global 与 aux_pane 入口；agy_proxy_call 仅页面可见、拒绝非法消息并转交控制台", async () => {
  const seen = [];
  const server = createDesktopMcpServer({
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "agp-console-mcp-")),
    inspectOwner: async () => null,
    proxyConsole: { handle: async (m) => { seen.push(m.type); return [{ type: "toast", kind: "info", text: "ok" }]; } },
  });
  const call = (id, method, params) => server.handleMessage({ jsonrpc: "2.0", id, method, params });
  await call(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {} });
  const tools = (await call(2, "tools/list", {})).result.tools;
  const open = tools.find((x) => x.name === "open_agy_proxy");
  assert.deepEqual(open._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type).sort(), ["aux_pane", "global"]);
  assert.equal(open._meta.ui.resourceUri, "ui://antigravity-proxy-monitor/agy-proxy.html");
  assert.deepEqual(tools.find((x) => x.name === "agy_proxy_call")._meta.ui.visibility, ["app"]);
  const res = (await call(3, "resources/read", { uri: "ui://antigravity-proxy-monitor/agy-proxy.html" })).result.contents[0];
  assert.equal(res.mimeType, "text/html;profile=mcp-app");
  assert.equal((await call(4, "tools/call", { name: "agy_proxy_call", arguments: { msg: "x" } })).error.code, -32602);
  const ok = (await call(5, "tools/call", { name: "agy_proxy_call", arguments: { msg: { type: "ready" } } })).result.structuredContent;
  assert.deepEqual(seen, ["ready"]);
  assert.equal(ok.messages[0].text, "ok");
});
