// 审计修复回归：P1-2（桌面工具异常必回包）、P1-3（公告拉取异常复位 in-flight）、N-01 打包闭合
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const DesktopServer = require("../../desktop-plugin/server.js");
const { MonitorService } = require("../lib/monitorService.js");
const { SessionReader } = require("../../shared/session-reader.js");

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("P1-2 桌面 MCP：工具内部抛错必须回 -32603，通知类消息仍不回包", async () => {
  const stateDir = tmp("agp-p12-");
  try {
    const server = DesktopServer.createDesktopMcpServer({
      stateDir,
      sessionReader: {
        listCandidates() { throw new Error("disk boom"); },
        readSessionSnapshot() { return null; },
      },
      proxyInfoProvider: () => ({ configPath: "", proxy: null, proxySummary: "", recentLogs: [] }),
    });
    const call = { name: "monitor_get_snapshot", arguments: {} };
    const res = await server.handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: call });
    assert.equal(res.id, 7);
    assert.equal(res.error.code, -32603);
    assert.match(res.error.message, /disk boom/);
    assert.equal(await server.handleMessage({ jsonrpc: "2.0", method: "tools/call", params: call }), null);
    const ok = await server.handleMessage({ jsonrpc: "2.0", id: 8, method: "ping" });
    assert.deepEqual(ok.result, {});
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("会话轮询：只开侧栏时不短于 30 秒；监控页可见时恢复 pollSeconds；全部隐藏时停表", () => {
  const stateDir = tmp("agp-poll-");
  const realSet = global.setInterval;
  /** @type {number[]} */
  const intervals = [];
  global.setInterval = (fn, ms) => { intervals.push(ms); return realSet(() => {}, 1e9); };
  try {
    const svc = new MonitorService({
      stateDir,
      sessionReader: new SessionReader({ syntheticProvider: { listCandidates: () => [], readSnapshot: () => null } }),
      getProxy: () => null,
      getProxyHealth: () => null,
      t: (k) => k,
      log: () => {},
      fetcher: async () => ({ status: 200, body: Buffer.from("{}") }),
    });
    svc.configureTimers({ pollSeconds: 5, announcementSeconds: 0 });
    assert.deepEqual(intervals, [], "没有可见视图时不轮询");
    svc.setSurfaceVisible("ide-sidebar", true);
    assert.equal(intervals.at(-1), 30000);
    svc.setSurfaceVisible("ide-monitor", true);
    assert.equal(intervals.at(-1), 5000);
    svc.setSurfaceVisible("ide-monitor", false);
    assert.equal(intervals.at(-1), 30000);
    const n = intervals.length;
    svc.setSurfaceVisible("ide-sidebar", false);
    assert.equal(intervals.length, n, "全部隐藏后不再新建定时器");
    assert.equal(svc.pollTimer, undefined);
    svc.dispose();
  } finally {
    global.setInterval = realSet;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("P1-3 IDE 公告拉取：处理阶段抛错后必须复位 in-flight，后续刷新不被短路", async () => {
  const stateDir = tmp("agp-p13-");
  try {
    let fetchCount = 0;
    const logs = [];
    const svc = new MonitorService({
      stateDir,
      sessionReader: new SessionReader({ syntheticProvider: { listCandidates: () => [], readSnapshot: () => null } }),
      getProxy: () => null,
      getProxyHealth: () => null,
      t: (k) => k,
      log: (level, text) => logs.push(`${level}:${text}`),
      fetcher: async () => {
        fetchCount += 1;
        return { status: 200, body: Buffer.from(JSON.stringify({})) };
      },
    });
    const origIngest = svc.announcements.ingestPayload.bind(svc.announcements);
    svc.announcements.ingestPayload = () => { throw new Error("ingest boom"); };
    await assert.doesNotReject(() => svc.fetchAnnouncement({ manual: true }));
    assert.equal(svc.announcementInFlight, false);
    assert.ok(logs.some((l) => l.includes("ingest boom")), "异常应写入日志");

    svc.announcements.ingestPayload = origIngest;
    await svc.fetchAnnouncement({ manual: true });
    assert.equal(fetchCount, 2, "第二次刷新应正常发起请求，而不是被 in-flight 标志短路");
    assert.equal(svc.announcementInFlight, false);
    svc.dispose();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("N-01 打包闭合：build.ps1 把 client-patch-core 打进 VSIX 与桌面插件，并把桌面插件并入 VSIX 载荷", () => {
  const build = fs.readFileSync(path.join(__dirname, "..", "..", "..", "build.ps1"), "utf8");
  const occurrences = build.split("client-patch-core.js").length - 1;
  assert.ok(occurrences >= 2, `client-patch-core.js 应同时出现在 VSIX 与桌面插件的共享文件清单中（实际 ${occurrences} 处）`);
  assert.ok(build.includes("extension/payload/desktop-plugin/"), "build.ps1 应把桌面插件并入 VSIX 的 payload/desktop-plugin");
});
