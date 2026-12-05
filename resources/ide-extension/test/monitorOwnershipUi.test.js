// 只用内存中的宿主、面板和回执验证交互，不打开用户的桌面客户端。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { createT } = require("../media/i18n");
const { buildConfigView } = require("../lib/usageView");
const Core = require("../../shared/summary-core");
const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const settle = () => new Promise((done) => setImmediate(done));
const all = (n) => !n || typeof n !== "object" ? [] : [n, ...n.children.flatMap(all)];
const h = (tag, props, ...kids) => ({ tag, props, children: kids.flat(Infinity).filter((c) => c != null) });

test("浮窗只展示前三项匿名化事件；35 秒直系清单与 Hook 委派分别计数，错绑和过期不复用", () => {
  const now = 200000000, host = "desktop", id = "sessionA";
  const a = { hostSource: host, sessionId: id, sampledAt: now, status: "observed", mcpCalls: 4, subagentInvocations: 2,
    events: ["ag_proxy_report_progress", "secret_remote_tool", "invoke_subagent", "fourth_event"].map((tool, i) => ({ tool, at: now - i, ok: !!i })) };
  const calls = { hostSource: host, sessionId: id, sampledAt: now - 34999, partial: true, rows: [{ id: "child1" }] };
  const snapshot = Core.overviewActivity(host, id, a, calls, now);
  assert.equal(snapshot.direct, 1); assert.equal(snapshot.delegates, 2);
  assert.deepEqual(snapshot.events.map((e) => e.tool), ["ag_proxy_report_progress", "mcp", "invoke_subagent"]);
  assert.deepEqual(snapshot.events.map((e) => e.ok), [false, true, true]);
  assert.equal(Core.overviewActivity(host, id, a, calls, now + 1).direct, null);
  assert.equal(Core.overviewActivity(host, id, a, { ...calls, partial: false }, now).direct, null);
  for (const [src, sid] of [["ide", id], [host, "sessionB"], [host, ""]]) {
    const result = Core.overviewActivity(src, sid, a, calls, now);
    assert.equal(result.direct, null); assert.equal(result.delegates, null); assert.equal(result.events.length, 0);
  }
  assert.equal(Core.overviewActivity(host, id, a, calls, now + 86400000).events.length, 0);
});

for (const host of ["desktop", "ide"]) test(host + " 无用量仍显示且只重置当前面板的字段", () => {
  const window = {}, calls = [];
  vm.runInNewContext(read("../media/monitor-pages.js"), { window, document: { querySelector: () => null } });
  const config = buildConfigView(Core.sanitizeConfig({}), host);
  const state = { usage: { available: false, config }, monitor: { bindState: "unbound" } };
  const ctx = { host, state, h, svgEl: h, Core, t: createT("zh-cn"), post: (m) => calls.push(m), rerender() {} };
  const builders = window.AGPMonitorPages.create(ctx).builders;
  const rows = all(builders.st());
  const resets = rows.filter((n) => n.props["data-f"]?.startsWith("st:reset:"));
  const keys = host === "desktop" ? ["clientTitleFields", "clientUsageFields"] : ["titleFields", "usageFields"];
  assert.deepEqual(resets.map((n) => n.props["data-f"]), keys.map((k) => "st:reset:" + k));
  for (const [i, btn] of resets.entries()) {
    config[keys[i]] = [];
    btn.props.on.click();
    assert.deepEqual(Object.keys(calls.at(-1).patch), [keys[i]]);
    assert.deepEqual(JSON.parse(JSON.stringify(config[keys[i]])), config.defaults[keys[i]]);
  }
  // 桌面端的会话概览与额度与用量各有一个独立的位置控件；IDE 没有；旧的单一控件不再出现
  assert.equal(rows.some((n) => n.props["data-f"]?.startsWith("st:clientTitlePlacement:")), host === "desktop");
  assert.equal(rows.some((n) => n.props["data-f"]?.startsWith("st:clientUsagePlacement:")), host === "desktop");
  assert.equal(rows.some((n) => n.props["data-f"]?.startsWith("st:clientPlacement:")), false);
  // 「当前会话活动」卡已从概览移除（会话概览弹层已有同类信息），只留在浮层页（mo）：
  // 前一会话的观测不得出现在新会话；缺失的技能 / Rules / 压缩不渲染为 0。
  state.activity = { status: "observed", hostSource: host, sessionId: "sessionA", sampledAt: 1, mcpCalls: 7, events: [{ tool: "mcp_demo", at: 1, ok: true }] };
  const view = () => JSON.stringify(builders.mo());
  const overview = () => JSON.stringify(builders.ov());
  assert.doesNotMatch(view(), /mcp_demo/);
  state.monitor = { bindState: "bound", bound: { hostSource: host, sessionId: "sessionA" } };
  assert.match(view(), /MCP · 7/);
  assert.match(view(), /技能 · 未知/);
  assert.doesNotMatch(view(), /mcp_demo/);
  assert.match(view(), /其他 MCP（匿名）.*成功/);
  assert.doesNotMatch(overview(), /MCP · 7|技能 · 未知|当前会话活动/);
  state.monitor.bound.sessionId = "sessionB";
  assert.doesNotMatch(view(), /mcp_demo/);
});

function simulatedHost(canMessage) {
  const calls = [], messages = [];
  let receive;
  const window = { addEventListener(_type, fn) { receive = fn; } };
  const parent = { postMessage(req) {
    calls.push(req);
    if (!req.id) return;
    let result = {};
    if (req.method === "ui/initialize") result = { hostCapabilities: canMessage ? { message: { text: {} } } : {} };
    if (req.params.name === "monitor_self_check") {
      const action = req.params.arguments.action;
      result = { structuredContent: { selfCheck: { mcp: "reachable", ...(action === "inspect" ? {} : { checkId: "agp-demo", status: "pending" }), ...(action === "begin" ? { prompt: "demo-prompt" } : {}) } } };
    }
    queueMicrotask(() => receive({ source: parent, data: { jsonrpc: "2.0", id: req.id, result } }));
  } };
  window.parent = parent;
  vm.runInNewContext(read("../../desktop-plugin/desktop-bridge.js"), { window, document: { visibilityState: "visible" }, setTimeout() {}, clearInterval() {}, setInterval() { return 1; } });
  window.AGPMonitorHost.onMessage((m) => messages.push(m));
  return { calls, messages, post: (type) => window.AGPMonitorHost.postMessage({ type }) };
}

test("旧桌面加载器遗留的 IDE 桥与设置被忽略；只有标识的桌面桥可以供数", async () => {
  const old = { port: 3331, token: "f".repeat(32), pid: 1 };
  const own = { ...old, kind: "desktop", port: 3332 };
  const requests = [];
  const window = { AGPSummaryCore: Core, __AGP_SUMMARY_HOST: { kind: "client", config: { style: "c" } }, __AGP_SUMMARY_BRIDGES: [old], addEventListener() {}, setInterval() {} };
  const observer = class { observe() {} };
  const document = { documentElement: { lang: "zh-CN" }, head: { appendChild() {} }, body: {}, visibilityState: "visible", addEventListener() {}, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({}) };
  vm.runInNewContext(read("../media/summary-page.js"), { window, document, navigator: {}, AbortSignal, clearTimeout, MutationObserver: observer, ResizeObserver: observer, fetch: async (url) => {
    requests.push(url); return { ok: true, json: async () => ({ config: { style: "d" }, today: { totals: { total: 9 } } }) };
  } });
  await settle();
  assert.equal(window.__agpSummary.debug().config.style, "a");
  assert.equal(window.__agpSummary.debug().bridges, 0);
  assert.deepEqual(requests, []);
  window.__agpSummary.setBridges([old, own]);
  await settle();
  assert.equal(window.__agpSummary.debug().config.style, "d");
  assert.equal(window.__agpSummary.debug().bridges, 1);
  assert.ok(requests.length > 0 && requests.every((u) => new URL(u).port === "3332"));
  // 唯一归属变为歧义时立即清空旧配置与数据，恢复后才重新取数。
  const oldCount = requests.length;
  window.__agpSummary.setBridges([own, { ...own, port: 3333 }]);
  await settle();
  assert.equal(requests.length, oldCount);
  assert.equal(window.__agpSummary.debug().bridgeAmbiguous, true);
  // 歧义时桥被清空并标记不可用：侧卡进度与 Token 统计据此显示具体原因，而不是一直「加载中」
  assert.equal(window.__agpSummary.debug().bridgeDown, true);
  assert.equal(window.__agpSummary.debug().bridges, 0);
  assert.equal(window.__agpSummary.debug().config.style, "a");
  assert.equal(window.__agpSummary.debug().today, null);
  window.__agpSummary.setBridges([own]);
  await settle();
  assert.equal(window.__agpSummary.debug().config.style, "d");
  assert.equal(window.__agpSummary.debug().bridgeAmbiguous, false);
  assert.equal(window.__agpSummary.debug().today.total, 9);
});

for (const canMessage of [false, true]) test("自检不自动发送；会话能力=" + canMessage, async () => {
  const { calls, messages, post } = simulatedHost(canMessage);
  post("ready"); post("inspectCheck");
  await settle();
  post("beginCheck"); await settle();
  const s = messages.at(-1);
  assert.equal(s.check.prompt, "demo-prompt");
  assert.equal(s.canStartChat, canMessage);
  assert.equal(calls.filter((r) => r.method === "ui/message").length, 0);
  post("startCheckChat"); post("startCheckChat"); await settle();
  const chat = calls.filter((r) => r.method === "ui/message");
  assert.equal(chat.length, Number(canMessage));
  if (canMessage) assert.deepEqual(JSON.parse(JSON.stringify(chat[0].params)), { role: "user", content: [{ type: "text", text: "demo-prompt" }], _meta: { "com.google.antigravity/message": { target: "new" } } });
  post("getLinkStatus"); post("linkInstallIde"); await settle();
  assert.ok(calls.some((c) => c.params.name === "monitor_link_status" && !Object.keys(c.params.arguments).length));
  assert.ok(!calls.some((c) => c.params.name === "monitor_link_install_ide"));
});

test("客户端摘要页：悬浮与自动展开右侧栏设置随桥配置进入页面，未下发时取默认值", async () => {
  const own = { port: 3332, token: "f".repeat(32), pid: 1, kind: "desktop" };
  const window = { AGPSummaryCore: Core, __AGP_SUMMARY_HOST: { kind: "client", config: {} }, __AGP_SUMMARY_BRIDGES: [], addEventListener() {}, setInterval() {} };
  const observer = class { observe() {} };
  const document = { documentElement: { lang: "zh-CN" }, head: { appendChild() {} }, body: {}, visibilityState: "visible", addEventListener() {}, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({}) };
  vm.runInNewContext(read("../media/summary-page.js"), { window, document, navigator: {}, AbortSignal, clearTimeout, MutationObserver: observer, ResizeObserver: observer, fetch: async () => ({ ok: true, json: async () => ({ config: { clientTitleFloat: true, clientUsageFloat: true, clientAutoSide: false }, today: { totals: { total: 1 } } }) }) });
  await settle();
  // 数据桥未登记时只有默认值：不悬浮，自动展开右侧栏默认开启
  const before = window.__agpSummary.debug().config;
  assert.deepEqual([before.clientTitleFloat, before.clientUsageFloat, before.clientAutoSide], [false, false, true]);
  window.__agpSummary.setBridges([own]);
  await settle();
  const after = window.__agpSummary.debug().config;
  assert.deepEqual([after.clientTitleFloat, after.clientUsageFloat, after.clientAutoSide], [true, true, false]);
});

test("会话监控加载动画：数据桥先后上报 connect / snapshot 阶段；服务端调用超过 400ms 才置 data-agp-busy，全部返回后撤掉", async () => {
  const messages = [];
  const timers = [];
  let receive;
  let hold = null; // 扣住的快照请求：模拟慢调用
  const window = { addEventListener(_type, fn) { receive = fn; } };
  const parent = { postMessage(req) {
    if (!req.id) return;
    const reply = (result) => queueMicrotask(() => receive({ source: parent, data: { jsonrpc: "2.0", id: req.id, result } }));
    if (req.params && req.params.name === "monitor_get_snapshot") { hold = () => reply({ structuredContent: {} }); return; }
    reply({});
  } };
  window.parent = parent;
  const root = { dataset: {}, style: { setProperty() {} } };
  vm.runInNewContext(read("../../desktop-plugin/desktop-bridge.js"), {
    window, document: { visibilityState: "visible", documentElement: root },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, clearInterval() {}, setInterval() { return 1; },
  });
  window.AGPMonitorHost.onMessage((m) => messages.push(m));
  window.AGPMonitorHost.postMessage({ type: "ready" });
  await settle();
  assert.deepEqual(messages.filter((m) => m.type === "loadStage").map((m) => m.stage), ["connect", "snapshot"]);
  // 快照请求未返回：400ms 计时到点前不显示，到点后显示
  assert.ok(hold, "应已发出快照请求");
  assert.equal(root.dataset.agpBusy, undefined);
  const busy = timers.find((t) => t.ms === 400);
  assert.ok(busy, "应登记 400ms 的进度条计时");
  busy.fn();
  assert.equal(root.dataset.agpBusy, "1");
  hold();
  await settle();
  assert.equal(root.dataset.agpBusy, undefined);
});
