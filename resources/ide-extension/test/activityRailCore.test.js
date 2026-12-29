// 活动侧栏的纯函数契约：只用合成页和内存摘要，不读取宿主数据。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeRunPage, observedSpan, directSubagentCalls, TEXT, t } = require("../../shared/summary-core.js");

function page(indices, nextBeforeIdx, patch = {}) {
  return { rows: indices.map((index) => ({ index, type: 15 })), runStartIdx: 0, runStartedMs: 1000,
    runCompletedMs: null, sampledAt: 2000, truncated: nextBeforeIdx !== null, nextBeforeIdx, ...patch };
}

test("本轮合页：去重倒序，保留头页时间和状态，刷新不丢已展开的同轮记录", () => {
  const head = page([9, 8], 8, { runCompletedMs: 1800 });
  const old = page([7, 6], 6);
  const merged = mergeRunPage(head, old, true);
  assert.deepEqual(merged.rows.map((x) => x.index), [9, 8, 7, 6]);
  assert.equal(merged.runCompletedMs, 1800);
  assert.equal(merged.nextBeforeIdx, 6);
  const refresh = page([10, 9], 9, { sampledAt: 2500 });
  refresh.rows[1].completedMs = 2200;
  const result = mergeRunPage(merged, refresh);
  assert.deepEqual(result.rows.map((x) => x.index), [10, 9, 8, 7, 6]);
  assert.equal(result.rows[1].completedMs, 2200);
  assert.equal(result.nextBeforeIdx, 6);
  assert.equal(result.sampledAt, 2500);
  assert.equal(result.runCompletedMs, null);
  assert.equal(head.rows.length, 2);
  assert.equal(old.rows.length, 2);
});

test("本轮合页：过滤后空页仍推进；结束后迟到的旧页不回退游标", () => {
  const head = page([110, 109], 63);
  const empty = page([], 15);
  const advanced = mergeRunPage(head, empty, true);
  assert.deepEqual(advanced.rows, head.rows);
  assert.equal(advanced.nextBeforeIdx, 15);
  const result = mergeRunPage(advanced, page([14, 10], null), true);
  assert.equal(result.truncated, false);
  assert.equal(result.nextBeforeIdx, null);
  assert.deepEqual(mergeRunPage(result, empty, true), result);
});

test("本轮合页：新输入或未知边界不继承上轮；旧分页不能覆盖当前头页", () => {
  const first = page([3, 2], 2);
  const next = page([5], null, { runStartIdx: 4, runStartedMs: 2100 });
  const unknown = page([9], null, { runStartIdx: null, truncated: true });
  assert.deepEqual(mergeRunPage(first, next), next);
  assert.deepEqual(mergeRunPage(next, first, true), next);
  assert.deepEqual(mergeRunPage(next, unknown), unknown);
  assert.deepEqual(mergeRunPage(unknown, first, true), unknown);
  assert.deepEqual(mergeRunPage(first, null, true), first);
  assert.equal(mergeRunPage(first, null), null);
});

test("本轮合页：两次观测间新增超过一页，不能丢失中间段的入口", () => {
  const latest = page(Array.from({ length: 48 }, (_, i) => 100 - i), 53);
  for (const current of [page([3, 2, 1], null), page([51, 50], 4)]) {
    const result = mergeRunPage(current, latest);
    assert.equal(result.nextBeforeIdx, 53);
    assert.equal(result.truncated, true);
  }
});

test("并行时间轴：只用明确的执行起止，保留零时长，拒绝倒序和缺失时间", () => {
  const exact = page([], null, { runCompletedMs: 1000 });
  assert.deepEqual(observedSpan(exact, false), { start: 1000, end: 1000, partial: false });
  assert.equal(observedSpan({ ...exact, runCompletedMs: 999 }, false), null);
  assert.equal(observedSpan({ rows: [{ createdMs: 800, completedMs: 1200 }], runInputMs: 900 }, false), null);
  assert.equal(observedSpan({ rows: [] }, true), null);
  assert.equal(observedSpan(null, false), null);
});

test("并行时间轴：只有活跃且有运行步骤才延伸至采样点，步骤片段始终标为部分", () => {
  const data = { sampledAt: 5000, rows: [{ startedMs: 4200, running: true }, { startedMs: 1200, completedMs: 1600 }] };
  assert.deepEqual(observedSpan(data, true), { start: 1200, end: 5000, partial: true });
  assert.deepEqual(observedSpan(data, false), { start: 1200, end: 1600, partial: true });
  data.rows[0].running = false;
  assert.deepEqual(observedSpan(data, true), { start: 1200, end: 1600, partial: true });
});

const parent = "parent01";
const child = () => ({ trajectoryMetadata: { parentConversationId: parent, subagentSpec: { typeName: "fixture" } } });

test("直系投影：0/1/3/8/9/64/65 个及扫描上限，始终是部分观测而非完整历史", () => {
  for (const n of [0, 1, 3, 8, 9, 64, 65]) {
    const summaries = { [parent]: {} };
    for (let i = 0; i < n; i++) summaries["child_" + i] = child();
    const calls = directSubagentCalls(summaries, parent);
    assert.equal(calls.rows.length, Math.min(64, n));
    assert.equal(calls.partial, true);
  }
  const summaries = { [parent]: {} };
  for (let i = 0; i < 4094; i++) summaries["other_" + i] = {};
  summaries.lastSeen = child();
  Object.defineProperty(summaries, "overflow", { enumerable: true, get() { assert.fail("越过了 4096 项扫描边界"); } });
  assert.deepEqual(directSubagentCalls(summaries, parent).rows.map((x) => x.id), ["lastSeen"]);
});

test("直系投影：排除分叉、旁问、孙会话、无声明和原型链；不读取标题、摘要、角色、正文", () => {
  const unreadable = { enumerable: true, get() { assert.fail("不应读取私有内容"); } };
  const only = { ...child(), status: 4, stepCount: 0, createdTime: { seconds: 2 }, lastModifiedTime: { seconds: 10 } };
  for (const key of ["title", "summary", "prompt", "step_payload"]) Object.defineProperty(only, key, unreadable);
  Object.defineProperty(only.trajectoryMetadata.subagentSpec, "role", unreadable);
  const summaries = Object.assign(Object.create({ inherited: child() }), {
    [parent]: {}, child001: only, side0001: { ...child(), isSideQuestion: true },
    fork0001: { ...child(), parentCascadeId: parent }, branch01: { ...child(), trajectoryType: 22 },
    grand001: { trajectoryMetadata: { ...child().trajectoryMetadata, parentConversationId: "child001" } },
    unknown1: { trajectoryMetadata: { parentConversationId: parent } },
  });
  assert.deepEqual(directSubagentCalls(summaries, parent), { partial: true,
    rows: [{ id: "child001", createdMs: 2000, completedMs: null, stepCount: 0, status: "running" }] });
  assert.equal(directSubagentCalls(summaries, "missing1"), null);
});

test("活动侧栏：中英俄文案齐全，数量占位替换，未知语言回退英文", () => {
  const keys = new Set(Object.values(TEXT).flatMap((dict) => Object.keys(dict).filter((key) => key.startsWith("rail"))));
  for (const key of ["railObserved", "railPick", "railPartial", "railCompare", "railReview", "railRead"]) assert.ok(keys.has(key));
  for (const lang of ["zh", "en", "ru"]) {
    for (const key of keys) assert.ok(TEXT[lang][key]?.trim(), lang + ":" + key);
    for (const key of ["railObserved", "railPick"]) assert.match(t(lang, key, { n: 64 }), /64/);
  }
  assert.equal(t("fr", "railReview"), TEXT.en.railReview);
});
