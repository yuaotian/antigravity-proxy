// 监控页用量视图与摘要数据桥新路由单测
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const SummaryCore = require("../../shared/summary-core.js");
const { buildUsageView, buildConfigView } = require("../lib/usageView.js");
const { SummaryBridge } = require("../lib/summaryBridge.js");

test("用量视图：没有数据源或读库抛错时 available=false；正常时带内置价目、用户价目与设置视图", () => {
  assert.deepEqual(buildUsageView({}), { available: false });
  const cfg = { ...SummaryCore.sanitizeConfig({}), lang: "en" };
  const summaryData = { daily: (prices, n) => ({ n, days: [] }), periods: () => ({ periods: {} }) };
  const u = buildUsageView({ summaryData, getSummaryConfig: () => cfg, getUserPrices: () => ({ mine: { input: 1, cacheRead: 0, output: 0 } }) });
  assert.equal(u.available, true);
  assert.equal(u.daily.n, 140);
  assert.deepEqual(u.prices.builtin["gemini-4-neon"], { input: 3, cacheRead: 0.15, output: 15 });
  assert.deepEqual(Object.keys(u.prices.user), ["mine"]);
  assert.equal(u.config.enabled, true);
  assert.equal(u.config.defaults.style, "a");
  assert.equal(u.config.names.title.io, "Input · Output");
  // 读库抛错不外溢，只告知不可用
  const broken = { daily() { throw new Error("boom"); }, periods() { return {}; } };
  assert.deepEqual(buildUsageView({ summaryData: broken, getSummaryConfig: () => cfg }), { available: false, config: buildConfigView(cfg) });
  assert.ok(!Object.hasOwn(u.config, "clientTitleFields"));
  assert.ok(!Object.hasOwn(buildConfigView(cfg, "desktop").defaults, "titleFields"));
  // 字段显示名随界面语言
  assert.equal(buildConfigView({ ...cfg, lang: "ru" }).names.usage.today, "Токены за сегодня");
  assert.equal(buildConfigView({ ...cfg, lang: "zh-cn" }).names.usage.today, "今日 Token");
});

test("摘要数据桥：/v1/usage 只读返回用量视图；/v1/config 接受 enabled 与 prices，类型不对的键丢弃", async () => {
  const dirs = [];
  const patches = [];
  const make = (extra) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-usage-"));
    dirs.push(dir);
    return new SummaryBridge({
      data: { session: () => ({}), today: () => ({}), periods: () => ({}) },
      getConfig: () => SummaryCore.sanitizeConfig({}),
      updateConfig: async (p) => { patches.push(p); },
      onAction: () => ({ handled: true }),
      scripts: [],
      log: () => {},
      registryDir: dir,
      ...extra,
    });
  };
  const call = (bridge, method, p, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { host: `127.0.0.1:${bridge.port}`, "x-agp-token": bridge.token };
    if (payload) { headers["content-type"] = "application/json"; headers["content-length"] = payload.length; }
    const req = http.request({ host: "127.0.0.1", port: bridge.port, path: p, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
  const withUsage = make({ getUsage: () => ({ available: true, marker: 7 }) });
  const without = make({});
  await withUsage.start();
  await without.start();
  try {
    const u = await call(withUsage, "GET", "/v1/usage");
    assert.equal(u.status, 200);
    assert.equal(u.json.usage.marker, 7);
    // 没有接入用量来源时如实返回不可用，而不是报错或编造
    assert.deepEqual((await call(without, "GET", "/v1/usage")).json, { usage: { available: false } });
    assert.equal((await call(withUsage, "POST", "/v1/config", { enabled: false, clientPlacement: "dock" })).status, 400);
    await call(withUsage, "POST", "/v1/config", { enabled: false, prices: { a: { input: 1 } } });
    await call(withUsage, "POST", "/v1/config", { enabled: "no", prices: [1, 2] });
    assert.deepEqual(patches[0], { enabled: false, prices: { a: { input: 1 } } });
    assert.deepEqual(patches[1], {});
  } finally {
    withUsage.dispose();
    without.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
