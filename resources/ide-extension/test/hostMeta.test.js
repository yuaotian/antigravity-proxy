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

test("账号观测：同一账号取最新、不同账号按账号返回、无账号与恶意字段不受影响", () => {
  let now = 1000;
  const data = new HostObservations(() => now);
  const srcA = "00000000-0000-4000-8000-00000000000a";
  const srcB = "00000000-0000-4000-8000-00000000000b";
  const plan = { id: "g1-pro-tier", name: "Pro", tier: "TEAMS_TIER_PRO", upgradeText: "升级到 Ultra", upgradeUrl: "https://x.example/up" };
  const acc = (name, email, available) => ({ name, email, plan, profile: true,
    credits: { prompt: { monthly: 50000, available }, flow: { monthly: 150000, available: 100 } } });

  // 旧观测（不带账号）行为不变：只有额度，account 为 null，accounts 为空
  assert.equal(data.observe("ide", { source: srcA, seq: 1, groups }), true);
  let r = data.read("ide", false);
  assert.equal(r.quota.status, "live");
  assert.equal(r.account, null);
  assert.deepEqual(r.accounts, []);

  // 带账号：单一来源时 account 与 accounts 都有，额度分组随账号条目一起返回
  now += 1000;
  data.observe("ide", { source: srcA, seq: 2, groups, account: acc("甲", "A@x.com", 500) });
  r = data.read("ide", false);
  assert.equal(r.account.email, "A@x.com");
  assert.equal(r.account.initial, "甲");
  assert.equal(r.accounts.length, 1);
  assert.equal(r.accounts[0].key, "a@x.com");
  assert.equal(r.accounts[0].name, "甲");
  assert.equal(r.accounts[0].sampledAt, now);
  assert.equal(r.accounts[0].status, "live");
  assert.equal(r.accounts[0].groups.length, 1);
  assert.deepEqual(r.accounts[0].credits.prompt, { monthly: 50000, available: 500 });

  // 同一账号继续采样：取最新一条
  now += 1000;
  data.observe("ide", { source: srcA, seq: 3, groups, account: acc("甲", "a@x.com", 1234) });
  r = data.read("ide", false);
  assert.equal(r.accounts.length, 1);
  assert.equal(r.accounts[0].credits.prompt.available, 1234);
  assert.equal(r.accounts[0].sampledAt, now);

  // 另一个窗口同一账号：无法区分归属，保持原来的 ambiguous
  data.observe("ide", { source: srcB, seq: 1, groups, account: acc("甲", "a@x.com", 999) });
  r = data.read("ide", false);
  assert.equal(r.quota.status, "ambiguous");
  assert.equal(r.account, null);
  assert.equal(r.accounts.length, 1);

  // 不同账号：不再一律 ambiguous，两条账号各自带额度
  now += 1000;
  data.observe("ide", { source: srcB, seq: 2, groups: [{ id: "gemini", five: { frac: 0.5, resetMs: null } }], account: acc("乙", "b@x.com", 20) });
  r = data.read("ide", false);
  assert.equal(r.quota.status, "split");
  assert.equal(r.account, null);
  assert.deepEqual(r.accounts.map((a) => a.key).sort(), ["a@x.com", "b@x.com"]);
  const b = r.accounts.find((a) => a.key === "b@x.com");
  assert.equal(b.credits.prompt.available, 20);
  assert.equal(b.groups[0].five.frac, 0.5);

  // 无邮箱的来源无法去重：回到 ambiguous，但已识别的账号仍然返回
  data.observe("ide", { source: srcA, seq: 4, groups, account: { name: "无名", plan, credits: { prompt: { monthly: 10, available: 5 }, flow: { monthly: null, available: null } } } });
  r = data.read("ide", false);
  assert.equal(r.quota.status, "ambiguous");
  assert.deepEqual(r.accounts.map((a) => a.key), ["b@x.com"]);

  // 恶意 / 非对象账号被丢弃，不影响额度写入；账号不延长额度新鲜度
  const clean = new HostObservations(() => 5000);
  clean.observe("ide", { source: srcA, seq: 1, groups, account: { foo: "bar", __proto__: { name: "evil" } } });
  assert.equal(clean.read("ide", false).account, null);
  clean.observe("ide", { source: srcA, seq: 2, groups, account: "not-an-object" });
  assert.equal(clean.read("ide", false).account, null);
  clean.observe("ide", { source: srcA, seq: 3, groups, account: acc("丙", "c@x.com", 0) });
  const kept = clean.read("ide", false);
  // 只保留白名单字段：hostObservations 再裁剪一次，页面多塞的字段不会进缓存
  assert.deepEqual(Object.keys(kept.account).sort(), ["avatarUrl", "credits", "email", "initial", "name", "plan", "profile"]);
  assert.equal(kept.accounts[0].credits.prompt.available, 0);
});

test("账号卡：有账号时显示名称、套餐与两项额度；多账号按账号分开；无账号时只显示示例", () => {
  const win = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8"), { window: win, document: { documentElement: { lang: "zh-CN" } } });
  const h = (tag, props, ...kids) => ({ tag, props, kids });
  const { createT } = require("../media/i18n");
  const state = {};
  const page = () => JSON.stringify(win.AGPMonitorPages.create({ h, svgEl: h, state, Core, t: createT("zh-cn") }).builders.ac());

  // 没有任何账号与额度：示例区常驻徽标、默认收起
  const empty = page();
  assert.match(empty, /g-example-badge/);
  assert.match(empty, /尚未收到真实额度/);
  assert.doesNotMatch(empty, /"open":true/);

  // 单一账号 + 真实额度：账号卡在上，额度分组在下并带所属账号名；示例不再出现
  state.hostMeta = {
    account: { name: "测试用户", email: "tester@example.com", initial: "测", profile: false,
      plan: { id: "g1-pro-tier", name: "Pro", tier: "TEAMS_TIER_PRO", upgradeText: "升级到 Ultra", upgradeUrl: "" },
      credits: { prompt: { monthly: 50000, available: 500 }, flow: { monthly: 150000, available: 100 } } },
    accounts: [],
    quota: { status: "live", sampledAt: 2000, groups },
  };
  const one = page();
  assert.match(one, /测试用户/);
  assert.match(one, /tester@example\.com/);
  assert.match(one, /"g-account-badge","text":"PRO"/, "Pro 由头像右上角角标表达");
  assert.match(one, /已订阅/);
  assert.match(one, /提示词额度/);
  assert.match(one, /Flow 额度/);
  assert.match(one, /500 \/ 50,000/);
  assert.match(one, /100 \/ 150,000/);
  assert.match(one, /剩余 1%/);
  assert.match(one, /告急/);
  assert.match(one, /升级到 Ultra/);
  assert.match(one, /采样于/);
  assert.match(one, /真实额度/);
  // 额度分组卡带上所属账号名
  assert.match(one, /"text":"测试用户"/);
  assert.doesNotMatch(one, /g-example-badge|演示分组/);

  // 多个账号（不同窗口）：按账号列出，每条带自己的额度分组；不再只显示「多个来源」
  state.hostMeta = {
    account: null,
    accounts: [
      { key: "a@x.com", name: "甲", email: "a@x.com", plan: { id: "g1-pro-tier", name: "Pro", tier: "TEAMS_TIER_PRO", upgradeText: "", upgradeUrl: "" },
        credits: { prompt: { monthly: 50000, available: 500 }, flow: { monthly: 150000, available: 100 } }, sampledAt: 2000, status: "live",
        groups: [{ id: "gemini", five: { frac: 0.5, resetMs: null, disabled: false }, week: { frac: null, resetMs: null, disabled: false } }] },
      { key: "b@x.com", name: "乙", email: "b@x.com", plan: { id: "g1-ultra-tier", name: "Ultra", tier: "TEAMS_TIER_ULTRA", upgradeText: "", upgradeUrl: "" },
        credits: { prompt: { monthly: 200000, available: 100000 }, flow: { monthly: 150000, available: null } }, sampledAt: 2000, status: "live",
        groups: [] },
    ],
    quota: { status: "split", sampledAt: 2000, groups: [] },
  };
  const many = page();
  assert.match(many, /检测到多个账号的采样/);
  assert.match(many, /甲/);
  assert.match(many, /乙/);
  assert.match(many, /"g-account-badge","text":"ULTRA"/, "Ultra 由头像右上角角标表达");
  assert.match(many, /100,000 \/ 200,000/);
  assert.match(many, /剩余 50%/);
  // 第一条账号的 5 小时分组只出现在它自己的账号卡里
  assert.match(many, /Gemini/);
  assert.doesNotMatch(many, /g-example-badge/);
});

test("#210：显式空账号撤销旧身份，心跳省略账号不改身份，旧消息不恢复失效身份", () => {
  let now = 1000;
  const data = new HostObservations(() => now);
  const account = { email: "a@example.com" };
  const read = () => data.read("desktop", false);
  data.observe("desktop", { source, seq: 1, groups, account });
  const active = read();
  data.observe("desktop", { source, seq: 2, calls: null });
  assert.equal(read().account.email, account.email);
  assert.equal(read().accountRevision, active.accountRevision);
  data.observe("desktop", { source, seq: 4, groups, account: null });
  assert.notEqual(read().accountRevision, active.accountRevision);
  assert.equal(read().account, null);
  assert.deepEqual(read().accounts, []);
  assert.equal(read().quota.status, "live");
  data.observe("desktop", { source, seq: 3, calls: null, account });
  assert.equal(read().account, null);
  data.observe("desktop", { source, seq: 5, groups, account });
  assert.equal(read().account.email, account.email);
  now += 120000;
  data.observe("desktop", { source, seq: 6, calls: null });
  assert.equal(read().account, null, "子任务心跳不能延长身份有效期");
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
  try {
    const port = await bridge.start();
    const call = (origin, token, seq, value) => fetch("http://127.0.0.1:" + port + "/v1/host-meta", {
      method: "POST", headers: { origin, "content-type": "application/json", "x-agp-token": token }, body: JSON.stringify({ source, seq, groups: value }),
    });
    assert.equal((await call("http://127.0.0.1:31000", "bad", 1, groups)).status, 401);
    assert.equal((await call("https://example.invalid", bridge.token, 1, groups)).status, 403);
    assert.equal((await call("http://127.0.0.1:31000", bridge.token, 1, groups)).status, 200);
    assert.equal(bridge.readHostMeta("ide").quota.status, "live");
    // 桌面也用回环地址，但即使持有 IDE 令牌也不能向这里投递自己的快照。
    assert.equal(bridge.readHostMeta("desktop").quota.status, "unavailable");
    assert.equal((await call("https://127.0.0.1:31001", bridge.token, 2, groups)).status, 403);
    bridge.dispose();
    assert.equal(bridge.readHostMeta("ide").quota.status, "unavailable");
    assert.equal(bridge.readHostMeta("desktop").quota.status, "unavailable");
  } finally { bridge.dispose(); fs.rmSync(home, { recursive: true, force: true }); }
});
