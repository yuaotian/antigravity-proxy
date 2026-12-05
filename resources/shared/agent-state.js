// @ts-check
"use strict";

/**
 * 从语言服务器读取会话内容（用户输入与助手最终回复）。
 *
 * 背景：本地会话库（SQLite）只保存轨迹，不保存助手最终回复；聊天页通过
 * Connect 协议调用 `StreamAgentStateUpdates` 拿到 trajectory steps，其中
 * `plannerResponse.response` 就是助手最终可见回复，`userInput.items[].text` 是用户输入。
 *
 * 这里用同一份本地服务做只读查询：
 * - 只连 127.0.0.1 的 httpsPort，TLS 证书是本机自签，因此仅对回环关闭校验；
 * - Connect server-streaming：请求体是 5 字节信封（flag + 大端长度）+ JSON，
 *   响应同样按信封分帧；只读第一帧立即断开，不建立长连接；
 * - 只取消息文本，不落盘、不缓存、不写日志。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const crypto = require("crypto");

const MAX_BYTES = 4 * 1024 * 1024; // 第一帧上限，超出视为异常
const MAX_TEXT = 8000; // 单条消息字符上限
const DEFAULT_STEPS = 200;
const DEFAULT_TIMEOUT = 6000;

/** pid 是否仍存活（用于跳过已退出的语言服务器登记） */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 各宿主的语言服务器登记目录 */
function hubDirs(home, hostSource) {
  const base = path.join(home || os.homedir(), ".gemini");
  const map = {
    desktop: path.join(base, "antigravity", "daemon"),
    ide: path.join(base, "antigravity-ide", "daemon"),
    cli: path.join(base, "antigravity-cli", "daemon"),
  };
  if (hostSource && map[hostSource]) return [map[hostSource]];
  return [map.desktop, map.ide, map.cli];
}

/**
 * 读取并筛选可用的 hub 登记（只接受回环 https 与 csrf）。
 * @param {string} home @param {string} [hostSource]
 */
function listHubs(home, hostSource) {
  const out = [];
  for (const dir of hubDirs(home, hostSource)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!/^hub_\d+\.json$/.test(n)) continue;
      try {
        const file = path.join(dir, n);
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        const j = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!j || !Number.isInteger(j.pid) || !isPidAlive(j.pid)) continue;
        if (!Number.isInteger(j.httpsPort) || j.httpsPort <= 0 || j.httpsPort >= 65536) continue;
        if (typeof j.csrfToken !== "string" || !j.csrfToken) continue;
        out.push({ pid: j.pid, httpsPort: j.httpsPort, httpPort: j.httpPort, csrfToken: j.csrfToken, mtimeMs: st.mtimeMs });
      } catch { /* 写入中或损坏的登记跳过 */ }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 从候选里挑最新的一个；没有时返回 null */
function pickHub(hubs) {
  return Array.isArray(hubs) && hubs.length ? hubs[0] : null;
}

/**
 * 解析 Connect 分帧：返回第一条完整消息。
 * @param {Buffer} buf
 */
function firstEnvelope(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return null;
  const len = buf.readUInt32BE(1);
  if (len <= 0 || len > MAX_BYTES || buf.length < 5 + len) return null;
  try { return JSON.parse(buf.subarray(5, 5 + len).toString("utf8")); } catch { return null; }
}

/** 文本限长并标记截断 */
function clip(text) {
  const s = typeof text === "string" ? text : "";
  return s.length > MAX_TEXT ? { text: s.slice(0, MAX_TEXT), truncated: true } : { text: s, truncated: false };
}

/**
 * 从一帧 StreamAgentStateUpdates 响应里提取消息（纯函数，便于单测）。
 * 只保留用户输入与助手最终回复；思考内容附在助手消息上。
 * @param {any} frame
 */
function extractMessages(frame) {
  const steps = frame?.update?.mainTrajectoryUpdate?.stepsUpdate?.steps;
  if (!Array.isArray(steps)) return [];
  const out = [];
  for (const s of steps) {
    const type = String(s?.type || "");
    const at = s?.metadata?.finishedGeneratingAt || s?.metadata?.createdAt || null;
    if (type === "CORTEX_STEP_TYPE_USER_INPUT") {
      const items = s?.userInput?.items;
      if (!Array.isArray(items)) continue;
      const text = items.map((x) => (typeof x?.text === "string" ? x.text : "")).filter(Boolean).join("\n\n");
      if (!text.trim()) continue;
      const c = clip(text);
      out.push({ role: "user", at, text: c.text, truncated: c.truncated });
      continue;
    }
    if (type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      const p = s?.plannerResponse;
      const text = typeof p?.response === "string" ? p.response : "";
      const thinking = typeof p?.thinking === "string" ? p.thinking : "";
      if (!text.trim() && !thinking.trim()) continue;
      const c = clip(text);
      const th = clip(thinking);
      out.push({ role: "assistant", at, text: c.text, truncated: c.truncated, thinking: th.text, thinkingTruncated: th.truncated });
    }
  }
  // 按时间升序；没有时间的排在前面，保持稳定
  return out.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : 0;
    const tb = b.at ? Date.parse(b.at) : 0;
    return ta - tb;
  });
}

/**
 * 请求语言服务器的会话状态第一页。
 * @param {{ home?: string, hostSource?: string, conversationId: string, maxSteps?: number, timeoutMs?: number, hub?: any }} opts
 */
function fetchAgentState(opts) {
  const home = opts.home || os.homedir();
  const conversationId = String(opts.conversationId || "");
  if (!/^[a-f0-9-]{8,64}$/i.test(conversationId)) return Promise.resolve({ ok: false, reason: "invalidId" });
  const hub = opts.hub || pickHub(listHubs(home, opts.hostSource));
  if (!hub) return Promise.resolve({ ok: false, reason: "noHub" });
  const maxSteps = Math.max(-500, Math.min(-20, Number(opts.maxSteps) || -DEFAULT_STEPS));
  const body = JSON.stringify({
    conversationId,
    subscriberId: crypto.randomUUID(),
    initialStepsPageBounds: { startIndex: maxSteps },
    trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
    initialGeneratorMetadatasPageBounds: { startIndex: -1 },
    initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 },
    disableRehydration: true,
  });
  const payload = Buffer.from(body, "utf8");
  const head = Buffer.alloc(5);
  head[0] = 0;
  head.writeUInt32BE(payload.length, 1);
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    const req = https.request({
      host: "127.0.0.1",
      port: hub.httpsPort,
      path: "/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates",
      method: "POST",
      rejectUnauthorized: false, // 仅回环自签证书
      headers: {
        "content-type": "application/connect+json",
        "x-codeium-csrf-token": hub.csrfToken,
        "content-length": head.length + payload.length,
      },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); finish({ ok: false, reason: "http" + (res.statusCode || 0) }); req.destroy(); return; }
      res.on("data", (chunk) => {
        if (settled) return;
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_BYTES * 2) { finish({ ok: false, reason: "tooLarge" }); req.destroy(); return; }
        const frame = firstEnvelope(buf);
        if (!frame) return;
        const messages = extractMessages(frame);
        finish({ ok: true, messages, sampledAt: Date.now() });
        req.destroy();
      });
      res.on("end", () => { if (!settled) finish({ ok: false, reason: "empty" }); });
      res.on("error", () => { if (!settled) finish({ ok: false, reason: "net" }); });
    });
    req.on("error", () => finish({ ok: false, reason: "net" }));
    req.setTimeout(Number(opts.timeoutMs) || DEFAULT_TIMEOUT, () => { finish({ ok: false, reason: "timeout" }); req.destroy(); });
    req.write(head);
    req.write(payload);
    req.end();
  });
}

/**
 * 把消息匹配到某一轮：以「本轮用户输入」到下一条用户输入为边界，取边界内最后一条有正文的助手回复
 * （一轮里可能有多条进行中的短回复，最终回复是最后一条）。边界内没有时退回与 endMs 最接近的一条。
 * 纯函数，便于单测。
 * @param {{ role: string, at?: string|null, text?: string }[]} messages
 * @param {number} startMs
 * @param {number} endMs
 */
function matchTurn(messages, startMs, endMs) {
  const list = Array.isArray(messages) ? messages : [];
  const at = (m) => (m && m.at ? Date.parse(m.at) : NaN);
  const users = list.filter((m) => m && m.role === "user" && Number.isFinite(at(m))).sort((a, b) => at(a) - at(b));
  const replies = list.filter((m) => m && m.role === "assistant" && typeof m.text === "string" && m.text.trim() && Number.isFinite(at(m))).sort((a, b) => at(a) - at(b));
  const start = Number.isFinite(startMs) ? startMs : NaN;
  const end = Number.isFinite(endMs) ? endMs : start;
  // 本轮用户输入：startMs 之前最近一条（容忍 60 秒时钟差）；找不到时退回 startMs 之后最近一条
  let user = null;
  for (const u of users) if (at(u) <= start + 60000) user = u;
  if (!user && Number.isFinite(start)) user = users.find((u) => at(u) >= start - 60000) || null;
  // 边界：下一条用户输入；没有用户输入时不设上界，只用时间窗兜底
  let nextAt = Infinity;
  if (user) {
    const after = users.find((u) => at(u) > at(user));
    if (after) nextAt = at(after);
  }
  const from = user ? at(user) - 2000 : start - 60000;
  const to = Math.min(nextAt, end + 10 * 60 * 1000);
  const within = replies.filter((r) => at(r) >= from && at(r) < to);
  let reply = null;
  if (within.length) {
    reply = within[within.length - 1];
  } else if (Number.isFinite(end)) {
    // 边界内没有正文时，退回与 endMs 最接近、且不超过 10 分钟的一条
    let best = Infinity;
    for (const r of replies) {
      if (user && at(r) < from) continue;
      const d = Math.abs(at(r) - end);
      if (d < best && d <= 10 * 60 * 1000) { best = d; reply = r; }
    }
  }
  return { user, reply };
}

module.exports = { fetchAgentState, extractMessages, firstEnvelope, listHubs, pickHub, clip, matchTurn, MAX_TEXT };
