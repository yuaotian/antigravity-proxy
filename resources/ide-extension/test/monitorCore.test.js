// 会话监控核心单测（覆盖 M3 D2 绑定隔离 + M4 指标不补猜与口径校验）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../../shared/monitor-core.js");

test("缓存骤降标注：同模型上一条命中率 >= 50% 且本条 < 20% 才标出；口径未知、出错、输入过小不误报", () => {
  const mk = (id, model, input, cache, extra) => ({ id, model, status: "ok", inputTokens: input, cacheReadTokens: cache, tsMs: null, ...extra });
  // 请求列表最新在前：c 相对同模型的 a 由 95% 骤降到 3.8%，中间的 b 是另一个模型，不参与比较
  const reqs = [
    mk("c", "m1", 5000, 200, { tsMs: 160000 }),
    mk("b", "m2", 1000, 1000),
    mk("a", "m1", 500, 9500, { tsMs: 100000 }),
  ];
  const drops = Core.annotateCacheDrops(reqs, false);
  assert.equal(drops.size, 1);
  assert.deepEqual(drops.get(0), { prev: 95, cur: 3.8, gap: 60 });
  // 缓存口径未知或已含在输入里时不判定，避免误报
  assert.equal(Core.annotateCacheDrops(reqs, "unknown").size, 0);
  assert.equal(Core.annotateCacheDrops(reqs, true).size, 0);
  // 任一条没有时间戳时只给命中率变化，不猜间隔
  const noTs = [mk("c", "m1", 5000, 200), mk("a", "m1", 500, 9500)];
  assert.equal(Core.annotateCacheDrops(noTs, false).get(0).gap, null);
  // 本条出错不判定；本条输入加缓存读取不足 4000 不判定
  assert.equal(Core.annotateCacheDrops([mk("c", "m1", 5000, 200, { status: "error" }), mk("a", "m1", 500, 9500)], false).size, 0);
  assert.equal(Core.annotateCacheDrops([mk("c", "m1", 3000, 100), mk("a", "m1", 500, 9500)], false).size, 0);
  // 上一条同模型请求出错时跳过它，改和更早的成功请求比较
  assert.equal(Core.annotateCacheDrops([mk("c", "m1", 5000, 200), mk("x", "m1", 100, 100, { status: "error" }), mk("a", "m1", 500, 9500)], false).size, 1);
  // 入参不是数组时返回空表
  assert.equal(Core.annotateCacheDrops(null, false).size, 0);
});

test("M4 指标不补猜：严格区分实测 0、缺失 — 与部分覆盖", () => {
  assert.equal(Core.formatCount(0), "0");
  assert.equal(Core.formatCount(null), "—");
  assert.equal(Core.formatCount(undefined), "—");
  assert.equal(Core.formatCount(-5), "—");
  assert.equal(Core.formatCount(148620), "148,620");

  // 真实零值样本
  const zeroSnap = Core.normalizeSessionSnapshot({
    hostSource: "ide",
    sessionId: "sess-zero",
    displayName: "零值测试",
    cacheIncludedInInput: false,
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requestCount: 0 },
    trend: [],
    requests: [],
  });
  assert.equal(zeroSnap.totals.inputTokens, 0);
  assert.equal(zeroSnap.totals.outputTokens, 0);
  assert.equal(zeroSnap.totals.cacheReadTokens, 0);
  assert.equal(zeroSnap.totals.cacheHitRate, null);
  assert.equal(zeroSnap.coverage, "full");
  assert.deepEqual(zeroSnap.trend, []);

  // 缺失缓存字段 → 标为 partial，绝不猜成 0
  const missingCacheSnap = Core.normalizeSessionSnapshot({
    hostSource: "desktop",
    sessionId: "sess-partial",
    cacheIncludedInInput: false,
    totals: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: null },
  });
  assert.equal(missingCacheSnap.totals.cacheReadTokens, null);
  assert.equal(missingCacheSnap.totals.cacheHitRate, null);
  assert.equal(missingCacheSnap.coverage, "partial");
});

test("M4 缓存口径未知时改为并列系列（grouped）且不伪造命中率", () => {
  assert.equal(Core.computeCacheHitRate(1000, 3000, false), 75);
  assert.equal(Core.computeCacheHitRate(4000, 3000, true), 75);
  assert.equal(Core.computeCacheHitRate(1000, 3000, "unknown"), null);
  assert.equal(Core.resolveTrendMode(false), "stacked");
  assert.equal(Core.resolveTrendMode(true), "grouped");
  assert.equal(Core.resolveTrendMode("unknown"), "grouped");

  const snap = Core.normalizeSessionSnapshot({
    hostSource: "synthetic",
    sessionId: "sess-unknown-cache",
    cacheIncludedInInput: "unknown",
    totals: { inputTokens: 2000, outputTokens: 400, cacheReadTokens: 1500 },
    trend: [{ slot: "10:00", input: 2000, output: 400, cacheRead: 1500 }],
  });
  assert.equal(snap.trendMode, "grouped");
  assert.equal(snap.totals.cacheHitRate, null);
  assert.equal(snap.coverage, "partial");
});

test("M3 / D2：手动空参保持未关联、双宿主同名项目不串台、后台更新不抢占、暂停/失联保留快照", () => {
  const ctrl = Core.createBindingController();
  const candidates = [
    { hostSource: "ide", sessionId: "sess-a", displayName: "same-repo", workspaceName: "antigravity-proxy", status: "active", sampledAt: 1000 },
    { hostSource: "desktop", sessionId: "sess-a", displayName: "same-repo", workspaceName: "antigravity-proxy", status: "active", sampledAt: 1000 },
    { hostSource: "ide", sessionId: "sess-b", displayName: "other-task", workspaceName: "antigravity-proxy", status: "active", sampledAt: 2000 },
  ];

  const snapshots = new Map([
    ["ide::sess-a", { hostSource: "ide", sessionId: "sess-a", displayName: "same-repo", status: "active", sampledAt: 1000, cacheIncludedInInput: false, totals: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 200 } }],
    ["desktop::sess-a", { hostSource: "desktop", sessionId: "sess-a", displayName: "same-repo", status: "active", sampledAt: 1000, cacheIncludedInInput: false, totals: { inputTokens: 999, outputTokens: 888, cacheReadTokens: 777 } }],
    ["ide::sess-b", { hostSource: "ide", sessionId: "sess-b", displayName: "other-task", status: "active", sampledAt: 2000, cacheIncludedInInput: false, totals: { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 1000 } }],
  ]);
  const resolve = (h, s) => snapshots.get(`${h}::${s}`) || null;

  // 1) 空参数启动绝不默认选第一条
  ctrl.applyLaunchParams({}, "desktop");
  let st = ctrl.reconcile({ candidates, resolveSnapshot: resolve });
  assert.equal(st.bindState, "unbound");
  assert.equal(st.snapshot, null);
  assert.equal(st.candidates.length, 3);

  // 2) 明确绑定 ide::sess-a（即使与 desktop::sess-a 同名项目同 ID 也不串台）
  ctrl.bind("ide", "sess-a");
  st = ctrl.reconcile({ candidates, resolveSnapshot: resolve });
  assert.equal(st.bindState, "bound");
  assert.equal(st.snapshot.totals.inputTokens, 100);

  // 3) 后台另一会话 ide::sess-b 和 desktop::sess-a 大幅更新，不得抢占已选会话
  snapshots.set("ide::sess-b", { hostSource: "ide", sessionId: "sess-b", displayName: "other-task", status: "active", sampledAt: 3000, cacheIncludedInInput: false, totals: { inputTokens: 99999, outputTokens: 9999, cacheReadTokens: 99999 } });
  snapshots.set("desktop::sess-a", { hostSource: "desktop", sessionId: "sess-a", displayName: "same-repo", status: "active", sampledAt: 3000, cacheIncludedInInput: false, totals: { inputTokens: 8888, outputTokens: 888, cacheReadTokens: 8888 } });
  st = ctrl.reconcile({ candidates, resolveSnapshot: resolve });
  assert.equal(st.bound.key, "ide::sess-a");
  assert.equal(st.snapshot.totals.inputTokens, 100);

  // 4) 暂停采集后，即使已选会话有新数也保持暂停前的快照
  ctrl.setPaused(true);
  snapshots.set("ide::sess-a", { hostSource: "ide", sessionId: "sess-a", displayName: "same-repo", status: "active", sampledAt: 4000, cacheIncludedInInput: false, totals: { inputTokens: 333, outputTokens: 66, cacheReadTokens: 444 } });
  st = ctrl.reconcile({ candidates, resolveSnapshot: resolve });
  assert.equal(st.bindState, "paused");
  assert.equal(st.snapshot.totals.inputTokens, 100);

  // 5) 恢复采集后拿到最新快照；若随后该会话离线/消失，保留上次快照与采样时间而不跳去别条
  ctrl.setPaused(false);
  st = ctrl.reconcile({ candidates, resolveSnapshot: resolve });
  assert.equal(st.bindState, "bound");
  assert.equal(st.snapshot.totals.inputTokens, 333);

  st = ctrl.reconcile({ candidates: [candidates[1], candidates[2]], resolveSnapshot: resolve });
  assert.equal(st.bindState, "stale");
  assert.equal(st.snapshot.totals.inputTokens, 333);
  assert.equal(st.snapshot.sampledAt, 4000);
});
