// 只在隔离临时目录创建合成来源；本组检查不安装插件或读取真实会话、规则、个人配置。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const A = require("../../shared/session-activity");
const { SummaryData } = require("../../shared/summary-data");
const { getDatabaseSync } = require("../../shared/session-reader");
const { createAssistantTools } = require("../../desktop-plugin/activity-tools");
const plugin = path.resolve(__dirname, "../../desktop-plugin");
const canDb = { skip: !getDatabaseSync() };
const ID = "session-alpha", OTHER = "session-bravo";
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-telemetry-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, now: () => 10000000 };
}
function payload(o, step, name, args, sid = ID, host = "desktop") {
  const product = host === "desktop" ? "antigravity" : "antigravity-ide";
  return { conversationId: sid, stepIdx: step, transcriptPath: path.join(o.home, ".gemini", product, "brain", sid, ".system_generated/logs/transcript.jsonl"), toolCall: { name, args } };
}

test("精确绑定：同 ID 两根取指定库，旧统计仍按最新副本；读取未知活动不建状态目录", (t) => {
  const o = fixture(t), roots = ["desktop", "ide"].map((h) => ({ hostSource: h, dir: path.join(o.home, h) }));
  const files = roots.map((root, idx) => {
    const dir = path.join(root.dir, "conversations"); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, ID + ".db"); fs.writeFileSync(file, ""); fs.utimesSync(file, 9000 + idx, 9000 + idx); return file;
  });
  const data = new SummaryData({ roots });
  assert.equal(data.findDb(ID), files[1]); assert.equal(data.findDb(ID, "desktop"), files[0]);
  assert.equal(data.findDb(ID, "missing"), null);
  const empty = A.readSessionActivity("ide", ID, o);
  assert.equal(empty.mcpCalls, null); assert.equal(empty.compression, null);
  assert.equal(fs.existsSync(path.join(o.home, ".gemini")), false);
});

test("只读 Hook 白名单与宿主路径校验；私有字段不进入投影，泛用 MCP 只保留匿名类别", (t) => {
  const o = fixture(t), secret = "PRIVATE_DO_NOT_SAVE";
  const p = payload(o, 0, "call_mcp_tool", { ServerName: secret, ToolName: secret, Arguments: secret });
  p.lastUserInput = secret; p.error = secret;
  assert.deepEqual(A.projectPostToolUse("desktop", p, o.home), { sessionId: ID, step: 0, tool: "mcp", ok: false, kind: "", checkId: null });
  assert.equal(A.projectPostToolUse("ide", p, o.home), null);
  assert.equal(A.projectPostToolUse("desktop", { ...p, conversationId: OTHER }, o.home), null);
  assert.equal(A.projectPostToolUse("desktop", { ...p, transcriptPath: "relative" }, o.home), null);
  const short = "~/.gemini/antigravity/brain/" + ID + "/.system_generated/logs/transcript.jsonl";
  assert.equal(A.projectPostToolUse("desktop", { ...p, transcriptPath: short }, o.home).step, 0);
  for (const wrong of [short.replace("~/", "~someone/"), short.replace("brain/", "unused/../brain/"), short.replace("antigravity/", "antigravity-ide/"), short.replace(ID, OTHER)]) {
    assert.equal(A.projectPostToolUse("desktop", { ...p, transcriptPath: wrong }, o.home), null);
  }
  assert.equal(A.projectPostToolUse("desktop", { ...p, stepIdx: -1 }, o.home), null);
  assert.equal(A.projectPostToolUse("desktop", { ...p, toolCall: { name: "view_file" } }, o.home), null);
  const matcher = new RegExp(require("../../desktop-plugin/hooks.json")["ag-proxy-session-activity"].PostToolUse[0].matcher);
  assert.equal(matcher.test("invoke_subagent"), true); assert.equal(matcher.test("call_mcp_tool"), true); assert.equal(matcher.test("view_file"), false);
});

test("MCP 归属仅接受本插件的精确服务名（新名 agp 与旧名），第三方同名工具最多记作匿名 MCP", (t) => {
  const o = fixture(t), id = "agp-" + "c".repeat(24), name = "ag_proxy_report_progress";
  const full = "antigravity-proxy-monitor_antigravity_proxy_monitor", bare = "antigravity_proxy_monitor";
  const mine = new Set([bare, full, "agp", "antigravity-proxy-monitor_agp"]);
  for (const server of [...mine, "other_" + bare, "other_" + full, full + "-extra", "other_agp", "agp-extra"]) {
    const own = mine.has(server);
    const args = { phase: "completed", checkId: id };
    for (const p of [payload(o, 2, "call_mcp_tool", { ServerName: server, ToolName: name, Arguments: args }), payload(o, 2, "mcp__" + server + "__" + name, args)]) {
      const r = A.projectPostToolUse("desktop", p, o.home);
      assert.equal(r.tool, own ? name : "mcp"); assert.equal(r.checkId, own ? id : null); assert.equal(r.kind, own ? "completed" : "");
    }
  }
});

test("实际文件指纹与运行时 MCP 分离，个人目录缺失保持原状；检测篡改/缺件", async (t) => {
  const o = fixture(t), assistant = createAssistantTools(o);
  const inspect = async (a) => (await a.call("monitor_self_check", { action: "inspect" })).structuredContent.selfCheck;
  assert.deepEqual(await inspect(assistant), { mcp: "reachable", config: "installed", rule: "installed", hook: "installed", bridge: "unknown" });
  fs.writeFileSync(path.join(o.home, "hooks.json"), "{}");
  const broken = await inspect(createAssistantTools({ ...o, pluginDir: o.home }));
  assert.deepEqual(broken, { mcp: "reachable", config: "missing", rule: "missing", hook: "changed", bridge: "unknown" });
  assert.equal(fs.existsSync(path.join(o.home, ".gemini")), false);
  assert.deepEqual(assistant.tools.filter((x) => x._meta.ui.visibility.includes("model")).map((t) => t.name), ["ag_proxy_report_progress", "ag_proxy_get_subagents"]);
  assert.equal((await assistant.call("ag_proxy_report_progress", { phase: "other" })).isError, true);
  assert.equal((await assistant.call("ag_proxy_get_subagents", { sessionId: ID })).isError, true);
  assert.equal((await assistant.call("ag_proxy_get_subagents", {})).structuredContent.subagents.count, null);
});

test("两路证据、同宿主与步骤顺序；自然语言、重复事件、原生委派失败都不算通过", canDb, async (t) => {
  const o = fixture(t), assistant = createAssistantTools({ ...o, getHostMeta: (sid) => ({ subagentCalls: { sessionId: sid, hostSource: "desktop", partial: true, sampledAt: o.now(), rows: [{}] } }) });
  const check = async (action, checkId) => (await assistant.call("monitor_self_check", { action, ...(checkId ? { checkId } : {}) })).structuredContent.selfCheck;
  const begun = await check("begin"), cid = begun.checkId;
  assert.equal(begun.status, "pending"); assert.match(begun.prompt, /17\+25/); assert.ok(begun.prompt.includes(cid));
  assert.doesNotMatch(begun.prompt, /[\r\n]/); assert.ok(begun.prompt.includes("antigravity-proxy-monitor_agp"));
  const progress = (phase) => assistant.call("ag_proxy_report_progress", { phase, checkId: cid });
  const event = (step, tool, args, sid, error) => A.recordPostToolUse("desktop", { ...payload(o, step, tool, args, sid), error }, o);
  const args = { phase: "started", checkId: cid };
  await progress("started"); assert.equal((await check("status", cid)).receipts.started, false);
  const lazy = { ServerName: "antigravity-proxy-monitor_antigravity_proxy_monitor", ToolName: "ag_proxy_report_progress", Arguments: JSON.stringify(args) };
  event(1, "call_mcp_tool", lazy); event(1, "call_mcp_tool", lazy);
  assert.equal((await check("status", cid)).sessionId, ID);
  event(2, "invoke_subagent", { secret: "NEVER_PERSIST" }, ID, "NEVER_PERSIST");
  assert.equal((await assistant.call("ag_proxy_get_subagents", { checkId: cid })).structuredContent.subagents.count, 1);
  event(4, "ag_proxy_get_subagents", { checkId: cid });
  await progress("completed"); event(5, "mcp_antigravity_proxy_monitor_ag_proxy_report_progress", { phase: "completed", checkId: cid });
  const partial = await check("status", cid);
  assert.deepEqual(partial.receipts, { started: true, completed: true, subagents: true }); assert.equal(partial.status, "partial");
  event(3, "invoke_subagent", {});
  assert.equal((await check("status", cid)).status, "passed");
  assert.equal((await check("status", cid)).newConversation, "unverified");
  const a = A.readSessionActivity("desktop", ID, o);
  assert.equal(a.events.length, 5); assert.equal(a.mcpCalls, 3); assert.equal(a.subagentInvocations, 1);
  assert.equal(a.events.find((x) => x.step === 1).phase, "started");
  assert.equal(fs.readFileSync(path.join(o.home, ".gemini/antigravity-proxy/session-activity/desktop/activity.sqlite")).includes(Buffer.from("NEVER_PERSIST")), false);
  assert.equal(A.readSessionActivity("ide", ID, o).status, "unavailable");
  event(6, "ag_proxy_report_progress", args, OTHER);
  assert.equal((await check("status", cid)).status, "ambiguous");
  assert.equal(A.checkStatus(cid, { ...o, now: () => o.now() + 16 * 60000 }).status, "expired");
});

test("时钟、保留上界与并发自检：未授权编号不建库、旧回执不复用、歧义不因事件淘汰消失", canDb, (t) => {
  const o = fixture(t), gap = "agp-" + "b".repeat(24);
  let clock = 10000000; o.now = () => clock;
  assert.equal(A.recordReceipt(gap, "started", o), false); assert.equal(fs.existsSync(path.join(o.home, ".gemini")), false);
  const cid = A.beginCheck(o);
  clock += 1;
  A.recordReceipt(cid, "started", o);
  const started = (id, step, sid = ID) => A.recordPostToolUse("desktop", payload(o, step, "ag_proxy_report_progress", { phase: "started", checkId: id }, sid), o);
  clock += 60001; started(cid, 1);
  assert.equal(A.checkStatus(cid, o).receipts.started, false);
  clock -= 70000;
  assert.equal(A.checkStatus(cid, o).status, "expired");
  clock += 70000; started(cid, 2, OTHER);
  assert.equal(A.checkStatus(cid, o).status, "ambiguous");
  const second = A.beginCheck(o); started(second, 3);
  assert.equal(A.checkStatus(second, o).status, "ambiguous");
  // 合成已满表，再通过一次真实写触发修剪；避免在测试里反复打开数据库几百次。
  const file = path.join(o.home, ".gemini/antigravity-proxy/session-activity/desktop/activity.sqlite"), db = new (getDatabaseSync())(file);
  try {
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO events VALUES ('session-fill',?,'mcp',1,?,NULL,NULL)");
    for (let n = 0; n < 520; n++) insert.run(n, clock);
    db.exec("COMMIT");
  } finally { db.close(); }
  started(second, 4);
  assert.equal(A.checkStatus(cid, o).status, "ambiguous");
  assert.equal(A.readSessionActivity("desktop", "session-fill", o).events.length, 64);
  const read = new (getDatabaseSync())(file, { readOnly: true });
  try { assert.equal(read.prepare("SELECT count(*) n FROM events").get().n, 512); } finally { read.close(); }
  clock += 24 * 3600000 + 1;
  assert.equal(A.readSessionActivity("desktop", "session-fill", o).status, "unavailable");
});

test("独立 Hook 进程并发写入不丢不同步骤，未登记的 checkId 不产生测试凭据", canDb, async (t) => {
  const o = fixture(t);
  const invoke = (step) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(plugin, "activity-hook.js")], { windowsHide: true, env: { ...process.env, USERPROFILE: o.home, HOME: o.home }, stdio: ["pipe", "pipe", "pipe"] });
    let summary = ""; child.stdout.on("data", (s) => { summary += s; }); child.stderr.resume(); child.on("error", reject);
    child.on("close", (code) => { try { assert.equal(code, 0); assert.deepEqual(JSON.parse(summary), {}); resolve(null); } catch (e) { reject(e); } });
    child.stdin.end(JSON.stringify(payload(o, step, "ag_proxy_get_subagents", { checkId: "agp-" + "a".repeat(24) })));
  });
  await Promise.all([0, 1, 2, 3].map(invoke));
  assert.equal(A.readSessionActivity("desktop", ID, { home: o.home }).mcpCalls, 4);
  assert.equal(A.checkStatus("agp-" + "a".repeat(24), o).status, "expired");
});
