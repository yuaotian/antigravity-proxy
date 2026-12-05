// 单轮聊天轨迹解析：只取本地库实际存在的字段，脱敏限长，非法入参返回未知
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { readTurnTrace } = require("../../shared/summary-data.js");

const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** 最小 protobuf 写入器：只支持长度前缀字段与 varint */
function vint(n) {
  const out = [];
  let x = BigInt(n);
  while (x >= 0x80n) { out.push(Number((x & 0x7fn) | 0x80n)); x >>= 7n; }
  out.push(Number(x));
  return Buffer.from(out);
}
const tag = (fn, wt) => vint((fn << 3) | wt);
const ld = (fn, bytes) => Buffer.concat([tag(fn, 2), vint(bytes.length), Buffer.from(bytes)]);
const str = (fn, s) => ld(fn, Buffer.from(String(s), "utf8"));
const num = (fn, n) => Buffer.concat([tag(fn, 0), vint(n)]);

function metadata(gen) {
  return ld(20, num(3, gen));
}
function userPayload(text) {
  return ld(19, ld(3, str(1, text)));
}
function thoughtStep(gen, thought, status, tool, args) {
  return ld(20, Buffer.concat([
    str(3, thought),
    str(8, status),
    ld(7, Buffer.concat([str(2, tool), str(3, args)])),
  ]));
}
function errorStep(gen, message) {
  return ld(24, ld(3, str(2, message)));
}

function fakeDb(rows) {
  const byIdx = new Map(rows.map((r) => [r.idx, r.payload]));
  return {
    prepare(sql) {
      if (/PRAGMA table_info/.test(sql)) {
        return { all: () => ["idx", "step_type", "metadata", "step_payload"].map((name) => ({ name })) };
      }
      if (/FROM steps ORDER BY idx ASC/.test(sql)) {
        return { all: () => rows.map((r) => ({ idx: r.idx, step_type: r.type, metadata: r.meta })) };
      }
      if (/SELECT step_payload AS p FROM steps WHERE idx = \?/.test(sql)) {
        return { get: (idx) => (byIdx.has(idx) ? { p: byIdx.get(idx) } : undefined) };
      }
      throw new Error("unexpected sql: " + sql);
    },
  };
}

test("单轮轨迹：按生成序号取步骤，包含用户输入、思考、工具参数、状态与错误，并做脱敏", () => {
  const db = fakeDb([
    { idx: 0, type: 14, meta: Buffer.alloc(0), payload: userPayload("请检查这个函数") },
    { idx: 1, type: 15, meta: metadata(7), payload: thoughtStep(7, "先读取文件", "运行中", "view_file", '{"path":"a.js"}') },
    { idx: 2, type: 8, meta: metadata(7), payload: Buffer.concat([ld(5, Buffer.concat([str(4, "view_file"), str(2, "view_file")])), ld(14, str(4, "const a = 1;"))]) },
    { idx: 3, type: 17, meta: metadata(7), payload: errorStep(7, "HTTP 429 Bearer abcdefghijklmnop") },
    { idx: 4, type: 15, meta: metadata(8), payload: thoughtStep(8, "下一轮", "完成", "run_command", "{}") },
  ]);
  const t = readTurnTrace(db, SID, 7);
  assert.equal(t.gen, 7);
  assert.equal(t.user.text, "请检查这个函数");
  assert.equal(t.count, 3);
  assert.deepEqual(t.steps.map((s) => s.idx), [1, 2, 3]);
  assert.equal(t.steps[0].thought, "先读取文件");
  assert.equal(t.steps[0].name, "view_file");
  assert.equal(t.steps[0].args, '{"path":"a.js"}');
  assert.equal(t.steps[0].status, "运行中");
  assert.equal(t.steps[1].result, "const a = 1;");
  // Bearer 令牌在解析层就被替换
  assert.equal(t.steps[2].error.includes("abcdefghijklmnop"), false);
  assert.ok(t.steps[2].error.includes("[已脱敏]"));
  // 只取该生成序号的步骤，不混入下一轮
  assert.ok(!t.steps.some((s) => s.thought === "下一轮"));
});

test("单轮轨迹：非法会话/生成序号与缺列库返回 null，不抛错", () => {
  const db = fakeDb([{ idx: 0, type: 14, meta: Buffer.alloc(0), payload: userPayload("x") }]);
  assert.equal(readTurnTrace(db, "not a session", 3), null);
  assert.equal(readTurnTrace(db, SID, -1), null);
  assert.equal(readTurnTrace(db, SID, 1.5), null);
  const broken = { prepare() { throw new Error("no steps"); } };
  assert.equal(readTurnTrace(broken, SID, 3), null);
});
