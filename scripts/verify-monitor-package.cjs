// 离线验收打包后的真实 stdio 入口；不安装插件，不连接 IDE，也不读取真实用户配置。
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const dir = process.argv[2] && path.resolve(process.argv[2]);
if (!dir || !fs.existsSync(path.join(dir, "shared", "summaryBridge.js"))) throw new Error("请指定已构建的 desktop-plugin 目录");
const file = (p) => JSON.parse(fs.readFileSync(path.join(dir, p), "utf8"));
const manifest = file("plugin.json");
const entry = file("mcp_config.json").mcpServers.agp;
assert.equal(entry.command, "node");
assert.equal(entry.args[0], "${PLUGIN_ROOT}/server.js");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-packaged-monitor-"));
const data = path.join(home, "data");
try {
  const input = [
    ["initialize", { protocolVersion: "2025-11-25", capabilities: {} }], ["tools/list", {}],
    ["tools/call", { name: "monitor_self_check", arguments: { action: "inspect" } }],
    ["resources/read", { uri: "ui://antigravity-proxy-monitor/app.html" }],
    ["resources/read", { uri: "ui://antigravity-proxy-monitor/agy-proxy.html" }],
  ].map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params })).join("\n") + "\n";
  const result = spawnSync(process.execPath, entry.args.map(a => a.replace("${PLUGIN_ROOT}", dir).replace("${PLUGIN_DATA}", data)), {
    cwd: dir, windowsHide: true, input, encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PLUGIN_DATA: data, PLUGIN_ROOT: dir },
  });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  const replies = new Map(result.stdout.trim().split(/\r?\n/).map(line => { const r = JSON.parse(line); assert.ok(!r.error, JSON.stringify(r.error)); return [r.id, r.result]; }));
  assert.equal(replies.get(0).serverInfo.version, manifest.version);
  const tools = replies.get(1).tools;
  for (const name of ["ag_proxy_report_progress", "ag_proxy_get_subagents"]) assert.ok(tools.find(t => t.name === name)?._meta.ui.visibility.includes("model"));
  assert.ok(!tools.some(t => ["monitor_link_install_ide", "monitor_link_restore_dll"].includes(t.name)));
  const check = replies.get(2).structuredContent.selfCheck;
  assert.equal(check.mcp, "reachable");
  for (const k of ["config", "rule", "hook"]) assert.equal(check[k], "installed", k);
  assert.match(replies.get(3).contents[0].text, /data-host="desktop"/);
  // 代理设置页：打包版用的是精简词条与精简图标字体（assets/codicon-console.ttf），首屏带骨架占位
  const consoleHtml = replies.get(4).contents[0].text;
  const consoleFont = fs.readFileSync(path.join(dir, "assets", "codicon-console.ttf")).toString("base64");
  assert.ok(consoleHtml.includes(`data:font/ttf;base64,${consoleFont}`), "代理设置页没有内联精简图标字体");
  assert.ok(Buffer.byteLength(consoleHtml) < 260 * 1024, `代理设置页 HTML 过大：${Buffer.byteLength(consoleHtml)} 字节`);
  assert.match(consoleHtml, /<div class="skeleton" aria-busy="true"/);
  // 补丁守护：插件自带与本次构建同一份的 version.dll（PE 文件，客户端更新清掉 DLL 后据此恢复）
  const payloadDll = fs.readFileSync(path.join(dir, "payload", "version.dll"));
  assert.ok(payloadDll.length > 100 * 1024 && payloadDll.toString("latin1", 0, 2) === "MZ", "payload/version.dll 缺失或不是 PE 文件");
  assert.ok(fs.existsSync(path.join(dir, "patch-guard.js")), "缺少 patch-guard.js");
  console.log("已验证打包版握手、版本、工具可见性、规则和 Hook 指纹、完整监控 HTML 、精简后的代理设置页及补丁守护的 DLL 副本；未测试真实会话。");
} finally {
  // 只移除本次 mkdtemp 生成、且仍直属系统临时目录的隔离用户目录。
  if (path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith("agp-packaged-monitor-")) fs.rmSync(home, { recursive: true, force: true });
}
