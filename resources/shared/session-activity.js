// @ts-check
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { getDatabaseSync } = require("./session-reader");

const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{5,80}$/;
const CHECK = /^agp-[0-9a-f]{24}$/;
const MAX_AGE = 24 * 3600000;
const CHECK_AGE = 15 * 60000;
const MAX_HOOK_DELAY = 60000;
const START = "ag_proxy_report_progress", SUBS = "ag_proxy_get_subagents", NATIVE = "invoke_subagent";
// 宿主可能把插件名和 MCP 清单键组合为一个完整服务名；只接收这两个精确身份。
// 本插件的 MCP 服务名：新版 agp（及宿主命名空间全名）；旧名保留，历史会话里的调用仍能识别
const MCP_SERVERS = ["agp", "antigravity-proxy-monitor_agp", "antigravity_proxy_monitor", "antigravity-proxy-monitor_antigravity_proxy_monitor"];
const hostOk = (h) => h === "desktop" || h === "ide";
const idOk = (v) => typeof v === "string" && ID.test(v);
const checkOk = (v) => typeof v === "string" && CHECK.test(v);

/** 只接收 Hook 的执行会话，而非前台会话。核对宿主约定的 transcript 路径，但绝不打开该日志。 */
function projectPostToolUse(host, payload, home = os.homedir()) {
  const sid = payload?.conversationId;
  if (!hostOk(host) || !idOk(sid) || !Number.isSafeInteger(payload.stepIdx) || payload.stepIdx < 0) return null;
  if (payload.hookEventName !== undefined && payload.hookEventName !== "PostToolUse") return null;
  const transcript = payload.transcriptPath;
  if (typeof transcript !== "string") return null;
  const suffix = [".gemini", host === "desktop" ? "antigravity" : "antigravity-ide", "brain", sid, ".system_generated", "logs", "transcript.jsonl"];
  // 官方示例还使用 ~/ 的缩写：仅精确的规范串可以展开，不解释相对路径、其他用户或环境变量。
  const resolved = transcript === "~/" + suffix.join("/") ? path.join(home, ...suffix) : transcript;
  if (!path.isAbsolute(resolved) || path.relative(path.join(home, ...suffix), resolved) !== "") return null;
  const call = payload.toolCall;
  let tool = call?.name, args = call?.args;
  if (tool === "mcp") return null; // 匿名类别是本地投影，不是宿主的工具名。
  if (tool === "call_mcp_tool") {
    // 对第三方工具只记录匿名类别；只在精确服务名和自家工具命中后检查控制字段。
    if (MCP_SERVERS.includes(args?.ServerName) && [START, SUBS].includes(args.ToolName)) {
      tool = args.ToolName;
      args = args.Arguments;
      if (typeof args === "string" && args.length <= 512) {
        try { args = JSON.parse(args); } catch { args = null; }
      }
    } else { tool = "mcp"; args = null; }
  } else if (typeof tool === "string" && tool.startsWith("mcp_")) {
    const own = [START, SUBS].find((name) => MCP_SERVERS.some((server) => tool === "mcp_" + server + "_" + name || tool === "mcp__" + server + "__" + name));
    tool = own || "mcp";
  }
  if (![START, SUBS, NATIVE, "mcp"].includes(tool)) return null;
  const kind = tool === START && ["started", "completed"].includes(args?.phase) ? args.phase : tool === SUBS ? "subagents" : "";
  const checkId = kind && checkOk(args?.checkId) ? args.checkId : null;
  return { sessionId: sid, step: payload.stepIdx, tool, ok: payload.error === undefined || payload.error === null || payload.error === "", kind, checkId };
}

/** 每宿主一个有界的 SQLite 文件；读路径不建目录/库，多 Hook 进程的写入与淘汰在同一事务内。 */
function withDb(host, opts, write, fn) {
  if (!hostOk(host)) return null;
  const dir = path.join(opts.home || os.homedir(), ".gemini", "antigravity-proxy", "session-activity", host);
  const file = path.join(dir, "activity.sqlite");
  let db;
  try {
    if ((!write || write === "existing") && !fs.existsSync(file)) return null;
    const Database = getDatabaseSync();
    if (!Database) return null;
    if (write) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    db = new Database(file, { readOnly: !write });
    db.exec("PRAGMA busy_timeout=500");
    const now = (opts.now || Date.now)();
    if (write) {
      db.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS events (sid TEXT, step INTEGER, tool TEXT, ok INTEGER, at INTEGER, kind TEXT, cid TEXT, PRIMARY KEY(sid,step,tool)); CREATE TABLE IF NOT EXISTS checks (cid TEXT PRIMARY KEY, born INTEGER); CREATE TABLE IF NOT EXISTS receipts (cid TEXT, kind TEXT, at INTEGER, PRIMARY KEY(cid,kind)); CREATE TABLE IF NOT EXISTS owners (cid TEXT PRIMARY KEY, sid TEXT NOT NULL, ambiguous INTEGER NOT NULL)");
      db.prepare("DELETE FROM events WHERE at < ?").run(now - MAX_AGE);
      db.prepare("DELETE FROM checks WHERE born < ?").run(now - CHECK_AGE);
    } else db.exec("BEGIN");
    const value = fn(db, now);
    if (write) {
      db.exec("DELETE FROM events WHERE rowid IN (SELECT rowid FROM events ORDER BY rowid DESC LIMIT -1 OFFSET 512); DELETE FROM checks WHERE rowid IN (SELECT rowid FROM checks ORDER BY rowid DESC LIMIT -1 OFFSET 32); DELETE FROM receipts WHERE cid NOT IN (SELECT cid FROM checks); DELETE FROM owners WHERE cid NOT IN (SELECT cid FROM checks); UPDATE events SET cid=NULL WHERE cid IS NOT NULL AND cid NOT IN (SELECT cid FROM checks)");
    }
    db.exec("COMMIT");
    return value;
  } catch { return null; } finally { try { db?.close(); } catch { /* 已关闭。 */ } }
}

/** 不落盘输入参数、工具结果或错误正文；未知 CHECK_ID 不形成任何关联记录。 */
function recordPostToolUse(host, payload, opts = {}) {
  const e = projectPostToolUse(host, payload, opts.home);
  if (!e) return false;
  return withDb(host, opts, true, (db, now) => {
    const cid = e.checkId && db.prepare("SELECT 1 FROM checks WHERE cid=? AND born BETWEEN ? AND ?").get(e.checkId, now - CHECK_AGE, now) ? e.checkId : null;
    if (cid) {
      // 冲突是本轮不可逆的状态，保留到自检过期，不随 512 条活动窗口的淘汰消失。
      db.prepare("INSERT INTO owners VALUES (?,?,0) ON CONFLICT(cid) DO UPDATE SET ambiguous=1 WHERE owners.sid!=excluded.sid").run(cid, e.sessionId);
      // 新对话校验应一轮一会话，多张有效检查单共用同一会话时不挪用同一次宿主原生委派。
      db.prepare("UPDATE owners SET ambiguous=1 WHERE sid=? AND (SELECT count(*) FROM owners o JOIN checks c ON c.cid=o.cid WHERE o.sid=? AND c.born BETWEEN ? AND ?) > 1").run(e.sessionId, e.sessionId, now - CHECK_AGE, now);
    }
    db.prepare("INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?,?)").run(e.sessionId, e.step, e.tool, Number(e.ok), now, e.kind || null, cid);
    return true;
  }) === true;
}

function readSessionActivity(hostSource, sessionId, opts = {}) {
  const rows = idOk(sessionId) ? withDb(hostSource, opts, false, (db, now) => db.prepare("SELECT step,tool,ok,at,kind FROM events WHERE sid=? AND at BETWEEN ? AND ? ORDER BY at DESC,rowid DESC LIMIT 64").all(sessionId, now - MAX_AGE, now)) : null;
  const events = (rows || []).map((r) => ({ step: r.step, tool: r.tool, ok: r.ok === 1, at: r.at, phase: r.tool === START ? r.kind : null }));
  return { hostSource, sessionId, status: events.length ? "observed" : "unavailable", sampledAt: events[0]?.at ?? null, partial: true, events,
    mcpCalls: events.length ? events.filter((r) => r.tool !== NATIVE).length : null,
    subagentInvocations: events.length ? events.filter((r) => r.tool === NATIVE && r.ok).length : null,
    skills: null, rules: null, compression: null };
}

function beginCheck(opts) {
  const id = "agp-" + crypto.randomBytes(12).toString("hex");
  return withDb("desktop", opts, true, (db, now) => { db.prepare("INSERT INTO checks VALUES (?,?)").run(id, now); return id; });
}

/** 用受限的阶段标志给服务端实际进入的 tools/call 签收；没有匹配的独立 Hook 不算通过。 */
function recordReceipt(id, kind, opts) {
  if (!checkOk(id) || !["started", "completed", "subagents"].includes(kind)) return false;
  return withDb("desktop", opts, "existing", (db, now) => {
    if (!db.prepare("SELECT 1 FROM checks WHERE cid=? AND born BETWEEN ? AND ?").get(id, now - CHECK_AGE, now)) return false;
    db.prepare("INSERT OR IGNORE INTO receipts VALUES (?,?,?)").run(id, kind, now);
    return true;
  }) === true;
}

function checkStatus(id, opts) {
  const blank = { started: false, completed: false, subagents: false };
  const expired = { status: "expired", receipts: blank, serverReceipts: { ...blank }, nativeSubagent: false, newConversation: "unverified", sessionId: null };
  if (!checkOk(id)) return expired;
  return withDb("desktop", opts, false, (db, now) => {
    const chk = db.prepare("SELECT born FROM checks WHERE cid=? AND born BETWEEN ? AND ?").get(id, now - CHECK_AGE, now);
    if (!chk) return expired;
    const owner = db.prepare("SELECT sid, ambiguous FROM owners WHERE cid=?").get(id);
    const events = db.prepare("SELECT sid,step,kind,ok,at FROM events WHERE cid=? AND at BETWEEN ? AND ?").all(id, chk.born, now);
    const seen = db.prepare("SELECT kind,at FROM receipts WHERE cid=? AND at BETWEEN ? AND ?").all(id, chk.born, now);
    const receipts = { ...blank }, serverReceipts = { ...blank }, matched = {};
    for (const r of seen) {
      if (Object.hasOwn(serverReceipts, r.kind)) serverReceipts[r.kind] = true;
      // 单次工具返回之后才会有成功的 PostToolUse；相反顺序、过大时间差、跨会话都不能签收。
      const matches = events.filter((e) => e.sid === owner?.sid && e.kind === r.kind && e.ok && e.at >= r.at && e.at - r.at <= MAX_HOOK_DELAY);
      if (Object.hasOwn(receipts, r.kind) && matches.length) { receipts[r.kind] = true; matched[r.kind] = matches.sort((a, b) => a.step - b.step)[0]; }
    }
    if (owner?.ambiguous) return { ...expired, serverReceipts, status: "ambiguous" };
    const sessionId = receipts.started ? owner?.sid || null : null;
    // 原生委派须处在同一父会话的开始和查询之间，同时核对步序与时间；读取列表不等于创建子任务。
    const nativeSubagent = !!sessionId && receipts.subagents && !!db.prepare("SELECT 1 FROM events WHERE sid=? AND tool=? AND ok=1 AND step>? AND step<? AND at BETWEEN ? AND ? LIMIT 1").get(sessionId, NATIVE, matched.started.step, matched.subagents.step, matched.started.at, matched.subagents.at);
    const passed = nativeSubagent && receipts.completed && matched.subagents.step < matched.completed.step && matched.subagents.at <= matched.completed.at;
    // PostToolUse 证实这条会话的工具执行，但它本身不证明该对话刚刚新建。
    return { status: passed ? "passed" : (events.length || seen.length) ? "partial" : "pending", sessionId, receipts, serverReceipts, nativeSubagent, newConversation: "unverified" };
  }) || expired;
}

module.exports = { projectPostToolUse, recordPostToolUse, readSessionActivity, beginCheck, recordReceipt, checkStatus, checkOk };
