// 语言服务器会话内容：Connect 信封解析、消息提取与 hub 登记筛选
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { firstEnvelope, extractMessages, listHubs, pickHub, MAX_TEXT } = require("../../shared/agent-state.js");

function envelope(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(5);
  head[0] = 0;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

test("会话内容：Connect 分帧只取第一条完整消息，残缺或损坏返回 null", () => {
  const buf = envelope({ update: { a: 1 } });
  assert.deepEqual(firstEnvelope(buf), { update: { a: 1 } });
  assert.equal(firstEnvelope(buf.subarray(0, buf.length - 1)), null);
  assert.equal(firstEnvelope(Buffer.from([0, 0, 0])), null);
  const bad = Buffer.from(buf);
  bad[5] = 0x7b; bad[6] = 0x7b; bad[7] = 0x7b; // 非法 JSON
  assert.equal(firstEnvelope(bad.subarray(0, 8)), null);
});

test("会话内容：提取用户输入与助手回复，按时间排序并限长", () => {
  const long = "字".repeat(MAX_TEXT + 50);
  const steps = [
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", metadata: { finishedGeneratingAt: "2026-01-01T00:00:03Z" }, plannerResponse: { response: "助手回复", thinking: "思考" } },
    { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { createdAt: "2026-01-01T00:00:01Z" }, userInput: { items: [{ text: "第一段" }, { text: "第二段" }] } },
    { type: "CORTEX_STEP_TYPE_GENERIC", metadata: { createdAt: "2026-01-01T00:00:02Z" }, generic: { args: {} } },
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", metadata: { finishedGeneratingAt: "2026-01-01T00:00:04Z" }, plannerResponse: { response: long } },
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", metadata: { finishedGeneratingAt: "2026-01-01T00:00:05Z" }, plannerResponse: { thinking: "只有思考" } },
  ];
  const msgs = extractMessages({ update: { mainTrajectoryUpdate: { stepsUpdate: { steps } } } });
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "assistant", "assistant"]);
  assert.equal(msgs[0].text, "第一段\n\n第二段");
  assert.equal(msgs[1].text, "助手回复");
  assert.equal(msgs[1].thinking, "思考");
  assert.equal(msgs[2].text.length, MAX_TEXT);
  assert.equal(msgs[2].truncated, true);
  assert.equal(msgs[3].text, "");
  assert.equal(msgs[3].thinking, "只有思考");
  // 无 steps 或结构不符时返回空数组
  assert.deepEqual(extractMessages({}), []);
  assert.deepEqual(extractMessages(null), []);
});

test("会话内容：hub 登记只接受存活进程与合法端口，选最新一条", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-agent-state-"));
  try {
    const dir = path.join(home, ".gemini", "antigravity", "daemon");
    fs.mkdirSync(dir, { recursive: true });
    const write = (name, obj) => fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
    write("hub_111.json", { pid: process.pid, httpsPort: 11111, httpPort: 11112, csrfToken: "t1" });
    write("hub_222.json", { pid: process.pid, httpsPort: 22222, httpPort: 22223, csrfToken: "t2" });
    write("hub_333.json", { pid: 0, httpsPort: 33333, csrfToken: "t3" }); // 非法 pid
    write("hub_444.json", { pid: process.pid, httpsPort: 44444 }); // 缺 csrf
    write("hub_555.json", { pid: process.pid, httpsPort: 0, csrfToken: "t5" }); // 非法端口
    write("other.json", { pid: process.pid, httpsPort: 6666, csrfToken: "t6" });
    const hubs = listHubs(home, "desktop");
    assert.equal(hubs.length, 2);
    assert.deepEqual(hubs.map((h) => h.httpsPort).sort(), [11111, 22222]);
    assert.equal(pickHub(hubs).httpsPort, hubs[0].httpsPort);
    assert.equal(pickHub([]), null);
    // IDE 目录不存在时返回空
    assert.deepEqual(listHubs(home, "ide"), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
