// 步骤类型：会话库只读 step_type 整数列（不读正文）；名称表来自宿主内置枚举，不认识的编号如实显示「类型 N」。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readExecutionSteps } = require("../../shared/summary-data.js");
const Core = require("../../shared/summary-core.js");

let DatabaseSync = null;
try { ({ DatabaseSync } = require("node:sqlite")); } catch { /* 旧版 Node 没有内置 SQLite */ }

test("执行步骤带出步骤类型：有 step_type 列时每行带 type，查询仍不触碰正文列", { skip: !DatabaseSync }, () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, status INTEGER, step_type INTEGER, step_payload TEXT)");
    const add = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, '正文不得进入结果')");
    add.run(0, Buffer.alloc(0), 3, 14);
    add.run(1, Buffer.alloc(0), 3, 15);
    add.run(2, Buffer.alloc(0), 3, 132);
    add.run(3, Buffer.alloc(0), 3, null);
    const reads = [];
    const tracker = { prepare(sql) { reads.push(sql); return db.prepare(sql); } };
    const r = readExecutionSteps(tracker, "scope01");
    assert.deepEqual(r.rows.map((x) => [x.index, x.type]), [[3, null], [2, 132], [1, 15], [0, 14]]);
    assert.ok(reads.every((sql) => !/step_payload|SELECT\s+\*/i.test(sql)));
    assert.equal(JSON.stringify(r).includes("正文"), false);
  } finally { db.close(); }
});

test("步骤类型名称：常用类型三语、其余用枚举名、不认识的编号显示类型号", () => {
  assert.equal(Core.stepTypeLabel("zh", 15), "模型响应");
  assert.equal(Core.stepTypeLabel("en", 14), "User input");
  assert.equal(Core.stepTypeLabel("ru", 132), "Общий шаг");
  assert.equal(Core.stepTypeLabel("zh", 127), "委派子智能体");
  // 没有中文名的枚举项：显示枚举名（首字母大写的英文词组）
  assert.equal(Core.stepTypeLabel("zh", 61), "Execute browser javascript");
  assert.equal(Core.stepTypeLabel("zh", 999), "类型 999");
  assert.equal(Core.stepTypeLabel("en", "x"), "Type ?");
  assert.equal(Object.keys(Core.STEP_TYPE_NAMES).length, 118);
  assert.ok(Object.isFrozen(Core.STEP_TYPE_NAMES));
});
