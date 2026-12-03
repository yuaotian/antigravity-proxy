// 客户端「Agy-Proxy」代理设置页：服务端控制台（proxy-console.js）、单文件 HTML 组装与 MCP 工具声明。
// 全部在临时目录里进行：不触碰真实客户端安装目录、不启动或关闭任何进程（重启器、资源管理器与网络探测均注入替身）。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createProxyConsole, relaunchScripts, toUiLang, toPanelPref } = require("../../desktop-plugin/proxy-console");
const { buildProxyConsoleHtml, proxyConsoleIcons, slimI18n, CONSOLE_FONT, MAX_MCP_APP_HTML_BYTES } = require("../../desktop-plugin/ui-builder");
const { createDesktopMcpServer } = require("../../desktop-plugin/server");
const ConfigCore = require("../../shared/config-core");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-console-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const client = path.join(root, "client");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, "Antigravity.exe"), "MZ");
  fs.writeFileSync(path.join(client, "version.dll"), "MZ");
  const raw = ConfigCore.exportObject(ConfigCore.defaultForm(), {});
  fs.writeFileSync(path.join(client, "config.json"), JSON.stringify(raw, null, 2));
  const calls = { relaunch: [], reveal: [], pref: [] };
  let pref = "auto";
  const deps = {
    home,
    getClientDir: () => client,
    getUiLang: () => "zh",
    getUiLangPref: () => pref,
    setUiLangPref: async (p) => { calls.pref.push(p); pref = p; return true; },
    relaunch: async (exe) => { calls.relaunch.push(exe); return { ok: true }; },
    reveal: (target, select) => { calls.reveal.push([target, select]); },
    probe: async (proxy) => ({ ok: true, proxy }),
    scan: async (opts) => ({ candidates: [], current: opts.current }),
    now: () => new Date(2026, 11, 2, 9, 5, 7).getTime(),
  };
  return { root, home, client, raw, calls, deps, console: createProxyConsole(deps) };
}

test("ready：读取客户端目录的 config.json；只配置当前入口（客户端），不显示 IDE / 客户端页签条", async (t) => {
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

test("restart：调用重启器（传入客户端主程序路径）并清除待重启；失败如实提示", async (t) => {
  const f = fixture(t);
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
});

/** 最小 PE 头（Machine 字段在 e_lfanew+4）：让架构校验通过 */
function makePe(/** @type {number} */ machine, /** @type {number} */ tag = 0) {
  const buf = Buffer.alloc(512);
  buf.writeUInt32LE(0x80, 0x3c);
  Buffer.from([0x50, 0x45, 0x00, 0x00]).copy(buf, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  buf.writeUInt8(tag, 0x100);
  return buf;
}

test("repair / updateDll：用插件随附的 DLL 补回缺失文件、更新不同的 DLL；没有随附 DLL 时退回 doctor.bat 提示", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.client, "Antigravity.exe"), makePe(0x8664));
  fs.writeFileSync(path.join(f.client, "version.dll"), makePe(0x8664, 1));
  // 没有随附 DLL：保持旧提示，不动客户端目录
  const [hint] = await f.console.handle({ type: "repair" });
  assert.equal(hint.kind, "warn");
  assert.match(hint.text, /doctor.bat/);
  const [m0] = await f.console.handle({ type: "ready" });
  assert.equal(m0.meta.patch.dllStatus, "noPayload");

  const payloadDll = path.join(f.root, "payload", "version.dll");
  fs.mkdirSync(path.dirname(payloadDll), { recursive: true });
  fs.writeFileSync(payloadDll, makePe(0x8664, 2));
  const snap = path.join(f.root, "guard", "config.json");
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  fs.writeFileSync(snap, JSON.stringify(f.raw));
  const c = createProxyConsole({ ...f.deps, payloadDll, configSources: () => [snap] });
  const [m1] = await c.handle({ type: "ready" });
  assert.equal(m1.meta.patch.dllStatus, "different");

  // 更新：旧 DLL 改名保留，新文件换入，标记待重启
  const [u, um] = await c.handle({ type: "updateDll" });
  assert.equal(u.kind, "info");
  assert.equal(um.meta.patch.dllStatus, "same");
  assert.equal(um.meta.pendingRestart, true);
  assert.ok(fs.readdirSync(f.client).some((n) => n.startsWith("version.dll.agp-old-")));
  const [same] = await c.handle({ type: "updateDll" });
  assert.equal(same.kind, "info");

  // 修复：DLL 与 config.json 都缺失时一起补回（config 取补丁守护的快照）
  fs.unlinkSync(path.join(f.client, "version.dll"));
  fs.unlinkSync(path.join(f.client, "config.json"));
  const [init, toast] = await c.handle({ type: "repair" });
  assert.equal(init.type, "init");
  assert.equal(init.meta.patch.dllExists, true);
  assert.equal(init.read.status, "ok");
  assert.equal(toast.kind, "info");
  assert.deepEqual(fs.readFileSync(path.join(f.client, "version.dll")), fs.readFileSync(payloadDll));

  // 架构不一致：拒绝复制并如实提示，不留半成品
  fs.unlinkSync(path.join(f.client, "version.dll"));
  fs.writeFileSync(payloadDll, makePe(0x14c));
  const [bad] = await c.handle({ type: "repair" });
  assert.equal(bad.kind, "error");
  assert.equal(fs.existsSync(path.join(f.client, "version.dll")), false);
});

test("setTarget 被忽略（只配置客户端，页面无法切到 IDE 配置）；setLanguage 写回桌面设置的 clientUiLang", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.console.handle({ type: "setTarget", target: "ide" }), []);
  assert.equal(f.console.getTarget(), "client");
  assert.equal(f.console.meta().clientAvailable, false);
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
  // 导出到插件自己的目录，不放进会被客户端更新重建的安装目录
  const exported = path.join(f.home, ".gemini", "antigravity-proxy", "config-exports", "config.export-20261202-090507.json");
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

/**
 * 读 TrueType 字体 cmap 表里映射到非 0 字形的全部码位（只认 format 4 / 12，fontTools 输出的子集字体用这两种）。
 * @param {Buffer} buf
 */
function fontCodepoints(buf) {
  const out = new Set();
  let cmap = -1;
  for (let i = 0; i < buf.readUInt16BE(4); i++) {
    const rec = 12 + i * 16;
    if (buf.toString("latin1", rec, rec + 4) === "cmap") cmap = buf.readUInt32BE(rec + 8);
  }
  assert.ok(cmap > 0, "字体里没有 cmap 表");
  for (let i = 0; i < buf.readUInt16BE(cmap + 2); i++) {
    const sub = cmap + buf.readUInt32BE(cmap + 4 + i * 8 + 4);
    const format = buf.readUInt16BE(sub);
    if (format === 4) {
      const seg = buf.readUInt16BE(sub + 6) / 2;
      const ends = sub + 14, starts = ends + seg * 2 + 2, deltas = starts + seg * 2, ranges = deltas + seg * 2;
      for (let s = 0; s < seg; s++) {
        const start = buf.readUInt16BE(starts + s * 2), end = buf.readUInt16BE(ends + s * 2);
        const delta = buf.readInt16BE(deltas + s * 2), ro = buf.readUInt16BE(ranges + s * 2);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          const g = ro === 0 ? (c + delta) & 0xffff : buf.readUInt16BE(ranges + s * 2 + ro + (c - start) * 2);
          if (g) out.add(c);
        }
      }
    } else if (format === 12) {
      for (let g = 0; g < buf.readUInt32BE(sub + 12); g++) {
        const p = sub + 16 + g * 12;
        for (let c = buf.readUInt32BE(p); c <= buf.readUInt32BE(p + 4); c++) out.add(c);
      }
    }
  }
  return out;
}

test("代理设置页瘦身：只内联用到的词条与图标；精简字体覆盖全部用到的图标；首屏自带骨架占位", () => {
  const html = buildProxyConsoleHtml({ lang: "zh-cn", version: "9.9.9" });
  // 整份词典 + 完整字体时约 570 KB；宿主每次打开视图都重新取 HTML，体积直接影响打开速度
  assert.ok(Buffer.byteLength(html) < 260 * 1024, `HTML 过大：${Buffer.byteLength(html)} 字节`);

  // 词条：内联的词典（第一个脚本）能独立运行，且包含设置页脚本里出现的全部键（含 scan.source* 这类拼接出来的键）
  const mod = { exports: /** @type {any} */ ({}) };
  new Function("module", /<script>\n([\s\S]*?)\n {2}<\/script>/.exec(html)[1])(mod);
  const slim = mod.exports.MESSAGES;
  const full = require("../media/i18n.js").MESSAGES;
  assert.ok(Object.keys(slim).length < Object.keys(full).length / 3, `词条没有瘦身：${Object.keys(slim).length}`);
  const media = path.join(__dirname, "..", "media");
  const code = ["panel.js"].map((f) => fs.readFileSync(path.join(media, f), "utf8")).concat(
    fs.readFileSync(path.join(__dirname, "..", "..", "shared", "config-core.js"), "utf8"),
    fs.readFileSync(path.join(__dirname, "..", "..", "desktop-plugin", "panel-bridge.js"), "utf8")).join("\n");
  const missingKeys = Array.from(code.matchAll(/["'`]([\w.-]+)["'`]/g), (m) => m[1]).filter((k) => full[k] && !slim[k]);
  assert.deepEqual(missingKeys, []);
  for (const k of Object.keys(full).filter((k) => k.startsWith("scan.source"))) assert.ok(slim[k], k);
  assert.equal(mod.exports.createT("en")("ui.loading"), "Loading configuration");

  // 图标：精简字体覆盖设置页用到的每个图标（含 icon("…") 直接写死的）；内联的是精简字体，样式只留用到的图标规则
  const icons = proxyConsoleIcons();
  for (const m of code.matchAll(/\bicon\("([a-z0-9-]+)"/g)) assert.ok(icons.some((g) => g.name === m[1]), `图标清单漏了 ${m[1]}`);
  const font = fs.readFileSync(path.join(__dirname, "..", "..", "desktop-plugin", CONSOLE_FONT));
  const have = fontCodepoints(font);
  const missing = icons.filter((g) => !have.has(g.code)).map((g) => g.name);
  assert.deepEqual(missing, [], `精简字体缺少图标：${missing.join(", ")}；请运行 node scripts/gen-console-codicons.cjs 重新生成`);
  assert.ok(html.includes(`data:font/ttf;base64,${font.toString("base64")}`));
  assert.match(html, /\.codicon-debug-restart:before/);
  assert.doesNotMatch(html, /\.codicon-github:before/);

  // 骨架占位：脚本解析执行期间就能看到加载状态，无障碍标签与面板首帧一致
  assert.match(html, /<div id="app"[^>]*><div class="skeleton" aria-busy="true" aria-label="正在加载配置"><div class="sk title"><\/div>(<div class="sk-row">.*?<\/div><\/div>){4}<\/div><\/div>/);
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

test("MCP 工具全名不超过宿主上限：mcp_<插件名>_<服务键>_<工具名> 必须匹配 ^[a-zA-Z0-9_-]{1,64}$（超长的工具会被语言服务器丢掉 UI 元数据，视图空白）", async () => {
  const root = path.join(__dirname, "..", "..", "desktop-plugin");
  const plugin = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8")).name;
  const keys = Object.keys(JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8")).mcpServers);
  assert.deepEqual(keys, ["agp"]);
  const server = createDesktopMcpServer({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "agp-names-")), inspectOwner: async () => null });
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } });
  const tools = (await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).result.tools;
  assert.ok(tools.length >= 16);
  for (const tl of tools) {
    const full = `mcp_${plugin}_${keys[0]}_${tl.name}`;
    assert.match(full, /^[a-zA-Z0-9_-]{1,64}$/, `${full}（${full.length} 字符）`);
  }
});

test("词条瘦身兼容 CRLF：Windows 上 git 检出（CI 构建发布包）时 i18n.js 是 CRLF，瘦身仍须生效且产物可独立运行", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-i18n-crlf-"));
  try {
    const file = path.join(dir, "i18n.js");
    fs.writeFileSync(file, fs.readFileSync(path.join(__dirname, "..", "media", "i18n.js"), "utf8").replace(/\r?\n/g, "\r\n"));
    const out = slimI18n(file, 'T("ui.loading"); T(`scan.source${x}`)');
    const mod = { exports: /** @type {any} */ ({}) };
    new Function("module", out)(mod);
    const keys = Object.keys(mod.exports.MESSAGES);
    assert.ok(keys.includes("ui.loading") && keys.some((k) => k.startsWith("scan.source")));
    assert.ok(keys.length < 20, `CRLF 下没有瘦身：${keys.length} 条`);
    assert.equal(mod.exports.createT("ru")("ui.loading"), "Загрузка конфигурации");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("重启器脚本：两跳启动（不经 WMI），只关同会话同路径的客户端，经资源管理器重开；两段脚本 PowerShell 5.1 均可解析（不执行）", { skip: process.platform !== "win32" || !process.env.SystemRoot }, () => {
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const exe = path.win32.join("C:", "Users", "it's me", "AppData", "Local", "Programs", "antigravity", "Antigravity.exe");
  const { restarter, launcher } = relaunchScripts(exe, ps);
  assert.doesNotMatch(launcher + restarter, /Win32_Process|Invoke-CimMethod/);
  assert.match(launcher, /Start-Process -FilePath '.+powershell\.exe' -WindowStyle Hidden -PassThru/);
  // 单引号按 PowerShell 规则转义成两个
  assert.ok(restarter.includes("$exe='" + exe.replace(/'/g, "''") + "'"));
  assert.match(restarter, /\$p\.SessionId -eq \$session/);
  assert.match(restarter, /CloseMainWindow/);
  assert.doesNotMatch(restarter, /Kill\(|Stop-Process/);
  assert.match(restarter, /Join-Path \$env:SystemRoot 'explorer\.exe'/);
  // 只解析语法，不运行：避免测试机上的客户端被关闭
  const check = (code) => {
    const b64 = Buffer.from(code, "utf16le").toString("base64");
    const probe = `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${b64}')),[ref]$null,[ref]$e);[Console]::Out.Write($e.Count)`;
    return require("child_process").execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", probe], { encoding: "utf8" }).trim();
  };
  assert.equal(check(launcher), "0");
  assert.equal(check(restarter), "0");
});
