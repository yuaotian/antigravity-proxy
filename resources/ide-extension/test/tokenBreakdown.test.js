// 只用内存数据库和手工拼出的 protobuf 验证 Token 统计，不碰任何真实会话库。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readTokenBreakdown } = require("../../shared/summary-data.js");

// ---- 最小 protobuf 编码器：只覆盖变长整数与长度前缀字段 ----
const vi = (n) => { const o = []; let x = Number(n); while (x > 127) { o.push((x % 128) | 128); x = Math.floor(x / 128); } o.push(x); return Buffer.from(o); };
const fv = (fn, v) => Buffer.concat([vi(fn * 8), vi(v)]);
const fb = (fn, b) => { const x = Buffer.isBuffer(b) ? b : Buffer.from(b); return Buffer.concat([vi(fn * 8 + 2), vi(x.length), x]); };
const cat = (...p) => Buffer.concat(p);
const none = Buffer.alloc(0);

// 固定部分的一项：字段 1 = 分类标签，字段 4 = Token 数
const entry = (label, tokens) => fb(1, cat(fb(1, label), fv(4, tokens)));
// 一条消息：字段 2 = 角色，4 = Token 数，18 = 所属步骤序号，3 / 6 / 11 = 正文 / 工具调用 / 思考的字节
const msg = (role, tokens, at, parts = {}) => fb(2, cat(fv(2, role), fv(4, tokens), fv(18, at), ...Object.entries(parts).map(([fn, b]) => fb(Number(fn), b))));
// 一条生成记录：字段 1 内含消息(2)、usage(4)、元数据映射(20)、上下文窗口(9.10：字段 1 = 占用，字段 3 = 分类明细)
const gen = ({ ctx, entries = [], msgs = [], usage = null, other = "" }) => fb(1, cat(
  ...msgs,
  usage ? fb(4, cat(fv(2, usage.input), fv(5, usage.cache))) : none,
  other ? fb(20, cat(fb(1, "cascade_id"), fb(2, other))) : none,
  fb(9, fb(10, cat(fv(1, ctx), entries.length ? fb(3, cat(...entries)) : none)))));
// 步骤元数据：字段 9 存在即表示这是一次模型生成，20.3 = 生成序号；genIndex 为 null 表示普通步骤
const stepMeta = (genIndex) => (genIndex === null ? fb(1, fv(1, 1700000000)) : cat(fb(9, fv(1, 1)), fb(20, fv(3, genIndex))));

function mkDb(rows, steps) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);");
  const g = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
  rows.forEach((b, i) => g.run(i, b, b.length));
  const s = db.prepare("INSERT INTO steps (idx, metadata) VALUES (?, ?)");
  for (const [idx, genIndex] of steps) s.run(idx, stepMeta(genIndex));
  return db;
}

const ID = "tkbd01x";

test("Token 统计：固定部分乘请求数，消息按所属步骤序号计入存在期间的每次请求，助手消息按字节占比拆分；克隆来的他会话记录不算，结果不含正文", () => {
  const fixed = [["System Prompt", 100], ["Rules", 50], ["Skills", 40], ["Plugins", 10], ["Tools", 200], ["Mcp Tools", 20], ["Subagents", 30], ["Chat Messages", 999]].map(([l, n]) => entry(l, n));
  const msgs = [
    msg(1, 30, 0, { 3: "<USER_REQUEST>hello" }),
    msg(1, 10, 0, { 3: "<EPHEMERAL_MESSAGE>x" }),
    msg(2, 90, 2, { 3: Buffer.alloc(10), 6: Buffer.alloc(20), 11: Buffer.alloc(30) }),
    msg(4, 40, 2, { 3: "tool output" }),
    // 出现在所有请求之后的消息：不计入任何一次请求
    msg(1, 999, 5, { 3: "<USER_REQUEST>later" }),
  ];
  const rows = [
    gen({ ctx: 100 }),
    gen({ ctx: 500, entries: fixed, msgs, usage: { input: 100, cache: 300 } }),
    // 分叉会话克隆来的父会话记录：不计入请求数，也不计入实测上下文
    gen({ ctx: 7, other: "othersess1" }),
  ];
  // 步骤 1、3 是本会话的两次请求；步骤 2 是普通步骤；步骤 5 对应被剔除的克隆记录
  const db = mkDb(rows, [[1, 0], [2, null], [3, 1], [5, 2]]);
  try {
    const r = readTokenBreakdown(db, ID);
    assert.equal(r.reqs, 2);
    assert.equal(r.measuredContext, 600);
    assert.equal(r.hitRate, 75);
    // 系统提示词 + 规则 = 150，技能 + 插件 = 50，工具 + MCP 工具 + 子智能体 = 250，均乘以 2 次请求
    assert.deepEqual(r.categories, { system: 300, user: 60, skills: 100, thinking: 45, toolDefs: 500, injected: 20, toolCalls: 70, reply: 15, other: 0 });
    assert.equal(r.total, 1110);
    // 只有数值，没有任何消息正文
    assert.doesNotMatch(JSON.stringify(r), /USER_REQUEST|EPHEMERAL|hello|tool output/);
  } finally { db.close(); }
});

test("Token 统计：没有分类明细、缺表或会话 ID 非法时返回未知而不是 0", () => {
  const noBd = mkDb([gen({ ctx: 100 })], [[1, 0]]);
  try {
    const r = readTokenBreakdown(noBd, ID);
    assert.equal(r.categories, null);
    assert.equal(r.total, null);
    assert.equal(r.reqs, 1);
  } finally { noBd.close(); }
  const empty = new DatabaseSync(":memory:");
  try { assert.equal(readTokenBreakdown(empty, ID), null); } finally { empty.close(); }
  const db = mkDb([gen({ ctx: 1 })], []);
  try { assert.equal(readTokenBreakdown(db, "../bad"), null); } finally { db.close(); }
});

test("Token 统计：长会话压缩过上下文时，早期请求缺失的消息记入「其他」，总量对齐实测上下文", () => {
  const fixed = [entry("System Prompt", 100), entry("Chat Messages", 1)];
  const rows = [
    // 压缩前的早期请求：实测上下文远大于最后一次请求里还带着的内容
    gen({ ctx: 1000 }),
    gen({ ctx: 130, entries: fixed, msgs: [msg(1, 30, 2, { 3: "<USER_REQUEST>x" })], usage: { input: 10, cache: 0 } }),
  ];
  const db = mkDb(rows, [[1, 0], [3, 1]]);
  try {
    const r = readTokenBreakdown(db, ID);
    assert.equal(r.reqs, 2);
    assert.equal(r.measuredContext, 1130);
    // 第二次请求估算与实测一致，只有第一次请求缺 900
    assert.deepEqual(r.categories, { system: 200, user: 30, skills: 0, thinking: 0, toolDefs: 0, injected: 0, toolCalls: 0, reply: 0, other: 900 });
    assert.equal(r.total, 1130);
  } finally { db.close(); }
});

test("Token 统计：同一生成序号对应多个步骤（压缩时重复）只算一次请求，取最后一个步骤", () => {
  const db = mkDb([gen({ ctx: 100, entries: [entry("System Prompt", 100)] })], [[1, 0], [2, 0]]);
  try {
    const r = readTokenBreakdown(db, ID);
    assert.equal(r.reqs, 1);
    assert.deepEqual(r.categories, { system: 100, user: 0, skills: 0, thinking: 0, toolDefs: 0, injected: 0, toolCalls: 0, reply: 0, other: 0 });
    assert.equal(r.total, 100);
  } finally { db.close(); }
});

test("摘要数据桥：/v1/token-breakdown 桌面桥与 IDE 桥都提供，关闭 clientMcpDetail 时路由仍可用（仅技能读取次数受控）；/v1/mcp-calls 默认开启，显式关闭才拒绝", async () => {
  const http = require("node:http");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const Core = require("../../shared/summary-core.js");
  const { SummaryBridge } = require("../lib/summaryBridge");
  const request = (port, p, token) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, headers: { host: `127.0.0.1:${port}`, ...(token ? { "x-agp-token": token } : {}) } }, (res) => {
      let b = "";
      res.on("data", (c) => { b += c; });
      res.on("end", () => { let json = null; try { json = JSON.parse(b); } catch { /* 空响应体 */ } resolve({ status: res.statusCode, json }); });
    });
    req.on("error", reject);
    req.end();
  });
  const dirs = [];
  const calls = [];
  const make = (host, cfg) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-tkbd-"));
    dirs.push(dir);
    return new SummaryBridge({
      host,
      data: {
        session: () => ({}), today: () => ({}), periods: () => ({}),
        mcpCalls: (id, scope) => { calls.push(["mcp", id, scope]); return { rows: [], sampledAt: 1 }; },
        tokenBreakdown: (id, scope) => { calls.push(["tb", id, scope]); return id.startsWith("none") ? null : { total: 5, categories: { system: 5 }, sampledAt: 1 }; },
      },
      getConfig: () => Core.sanitizeConfig(cfg),
      updateConfig: async () => {},
      onAction: () => ({ handled: true }),
      scripts: [],
      log: () => {},
      registryDir: dir,
    });
  };
  const dflt = make("desktop", {});
  const off = make("desktop", { clientMcpDetail: false });
  const ide = make("ide", {});
  await dflt.start();
  await off.start();
  await ide.start();
  const get = (b, p, token = b.token) => request(b.port, p, token);
  try {
    // 默认配置：MCP 详情开启
    assert.equal(Core.sanitizeConfig({}).clientMcpDetail, true);
    assert.equal((await get(dflt, "/v1/mcp-calls?id=0a1b2c3d-1111")).status, 200);
    // Token 统计：桌面桥固定按 desktop 根读取，缺失记录返回 null（未知）
    const ok = await get(dflt, "/v1/token-breakdown?id=0a1b2c3d-1111");
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.tokenBreakdown, { total: 5, categories: { system: 5 }, sampledAt: 1 });
    assert.deepEqual(calls.filter((c) => c[0] === "tb"), [["tb", "0a1b2c3d-1111", "desktop"]]);
    assert.equal((await get(dflt, "/v1/token-breakdown?id=none0001")).json.tokenBreakdown, null);
    assert.equal((await get(dflt, "/v1/token-breakdown?id=../../etc")).status, 400);
    assert.equal((await get(dflt, "/v1/token-breakdown")).status, 400);
    assert.equal((await get(dflt, "/v1/token-breakdown?id=0a1b2c3d-1111", "")).status, 401);
    // 显式关闭 MCP 详情：mcp-calls 拒绝，但 Token 统计不读正文列，不受开关限制
    assert.equal((await get(off, "/v1/mcp-calls?id=0a1b2c3d-1111")).status, 403);
    assert.equal((await get(off, "/v1/token-breakdown?id=0a1b2c3d-1111")).status, 200);
    // IDE 桥同样提供该路由（不传范围、恒不读正文，见 tokenBreakdownBridge.test.js）
    assert.equal((await get(ide, "/v1/token-breakdown?id=0a1b2c3d-1111")).status, 200);
  } finally {
    dflt.dispose();
    off.dispose();
    ide.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Token 统计：缓存命中率保留两位小数；步骤类型只数 step_type 个数，缺这一列时为未知", () => {
  const rows = [gen({ ctx: 100, entries: [entry("System Prompt", 100)], usage: { input: 1, cache: 2 } })];
  const db = mkDb(rows, [[1, 0]]);
  try {
    // 夹具的 steps 表没有 step_type 列：步骤类型未知（null），不当作空数组
    const before = readTokenBreakdown(db, ID);
    assert.equal(before.hitRate, 66.67);
    assert.equal(before.stepTypes, null);
    db.exec("ALTER TABLE steps ADD COLUMN step_type INTEGER");
    db.exec("UPDATE steps SET step_type = 15 WHERE idx = 1");
    db.exec("INSERT INTO steps (idx, metadata, step_type) VALUES (2, NULL, 132), (3, NULL, 132), (4, NULL, 14)");
    const after = readTokenBreakdown(db, ID);
    assert.equal(after.stepTypes[0].type, 132);
    assert.deepEqual(Object.fromEntries(after.stepTypes.map((x) => [x.type, x.count])), { 132: 2, 15: 1, 14: 1 });
  } finally { db.close(); }
});

test("Token 统计：压缩次数数 step_type=23 的步骤，技能读取次数数读 / 查看 SKILL.md 的工具步骤，Rules 取固定占用；缺列或缺项时为未知", () => {
  const db = mkDb([gen({ ctx: 150, entries: [entry("Rules", 50), entry("System Prompt", 100)] })], [[1, 0]]);
  try {
    // 夹具的 steps 表没有 step_type / step_payload 列：压缩次数与技能读取次数是未知（null），不当作 0
    const before = readTokenBreakdown(db, ID);
    assert.equal(before.compactions, null);
    assert.equal(before.skillReads, null);
    assert.equal(before.rulesTokens, 50);
    db.exec("ALTER TABLE steps ADD COLUMN step_type INTEGER");
    db.exec("ALTER TABLE steps ADD COLUMN step_payload BLOB");
    // 工具步骤的载荷：5.4.2 = 工具名，5.4.3 = 参数 JSON
    const tool = (name, args) => fb(5, fb(4, cat(fb(2, name), fb(3, args))));
    const ins = db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)");
    ins.run(10, 23, null);
    ins.run(11, 132, tool("read_file", '{"path":"skills/a/SKILL.md"}'));
    ins.run(12, 132, tool("view_file", '{"path":"skills/b/SKILL.md"}'));
    // 读的不是技能文件、或工具不是读 / 查看：都不计入
    ins.run(13, 132, tool("read_file", '{"path":"src/index.js"}'));
    ins.run(14, 132, tool("edit_file", '{"path":"skills/a/SKILL.md"}'));
    ins.run(15, 15, null);
    const after = readTokenBreakdown(db, ID);
    assert.equal(after.compactions, 1);
    assert.equal(after.skillReads, 2);
    // 只有计数，不返回任何步骤正文
    assert.ok(!JSON.stringify(after).includes("SKILL.md"));
    assert.ok(!JSON.stringify(after).includes("index.js"));
  } finally { db.close(); }
  // 固定部分没有 Rules 项：占用未知，不当作 0
  const noRules = mkDb([gen({ ctx: 100, entries: [entry("System Prompt", 100)] })], [[1, 0]]);
  try { assert.equal(readTokenBreakdown(noRules, ID).rulesTokens, null); } finally { noRules.close(); }
});

test("Token 统计：readBodies=false（对应关闭 clientMcpDetail）时不查询 step_payload，技能读取次数为未知，其余统计不受影响", () => {
  const db = mkDb([gen({ ctx: 150, entries: [entry("Rules", 50), entry("System Prompt", 100)] })], [[1, 0]]);
  try {
    db.exec("ALTER TABLE steps ADD COLUMN step_type INTEGER");
    db.exec("ALTER TABLE steps ADD COLUMN step_payload BLOB");
    db.exec("INSERT INTO steps (idx, step_type, step_payload) VALUES (10, 23, NULL)");
    // 包一层记录所有 SQL：关闭时不得出现对 step_payload 的查询
    const sqls = [];
    const spy = { prepare: (sql) => { sqls.push(sql); return db.prepare(sql); } };
    const off = readTokenBreakdown(spy, ID, { readBodies: false });
    assert.ok(!sqls.some((s) => /step_payload/.test(s)));
    assert.equal(off.skillReads, null);
    assert.equal(off.compactions, 1);
    assert.equal(off.total, 150);
    sqls.length = 0;
    const on = readTokenBreakdown(spy, ID, { readBodies: true });
    assert.ok(sqls.some((s) => /step_payload/.test(s)));
    assert.equal(on.skillReads, 0);
  } finally { db.close(); }
});
