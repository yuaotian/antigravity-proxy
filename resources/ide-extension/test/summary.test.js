// 会话摘要位单测：纯逻辑核心、数据层（合成 SQLite，只读数值）、本机数据桥、IDE 主进程钩子（从 DLL 源码提取）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");

const Core = require("../../shared/summary-core.js");
const { SummaryData, decodeStepMetadata, readExecutionSteps, buildSessionSummary, startOfToday } = require("../../shared/summary-data.js");
const { getDatabaseSync } = require("../../shared/session-reader.js");
const { SummaryBridge } = require("../lib/summaryBridge.js");

const REPO = path.resolve(__dirname, "..", "..", "..");

// ============================================================
// Protobuf 编码小工具（与 sessionReader.test.js 同款）
// ============================================================

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}
const tag = (fn, wt) => encodeVarint((fn << 3) | wt);
const bytesField = (fn, payload) => {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  return Buffer.concat([tag(fn, 2), encodeVarint(b.length), b]);
};
const varintField = (fn, v) => Buffer.concat([tag(fn, 0), encodeVarint(v)]);

function genBlob({ input, output, cacheRead, ttftMs, decodeMs, modelSlug, cascadeId }) {
  const usage = Buffer.concat([varintField(2, input), varintField(3, output), varintField(5, cacheRead)]);
  const dur = (ms) => Buffer.concat([varintField(1, Math.floor(ms / 1000)), varintField(2, Math.round((ms % 1000) * 1e6))]);
  const meta = Buffer.concat([bytesField(1, "cascade_id"), bytesField(2, cascadeId)]);
  const inner = Buffer.concat([bytesField(4, usage), bytesField(11, dur(ttftMs)), bytesField(12, dur(decodeMs)), bytesField(19, modelSlug), bytesField(20, meta)]);
  return bytesField(1, inner);
}

/** steps.metadata：字段 1 时间戳、字段 9 usage（表示生成步骤）、字段 20.3 生成序号 */
function stepMeta({ tsMs, genIndex, generation = true }) {
  const ts = Buffer.concat([varintField(1, Math.floor(tsMs / 1000)), varintField(2, (tsMs % 1000) * 1e6)]);
  const parts = [bytesField(1, ts)];
  if (generation) parts.push(bytesField(9, Buffer.from([0x10, 0x01])));
  if (genIndex > 0) parts.push(bytesField(20, varintField(3, genIndex)));
  return Buffer.concat(parts);
}

// ============================================================
// summary-core
// ============================================================

test("Token 格式化：万/亿 与 K/M，0 显示 0，缺失显示 —", () => {
  assert.equal(Core.formatTokens(0, "cn"), "0");
  assert.equal(Core.formatTokens(null, "cn"), "—");
  assert.equal(Core.formatTokens(9999, "cn"), "9,999");
  assert.equal(Core.formatTokens(124000, "cn"), "12.4万");
  assert.equal(Core.formatTokens(128000000, "cn"), "1.28亿");
  assert.equal(Core.formatTokens(1554, "en"), "1.6K");
  assert.equal(Core.formatTokens(2280000, "en"), "2.28M");
  assert.equal(Core.formatPct(93.25), "93.3%");
  assert.equal(Core.formatSeconds(4200), "4.2");
});

test("字段清单校验：丢弃未知与重复字段，遗漏的已知字段补在末尾且不勾选", () => {
  const list = Core.sanitizeFields("title", ["ctx", "bogus", "ctx", "tps"]);
  assert.deepEqual(list.slice(0, 2), [{ id: "ctx", on: true }, { id: "tps", on: true }]);
  assert.equal(list.length, Object.keys(Core.FIELDS.title).length);
  assert.ok(list.slice(2).every((x) => x.on === false));
  assert.deepEqual(Core.serializeFields(list), ["ctx", "tps"]);
  // 未设置时用默认清单
  assert.deepEqual(Core.serializeFields(Core.sanitizeFields("usage", undefined)), ["q5", "qw", "tps", "today"]);
  const cfg = Core.sanitizeConfig({ style: "z", unit: "x", prices: { "M": { input: "2", cache: 0.5, output: -1 }, bad: 3 } });
  assert.equal(cfg.style, "a");
  assert.equal(cfg.unit, "cn");
  // 用户项经过校验（非法数值归零、非对象项丢弃）；内置默认价目会一并合并进来，不能再整体比较
  assert.deepEqual(cfg.prices.M, { input: 2, cacheRead: 0.5, output: 0 });
  assert.equal(cfg.prices.bad, undefined);
  assert.deepEqual(cfg.prices["gemini-4-neon"], { input: 3, cacheRead: 0.15, output: 15 });
});

test("宿主额度归一化与当前分组判定", () => {
  const groups = Core.normalizeQuota({
    groups: [
      { displayName: "Gemini", buckets: [
        { bucketId: "gemini-5h", remaining: { case: "remainingFraction", value: 0.97 }, resetTime: { seconds: 1764400000 } },
        { bucketId: "gemini-weekly", remaining: { case: "remainingFraction", value: 0.08 } },
      ] },
      { displayName: "Claude and GPT", buckets: [{ bucketId: "3p-5h", remaining: { case: "remainingFraction", value: 1 } }] },
      { displayName: "Unknown", buckets: [{ bucketId: "misc" }] },
    ],
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].id, "gemini");
  assert.equal(groups[0].five.resetMs, 1764400000 * 1000);
  assert.equal(Core.groupIdForModel("Gemini 4 Neon Extra High", groups), "gemini");
  assert.equal(Core.groupIdForModel("Claude Sonnet 4.6 (Thinking)", groups), "3p");
  const ctx = { lang: "zh", unit: "cn", session: null, today: null, quota: groups, groupId: "gemini", isNew: false };
  const q5 = Core.fieldValue("usage", "q5", ctx);
  assert.equal(q5.val, "97%");
  assert.equal(q5.tone, "normal");
  // 偏低/告急除颜色外还有 tone（页面据此加图标与文字）
  assert.equal(Core.fieldValue("usage", "qw", ctx).tone, "error");
});

test("摘要取值：New Chat 不出会话字段；上下文按上限给出百分比与提醒级别", () => {
  const session = { totals: { input: 21432, output: 1554, total: 50000 }, last: { contextTokens: 450000, contextLimit: 512000, tps: 61.3 } };
  const base = { lang: "zh", unit: "cn", session, today: null, quota: [], groupId: "", isNew: false };
  const io = Core.fieldValue("title", "io", base);
  assert.equal(io.in, "2.1万");
  assert.equal(io.out, "1,554");
  const ctx = Core.fieldValue("title", "ctx", base);
  assert.equal(ctx.val, "88%");
  assert.equal(ctx.tone, "error");
  // 新对话：标题摘要改显示「今日」全部会话的合计；只映射 io / total / cost，上下文等单会话指标不显示
  const nt = { ...base, isNew: true, today: { totals: { input: 1000, output: 500, total: 1500 }, cost: 0.5 } };
  assert.equal(Core.fieldValue("title", "io", nt).in, Core.formatTokens(1000, "cn"));
  assert.equal(Core.fieldValue("title", "total", nt).val, Core.formatTokens(1500, "cn"));
  assert.equal(Core.fieldValue("title", "cost", nt).val, Core.formatUsd(0.5));
  assert.equal(Core.fieldValue("title", "ctx", nt), null);
  assert.equal(Core.fieldValue("title", "tps", nt), null);
  assert.equal(Core.fieldValue("usage", "tps", { ...base, isNew: true }), null);
  // 额度未取到时显示 —，不会误报 0%
  assert.equal(Core.fieldValue("usage", "q5", base).val, "—");
});

// ============================================================
// summary-data（合成会话库）
// ============================================================

test("steps.metadata 解码：时间戳、生成标记与序号", () => {
  const m = decodeStepMetadata(stepMeta({ tsMs: 1764400000123, genIndex: 3 }));
  assert.equal(m.tsMs, 1764400000123);
  assert.equal(m.isGeneration, true);
  assert.equal(m.genIndex, 3);
  const plain = decodeStepMetadata(stepMeta({ tsMs: 1764400000000, genIndex: 0, generation: false }));
  assert.equal(plain.isGeneration, false);
  assert.equal(plain.genIndex, 0);
});

test("执行步骤只读白名单列、筛掉父会话生成；零耗时、缺结束与截断分别保留", { skip: !getDatabaseSync() }, () => {
  const db = new (getDatabaseSync())(":memory:");
  try {
    assert.equal(readExecutionSteps(db, "scope01"), null);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, status INTEGER, step_payload TEXT)");
    const reads = [];
    const tracker = { prepare(sql) { reads.push(sql); return db.prepare(sql); } };
    assert.deepEqual(readExecutionSteps(tracker, "scope01").rows, []);
    const ts = (field, seconds) => bytesField(field, varintField(1, seconds));
    const add = db.prepare("INSERT INTO steps VALUES (?, ?, ?, '会话正文不得进入结果')");
    for (let i = 0; i < 50; i++) add.run(i, ts(1, 100), 0);
    add.run(50, Buffer.concat([ts(32, 101), ts(8, 101)]), 3);
    add.run(51, Buffer.concat([ts(32, 103), bytesField(9, Buffer.alloc(0)), bytesField(20, varintField(3, 9))]), 2);
    add.run(52, Buffer.concat([ts(1, 102), ts(32, 105)]), 2);
    const result = readExecutionSteps(tracker, "scope01", new Set([9]));
    assert.ok(result.sampledAt > 0);
    assert.equal(result.truncated, true);
    assert.equal(result.rows.length, 47);
    assert.deepEqual(result.rows[0], { index: 52, createdMs: 102000, startedMs: 105000, completedMs: null, running: true });
    assert.deepEqual(result.rows[1], { index: 50, createdMs: null, startedMs: 101000, completedMs: 101000, running: false });
    assert.equal(result.rows.some((r) => r.index === 51), false);
    assert.ok(reads.every((sql) => !/step_payload|SELECT\s+\*/i.test(sql)));
    db.exec("ALTER TABLE steps DROP COLUMN status");
    assert.equal(readExecutionSteps(db, "scope01").rows[0].running, false);
  } finally { db.close(); }
});

test("本轮进度：输入边界独立于 47/48/49 步窗口，按原始序号翻页，新输入作废旧游标", { skip: !getDatabaseSync() }, () => {
  const db = new (getDatabaseSync())(":memory:");
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_type INTEGER, step_payload TEXT)");
    const sqls = [];
    const tracker = { prepare(sql) { sqls.push(sql); return db.prepare(sql); } };
    const read = (page = {}) => readExecutionSteps(tracker, "scope01", new Set(), { currentRun: true, ...page });
    const ts = (field, seconds) => bytesField(field, varintField(1, seconds));
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, '不得读取正文')");
    insert.run(0, ts(1, 10), 14);
    insert.run(1, ts(8, 11), 86);
    insert.run(3, Buffer.concat([ts(1, 20), ts(32, 21)]), 14);
    for (let i = 1; i <= 47; i++) insert.run(3 + 2 * i, ts(8, 21 + i), i === 1 ? 86 : 132);
    const first = read();
    assert.equal(first.rows.length, 47);
    assert.equal(first.runStartIdx, 3);
    assert.equal(first.runInputMs, 20000);
    assert.equal(first.runStartedMs, 21000);
    assert.equal(first.runCompletedMs, null); // 普通步骤结束不等于整轮结束
    assert.equal(first.fileOperationCount, 1);
    assert.equal(first.truncated, false);
    assert.equal(first.nextBeforeIdx, null);
    insert.run(99, ts(8, 69), 86);
    assert.equal(read().rows.length, 48);
    assert.equal(read().nextBeforeIdx, null);
    assert.equal(read().fileOperationCount, 2);
    insert.run(101, ts(8, 70), 2);
    const latest = read();
    assert.equal(latest.runCompletedMs, 70000);
    assert.equal(latest.fileOperationCount, null);
    assert.equal(latest.rows.length, 48);
    assert.equal(latest.truncated, true);
    assert.equal(latest.nextBeforeIdx, 7);
    const page = { beforeIdx: latest.nextBeforeIdx, runStartIdx: latest.runStartIdx };
    const older = read(page);
    assert.deepEqual(older.rows.map((r) => r.index), [5]);
    assert.equal(older.nextBeforeIdx, null);
    assert.equal(older.truncated, false);
    assert.equal(older.fileOperationCount, null);
    insert.run(102, ts(1, 80), 14);
    assert.equal(read(page), null);
    assert.deepEqual(read().rows, []);
    assert.equal(read().runStartedMs, null);
    assert.equal(read().runInputMs, 80000);
    assert.equal(read().runCompletedMs, null);
    assert.ok(sqls.every((sql) => !/step_payload|SELECT\s+\*/i.test(sql)));
  } finally { db.close(); }
});

test("本轮进度：外来生成占满一页仍推进，未知边界只展示观测页，缺字段不编造时间", { skip: !getDatabaseSync() }, () => {
  const db = new (getDatabaseSync())(":memory:");
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_type INTEGER)");
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
    insert.run(0, null, 14);
    insert.run(1, null, 86);
    for (let i = 2; i <= 49; i++) insert.run(i, stepMeta({ tsMs: 1000, genIndex: 4 }), 15);
    const read = (page = {}) => readExecutionSteps(db, "scope01", new Set([4]), { currentRun: true, ...page });
    const latest = read();
    assert.deepEqual(latest.rows, []);
    assert.equal(latest.runStartIdx, 0);
    assert.equal(latest.runInputMs, null);
    assert.equal(latest.nextBeforeIdx, 2);
    const page = { beforeIdx: 2, runStartIdx: 0 };
    assert.deepEqual(read(page).rows.map((r) => r.index), [1]);
    db.exec("DELETE FROM steps WHERE idx=0");
    for (const query of ["SELECT 1", "ALTER TABLE steps DROP COLUMN step_type"]) {
      db.exec(query);
      const observed = read();
      assert.equal(observed.runStartIdx, null);
      assert.equal(observed.fileOperationCount, null);
      assert.equal(observed.truncated, true);
      assert.equal(observed.nextBeforeIdx, null);
      assert.equal(read(page), null);
    }
  } finally { db.close(); }
});

test("子调用只读直接子关系，跳过分叉/旁问/孙会话，不读标题或工具内容", () => {
  const parentId = "parent01";
  const spec = { get role() { throw new Error("不得读取角色文本"); } };
  const child = { get summary() { throw new Error("不得读取摘要"); }, status: 2, stepCount: 0,
    trajectoryMetadata: { parentConversationId: parentId, subagentSpec: spec, createdAt: { seconds: 42 } } };
  const summaries = {
    [parentId]: {}, child001: child, branch01: { trajectoryMetadata: { parentConversationId: parentId } },
    side0001: { trajectoryMetadata: child.trajectoryMetadata, isSideQuestion: true },
    child002: { trajectoryMetadata: child.trajectoryMetadata, baseTrajectoryIdentifier: { identifier: { value: "xyz" } } },
    grand001: { trajectoryMetadata: { parentConversationId: "child001", rootConversationId: parentId, subagentSpec: spec } },
  };
  assert.equal(Core.directSubagentCalls(null, parentId), null);
  assert.equal(Core.directSubagentCalls(summaries, "missing1"), null);
  assert.deepEqual(Core.directSubagentCalls(summaries, parentId), { partial: true,
    rows: [{ id: "child001", status: "running", stepCount: 0, completedMs: null, createdMs: 42000 }] });
  child.status = 1;
  assert.equal(Core.directSubagentCalls(summaries, parentId).rows[0].status, "unknown");
  assert.deepEqual(Core.directSubagentCalls(summaries, "grand001"), { partial: true, rows: [] });
});

test("运行步骤只在已绑定活跃会话显示进行中；示例和其他会话的子调用不混入实测视图", () => {
  const window = {};
  const file = path.join(__dirname, "../media/monitor-pages.js");
  vm.runInNewContext(fs.readFileSync(file, "utf8"), { window });
  const h = (_tag, props, ...kids) => [props.text, ...kids].flat(Infinity).filter((v) => v != null).join(" ");
  const state = { monitor: { bindState: "bound", bound: { hostSource: "desktop", sessionId: "parent01" },
    snapshot: { key: "desktop:parent01", status: "active", executionSteps: { sampledAt: 3000, rows: [
      { index: 2, createdMs: 1000, startedMs: 1500, completedMs: null, running: true },
      { index: 1, createdMs: 1000, startedMs: 1000, completedMs: 1000, running: false },
    ] } } }, hostMeta: { subagentCalls: { hostSource: "desktop", sessionId: "parent01", rows: [{ id: "child001", status: "running" }] } } };
  const pages = (host) => window.AGPMonitorPages.create({ h, svgEl: h, state, host, t: require("../media/i18n").createT("zh-cn"),
    Core: require("../../shared/monitor-core"), rerender() {}, post() {} }).builders;
  const live = pages("desktop");
  assert.match(live.tk(), /进行中.*步骤 #2.*1.5 s/s);
  assert.match(live.tk(), /0 ms/);
  assert.doesNotMatch(live.tk(), /示例数据/);
  state.monitor.bindState = "paused";
  assert.doesNotMatch(live.tk(), /进行中/);
  assert.match(live.sa(), /child001/);
  assert.doesNotMatch(live.sa(), /示例数据/);
  state.selectedChildId = "child001";
  state.hostMeta.subagentCalls.metrics = { childId: "other001", model: "wrong-model", input: 25, cache: 9, output: 5 };
  assert.doesNotMatch(live.sa(), /wrong-model/);
  state.hostMeta.subagentCalls.metrics = { childId: "child001", model: "real-model", input: 0, cache: null, output: 8 };
  assert.match(live.sa(), /real-model.*输入 0 · 缓存读取 — · 输出 8/s);
  assert.match(pages("ide").sa(), /只能在客户端设置生效/);
  state.monitor.bound.sessionId = "other001";
  assert.doesNotMatch(live.sa(), /child001/);
  assert.match(live.sa(), /示例数据/);
});

test("会话摘要与今日用量：只读数值列，正文列内容绝不出现在结果里", { skip: !getDatabaseSync() }, () => {
  const DatabaseSync = getDatabaseSync();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-summary-"));
  const dir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const id = "0a1b2c3d-1111-2222-3333-444455556666";
  const now = Date.now();
  const yesterday = startOfToday(now) - 3600 * 1000;
  const db = new DatabaseSync(path.join(dir, `${id}.db`));
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);");
  const rows = [
    { input: 1000, output: 200, cacheRead: 5000, ttftMs: 2000, decodeMs: 4000, modelSlug: "gemini-4-neon", cascadeId: id },
    { input: 300, output: 600, cacheRead: 9000, ttftMs: 1000, decodeMs: 6000, modelSlug: "gemini-4-neon", cascadeId: id },
  ];
  rows.forEach((r, i) => { const b = genBlob(r); db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, b, b.length); });
  const secret = "TOP-SECRET-PROMPT-TEXT";
  db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(0, stepMeta({ tsMs: yesterday, genIndex: 0 }), Buffer.from(secret));
  db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(1, stepMeta({ tsMs: now - 1000, genIndex: 1 }), Buffer.from(secret));
  db.close();

  const data = new SummaryData({ homeDir: home });
  const prices = { "gemini-4-neon": { input: 2, cacheRead: 0.2, output: 12 } };
  const s = data.session(id, prices);
  assert.equal(s.found, true);
  assert.equal(s.reqs, 2);
  assert.deepEqual([s.totals.input, s.totals.cache, s.totals.output], [1300, 14000, 800]);
  assert.equal(s.last.tps, 100); // 600 / 6s
  assert.equal(s.last.ttftMs, 1000);
  assert.equal(s.turns.length, 2);
  assert.equal(s.turns[1].tsMs, now - 1000);
  assert.ok(s.cost > 0 && s.costPartial === false);
  // 今日只统计时间戳落在今天的那一轮
  const t = data.today(prices);
  assert.equal(t.reqs, 1);
  assert.equal(t.totals.input, 300);
  // 今日吐字速度 / 首字均值（新对话概览用）：只算今天那一轮，600 / 6s = 100 tok/s
  assert.deepEqual(t.avg, { tps: 100, ttftMs: 1000 });
  // 吐字速度明细（侧栏）：逐轮速度、首字与生成时长，只有数值
  const sp = data.speedTurns(id);
  assert.equal(sp.total, 2);
  assert.equal(sp.truncated, false);
  assert.deepEqual(sp.rows.map((r) => [r.n, r.tps, r.ttftMs, r.decodeMs, r.output, r.error]), [[1, 50, 2000, 4000, 200, false], [2, 100, 1000, 6000, 600, false]]);
  assert.equal(data.speedTurns("ffffffff-0000-0000-0000-000000000000"), null);
  assert.equal(JSON.stringify([s, t, sp]).includes(secret), false);
  // 不存在的会话：found=false，数值为空
  const none = data.session("ffffffff-0000-0000-0000-000000000000", prices);
  assert.equal(none.found, false);
  assert.equal(none.totals, null);
  fs.rmSync(home, { recursive: true, force: true });
});

test("区间用量：今天 / 近 3 / 7 / 30 天按自然日分桶，缺时间戳的轮次计入 unknownTs", { skip: !getDatabaseSync() }, () => {
  const DatabaseSync = getDatabaseSync();
  const { startOfDay } = require("../../shared/summary-data.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-periods-"));
  const dir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const id = "0a1b2c3d-aaaa-bbbb-cccc-ddddeeeeffff";
  const now = Date.now();
  // 取前 back 天的中午，避免落在日界线上
  const noon = (back) => startOfDay(now, back) + 12 * 3600 * 1000;
  // 每轮输入 Token 取 1 / 10 / 100 / 1000 / 10000 / 100000，便于从合计值反推落入了哪些区间
  const turns = [
    { input: 1, ts: now - 1000 },
    { input: 10, ts: noon(2) },
    { input: 100, ts: noon(5) },
    { input: 1000, ts: noon(20) },
    { input: 10000, ts: noon(40) },
    { input: 100000, ts: null },
  ];
  const secret = "TOP-SECRET-PROMPT-TEXT";
  const db = new DatabaseSync(path.join(dir, `${id}.db`));
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);");
  turns.forEach((r, i) => {
    const b = genBlob({ input: r.input, output: 5, cacheRead: 0, ttftMs: 1000, decodeMs: 1000, modelSlug: "gemini-4-neon", cascadeId: id });
    db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, b, b.length);
    if (r.ts !== null) db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(i, stepMeta({ tsMs: r.ts, genIndex: i }), Buffer.from(secret));
  });
  db.close();

  const data = new SummaryData({ homeDir: home, now: () => now });
  // 输入价 1e6 美元 / 百万 Token：折算费用恰好等于输入 Token 数，便于核对
  const prices = { "gemini-4-neon": { input: 1e6, cacheRead: 0, output: 0 } };
  const r = data.periods(prices);
  const pick = (k) => [r.periods[k].reqs, r.periods[k].totals.input];
  assert.deepEqual(pick("today"), [1, 1]);
  assert.deepEqual(pick("d3"), [2, 11]);
  assert.deepEqual(pick("d7"), [3, 111]);
  assert.deepEqual(pick("d30"), [4, 1111]);
  assert.equal(r.unknownTs, 1);
  assert.equal(r.truncated, false);
  assert.equal(r.periods.d30.conversations, 1);
  assert.equal(r.periods.d7.cost, 111);
  // 与 today() 口径一致；会话库未变化时命中缓存（同一对象）
  assert.equal(data.today(prices).reqs, r.periods.today.reqs);
  assert.equal(data.periods(prices), r);
  assert.equal(JSON.stringify(r).includes(secret), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("按自然日用量：固定天数且含空白日，按本地日分桶，缺时间戳计入 unknownTs，费用按价目折算", { skip: !getDatabaseSync() }, () => {
  const DatabaseSync = getDatabaseSync();
  const { startOfDay } = require("../../shared/summary-data.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-daily-"));
  const dir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const id = "0a1b2c3d-dddd-bbbb-cccc-ddddeeeeffff";
  const now = Date.now();
  // 取前 back 天的中午，避免落在日界线上
  const noon = (back) => startOfDay(now, back) + 12 * 3600 * 1000;
  // 每轮输入 Token 取 1 / 10 / 100 / 1000 / 10000 / 100000，便于从每天的合计反推落入了哪一天
  const turns = [
    { input: 1, ts: now - 1000 },
    { input: 10, ts: noon(1) },
    { input: 100, ts: noon(1) },
    { input: 1000, ts: noon(3) },
    { input: 10000, ts: noon(10) },
    { input: 100000, ts: null },
  ];
  const secret = "TOP-SECRET-PROMPT-TEXT";
  const db = new DatabaseSync(path.join(dir, `${id}.db`));
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);");
  turns.forEach((r, i) => {
    const b = genBlob({ input: r.input, output: 5, cacheRead: 0, ttftMs: 1000, decodeMs: 1000, modelSlug: "gemini-4-neon", cascadeId: id });
    db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, b, b.length);
    if (r.ts !== null) db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(i, stepMeta({ tsMs: r.ts, genIndex: i }), Buffer.from(secret));
  });
  db.close();

  const data = new SummaryData({ homeDir: home, now: () => now });
  // 输入价 1e6 美元 / 百万 Token：折算费用恰好等于输入 Token 数，便于核对
  const prices = { "gemini-4-neon": { input: 1e6, cacheRead: 0, output: 0 } };
  const r = data.daily(prices, 5);
  // 回溯 5 天：下标 0 是 4 天前，下标 4 是今天，按时间升序，没有记录的日子也占位
  assert.equal(r.days.length, 5);
  assert.deepEqual(r.days.map((d) => d.has), [false, true, false, true, true]);
  assert.deepEqual(r.days.map((d) => d.reqs), [0, 1, 0, 2, 1]);
  assert.deepEqual(r.days.map((d) => d.input), [null, 1000, null, 110, 1]);
  assert.deepEqual(r.days.map((d) => d.cost), [null, 1000, null, 110, 1]);
  assert.deepEqual(r.days.map((d) => d.errors), [0, 0, 0, 0, 0]);
  // 选中日详情字段：按模型分布与小时分布的请求数都应与当天请求数一致，空白日没有这些字段
  assert.ok(r.days.every((d) => !d.has || (d.byModel.reduce((a, m) => a + m.reqs, 0) === d.reqs && d.hourly.length === 24 && d.hourly.reduce((a, c) => a + c, 0) === d.reqs)));
  assert.ok(r.days.every((d) => d.has || d.byModel === undefined));
  // 回溯窗口之外的轮次（10 天前）不计入；没有时间戳的轮次计入 unknownTs 而不是静默丢弃
  assert.equal(r.unknownTs, 1);
  assert.equal(r.truncated, false);
  assert.ok(r.days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)));
  assert.equal(new Set(r.days.map((d) => d.date)).size, 5);
  assert.ok(r.days[0].tsMs < r.days[4].tsMs);
  assert.equal(r.days[4].tsMs, startOfDay(now, 0));
  // 会话库未变化时命中缓存（同一对象）；天数上限 366
  assert.equal(data.daily(prices, 5), r);
  assert.equal(data.daily(prices, 99999).days.length, 366);
  assert.equal(JSON.stringify(r).includes(secret), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("某日逐请求元数据：开始时间落在当天才计入、endMs 由耗时推算、缺时间戳计入 unknownTs、非法日期返回 null", { skip: !getDatabaseSync() }, () => {
  const DatabaseSync = getDatabaseSync();
  const { startOfDay, parseDayKey, MAX_DAY_REQUESTS } = require("../../shared/summary-data.js");
  const dayKeyOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`; };
  // 日期键：两种写法都认，不存在的日期拒绝
  assert.equal(parseDayKey("20261203").key, "20261203");
  assert.equal(parseDayKey("2026-12-03").key, "20261203");
  assert.equal(parseDayKey("2026-02-30"), null);
  assert.equal(parseDayKey("20261301"), null);
  assert.equal(parseDayKey("bad"), null);
  assert.equal(MAX_DAY_REQUESTS, 500);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-reqday-"));
  const dir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const day0 = startOfDay(now, 2);
  const day1 = startOfDay(now, 1);
  const id = "0a1b2c3d-eeee-bbbb-cccc-ddddeeeeffff";
  const secret = "TOP-SECRET-PROMPT-TEXT";
  const db = new DatabaseSync(path.join(dir, `${id}.db`));
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);");
  const turns = [
    { input: 100, ts: day0 + 3600 * 1000 },
    { input: 200, ts: day0 + 7200 * 1000 },
    { input: 300, ts: day1 + 3600 * 1000 },
    { input: 400, ts: null },
  ];
  turns.forEach((r, i) => {
    const b = genBlob({ input: r.input, output: 50, cacheRead: 10, ttftMs: 1000, decodeMs: 2000, modelSlug: "gemini-4-neon", cascadeId: id });
    db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, b, b.length);
    if (r.ts !== null) db.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(i, stepMeta({ tsMs: r.ts, genIndex: i }), Buffer.from(secret));
  });
  db.close();

  const data = new SummaryData({ homeDir: home, now: () => now });
  const key = dayKeyOf(day0);
  const summaries = new DatabaseSync(path.join(path.dirname(dir), "conversation_summaries.db"));
  summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT)");
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(id, "Visible title", secret);
  summaries.close();
  const r = data.requestsForDay(key);
  assert.equal(r.date, key);
  assert.equal(r.truncated, false);
  assert.equal(r.unknownTs, 1, "没有时间戳的轮次无法归入任何一天");
  assert.equal(r.rows.length, 2);
  // 开始时间新的在前
  assert.deepEqual(r.rows.map((x) => [x.gen, x.input]), [[1, 200], [0, 100]]);
  const first = r.rows[0];
  assert.equal(first.sid, id);
  assert.equal(first.title, "Visible title");
  assert.equal(first.model, "gemini-4-neon");
  assert.equal(first.startMs, day0 + 7200 * 1000);
  assert.equal(first.endMs, day0 + 7200 * 1000 + 1000 + 2000);
  assert.deepEqual([first.ttftMs, first.decodeMs], [1000, 2000]);
  assert.deepEqual([first.cache, first.output, first.thinking], [10, 50, null]);
  assert.equal(first.error, false);
  assert.equal(first.contextTokens, null);
  assert.equal(first.contextLimit, null);
  // 另一天只算那一天；也接受 YYYY-MM-DD
  const key1 = `${key.slice(0, 4)}-${key.slice(4, 6)}-${String(Number(key.slice(6, 8)) + 1).padStart(2, "0")}`;
  const r1 = data.requestsForDay(key1);
  assert.equal(r1.date, dayKeyOf(day1));
  assert.deepEqual(r1.rows.map((x) => x.input), [300]);
  // 没有记录的日期返回空列表（不是 null），非法日期返回 null
  assert.deepEqual(data.requestsForDay("20000101").rows, []);
  assert.equal(data.requestsForDay("2026-02-30"), null);
  // 正文列不进结果
  assert.equal(JSON.stringify(r).includes(secret), false);
  const index = data.requestIndex([{ date: key, count: 3, bytes: 100 }, { date: "19000101", count: 100 }], { since: key });
  assert.equal(index.days.length, 30);
  assert.deepEqual(index.days.find((d) => d.date === key), { date: key, count: 5, chat: 2, optimizer: 3, conversations: 1, complete: true, bytes: 100 });
  assert.equal(index.days.at(-1).count, 0);
  assert.equal(index.days[0].complete, false, "启用元数据留存之前的缺口不能视为已采集的零请求");
  assert.equal(index.unknownTs, 1);
  assert.ok(!index.days.some((d) => d.date === "19000101"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("逐请求折算费用：出错、无价目、三项 Token 全缺失的请求费用为 null，实测 0 不当成缺失，且不修改入参", () => {
  const { annotateRequestCosts } = require("../../shared/summary-data.js");
  const prices = Core.sanitizeConfig({}).prices;
  const reqs = [
    { id: "1", status: "ok", model: "gemini-4-neon", inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 },
    { id: "2", status: "error", model: "gemini-4-neon", inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 },
    { id: "3", status: "ok", model: "no-such-model", inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 },
    { id: "4", status: "ok", model: "gemini-4-neon", inputTokens: null, cacheReadTokens: null, outputTokens: null },
    { id: "5", status: "ok", model: "gemini-4-neon", inputTokens: 0, cacheReadTokens: null, outputTokens: null },
  ];
  const out = annotateRequestCosts(reqs, prices);
  // 内置价目 gemini-4-neon：输入 3 + 缓存读取 0.15 + 输出 15 = 18.15（各 100 万 Token）
  assert.equal(out[0].costUsd, 18.15);
  assert.equal(out[1].costUsd, null);
  assert.equal(out[2].costUsd, null);
  assert.equal(out[3].costUsd, null);
  assert.equal(out[4].costUsd, 0);
  assert.equal(out[0].id, "1");
  assert.equal("costUsd" in reqs[0], false);
  assert.notEqual(out[0], reqs[0]);
  assert.deepEqual(annotateRequestCosts(null, prices), []);
});

test("用户价目校验：非法数值归零、非对象项丢弃、名称截断到 80 字符、最多 64 条，且不含内置项", () => {
  const long = "x".repeat(100);
  const u = Core.sanitizeUserPrices({
    "my-model": { input: "2", cache: 0.2, output: -5 },
    "": { input: 1 },
    bad: null,
    str: "x",
    [long]: { input: 1, cacheRead: 1, output: 1 },
  });
  assert.equal(Object.keys(u).length, 2);
  // 字符串数字按数值解析，旧字段名 cache 兼容为 cacheRead，负数归零
  assert.deepEqual(u["my-model"], { input: 2, cacheRead: 0.2, output: 0 });
  assert.deepEqual(u["x".repeat(80)], { input: 1, cacheRead: 1, output: 1 });
  // 数组、null 等非对象入参一律得到空表
  assert.deepEqual(Core.sanitizeUserPrices([1, 2]), {});
  assert.deepEqual(Core.sanitizeUserPrices(null), {});
  // 最多保留 64 条
  const many = {};
  for (let i = 0; i < 100; i += 1) many[`m${i}`] = { input: 1, cacheRead: 1, output: 1 };
  assert.equal(Object.keys(Core.sanitizeUserPrices(many)).length, 64);
  // 只含用户项：内置默认价目由 sanitizeConfig 合并，不会混进写回设置的内容里
  assert.equal(Object.keys(Core.sanitizeUserPrices({})).length, 0);
  assert.ok(Object.keys(Core.sanitizeConfig({}).prices).length > 0);
});

test("无价目时费用为空，部分模型缺价目时标记 partial", () => {
  const turns = [
    { gen: 0, tsMs: null, model: "a", input: 10, cache: 0, output: 10, thinking: null, ttftMs: null, decodeMs: null, contextTokens: null, contextLimit: null, error: false },
    { gen: 1, tsMs: null, model: "b", input: 10, cache: 0, output: 10, thinking: null, ttftMs: null, decodeMs: null, contextTokens: null, contextLimit: null, error: false },
  ];
  assert.equal(buildSessionSummary("x", { mtimeMs: 1, turns }, {}).cost, null);
  const partial = buildSessionSummary("x", { mtimeMs: 1, turns }, { a: { input: 1e6, cacheRead: 0, output: 0 } });
  assert.equal(partial.cost, 10);
  assert.equal(partial.costPartial, true);
});

test("内置默认价目：未配置时 Gemini 模型有折算费用，用户同名项覆盖内置，未收录模型标记 partial", () => {
  const turn = (model) => ({ gen: 0, tsMs: null, model, input: 1e6, cache: 1e6, output: 1e6, thinking: null, ttftMs: null, decodeMs: null, contextTokens: null, contextLimit: null, error: false });
  const summarize = (models, prices) => buildSessionSummary("x", { mtimeMs: 1, turns: models.map(turn) }, prices);
  const defaults = Core.sanitizeConfig({}).prices;
  // 内置价目：gemini-4-neon 为 输入 3 + 缓存读取 0.15 + 输出 15 = 18.15（各 100 万 Token）
  const hit = summarize(["gemini-4-neon"], defaults);
  assert.equal(hit.cost, 18.15);
  assert.equal(hit.costPartial, false);
  // 展示名（含括号档位、空格）与带档位后缀的 slug 都沿用基础型号价目
  assert.equal(summarize(["Gemini 4 Neon (XHigh)"], defaults).cost, 18.15);
  assert.equal(summarize(["gemini-4-neon-xhigh"], defaults).cost, 18.15);
  // 桌面客户端记录的省略代数写法（如 "Gemini Neon (High)"、"Gemini Hydrogen (High)"）也沿用对应 4 系价目
  assert.equal(summarize(["Gemini Neon (High)"], defaults).cost, 18.15);
  assert.equal(summarize(["Gemini Hydrogen (High)"], defaults).cost, 9.075);
  assert.equal(summarize(["Gemini Carbon (Medium)"], defaults).cost, 24.2);
  assert.equal(summarize(["Gemini Argon (Low)"], defaults).cost, 24.2);
  // 用户同名项覆盖内置，且内置同名项不会重复出现在合并后的价目里
  const merged = Core.sanitizeConfig({ prices: { "Gemini 4 Neon (High)": { input: 1, cacheRead: 0, output: 0 } } }).prices;
  assert.equal(summarize(["gemini-4-neon"], merged).cost, 1);
  assert.equal(Object.keys(merged).filter((k) => /gemini[- ]4[- ]neon/i.test(k)).length, 1);
  // 别名未单独配置时继承原型号经过用户/同步合并后的最终价目
  assert.equal(summarize(["Gemini Neon (High)"], merged).cost, 1);
  const syncedOnly = Core.sanitizeConfig({ syncedPrices: { "gemini-4-neon": { input: 2, cacheRead: 0.2, output: 10 } } }).prices;
  assert.equal(summarize(["gemini-4-neon"], syncedOnly).cost, 12.2);
  assert.equal(summarize(["Gemini Neon (High)"], syncedOnly).cost, 12.2);
  // 同步价关闭时别名回退继承内置原型号价目
  const syncOff = Core.sanitizeConfig({ priceSync: false, syncedPrices: { "gemini-4-neon": { input: 2, cacheRead: 0.2, output: 10 } } }).prices;
  assert.equal(summarize(["Gemini Neon (High)"], syncOff).cost, 18.15);
  // 用户显式配置的别名价格优先于原型号（包括原型号用户价和同步价）
  const aliasOverride = Core.sanitizeConfig({
    prices: {
      "gemini-4-neon": { input: 1, cacheRead: 0, output: 0 },
      "Gemini Neon (High)": { input: 5, cacheRead: 0.5, output: 20 },
    },
    syncedPrices: { "gemini-4-neon": { input: 2, cacheRead: 0.2, output: 10 } },
  }).prices;
  assert.equal(summarize(["gemini-4-neon"], aliasOverride).cost, 1);
  assert.equal(summarize(["Gemini Neon (High)"], aliasOverride).cost, 25.5);
  assert.equal(Object.keys(aliasOverride).filter((k) => Core.normPriceKey(k) === "gemini-neon").length, 1);
  // 未收录的模型不计入费用并标记 partial
  const mixed = summarize(["gemini-4-neon", "some-unknown-model"], defaults);
  assert.equal(mixed.cost, 18.15);
  assert.equal(mixed.costPartial, true);
  assert.equal(summarize(["some-unknown-model"], aliasOverride).cost, null);
  assert.equal(summarize(["some-unknown-model"], aliasOverride).costPartial, false);
  // 内置价目是冻结的纯数据：修改合并结果不能污染默认表
  merged["gemini-4-hydrogen"].input = 999;
  assert.equal(Core.DEFAULT_PRICES["gemini-4-hydrogen"].input, 1.5);
});

test("价目匹配 priceFor / costOf：括号档位与大小写归一化、档位后缀沿用基础型号、最长前缀优先、无价目为空、缺字段按零计", () => {
  const { priceFor, costOf } = require("../../shared/summary-data.js");
  const p = (input, cacheRead, output) => ({ input, cacheRead, output });
  const prices = { "gemini-4": p(1, 1, 1), "gemini-4-neon": p(3, 0.15, 15), "Claude Opus 5.5": p(4, 0.2, 20) };
  assert.deepEqual(priceFor(prices, "GEMINI-4-NEON"), p(3, 0.15, 15));
  assert.deepEqual(priceFor(prices, "Claude Opus 5.5 (High)"), p(4, 0.2, 20));
  assert.deepEqual(priceFor(prices, "gemini-4-neon-xhigh"), p(3, 0.15, 15));
  assert.deepEqual(priceFor(prices, "gemini-4-carbon"), p(1, 1, 1));
  assert.equal(priceFor(prices, "other-model"), null);
  assert.equal(priceFor(prices, ""), null);
  assert.equal(priceFor(null, "gemini-4-neon"), null);
  // normPriceKey 与 priceFor 的归一化口径一致（两处各有一份实现，此处兜底）
  for (const name of ["Gemini 4 Neon (XHigh)", "gemini-4-neon", "GEMINI 4 NEON"]) {
    assert.equal(Core.normPriceKey(name), "gemini-4-neon");
    assert.deepEqual(priceFor({ [name]: p(1, 2, 3) }, "gemini-4-neon"), p(1, 2, 3));
  }
  // costOf：全缺价目为 null；部分缺价目标记 partial；缺失的 Token 字段按 0 计
  const row = (model, input, cache, output) => ({ model, input, cache, output });
  assert.equal(costOf([row("x", 1e6, 0, 0)], prices), null);
  assert.deepEqual(costOf([row("gemini-4-neon", 1e6, 1e6, 1e6), row("x", 1e6, 0, 0)], prices), { usd: 18.15, partial: true });
  assert.deepEqual(costOf([row("gemini-4-neon", null, null, 1e6)], prices), { usd: 15, partial: false });
});

test("模型占比排序 groupByModel：Token 降序，同值按请求数降序，再按模型名升序，顺序稳定", () => {
  const { groupByModel } = require("../../shared/summary-data.js");
  const turn = (model, input) => ({ model, input, cache: 0, output: 0 });
  const rows = groupByModel([turn("c", 100), turn("a", 100), turn("b", 50), turn("b", 50), turn("d", 500)], {});
  assert.deepEqual(rows.map((r) => r.model), ["d", "b", "a", "c"]);
  assert.equal(rows[1].reqs, 2);
  // 输入顺序不同，结果一致
  const again = groupByModel([turn("d", 500), turn("b", 50), turn("a", 100), turn("b", 50), turn("c", 100)], {});
  assert.deepEqual(again.map((r) => r.model), ["d", "b", "a", "c"]);
});

test("客户端摘要设置：悬浮与自动展开右侧栏三个布尔项的默认值、清洗与保存", async () => {
  const cfg = Core.sanitizeConfig({});
  assert.deepEqual([cfg.clientTitleFloat, cfg.clientUsageFloat, cfg.clientAutoSide], [false, false, true]);
  const bad = Core.sanitizeConfig({ clientTitleFloat: "yes", clientUsageFloat: 1, clientAutoSide: "no" });
  assert.deepEqual([bad.clientTitleFloat, bad.clientUsageFloat, bad.clientAutoSide], [false, false, true]);
  assert.equal(Core.sanitizeConfig({ clientAutoSide: false }).clientAutoSide, false);
  assert.equal(cfg.clientRailPinned, false);
  assert.equal(Core.sanitizeConfig({ clientRailPinned: true }).clientRailPinned, true);
  assert.equal(Core.sanitizeConfig({ clientRailPinned: "yes" }).clientRailPinned, false);
  const { createDesktopSummary } = require("../../desktop-plugin/desktop-summary.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-float-"));
  try {
    const d = createDesktopSummary({ home, dataDir: path.join(home, "data") });
    assert.equal((await d.saveConfig({ clientTitleFloat: true, clientUsageFloat: true, clientAutoSide: false })).ok, true);
    const c = d.getConfig();
    assert.deepEqual([c.clientTitleFloat, c.clientUsageFloat, c.clientAutoSide], [true, true, false]);
    assert.equal((await d.saveConfig({ clientTitleFloat: "yes" })).ok, false);
    assert.equal(d.getConfig().clientTitleFloat, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================
// 数据桥
// ============================================================

function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("数据桥：校验 Host / Origin / 令牌，登记文件只给当前用户，操作按焦点窗口执行", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-"));
  const patches = [];
  const actions = [];
  const scopes = [];
  const bridge = new SummaryBridge({
    data: { session: (id, _prices, scope) => { scopes.push(scope); return { id, found: false }; }, today: () => ({ reqs: 0 }), periods: () => ({ periods: {}, unknownTs: 0 }) },
    getConfig: () => ({ style: "a", prices: {} }),
    updateConfig: async (p) => { patches.push(p); },
    onAction: async (a) => { actions.push(a); return { handled: a.type !== "openSettings" }; },
    scripts: ["C:/x/antigravity-proxy/media/summary-core.js"],
    log: () => {},
    registryDir: dir,
  });
  const port = await bridge.start();
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(dir, `bridge-${process.pid}.json`), "utf8"));
    assert.equal(reg.port, port);
    assert.match(reg.token, /^[0-9a-f]{48}$/);
    const host = `127.0.0.1:${port}`;
    const origin = "http://127.0.0.1:14826";
    const ok = { host, origin, "x-agp-token": reg.token };

    assert.equal((await request(port, { path: "/v1/config", headers: { host, origin } })).status, 401);
    assert.equal((await request(port, { path: "/v1/config", headers: { ...ok, origin: "https://evil.example" } })).status, 403);
    assert.equal((await request(port, { path: "/v1/config", headers: { ...ok, host: `localhost:${port}` } })).status, 403);
    const pre = await request(port, { method: "OPTIONS", path: "/v1/session", headers: { host, origin } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers["access-control-allow-origin"], origin);

    assert.equal((await request(port, { path: "/v1/session?id=../../etc", headers: ok })).status, 400);
    const s = await request(port, { path: "/v1/session?id=0a1b2c3d-1111", headers: ok });
    assert.equal(s.status, 200);
    assert.equal(s.json.session.id, "0a1b2c3d-1111");
    // IDE 桥不限定宿主根（取各根最新副本），避免 IDE 根库停更时本会话被误判为新对话
    assert.deepEqual(scopes, [undefined]);

    // 区间用量接口：同样需要令牌，返回 data.periods() 的结果
    assert.equal((await request(port, { path: "/v1/periods", headers: { host, origin } })).status, 401);
    const p = await request(port, { path: "/v1/periods", headers: ok });
    assert.equal(p.status, 200);
    assert.deepEqual(p.json.periods, { periods: {}, unknownTs: 0 });

    assert.equal((await request(port, { method: "POST", path: "/v1/config", headers: { ...ok, "content-type": "text/plain" }, body: "{}" })).status, 415);
    const c = await request(port, { method: "POST", path: "/v1/config", headers: { ...ok, "content-type": "application/json" }, body: JSON.stringify({ style: "b", titleFields: ["io", 3, "ctx"] }) });
    assert.equal(c.status, 200);
    assert.deepEqual(patches[0], { style: "b", titleFields: ["io", "ctx"] });

    assert.equal((await request(port, { method: "POST", path: "/v1/action", headers: { ...ok, "content-type": "application/json" }, body: JSON.stringify({ type: "runShell" }) })).status, 400);
    const a1 = await request(port, { method: "POST", path: "/v1/action", headers: { ...ok, "content-type": "application/json" }, body: JSON.stringify({ type: "openMonitor", id: "0a1b2c3d-1111" }) });
    assert.equal(a1.json.handled, true);
    const a2 = await request(port, { method: "POST", path: "/v1/action", headers: { ...ok, "content-type": "application/json" }, body: JSON.stringify({ type: "openSettings", id: "bad id!" }) });
    assert.equal(a2.json.handled, false);
    assert.deepEqual(actions, [{ type: "openMonitor", id: "0a1b2c3d-1111" }, { type: "openSettings", id: undefined }]);
  } finally {
    bridge.dispose();
  }
  assert.equal(fs.existsSync(path.join(dir, `bridge-${process.pid}.json`)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ============================================================
// IDE 主进程钩子（原文在 DLL 源码的原始字符串里）
// ============================================================

function rawString(name) {
  const src = fs.readFileSync(path.join(REPO, "src", "ide", "ConversationSummaryHookJs.hpp"), "utf8");
  const start = src.indexOf(`inline const char* ${name}()`);
  assert.ok(start >= 0, `缺少 ${name}`);
  const OPEN = 'R"AGPJS(', CLOSE = ')AGPJS"';
  // 钩子脚本按 MSVC 单段上限拆成多段相邻原始字符串（编译期拼接），这里同样按顺序拼回来
  const parts = [];
  let open = src.indexOf(OPEN, start) + OPEN.length;
  for (;;) {
    const close = src.indexOf(CLOSE, open);
    parts.push(src.slice(open, close));
    // 相邻段之间只允许空白与 // 注释
    const next = /^(?:\s|\/\/[^\n]*\n)*R"AGPJS\(/.exec(src.slice(close + CLOSE.length));
    if (!next) break;
    open = close + CLOSE.length + next[0].length;
  }
  return parts.join("");
}

/** 用假的 electron 运行钩子，返回事件触发器与执行记录 */
function runHook(home) {
  const handlers = {};
  const executed = [];
  const frames = [];
  const fakeElectron = {
    app: {
      on: (ev, fn) => { handlers[ev] = fn; },
      whenReady: () => Promise.resolve(),
    },
    webContents: { getAllWebContents: () => [{ isDestroyed: () => false, mainFrame: { framesInSubtree: frames } }] },
    webFrameMain: { fromId: (pid, rid) => frames.find((f) => f.pid === pid && f.rid === rid) || null },
  };
  const fakeOs = { ...os, homedir: () => home };
  // fs.watch 换成空实现，避免测试进程被目录监听挂住
  const fakeFs = { ...fs, watch: () => ({ on() {} }) };
  const req = (m) => (m === "electron" ? fakeElectron : m === "os" ? fakeOs : m === "fs" ? fakeFs : require(m));
  const intervals = [];
  vm.runInNewContext(rawString("HookScript"), {
    require: req, process, console, Buffer,
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); intervals.push(h); return h; },
  }, { filename: "agp-summary-hook.cjs" });
  const addFrame = (url, pid, rid) => {
    const f = { url, pid, rid, executeJavaScript: (code) => { executed.push({ url, code }); return Promise.resolve(); } };
    frames.push(f);
    return f;
  };
  const load = (f) => {
    const wcHandlers = {};
    handlers["web-contents-created"]({}, { on: (ev, fn) => { wcHandlers[ev] = fn; } });
    wcHandlers["did-frame-finish-load"]({}, false, f.pid, f.rid);
  };
  return { executed, addFrame, load, stop: () => intervals.forEach(clearInterval) };
}

test("主进程钩子：只注入本机聊天页；有数据桥时下发脚本与地址，没有时只清理界面", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-hook-"));
  const reg = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  const ext = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9", "media");
  fs.mkdirSync(reg, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(ext, "summary-core.js"), "window.CORE_LOADED=1;");
  fs.writeFileSync(path.join(ext, "summary-page.js"), "window.PAGE_LOADED=1;");
  // 账号白名单核心（可选第三个脚本）：必须排在页面之前，页面启动时就地读取 window.AGPAccountCore
  fs.writeFileSync(path.join(ext, "account-core.js"), "window.ACCOUNT_LOADED=1;");
  const hook = runHook(home);
  try {
    const chat = hook.addFrame("http://127.0.0.1:14826/c/abc?extensionView=true&ideVersion=1", 1, 2);
    const other = hook.addFrame("https://example.com/?extensionView=true", 1, 3);

    hook.load(chat);
    assert.equal(hook.executed.length, 1);
    assert.match(hook.executed[0].code, /__agpSummary\.destroy/);
    assert.doesNotMatch(hook.executed[0].code, /CORE_LOADED/);

    fs.writeFileSync(path.join(reg, `bridge-${process.pid}.json`), JSON.stringify({
      v: 1, pid: process.pid, port: 51234, token: "ab".repeat(24), updatedAt: Date.now(),
      scripts: [path.join(ext, "summary-page.js"), path.join(ext, "account-core.js"), path.join(ext, "summary-core.js"), "C:/evil/summary-page.js"],
    }));
    hook.load(chat);
    hook.load(other);
    assert.equal(hook.executed.length, 2);
    const code = hook.executed[1].code;
    assert.ok(code.indexOf("CORE_LOADED") < code.indexOf("PAGE_LOADED"), "core 必须先于 page");
    // 账号核心排在 core 之后、page 之前（页面启动时需要 window.AGPAccountCore 已就位）
    assert.ok(code.indexOf("CORE_LOADED") < code.indexOf("ACCOUNT_LOADED") && code.indexOf("ACCOUNT_LOADED") < code.indexOf("PAGE_LOADED"), "core → account → page");
    assert.match(code, /"port":51234/);

    // 登记里的进程已退出：视为没有数据桥
    fs.writeFileSync(path.join(reg, `bridge-${process.pid}.json`), JSON.stringify({ v: 1, pid: 999999, port: 1, token: "ab".repeat(24), scripts: [] }));
    hook.load(chat);
    assert.match(hook.executed[2].code, /__agpSummary\.destroy/);
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("入口模板：先导入钩子再导入原入口，并保留还原标记", () => {
  const entry = rawString("EntryTemplate").split("{{ORIGINAL}}").join("main.js");
  assert.ok(entry.indexOf('import "./agp-summary-hook.cjs";') < entry.indexOf('import "./main.js";'));
  assert.match(entry, /agp-original-main: \.\/out\/main\.js/);
  // 钩子脚本必须是合法的 CommonJS 脚本
  assert.doesNotThrow(() => new vm.Script(rawString("HookScript")));
});

test("页面注入脚本：语法合法，重复注入同版本只更新数据桥", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  assert.doesNotThrow(() => new vm.Script(code, { filename: "summary-page.js" }));
  // 已有同版本实例时只调用 setBridges，不重复创建界面
  let got = null;
  // 同版本的实例只刷新桥登记，不创建第二个采样器。
  // 版本号取自源码，页面脚本升级版本时不必同步改测试
  const VER = /const VERSION = "(\d+)"/.exec(code)[1];
  const win = { __agpSummary: { version: VER, setBridges: (b) => { got = b; } }, __AGP_SUMMARY_BRIDGES: [{ port: 1, token: "x" }] };
  vm.runInNewContext(code, { window: win });
  assert.deepEqual(got, [{ port: 1, token: "x" }]);
});

test("页面注入脚本：侧栏菜单的服务名与桌面插件一致；隐藏宿主「Plugins」区重复入口的规则只针对本插件条目，且以菜单在场为前提", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  const server = /const NAV_SERVER = "([^"]+)"/.exec(code)[1];
  // 宿主命名空间：<插件名>_<mcp_config.json 里的服务键>
  const dp = path.join(__dirname, "..", "..", "desktop-plugin");
  const plugin = JSON.parse(fs.readFileSync(path.join(dp, "plugin.json"), "utf8")).name;
  const key = Object.keys(JSON.parse(fs.readFileSync(path.join(dp, "mcp_config.json"), "utf8")).mcpServers)[0];
  assert.equal(server, `${plugin}_${key}`);
  // 按模板字符串求值样式，代入与页面相同的条目键前缀
  const body = /const STYLE_TEXT = `([\s\S]*?)`;/.exec(code)[1];
  const css = new Function("NAV_ENTRY_PREFIX", "return `" + body + "`;")(`mcp-app/${encodeURIComponent(server)}/`);
  const rules = css.split("\n").filter((l) => l.includes("data-entry-key"));
  assert.equal(rules.length, 3);
  for (const r of rules) assert.ok(r.startsWith("body:has([data-agp-nav]) "), r);
  assert.ok(rules.every((r) => r.includes(`[data-entry-key^="mcp-app/${server}/"]`)));
});

test("侧栏菜单位置决策：同父且在其后不移动；不在位才回位；窗口内回位超限暂停，到期后恢复（#196）", () => {
  const d = (o) => Core.navPlacementDecision(o);
  const t0 = 1000000;
  // 已在宿主项之后（哪怕中间夹着别的插件节点）：不移动，也不记回位
  let r = d({ sameParent: true, after: true, now: t0, moves: [], pausedUntil: 0 });
  assert.equal(r.move, false);
  assert.equal(r.reason, "ok");
  assert.deepEqual(r.moves, []);
  // 被宿主重渲染挤走（不同父）：回位并记录
  r = d({ sameParent: false, after: false, now: t0, moves: [], pausedUntil: 0 });
  assert.equal(r.move, true);
  assert.deepEqual(r.moves, [t0]);
  // 同父但跑到宿主项之前：同样回位
  r = d({ sameParent: true, after: false, now: t0, moves: [], pausedUntil: 0 });
  assert.equal(r.move, true);
  // 10 秒窗口内已回位 3 次，第 4 次判定为抢位：不移动，并暂停 60 秒
  const crowded = [t0, t0 + 1000, t0 + 2000];
  r = d({ sameParent: false, after: false, now: t0 + 3000, moves: crowded, pausedUntil: 0 });
  assert.equal(r.move, false);
  assert.equal(r.reason, "contention");
  assert.equal(r.pausedUntil, t0 + 3000 + 60000);
  // 暂停期间不再移动
  r = d({ sameParent: false, after: false, now: t0 + 20000, moves: r.moves, pausedUntil: r.pausedUntil });
  assert.equal(r.move, false);
  assert.equal(r.reason, "paused");
  // 暂停期间若菜单已在位，仍按在位处理
  r = d({ sameParent: true, after: true, now: t0 + 20000, moves: [], pausedUntil: t0 + 63000 });
  assert.equal(r.reason, "ok");
  // 暂停到期后恢复回位
  r = d({ sameParent: false, after: false, now: t0 + 63001, moves: [], pausedUntil: t0 + 63000 });
  assert.equal(r.move, true);
  // 窗口之外的旧回位不计入次数
  r = d({ sameParent: false, after: false, now: t0 + 20000, moves: crowded, pausedUntil: 0 });
  assert.equal(r.move, true);
  assert.deepEqual(r.moves, [t0 + 20000]);
  // 缺省入参不抛错
  assert.doesNotThrow(() => d());

  // 页面脚本已改用决策函数，不再要求菜单紧挨宿主项
  const code = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  assert.ok(code.includes("Core.navPlacementDecision("));
  assert.ok(!code.includes("hostItem.nextElementSibling !== navEl"));
});

test("侧栏菜单插入锚点：宿主把「自定义」项包进横向 flex 行时上移到最外层，旧版宿主不上移（#199）", () => {
  const n = (f) => Core.navAnchorLevels(f);
  // 旧版宿主：父节点是竖向列表，锚点仍是项本身
  assert.equal(n([false, false, false]), 0);
  // 2.38.0：项在横向 plugin-row 里，行的父节点是竖向 sidebar-navigation-items，上移 1 层
  assert.equal(n([true, false, false]), 1);
  // 连续的横向行才继续上移
  assert.equal(n([true, true, false]), 2);
  // 最多上移 3 层，防止把菜单放到离宿主项太远的位置
  assert.equal(n([true, true, true, true]), 3);
  // 遇到非横向行即停，后面再出现横向行也不计入
  assert.equal(n([false, true, true]), 0);
  assert.equal(n([true, false, true]), 1);
  // 缺省、非数组、非布尔值都按不上移处理，不抛错
  assert.equal(n(), 0);
  assert.equal(n(null), 0);
  assert.equal(n([]), 0);
  assert.equal(n(["true", 1]), 0);

  // 页面脚本已使用该函数，并在锚点之后插入菜单
  const code = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  assert.ok(code.includes("Core.navAnchorLevels("));
  assert.ok(code.includes("anchor.after(navEl)"));
  assert.ok(!code.includes("hostItem.after(navEl)"));
});

test("页面注入脚本：同版本重载不再接收旧钩子的 IDE 设置快照，令牌不留在全局", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  let host = null;
  let bridges = null;
  const hostInfo = { kind: "client", config: { clientPlacement: "dock" } };
  const win = {
    __agpSummary: { version: /const VERSION = "(\d+)"/.exec(code)[1], setHost: (h) => { host = h; }, setBridges: (b) => { bridges = b; } },
    __AGP_SUMMARY_HOST: hostInfo,
    __AGP_SUMMARY_BRIDGES: [],
  };
  vm.runInNewContext(code, { window: win });
  assert.equal(host, null);
  assert.deepEqual(bridges, []);
  // 宿主信息读完即从全局删除
  assert.equal("__AGP_SUMMARY_HOST" in win, false);
  assert.equal("__AGP_SUMMARY_BRIDGES" in win, false);
});

test("主进程钩子：设置页下发界面翻译（聊天页不翻译）；语言 off 时还原；登记不可信或词典缺失时不下发；相似路径与外部站点不碰", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-hook-i18n-"));
  const root = path.join(home, ".gemini", "antigravity-proxy");
  const shared = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9", "lib", "shared");
  fs.mkdirSync(path.join(root, "summary-bridge"), { recursive: true });
  fs.mkdirSync(path.join(shared, "i18n-dict"), { recursive: true });
  fs.writeFileSync(path.join(shared, "i18n-engine-core.js"), "/*CORE*/");
  fs.writeFileSync(path.join(shared, "dom-translator.js"), "globalThis.__AGP_I18N_ENGINE__={start(){},stopActive(){}};");
  fs.writeFileSync(path.join(shared, "i18n-dict", "zh-cn.json"), JSON.stringify({ exact: { Settings: "设置" }, templates: [] }));
  const goodReg = { core: path.join(shared, "i18n-engine-core.js"), engine: path.join(shared, "dom-translator.js"), dictDir: path.join(shared, "i18n-dict") };
  const setReg = (i18n) => fs.writeFileSync(path.join(root, "client-hook.json"), JSON.stringify({ v: 1, i18n }));
  const setLang = (lang) => fs.writeFileSync(path.join(root, "i18n-pref.json"), JSON.stringify({ lang }));
  const hook = runHook(home);
  // 触发一次页面加载，返回这次被注入的代码列表
  const run = (frame) => { const n = hook.executed.length; hook.load(frame); return hook.executed.slice(n).map((e) => e.code); };
  try {
    const settings = hook.addFrame("http://127.0.0.1:14826/settings-standalone?extensionView=true&ideVersion=1", 1, 2);
    const chat = hook.addFrame("http://127.0.0.1:14826/c/abc?extensionView=true", 1, 3);
    const lookalike = hook.addFrame("http://127.0.0.1:14826/settings-standalone-evil?extensionView=true", 1, 4);
    const foreign = hook.addFrame("https://example.com/settings-standalone?extensionView=true", 1, 5);

    // 设置页同时命中聊天页规则：摘要（这里没有数据桥，只清理）与翻译各下发一次
    setReg(goodReg); setLang("zh-cn");
    const a = run(settings);
    assert.equal(a.length, 2);
    assert.ok(a[1].includes("__AGP_I18N_ENGINE__.start(") && a[1].includes("/*CORE*/") && a[1].includes("设置"));
    const b = run(chat);
    assert.equal(b.length, 1);
    assert.ok(!b[0].includes("__AGP_I18N_ENGINE__"));

    // 语言 off：下发还原脚本，不再启动翻译
    setLang("off");
    const c = run(settings);
    assert.equal(c.length, 2);
    assert.ok(c[1].includes("stopActive") && !c[1].includes(".start("));

    // 登记里的引擎不在插件目录内：不下发翻译
    setLang("zh-cn"); setReg({ ...goodReg, engine: "C:/evil/dom-translator.js" });
    assert.equal(run(settings).length, 1);

    // 语言词典缺失（没有 ru.json）：读取失败被吞掉，只剩摘要
    setReg(goodReg); setLang("ru");
    assert.equal(run(settings).length, 1);

    // 路径前缀相似的页面、外部站点：不翻译（相似路径仍按聊天页规则只下发摘要，外部站点什么都不下发）
    setLang("zh-cn");
    assert.equal(run(lookalike).length, 1);
    assert.equal(run(foreign).length, 0);
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("主进程钩子：翻译登记优先读 client-i18n-hook.json，缺失时回退旧版 client-hook.json", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-hook-reg-"));
  const root = path.join(home, ".gemini", "antigravity-proxy");
  const shared = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9", "lib", "shared");
  fs.mkdirSync(path.join(root, "summary-bridge"), { recursive: true });
  fs.mkdirSync(path.join(shared, "i18n-dict"), { recursive: true });
  fs.writeFileSync(path.join(shared, "i18n-engine-core.js"), "/*CORE*/");
  fs.writeFileSync(path.join(shared, "dom-translator.js"), "globalThis.__AGP_I18N_ENGINE__={start(){},stopActive(){}};");
  fs.writeFileSync(path.join(shared, "i18n-dict", "zh-cn.json"), JSON.stringify({ exact: { Settings: "设置" }, templates: [] }));
  fs.writeFileSync(path.join(root, "i18n-pref.json"), JSON.stringify({ lang: "zh-cn" }));
  const good = { core: path.join(shared, "i18n-engine-core.js"), engine: path.join(shared, "dom-translator.js"), dictDir: path.join(shared, "i18n-dict") };
  const bad = { ...good, engine: "C:/evil/dom-translator.js" };
  const put = (name, i18n) => fs.writeFileSync(path.join(root, name), JSON.stringify({ v: 1, i18n }));
  const drop = (name) => fs.rmSync(path.join(root, name), { force: true });
  const hook = runHook(home);
  const run = (frame) => { const n = hook.executed.length; hook.load(frame); return hook.executed.slice(n).map((e) => e.code); };
  try {
    const settings = hook.addFrame("http://127.0.0.1:14826/settings-standalone?extensionView=true&ideVersion=1", 1, 2);
    // 只有新登记：摘要清理与翻译各下发一次
    put("client-i18n-hook.json", good);
    assert.equal(run(settings).length, 2);
    // 新旧并存：以新登记为准，旧文件指向不可信路径也不影响翻译
    put("client-hook.json", bad);
    assert.equal(run(settings).length, 2);
    // 新登记不可信、旧登记可信：不回退到旧文件，只剩摘要清理
    put("client-i18n-hook.json", bad); put("client-hook.json", good);
    assert.equal(run(settings).length, 1);
    // 只有旧登记：回退读取，翻译照常下发
    drop("client-i18n-hook.json");
    assert.equal(run(settings).length, 2);
    // 两份登记都缺失：不下发翻译
    drop("client-hook.json");
    assert.equal(run(settings).length, 1);
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("桌面客户端摘要设置：默认放在标题栏，字段与 IDE 各用一套，额度字段不依赖数据桥", () => {
  const cfg = Core.sanitizeConfig({});
  assert.equal(cfg.clientPlacement, "titlebar");
  assert.deepEqual(Core.serializeFields(cfg.clientTitleFields), ["ctx"]);
  assert.deepEqual(Core.serializeFields(cfg.clientUsageFields), ["q5", "today"]);
  // IDE 的默认字段不受影响
  assert.deepEqual(Core.serializeFields(cfg.titleFields), ["io", "ctx"]);
  assert.deepEqual(Core.serializeFields(cfg.usageFields), ["q5", "qw", "tps", "today"]);
  // 放置位置：三种合法，非法值回退标题栏
  for (const p of ["titlebar", "model", "composer", "dock"]) assert.equal(Core.sanitizeConfig({ clientPlacement: p }).clientPlacement, p);
  assert.equal(Core.sanitizeConfig({ clientPlacement: "bogus" }).clientPlacement, "titlebar");
  // 字段清单键名：客户端与 IDE 分开
  assert.equal(Core.fieldsKey("title", true), "clientTitleFields");
  assert.equal(Core.fieldsKey("usage", true), "clientUsageFields");
  assert.equal(Core.fieldsKey("title", false), "titleFields");
  assert.equal(Core.fieldsKey("usage", false), "usageFields");
  // 额度字段由宿主页面自己取，IDE 没开（没有数据桥）时仍可显示；会话与今日用量字段依赖数据桥
  assert.equal(Core.needsBridge("usage", "q5"), false);
  assert.equal(Core.needsBridge("usage", "qw"), false);
  assert.equal(Core.needsBridge("usage", "qOther"), false);
  assert.equal(Core.needsBridge("usage", "today"), true);
  assert.equal(Core.needsBridge("title", "ctx"), true);
  // 用户只勾选了部分客户端字段：遗漏的字段按客户端默认顺序补在末尾且不勾选
  const list = Core.sanitizeFields("title", ["io"], Core.CLIENT_DEFAULT_FIELDS);
  assert.deepEqual(list[0], { id: "io", on: true });
  assert.equal(list.length, Object.keys(Core.FIELDS.title).length);
  assert.ok(list.slice(1).every((x) => x.on === false));
});

test("运行进度：按 hostSource 只读步骤元数据并剔除他会话生成，不含正文；范围不符、不存在或非法 ID 返回 null", { skip: !getDatabaseSync() }, () => {
  const DatabaseSync = getDatabaseSync();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-progress-"));
  const dir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const id = "0a1b2c3d-5555-6666-7777-888899990000";
  const other = "0a1b2c3d-9999-9999-9999-000000000000";
  const secret = "TOP-SECRET-PROGRESS-TEXT";
  const ts = (field, seconds) => bytesField(field, varintField(1, seconds));
  try {
    const db = new DatabaseSync(path.join(dir, `${id}.db`));
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, status INTEGER, step_payload BLOB);");
    // 第 0 条生成记录属于本会话；第 1 条克隆自其他会话（分叉），对应的生成步骤必须剔除
    [[0, id], [1, other]].forEach(([i, cascadeId]) => {
      const b = genBlob({ input: 1, output: 1, cacheRead: 1, ttftMs: 1000, decodeMs: 1000, modelSlug: "gemini-4-neon", cascadeId });
      db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(i, b, b.length);
    });
    const add = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
    add.run(0, Buffer.concat([ts(1, 100), ts(32, 100), ts(8, 103)]), 3, Buffer.from(secret));
    add.run(1, stepMeta({ tsMs: 101000, genIndex: 1 }), 3, Buffer.from(secret));
    add.run(2, Buffer.concat([ts(1, 104), ts(32, 105)]), 2, Buffer.from(secret));
    db.exec("ALTER TABLE steps ADD COLUMN step_type INTEGER; UPDATE steps SET step_type=CASE WHEN idx=0 THEN 14 ELSE 15 END");
    db.close();

    const data = new SummaryData({ homeDir: home });
    const p = data.progress(id, "desktop");
    assert.ok(p.sampledAt > 0);
    assert.equal(p.truncated, false);
    assert.deepEqual(p.rows.map((r) => r.index), [2, 0]);
    assert.equal(p.rows[0].running, true);
    assert.equal(p.rows[0].completedMs, null);
    assert.deepEqual([p.rows[1].startedMs, p.rows[1].completedMs, p.rows[1].running], [100000, 103000, false]);
    assert.equal(JSON.stringify(p).includes(secret), false);
    const run = data.progress(id, "desktop", { currentRun: true });
    assert.equal(run.runStartIdx, 0);
    assert.deepEqual(run.rows.map((r) => r.index), [2]);
    assert.equal(JSON.stringify(run).includes(secret), false);
    // 范围不符 / 不存在的会话 / 非法 ID：未知（null），不当作空列表
    assert.equal(data.progress(id, "ide"), null);
    assert.equal(data.progress("ffffffff-0000-0000-0000-000000000000", "desktop"), null);
    assert.equal(data.progress("../etc", "desktop"), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("摘要数据桥：/v1/progress 仅桌面桥提供，校验令牌与会话 ID，原样返回只读进度", async () => {
  const dirs = [];
  const calls = [];
  const make = (host) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-progress-"));
    dirs.push(dir);
    return new SummaryBridge({
      host,
      data: {
        session: () => ({}), today: () => ({}), periods: () => ({}),
        progress: (...args) => { calls.push(args); return args[0].startsWith("none") ? null : { rows: [{ index: 3, running: true }], truncated: false, sampledAt: 1 }; },
      },
      getConfig: () => Core.sanitizeConfig({}),
      updateConfig: async () => {},
      onAction: () => ({ handled: true }),
      scripts: [],
      log: () => {},
      registryDir: dir,
    });
  };
  const desktop = make("desktop");
  const ide = make("ide");
  await desktop.start();
  await ide.start();
  const get = (b, p, token = b.token) => request(b.port, { path: p, headers: { host: `127.0.0.1:${b.port}`, ...(token ? { "x-agp-token": token } : {}) } });
  try {
    const ok = await get(desktop, "/v1/progress?id=0a1b2c3d-1111");
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.progress, { rows: [{ index: 3, running: true }], truncated: false, sampledAt: 1 });
    // 桌面桥固定按 desktop 根读取，不接受页面指定范围
    assert.deepEqual(calls, [["0a1b2c3d-1111", "desktop"]]);
    assert.equal((await get(desktop, "/v1/config")).json.activityRailV1, true);
    assert.equal((await get(ide, "/v1/config")).json.activityRailV1, undefined);
    const base = "/v1/progress?id=0a1b2c3d-1111&currentRun=1";
    assert.equal((await get(desktop, base)).status, 200);
    assert.deepEqual(calls.at(-1)[2], { currentRun: true });
    assert.equal((await get(desktop, base + "&beforeIdx=7&runStartIdx=0")).status, 200);
    assert.deepEqual(calls.at(-1)[2], { currentRun: true, beforeIdx: 7, runStartIdx: 0 });
    for (const invalid of ["beforeIdx=7", "runStartIdx=0", "beforeIdx=7&runStartIdx=-1", "currentRun=1",
      ...["", "-1", "1.5", "1e2", "9007199254740992", "5&beforeIdx=4"].map((v) => "beforeIdx=" + v + "&runStartIdx=0")]) {
      assert.equal((await get(desktop, base + "&" + invalid)).status, 400, invalid);
    }
    assert.equal((await get(desktop, "/v1/progress?id=scope01&beforeIdx=7&runStartIdx=0")).status, 400);
    assert.equal(calls.length, 3);
    assert.equal((await get(desktop, "/v1/progress?id=none0001")).json.progress, null);
    assert.equal((await get(desktop, "/v1/progress?id=../../etc")).status, 400);
    assert.equal((await get(desktop, "/v1/progress")).status, 400);
    assert.equal((await get(desktop, "/v1/progress?id=0a1b2c3d-1111", "")).status, 401);
    // IDE 桥没有该接口
    assert.equal((await get(ide, "/v1/progress?id=0a1b2c3d-1111")).status, 404);
  } finally {
    desktop.dispose();
    ide.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("步骤内 MCP 调用：读取 MCP 代理步骤的参数与返回值，凭据脱敏并限长，非 MCP 步骤跳过，缺列返回 null", { skip: !getDatabaseSync() }, () => {
  const { readMcpCalls } = require("../../shared/summary-data.js");
  const db = new (getDatabaseSync())(":memory:");
  try {
    assert.equal(readMcpCalls(db, "scope01"), null);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, error_details BLOB)");
    const call = (name, tool, args, result) => Buffer.concat([
      bytesField(5, bytesField(4, Buffer.concat([bytesField(2, Buffer.from(name)), bytesField(3, Buffer.from(JSON.stringify({ ServerName: "srv", ToolName: tool, Arguments: args })))]))),
      ...(result === null ? [] : [bytesField(140, bytesField(2, bytesField(6, bytesField(2, bytesField(3, Buffer.from(result))))))]),
    ]);
    const add = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
    add.run(0, 132, call("call_mcp_tool", "t0", { q: "hi", apiKey: "SECRET-KEY" }, "ok Bearer abcdefghijkl"), null);
    add.run(1, 132, call("view_file", "t1", {}, "非 MCP 步骤不得出现"), null);
    add.run(2, 15, call("call_mcp_tool", "t2", {}, "类型不符不得出现"), null);
    add.run(3, 132, call("call_mcp_tool", "t3", {}, null), Buffer.from([1]));
    add.run(4, 132, call("call_mcp_tool", "t4", {}, "x".repeat(9000)), null);
    const r = readMcpCalls(db, "scope01");
    assert.deepEqual(r.rows.map((x) => x.index), [4, 3, 0]);
    assert.equal(r.rows[0].resultTruncated, true);
    assert.equal(r.rows[0].result.length, 8000);
    assert.equal(r.rows[1].result, null);
    assert.equal(r.rows[1].errored, true);
    assert.equal(r.rows[2].server, "srv");
    assert.equal(r.rows[2].tool, "t0");
    assert.ok(r.rows[2].args.includes('"q": "hi"'));
    assert.ok(!r.rows[2].args.includes("SECRET-KEY"));
    assert.equal(r.rows[2].result, "ok Bearer [已脱敏]");
    assert.equal(readMcpCalls(db, "../bad"), null);
    db.exec("ALTER TABLE steps DROP COLUMN error_details");
    assert.equal(readMcpCalls(db, "scope01"), null);
  } finally { db.close(); }
});

test("摘要数据桥：/v1/mcp-calls 仅桌面桥提供，未开启 clientMcpDetail 时拒绝，开启后校验令牌与会话 ID 并按 desktop 根只读返回", async () => {
  const dirs = [];
  const calls = [];
  const make = (host, detail) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-mcp-"));
    dirs.push(dir);
    return new SummaryBridge({
      host,
      data: {
        session: () => ({}), today: () => ({}), periods: () => ({}),
        mcpCalls: (id, scope) => { calls.push([id, scope]); return id.startsWith("none") ? null : { rows: [{ index: 3, tool: "t" }], sampledAt: 1 }; },
      },
      getConfig: () => Core.sanitizeConfig({ clientMcpDetail: detail }),
      updateConfig: async () => {},
      onAction: () => ({ handled: true }),
      scripts: [],
      log: () => {},
      registryDir: dir,
    });
  };
  const off = make("desktop", false);
  const on = make("desktop", true);
  const ide = make("ide", true);
  await off.start();
  await on.start();
  await ide.start();
  const get = (b, p, token = b.token) => request(b.port, { path: p, headers: { host: `127.0.0.1:${b.port}`, ...(token ? { "x-agp-token": token } : {}) } });
  try {
    // 用户显式关闭（false）时：桥不得读取步骤正文，数据层也不应被调用（默认值是开启，见 token-breakdown 桥测试）
    assert.equal((await get(off, "/v1/mcp-calls?id=0a1b2c3d-1111")).status, 403);
    assert.deepEqual(calls, []);
    const ok = await get(on, "/v1/mcp-calls?id=0a1b2c3d-1111");
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.mcpCalls, { rows: [{ index: 3, tool: "t" }], sampledAt: 1 });
    // 桌面桥固定按 desktop 根读取，不接受页面指定范围
    assert.deepEqual(calls, [["0a1b2c3d-1111", "desktop"]]);
    assert.equal((await get(on, "/v1/mcp-calls?id=none0001")).json.mcpCalls, null);
    assert.equal((await get(on, "/v1/mcp-calls?id=../../etc")).status, 400);
    assert.equal((await get(on, "/v1/mcp-calls")).status, 400);
    assert.equal((await get(on, "/v1/mcp-calls?id=0a1b2c3d-1111", "")).status, 401);
    // IDE 桥没有该接口
    assert.equal((await get(ide, "/v1/mcp-calls?id=0a1b2c3d-1111")).status, 404);
  } finally {
    off.dispose();
    on.dispose();
    ide.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("价目合并：用户价目 > 同步价目 > 内置默认；priceSync 关闭时忽略同步价目；同步价目上限 200、用户价目上限仍为 64", () => {
  const { priceFor } = require("../../shared/summary-data.js");
  const synced = { "gemini-x-1": { input: 1, cacheRead: 0.1, output: 2 }, "gemini-4-neon": { input: 9, cacheRead: 9, output: 9 } };
  const mine = { Mine: { input: 5, cacheRead: 5, output: 5 }, "gemini-x-1": { input: 7, cacheRead: 7, output: 7 } };
  const on = Core.sanitizeConfig({ syncedPrices: synced, prices: mine });
  assert.equal(on.priceSync, true);
  // 用户价目盖过同名的同步价目
  assert.deepEqual(priceFor(on.prices, "gemini-x-1"), { input: 7, cacheRead: 7, output: 7 });
  assert.deepEqual(priceFor(on.prices, "Mine"), { input: 5, cacheRead: 5, output: 5 });
  // 同步价目盖过内置默认
  assert.deepEqual(priceFor(on.prices, "gemini-4-neon"), { input: 9, cacheRead: 9, output: 9 });
  // 关闭同步后：同步价目完全不用，回到内置默认
  const off = Core.sanitizeConfig({ priceSync: false, syncedPrices: synced });
  assert.equal(off.priceSync, false);
  assert.equal(priceFor(off.prices, "gemini-x-1"), null);
  assert.deepEqual(priceFor(off.prices, "gemini-4-neon"), { input: 3, cacheRead: 0.15, output: 15 });
  assert.equal(Core.sanitizeConfig({}).priceSync, true);
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ["zz-model-" + i, { input: 1, cacheRead: 0, output: 1 }]));
  const count = (prices) => Object.keys(prices).filter((k) => k.startsWith("zz-model-")).length;
  assert.equal(count(Core.sanitizeConfig({ syncedPrices: many }).prices), 200);
  assert.equal(count(Core.sanitizeConfig({ prices: many }).prices), 64);
});

test("桌面客户端摘要设置：会话概览与额度与用量的放置位置各自独立，旧的单一 clientPlacement 只作兜底", async () => {
  const d0 = Core.sanitizeConfig({});
  assert.deepEqual([d0.clientTitlePlacement, d0.clientUsagePlacement], ["titlebar", "titlebar"]);
  // 旧配置只有 clientPlacement：两者都沿用它（迁移兜底）
  const legacy = Core.sanitizeConfig({ clientPlacement: "dock" });
  assert.deepEqual([legacy.clientTitlePlacement, legacy.clientUsagePlacement], ["dock", "dock"]);
  // 新字段各自生效、互不影响，并优先于旧字段
  const mixed = Core.sanitizeConfig({ clientPlacement: "dock", clientTitlePlacement: "model", clientUsagePlacement: "composer" });
  assert.deepEqual([mixed.clientTitlePlacement, mixed.clientUsagePlacement], ["model", "composer"]);
  // 只设一个：另一个回到默认
  const onlyUsage = Core.sanitizeConfig({ clientUsagePlacement: "composer" });
  assert.deepEqual([onlyUsage.clientTitlePlacement, onlyUsage.clientUsagePlacement], ["titlebar", "composer"]);
  // 非法值回退到标题栏
  const bad = Core.sanitizeConfig({ clientTitlePlacement: "bogus", clientUsagePlacement: 3 });
  assert.deepEqual([bad.clientTitlePlacement, bad.clientUsagePlacement], ["titlebar", "titlebar"]);
  // 桌面设置层：分别保存两个键、互不覆盖；非法值整笔拒绝
  const { createDesktopSummary } = require("../../desktop-plugin/desktop-summary.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-place-"));
  try {
    const d = createDesktopSummary({ home, dataDir: path.join(home, "data") });
    assert.equal((await d.saveConfig({ clientTitlePlacement: "model" })).ok, true);
    assert.equal((await d.saveConfig({ clientUsagePlacement: "dock" })).ok, true);
    let c = d.getConfig();
    assert.deepEqual([c.clientTitlePlacement, c.clientUsagePlacement], ["model", "dock"]);
    assert.equal((await d.saveConfig({ clientUsagePlacement: "bogus" })).reason, "invalid_setting");
    c = d.getConfig();
    assert.deepEqual([c.clientTitlePlacement, c.clientUsagePlacement], ["model", "dock"]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("主进程钩子：登记里有提示词优化页面时排在摘要之前加载（单独 try、自己的数据桥变量）；不可信路径与缺失时只清理优化界面", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-hook-opt-"));
  const reg = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  const ext = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9", "media");
  fs.mkdirSync(reg, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(ext, "summary-core.js"), "window.CORE_LOADED=1;");
  fs.writeFileSync(path.join(ext, "summary-page.js"), "window.PAGE_LOADED=1;");
  fs.writeFileSync(path.join(ext, "prompt-optimizer-page.js"), "window.OPT_LOADED=1;");
  const write = (scripts) => fs.writeFileSync(path.join(reg, `bridge-${process.pid}.json`), JSON.stringify({ v: 1, pid: process.pid, port: 51234, token: "ab".repeat(24), updatedAt: Date.now(), scripts }));
  const hook = runHook(home);
  try {
    const chat = hook.addFrame("http://127.0.0.1:14826/c/abc?extensionView=true", 1, 2);
    write([path.join(ext, "summary-core.js"), path.join(ext, "summary-page.js"), path.join(ext, "prompt-optimizer-page.js")]);
    hook.load(chat);
    const code = hook.executed.at(-1).code;
    assert.match(code, /__AGP_OPT_HOST=\{"kind":"ide"\};window\.__AGP_OPT_BRIDGES=\[\{"port":51234/);
    assert.ok(code.indexOf("OPT_LOADED") < code.indexOf("CORE_LOADED") && code.indexOf("CORE_LOADED") < code.indexOf("PAGE_LOADED"));
    assert.match(code, /try\{\nwindow\.OPT_LOADED=1;\n\}catch\(e\)\{\}/);
    // 插件目录之外的同名文件不加载；只登记两个摘要脚本（旧版插件）时照常注入摘要并清理优化界面
    for (const scripts of [[path.join(ext, "summary-core.js"), path.join(ext, "summary-page.js"), "C:/evil/prompt-optimizer-page.js"], [path.join(ext, "summary-core.js"), path.join(ext, "summary-page.js")]]) {
      write(scripts);
      hook.load(chat);
      const c = hook.executed.at(-1).code;
      assert.doesNotMatch(c, /OPT_LOADED|__AGP_OPT_BRIDGES/);
      assert.match(c, /__agpOptimizer\.destroy/);
      assert.match(c, /CORE_LOADED/);
    }
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("主进程钩子：新旧插件窗口并存时，任一在线数据桥登记了优化页面即加载", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-hook-opt2-"));
  const reg = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  const ext = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9", "media");
  fs.mkdirSync(reg, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  for (const [n, t] of [["summary-core.js", "window.CORE_LOADED=1;"], ["summary-page.js", "window.PAGE_LOADED=1;"], ["prompt-optimizer-page.js", "window.OPT_LOADED=1;"]]) fs.writeFileSync(path.join(ext, n), t);
  const base = [path.join(ext, "summary-core.js"), path.join(ext, "summary-page.js")];
  // 最近更新的是旧版插件（只登记两个脚本），较早的是新版插件
  fs.writeFileSync(path.join(reg, `bridge-${process.pid}.json`), JSON.stringify({ v: 1, pid: process.pid, port: 51234, token: "ab".repeat(24), updatedAt: Date.now(), scripts: base }));
  fs.writeFileSync(path.join(reg, `bridge-${process.ppid}.json`), JSON.stringify({ v: 1, pid: process.ppid, port: 51235, token: "cd".repeat(24), updatedAt: Date.now() - 60000, scripts: [...base, path.join(ext, "prompt-optimizer-page.js")] }));
  const hook = runHook(home);
  try {
    const chat = hook.addFrame("http://127.0.0.1:14826/c/abc?extensionView=true", 1, 2);
    hook.load(chat);
    const code = hook.executed.at(-1).code;
    assert.match(code, /OPT_LOADED/);
    assert.match(code, /__AGP_OPT_BRIDGES=\[\{"port":51234[^\]]*"port":51235/);
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
