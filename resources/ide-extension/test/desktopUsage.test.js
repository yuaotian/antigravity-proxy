// 桌面 MCP 的用量读取 / 设置写入工具，以及打包与内联顺序单测
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const DesktopServer = require("../../desktop-plugin/server.js");
const { buildDesktopAppHtml } = require("../../desktop-plugin/ui-builder.js");
const { SessionReader } = require("../../shared/session-reader.js");

test("桌面 MCP：monitor_get_usage / monitor_save_config 仅面板可见，转发给数据桥客户端并如实回报失败", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-desktop-usage-"));
  try {
    const saved = [];
    const usageClient = {
      getHostMeta: async (id) => ({ quota: { status: "live" }, marker: id }),
      getUsage: async () => ({ available: true, marker: 3 }),
      saveConfig: async (patch) => { saved.push(patch); return patch.style === "bad" ? { ok: false, reason: "noBridge" } : { ok: true }; },
    };
    const server = DesktopServer.createDesktopMcpServer({
      stateDir,
      sessionReader: new SessionReader({ syntheticProvider: { listCandidates: () => [], readSnapshot: () => null } }),
      proxyInfoProvider: () => ({ configPath: "", proxy: null, proxySummary: "", recentLogs: [] }),
      usageClient,
    });
    const rpc = (id, method, params) => server.handleMessage({ jsonrpc: "2.0", id, method, params });
    const list = await rpc(1, "tools/list");
    for (const name of ["monitor_get_usage", "monitor_get_host_meta", "monitor_save_config"]) {
      const tool = list.result.tools.find((x) => x.name === name);
      assert.ok(tool, `${name} 应已注册`);
      assert.deepEqual(tool._meta.ui.visibility, ["app"]);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
    const got = await rpc(2, "tools/call", { name: "monitor_get_usage", arguments: {} });
    assert.equal(got.result.structuredContent.usage.marker, 3);
    // 子调用限定桌面绑定；IDE 会话参数不会被桌面工具透传。
    for (const [hostSource, expected] of [["ide", ""], ["desktop", "parent01"]]) {
      const meta = await rpc(8, "tools/call", { name: "monitor_get_host_meta", arguments: { hostSource, sessionId: "parent01" } });
      assert.equal(meta.result.structuredContent.hostMeta.marker, expected);
    }
    const ok = await rpc(3, "tools/call", { name: "monitor_save_config", arguments: { style: "b" } });
    assert.deepEqual(ok.result.structuredContent.configSaved, { ok: true, reason: "" });
    assert.equal(ok.result.structuredContent.usage.marker, 3);
    const bad = await rpc(4, "tools/call", { name: "monitor_save_config", arguments: { style: "bad" } });
    assert.deepEqual(bad.result.structuredContent.configSaved, { ok: false, reason: "noBridge" });
    // 写入失败时不附带用量视图，页面据此回滚乐观改动
    assert.equal(bad.result.structuredContent.usage, undefined);
    assert.deepEqual(saved, [{ style: "b" }, { style: "bad" }]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("仅展开已绑定父会话的已证实子调用时读一个子库，只投影模型和数值", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-child-metrics-"));
  try {
    const open = [], parent = "parent-01", child = "child-001", hostSource = "desktop";
    const reader = new SessionReader({ metadataOnly: true, syntheticProvider: {
      listCandidates: () => [{ sessionId: parent, hostSource, status: "active" }],
      readSnapshot: (host, id) => {
        open.push(id);
        return { hostSource: host, sessionId: id, status: "active", model: "Gemini", totals: { inputTokens: 0, outputTokens: 11 }, requests: [{ label: "omit this" }] };
      },
    } });
    let sampledAt = Date.now();
    const server = DesktopServer.createDesktopMcpServer({ stateDir, sessionReader: reader, proxyInfoProvider: () => ({}),
      usageClient: { getHostMeta: async () => ({ subagentCalls: { hostSource, sessionId: parent, sampledAt, rows: [{ id: child }] } }) } });
    const tool = async (name, args) => (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.structuredContent;
    const selection = { panelId: "panel-1", hostSource, sessionId: parent };
    const query = async (extra) => (await tool("monitor_get_host_meta", { ...selection, ...extra })).hostMeta.subagentCalls;
    assert.equal(await query({ childId: child }), null);
    await tool("monitor_get_snapshot", { ...selection, visible: false });
    open.length = 0;
    assert.equal((await query({})).metrics, null);
    assert.equal((await query({ childId: "fakechild" })).metrics, null);
    assert.equal(await query({ hostSource: "ide", childId: child }), null);
    assert.equal(await query({ panelId: "other", childId: child }), null);
    assert.equal(await query({ sessionId: "another-parent", childId: child }), null);
    assert.deepEqual(open, []);
    const data = await query({ childId: child });
    assert.deepEqual(open, [child]);
    assert.deepEqual(data.metrics, { childId: child, model: "Gemini", input: 0, output: 11, cache: null });
    assert.ok(!JSON.stringify(data).includes("omit this"));
    sampledAt -= 36000;
    assert.equal(await query({ childId: child }), null);
    assert.deepEqual(open, [child]);
  } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
});

test("打包与内联：桌面插件带上数据桥客户端与监控页面模块，monitor-pages 先于 monitor.js 加载", () => {
  const ps1 = fs.readFileSync(path.join(__dirname, "..", "..", "..", "build.ps1"), "utf8");
  assert.ok(ps1.includes('"usage-client.js"'), "build.ps1 应把 usage-client.js 复制进桌面插件");
  assert.ok(ps1.includes('"monitor-pages.js"'), "build.ps1 应把 monitor-pages.js 复制进桌面插件");
  // 桌面端单文件 HTML：页面模块先定义，monitor.js 才能在启动时取到 AGPMonitorPages
  const html = buildDesktopAppHtml();
  const defined = html.indexOf("win.AGPMonitorPages = { create }");
  const used = html.indexOf("AGPMonitorPages.create(");
  assert.ok(defined > 0 && used > defined, "monitor-pages 必须内联在 monitor.js 之前");
  // IDE Webview 的脚本清单同样要保持这个顺序
  const panel = fs.readFileSync(path.join(__dirname, "..", "lib", "monitorPanel.js"), "utf8");
  assert.ok(panel.indexOf('"monitor-pages.js"') > 0 && panel.indexOf('"monitor-pages.js"') < panel.indexOf('"monitor.js"'));
});

test("会话监控静态加载卡：#app 里预置与 monitor.js 同款的加载卡，文字随语言", () => {
  const { buildDesktopAppHtml } = require("../../desktop-plugin/ui-builder");
  assert.match(buildDesktopAppHtml({ lang: "zh-cn" }), /<div id="app"[^>]*><div class="g-boot" role="status" aria-busy="true"><div class="g-boot-title"><span class="g-spin" aria-hidden="true"><\/span><span>正在加载会话状态…<\/span>/);
  assert.match(buildDesktopAppHtml({ lang: "en" }), /<span>Loading session state…<\/span><\/div><div class="g-boot-stage"><\/div><div class="g-boot-bar" aria-hidden="true"><i><\/i><\/div><\/div><\/div>/);
  // monitor.js 的加载卡用同一套类名，首次渲染时整体替换静态占位
  const mon = fs.readFileSync(path.join(__dirname, "../media/monitor.js"), "utf8");
  // 新增类名必须独有：不能与监控页原有类名撞名（曾把页面工具栏 .g-bar 压成一条细线）
  const pages = fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../media/monitor.css"), "utf8");
  for (const cls of ["g-boot", "g-boot-title", "g-spin", "g-boot-stage", "g-boot-slow", "g-boot-bar", "g-busybar"]) {
    assert.ok(cls === "g-boot-slow" || mon.includes(`class: "${cls}"`), cls);
    assert.ok(!pages.includes(`"${cls}"`) && !pages.includes(`${cls} `), `${cls} 与页面模块撞名`);
  }
  assert.equal((css.match(/^\.g-bar\s*\{/gm) || []).length, 1, "页面工具栏 .g-bar 只能有原来那一条规则");
});
