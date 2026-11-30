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
    for (const name of ["monitor_get_usage", "monitor_save_config"]) {
      const tool = list.result.tools.find((x) => x.name === name);
      assert.ok(tool, `${name} 应已注册`);
      assert.deepEqual(tool._meta.ui.visibility, ["app"]);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
    const got = await rpc(2, "tools/call", { name: "monitor_get_usage", arguments: {} });
    assert.equal(got.result.structuredContent.usage.marker, 3);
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
