// @ts-check
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const packed = path.join(__dirname, "shared", "session-activity.js");
const activity = require(fs.existsSync(packed) ? packed : "../shared/session-activity");
// 子智能体直系清单的有效期（毫秒）；与 server.js、hostObservations.js、summary-core.js 的同名常量保持一致
const SUBAGENT_CALLS_TTL_MS = 35000;

// 指纹只描述随包受管文件。文件已部署不等于宿主加载、规则已注入或 Hook 已执行。
// 再生成方法：读取文件文本，CRLF 换成 LF 并去掉末尾空白后取 SHA-256（见下方 fileState）；
// 改动 rules/AGENTS.md、hooks.json、activity-hook.js 任意一个后，都要同步更新这里的哈希，sessionActivity.test.js 的指纹用例会校验。
const FILES = {
  rule: ["rules/AGENTS.md", "87dfbeb743c713975056274bab39e74a2b7a217db421fc504a29503df0f6411d"],
  hook: ["hooks.json", "95fa753a3d60e2e446ffeedb1c1e3636d08a83c8a899de119c1b71957b184721"],
  handler: ["activity-hook.js", "bca6c47b1c882ef2ab7a84164f2a5e9d0e2089177e78e328d8f00c640e8a0ddd"],
};
function fileState(root, [file, expected]) {
  try {
    const p = path.join(root, file), stat = fs.lstatSync(p);
    if (!stat.isFile() || stat.size > 65536) return "changed";
    const text = fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n").trimEnd();
    return crypto.createHash("sha256").update(text).digest("hex") === expected ? "installed" : "changed";
  } catch (e) { return /** @type {any} */ (e).code === "ENOENT" ? "missing" : "changed"; }
}

function registrationState(root) {
  try {
    const file = path.join(root, "mcp_config.json"), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) return "changed";
    const entry = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")).mcpServers?.agp;
    if (!entry) return "missing";
    return entry.command === "node" && Array.isArray(entry.args) && entry.args.length === 2 &&
      entry.args[0] === "${PLUGIN_ROOT}/server.js" && entry.args[1] === "--data-dir=${PLUGIN_DATA}" && entry.disabled !== true ? "installed" : "changed";
  } catch (e) { return /** @type {any} */ (e).code === "ENOENT" ? "missing" : "changed"; }
}

const checkIdSchema = { type: "string", pattern: "^agp-[0-9a-f]{24}$" };
function tool(name, description, properties, required, appOnly = false) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
    _meta: { ui: { visibility: appOnly ? ["app"] : ["model"] } } };
}

const tools = [
  tool("ag_proxy_report_progress", "Report the start or completion of real work. Use checkId only for an explicit Ag-Proxy self-check.", { phase: { type: "string", enum: ["started", "completed"] }, checkId: checkIdSchema }, ["phase"]),
  tool("ag_proxy_get_subagents", "Read observed direct subagents of an explicitly bound session; never creates subagents. No verified binding returns unknown.", { checkId: checkIdSchema }, []),
  tool("monitor_self_check", "Check locally packaged integration assets, start or read a short-lived self-check.", { action: { type: "string", enum: ["inspect", "begin", "status"] }, checkId: checkIdSchema }, ["action"], true),
  // Gemini 工具声明不支持 const（#220），用单值 enum 表达同一约束
  tool("monitor_get_session_activity", "Read only recent, session-bound PostToolUse projections for a desktop panel.", { panelId: { type: "string", maxLength: 96 }, hostSource: { type: "string", enum: ["desktop"] }, sessionId: { type: "string", maxLength: 81 } }, ["hostSource", "sessionId"], true),
];

function checkPrompt(id) {
  return [
    "请在当前新对话完成一次 Ag-Proxy 只读自检。CHECK_ID：" + id + "；仅使用本次校验工具，不读写项目文件、不联网、不改权限。",
    "1. 使用宿主列出的完整服务名（桌面插件通常为 antigravity-proxy-monitor_agp），不要截短、猜名或使用其他服务上的同名工具。调用该服务的 ag_proxy_report_progress，phase=started、checkId=" + id + "。",
    "2. 若宿主支持真正的子智能体，使用原生委派工具请一个子智能体心算 17+25，不读写项目文件、不联网，只向父会话返回结果。若工具不可用，注明后继续，不模拟委派。",
    "3. 调用同一服务器的 ag_proxy_get_subagents，checkId=" + id + "。区分工具已调用和是否观测到直接子会话；未知不是零。",
    "4. 调用 ag_proxy_report_progress，phase=completed、checkId=" + id + "。最后简述各步真实回执；遇到拒绝或错误如实报告，不自行重试或放宽权限。",
  ].join(" "); // 一次消息只发送一段，避免宿主输入框将换行识别成提交。
}

/** 不让模型设置宿主、会话或当前面板；自检用服务端回执和宿主发布的独立事件两路相互核对。 */
function createAssistantTools(opts = {}) {
  const projectionOpts = { home: opts.home, now: opts.now };
  const fail = (text) => ({ isError: true, content: [{ type: "text", text }] });
  const result = (structuredContent, text = "") => ({ content: text ? [{ type: "text", text }] : [], structuredContent });
  async function call(name, args = {}) {
    if (!tools.some((t) => t.name === name)) return null;
    const fields = tools.find((t) => t.name === name).inputSchema.properties;
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((k) => !Object.hasOwn(fields, k)) ||
        (args.checkId !== undefined && !activity.checkOk(args.checkId))) return fail("无效的工具参数");
    if (name === "monitor_get_session_activity") {
      if (args.hostSource !== "desktop" || typeof args.sessionId !== "string" || !/^[0-9a-z][0-9a-z_-]{5,80}$/i.test(args.sessionId)) return fail("缺少明确的桌面会话");
      return result({ activity: activity.readSessionActivity("desktop", args.sessionId, projectionOpts) });
    }
    if (name === "monitor_self_check") {
      const root = opts.pluginDir || __dirname;
      const hook = fileState(root, FILES.hook), handler = fileState(root, FILES.handler);
      const inspect = { mcp: "reachable", config: registrationState(root), rule: fileState(root, FILES.rule), hook: hook !== "installed" ? hook : handler,
        // 摘要桥状态枚举（不含路径或进程号）；来源未提供时为 unknown
        bridge: typeof opts.getBridgeState === "function" ? opts.getBridgeState() || "unknown" : "unknown" };
      if (args.action === "inspect") return result({ selfCheck: inspect });
      if (args.action === "begin" && !args.checkId) {
        const id = activity.beginCheck(projectionOpts);
        if (!id) return fail("自检状态存储不可用");
        return result({ selfCheck: { ...inspect, ...activity.checkStatus(id, projectionOpts), checkId: id, prompt: checkPrompt(id) } });
      }
      if (args.action === "status" && args.checkId) return result({ selfCheck: { ...inspect, ...activity.checkStatus(args.checkId, projectionOpts), checkId: args.checkId } });
      return fail("无效的自检操作");
    }
    if (name === "ag_proxy_report_progress") {
      if (!["started", "completed"].includes(args.phase)) return fail("无效的进度状态");
      if (args.checkId && !activity.recordReceipt(args.checkId, args.phase, projectionOpts)) return fail("自检编号已失效或不可用");
      return result({ phase: args.phase, accepted: true }, "已接收进度：" + args.phase + "。会话关联以宿主事件为准。");
    }
    // 只从同一父会话已核验的桌面来源返回有限元数据；或显式返回未知，不选最近活动会话。
    if (args.checkId && !activity.recordReceipt(args.checkId, "subagents", projectionOpts)) return fail("自检编号已失效或不可用");
    const checked = args.checkId && activity.checkStatus(args.checkId, projectionOpts);
    const sid = checked?.sessionId;
    const data = { observed: false, count: null, partial: true };
    if (sid && typeof opts.getHostMeta === "function") {
      try {
        const calls = (await opts.getHostMeta(sid))?.subagentCalls, age = (opts.now || Date.now)() - calls?.sampledAt;
        if (calls?.hostSource === "desktop" && calls.sessionId === sid && calls.partial === true && age >= 0 && age < SUBAGENT_CALLS_TTL_MS && Array.isArray(calls.rows)) {
          data.observed = true; data.count = calls.rows.length;
        }
      } catch { /* 监控来源断开不代表没有子智能体。 */ }
    }
    return result({ subagents: data }, data.observed ? "当前快照观测到的直接子会话数：" + data.count : "当前会话的直接子调用来源未知。");
  }
  return { tools, call };
}

module.exports = { createAssistantTools };
