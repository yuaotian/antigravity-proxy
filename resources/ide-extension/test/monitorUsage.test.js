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

test("用量视图并入语义优化（口径 A）：区间与按天合计并入内置，模型表追加带 opt 的内置行，第三方只在 optimizer 里；概览渲染「语义优化」卡与日详情", () => {
  const vm = require("node:vm");
  const { createT } = require("../media/i18n");
  const cfg = { ...SummaryCore.sanitizeConfig({}), lang: "zh" };
  const day = { date: "2026-12-05", tsMs: 0, has: true, reqs: 2, errors: 0, input: 100, cache: 1000, output: 50, total: 1150, cost: 1, costPartial: false, byModel: [{ model: "Gemini 4 Neon", total: 1150, reqs: 2 }], hourly: Array(24).fill(0), peakCtx: null, avgTtft: null };
  const per = { since: 0, reqs: 2, conversations: 1, totals: { input: 100, cache: 1000, output: 50, total: 1150 }, byModel: [{ model: "Gemini 4 Neon", reqs: 2, input: 100, cache: 1000, output: 50, total: 1150, costUsd: 1 }], cost: 1, costPartial: false };
  const summaryData = { daily: () => ({ days: [day] }), periods: () => ({ periods: { today: per, d3: per, d7: per, d30: per } }) };
  const sub = (o) => ({ runs: 1, ok: 1, failed: 0, calls: 2, input: 0, output: 0, cache: 0, total: 0, ms: 60000, estimated: false, cost: null, costPartial: false, costCatalog: false, costApprox: false, ...o });
  const agg = {
    runs: 2, ok: 2, failed: 0, cancelled: 0, normal: 1, deep: 1, calls: 4, total: 380, estimated: false, cost: 0.06,
    byProvider: { builtin: sub({ input: 200, output: 30, total: 230, cost: 0.05 }), custom: sub({ input: 100, cache: 20, output: 30, total: 150, cost: 0.01, costCatalog: true }) },
    byModel: [{ model: "Gemini 4 Neon (High)", pv: "builtin", reqs: 2, input: 200, cache: 0, output: 30, total: 230, costUsd: 0.05 }, { model: "gpt-x-luna", pv: "custom", reqs: 2, input: 100, cache: 20, output: 30, total: 150, costUsd: 0.01, costSrc: "catalog" }],
  };
  const getOptimizerUsage = () => ({ session: null, today: agg, ranges: { d3: agg, d7: agg, d30: agg }, daily: [{ date: "2026-12-05", runs: 2, total: 380, cost: 0.06, byProvider: agg.byProvider }] });
  const u = buildUsageView({ summaryData, getSummaryConfig: () => cfg, getOptimizerUsage });
  const today = u.periods.periods.today;
  assert.deepEqual([today.totals.input, today.totals.output, today.totals.total], [300, 80, 1380]);
  assert.equal(today.cost, 1.05);
  assert.equal(today.reqs, 2); // 请求数仍是聊天轮次
  assert.deepEqual(today.byModel.map((r) => [r.model, Boolean(r.opt)]), [["Gemini 4 Neon", false], ["Gemini 4 Neon (High)", true]]);
  assert.equal(u.daily.days[0].total, 1380);
  assert.equal(u.daily.days[0].optBuiltin.total, 230);
  assert.equal(u.optimizer.today.byProvider.custom.total, 150);
  assert.equal(per.totals.total, 1150); // 不改数据层返回的对象
  // 没有语义优化数据源：与旧行为一致
  assert.equal(buildUsageView({ summaryData, getSummaryConfig: () => cfg }).optimizer, null);
  // 渲染：概览出现「语义优化」卡（内置 / 第三方两栏与 models.dev 说明），模型表的内置优化行带标签，日详情有语义优化一栏
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "media", "monitor-pages.js"), "utf8"), { window, document: { querySelector: () => null, documentElement: { lang: "zh-CN" } }, requestAnimationFrame: () => {}, Intl });
  const h = (tag, props, ...kids) => ({ tag, props, children: kids.flat(Infinity).filter((c) => c != null) });
  const MonitorCore = require("../../shared/monitor-core.js");
  const ctx = { host: "ide", state: { usage: u, monitor: { bindState: "unbound" } }, h, svgEl: h, Core: MonitorCore, t: createT("zh-cn"), post() {}, rerender() {} };
  const text = JSON.stringify(window.AGPMonitorPages.create(ctx).builders.ov());
  for (const s of ["语义优化", "内置模型", "第三方模型", "已计入合计", "单独计算", "models.dev", "gpt-x-luna"]) assert.ok(text.includes(s), s);
  assert.ok(!text.includes("当前会话活动"));
  // 近 30 天没用过语义优化：不给从不使用的用户常驻一张空卡
  ctx.state.usage = buildUsageView({ summaryData, getSummaryConfig: () => cfg, getOptimizerUsage: () => ({ today: null, ranges: { d3: null, d7: null, d30: null }, daily: [] }) });
  assert.ok(!JSON.stringify(window.AGPMonitorPages.create(ctx).builders.ov()).includes("g-opt"));
});
