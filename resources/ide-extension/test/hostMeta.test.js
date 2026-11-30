// 离线回归：只使用合成数值及临时回环数据桥，不接触真实宿主或账户。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { HostObservations } = require("../lib/hostObservations");
const { SummaryBridge } = require("../lib/summaryBridge");
const { createUsageClient } = require("../../desktop-plugin/usage-client");
const Core = require("../../shared/summary-core");
const source = "00000000-0000-4000-8000-000000000001";
const groups = [{ id: "gemini", name: "omit me", five: { frac: 0, resetMs: null }, week: { frac: null, disabled: true } }];

test("额度页：真实零值和禁用桶直接展示；无源示例默认收起且带徽标", () => {
  const win = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8"), { window: win, document: { documentElement: { lang: "zh-CN" } } });
  const h = (tag, props, ...kids) => ({ tag, props, kids });
  const state = {};
  const page = win.AGPMonitorPages.create({ h, svgEl: h, state, Core: {}, t: (key, args) => key + JSON.stringify(args || {}) }).builders.ac;
  const empty = JSON.stringify(page());
  assert.match(empty, /acUnavailable/);
  assert.match(empty, /g-example-badge/);
  assert.match(empty, /"tag":"details"/);
  assert.doesNotMatch(empty, /"open":true/);
  state.hostMeta = { quota: { status: "live", sampledAt: 2000, groups } };
  const actual = JSON.stringify(page());
  assert.match(actual, /acLive/);
  assert.match(actual, /acDisabled/);
  assert.match(actual, /acRemain/);
  assert.doesNotMatch(actual, /g-example-badge|acGroupDemo/);
  state.hostMeta.quota.status = "stale";
  assert.match(JSON.stringify(page()), /acStale/);
});

test("真实零额度、空值、禁用、迟到消息、新鲜度与跨窗口隔离", () => {
  let now = 2000;
  const data = new HostObservations(() => now);
  assert.equal(data.observe("ide", { source, seq: 1, groups }), true);
  let q = data.read("ide", false).quota;
  assert.equal(q.status, "live");
  assert.deepEqual(q.groups[0], { id: "gemini", five: { frac: 0, resetMs: null, disabled: false }, week: { frac: null, resetMs: null, disabled: true } });
  assert.equal(data.read("desktop", false).quota.status, "unavailable");
  now += 120000;
  assert.equal(data.read("ide", false).quota.status, "stale");
  assert.equal(data.read("ide", true).quota.status, "ambiguous");
  data.observe("ide", { source, seq: 3, groups: [] });
  data.observe("ide", { source, seq: 2, groups });
  assert.equal(data.read("ide", false).quota.status, "unavailable");
  data.observe("ide", { source: source.slice(0,-1) + "2", seq: 1, groups });
  assert.equal(data.read("ide", false).quota.status, "ambiguous");
  now += 600001;
  assert.equal(data.read("ide", false).quota.status, "unavailable");
  const normalized = Core.normalizeQuota({ groups: [{ buckets: [{ bucketId: "pool-5h", remainingFraction: 0, resetTimeMs: 12345 }] }] });
  assert.equal(normalized[0].five.frac, 0);
  assert.equal(normalized[0].five.resetMs, 12345);
});

test("子调用仅匹配当前宿主/会话、隐藏会清除、心跳不延长额度且不含正文", () => {
  let now = 1000;
  const data = new HostObservations(() => now);
  const calls = { sessionId: "parent01", partial: true, rows: [{ id: "child001", status: "stopped", completedMs: 5, stepCount: 0, title: "omit me" }] };
  data.observe("desktop", { source, seq: 1, groups });
  now += 120000;
  data.observe("desktop", { source, seq: 2, calls });
  assert.equal(data.read("desktop", false, "other001").subagentCalls, null);
  const result = data.read("desktop", false, "parent01");
  assert.equal(result.quota.status, "stale");
  assert.deepEqual(result.subagentCalls.rows[0], { id: "child001", status: "stopped", completedMs: null, createdMs: null, stepCount: 0 });
  now += 35000;
  assert.equal(data.read("desktop", false, "parent01").subagentCalls, null);
  data.observe("desktop", { source, seq: 3, calls: { ...calls, rows: [] } });
  assert.deepEqual(data.read("desktop", false, "parent01").subagentCalls.rows, []);
  data.observe("desktop", { source, seq: 4, calls: null });
  assert.equal(data.read("desktop", false, "parent01").subagentCalls, null);
});

test("回环快照使用既有鉴权、按 Origin 隔离，桌面客户端只读桌面来源，关闭即失效", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-host-meta-"));
  const dir = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  const bridge = new SummaryBridge({ registryDir: dir, scripts: [], getConfig: () => ({ enabled: true }), log() {} });
  const desktop = createUsageClient({ home });
  try {
    const port = await bridge.start();
    const call = (origin, token, seq, value) => fetch("http://127.0.0.1:" + port + "/v1/host-meta", {
      method: "POST", headers: { origin, "content-type": "application/json", "x-agp-token": token }, body: JSON.stringify({ source, seq, groups: value }),
    });
    assert.equal((await call("http://127.0.0.1:31000", "bad", 1, groups)).status, 401);
    assert.equal((await call("https://example.invalid", bridge.token, 1, groups)).status, 403);
    assert.equal((await call("http://127.0.0.1:31000", bridge.token, 1, groups)).status, 200);
    assert.equal(bridge.readHostMeta("ide").quota.status, "live");
    assert.equal((await desktop.getHostMeta()).quota.status, "unavailable");
    assert.equal((await call("https://127.0.0.1:31001", bridge.token, 2, groups)).status, 200);
    assert.equal((await desktop.getHostMeta()).quota.groups[0].five.frac, 0);
    bridge.dispose();
    assert.equal(bridge.readHostMeta("ide").quota.status, "unavailable");
    assert.equal((await desktop.getHostMeta()).quota.status, "unavailable");
  } finally { bridge.dispose(); fs.rmSync(home, { recursive: true, force: true }); }
});
