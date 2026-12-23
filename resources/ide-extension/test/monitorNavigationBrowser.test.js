"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// 真实浏览器为显式验收项，不让普通 Node 单测依赖浏览器或 Python；不使用系统剪贴板或真实宿主。
function fakeHost() {
  window.sent = [];
  window.prefs = {};
  window.AGPMonitorHost = { hostType: "ide", postMessage: (msg) => window.sent.push(msg), onMessage: (cb) => { window.receive = cb; },
    getState: () => window.prefs, setState: (value) => { window.prefs = value; } };
}

function smoke() {
  const verdict = document.getElementById("verdict");
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  try {
    const q = (sel) => document.querySelector(sel);
    const tab = () => q(".g-rail [aria-current=page]").dataset.v;
    const candidate = (id, status) => ({ hostSource: "ide", sessionId: id, shortId: id.slice(-3), key: "ide:" + id, status });
    const a = candidate("11111111-1111-4111-8111-111111111111", "active");
    const b = candidate("22222222-2222-4222-8222-222222222222", "idle");
    const candidates = [a, b];
    const marker = "SYNTHETIC-NOT-FOR-DISPLAY";
    const requests = ["ok", "error", "warn", "error"].map((status, i) => ({ status, id: "r" + i, model: "TestModel", label: "Request " + i,
      inputTokens: 42, outputTokens: 19, cacheReadTokens: 3, latencyMs: 200, userText: marker, errorMessage: marker, responseBody: marker }));
    const monitor = (bound, snapshotKey, list = candidates) => ({ candidates: list, bindState: bound ? "bound" : "unbound", bound,
      snapshot: snapshotKey ? { key: snapshotKey, requests } : null });
    const update = (mon) => window.receive({ type: "monitorUpdate", monitor: mon });
    window.receive({ type: "init", monitor: monitor(null, null), lang: "en" });
    check(!q('.g-rail [data-v="er"]'), "错误 tab 应已删除");
    q('.g-rail [data-v="sd"]').click();
    check(document.querySelectorAll(".g-session-link").length === 1, "侧栏不应出现非活跃会话");
    q(".g-session-link").click();
    const pick = window.sent.at(-1);
    check(pick.type === "selectSession" && pick.sessionId === a.sessionId && pick.hostSource === "ide" && pick.showRequests === true, "绑定意图错误");
    check(tab() === "sd", "仅点击不应跳转");
    update(monitor(b, b.key)); check(tab() === "sd", "其他会话回包不应跳转");
    update(monitor(a, b.key)); check(tab() === "sd", "绑定目标与快照不一致不应跳转");
    q(".g-session-link").click();
    update(monitor(a, a.key, [{ ...a, status: "idle" }, b])); check(tab() === "sd", "等待过程中结束的会话不应跳转");
    update(monitor(null, null)); q(".g-session-link").click();
    update(monitor(a, a.key)); check(tab() === "rq", "只有匹配的活跃会话和快照才进入请求页");
    check(document.querySelectorAll("tbody tr").length === 4, "合并前后请求总数应一致");
    const filter = q('[data-f="rq:rs"]'); filter.value = "err"; filter.dispatchEvent(new Event("change"));
    check(document.querySelectorAll("tbody tr").length === 2 && document.querySelectorAll("tbody details").length === 2, "错误筛选应保留恰好两项 error");
    q('[data-f="rq:detail:r1"]').click();
    check(q("details.g-request-error").open, "错误详情可展开");
    q('[data-f="rq:copy:r1"]').click();
    const copy = window.sent.at(-1), t = window.AGPI18n.createT("en");
    const expected = ["ID: r1", t("mon.model") + ": TestModel", t("mon.inputTokens") + ": 42", t("mon.outputTokens") + ": 19",
      t("mon.cacheRead") + ": 3", t("mon.g.rqThLat") + ": " + window.AGPMonitorCore.formatMs(200)].join("\n");
    check(copy.type === "copy" && copy.text === expected && !q(".g-view").textContent.includes(marker), "仅应复制 ID、模型和数值字段");
    // 「全部请求·按天」不需要会话绑定：聊天元数据与语义优化摘要合并，详情按需向宿主取
    q('[data-f="rq:mode:all"]').click();
    const d = new Date();
    const day = "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
    const t0 = Date.now();
    window.receive({ type: "requestsDayUpdate", date: day,
      chat: { rows: [{ sid: "s1", gen: 1, model: "ChatModel", startMs: t0, endMs: t0 + 900, ttftMs: 200, decodeMs: 700, input: 11, cache: 2, output: 6, error: false }] },
      opt: [{ id: "o1", at: t0 + 5, endAt: t0 + 605, ms: 600, sid: "", kind: "optimize", provider: "openai", model: "OptModel", protocol: "openai",
        host: "api.example", status: 200, ok: true, err: "", req: { systemChars: 9, messages: 1, bodyChars: 80 },
        res: { chars: 12, truncated: false, text: "OPT-RESPONSE", sse: { events: 3, firstAt: t0 + 50, lastAt: t0 + 600, done: true } },
        usage: { input: 10, cache: 0, output: 5 }, conv: "", turn: 0 }],
      days: [{ date: day, count: 2 }] });
    check(document.querySelectorAll(".g-rq-wrap tbody tr").length === 2, "按天模式应合并聊天与语义优化各一条");
    q('[data-f="rq:row:o1"]').click();
    check(window.sent.at(-1).type === "getRequestLogItem", "点开语义优化行应取单条详情");
    window.receive({ type: "requestItemUpdate", date: day, id: "o1", item: {
      id: "o1", at: t0 + 5, endAt: t0 + 605, ms: 600, model: "OptModel", provider: "openai", protocol: "openai", host: "api.example", status: 200, ok: true, err: "",
      sid: "", conv: "", turn: 0, req: { system: "SYS", messages: [{ role: "user", content: "hello" }] },
      res: { text: "OPT-RESPONSE", truncated: false, sse: { events: 3, firstAt: t0 + 50, lastAt: t0 + 600, done: true } },
      usage: { input: 10, cache: 0, output: 5 } } });
    check(q(".g-rq-drawer").textContent.includes("OptModel"), "详情抽屉应显示模型");
    q('[data-f="rq:tab:dialog"]').click();
    check(q(".g-rq-drawer").textContent.includes("OPT-RESPONSE") && q(".g-rq-drawer").textContent.includes("hello"), "对话页签应显示请求消息与响应");
    q('[data-f="rq:close"]').click();
    const sentBeforeOpen = window.sent.length;
    q('[data-f="rq:row:s1:1"]').click();
    check(q(".g-rq-drawer").textContent.includes("ChatModel") && q(".g-rq-drawer").textContent.includes(t("mon.g.rqChatNoBody")), "聊天行只说明元数据原因");
    // 单轮轨迹默认开启：打开聊天行即向宿主取数，回包后展示用户输入与工具调用；可随时关闭
    check(q('[data-f="rq:trtoggle"]').checked, "轨迹默认开启");
    check(window.sent.slice(sentBeforeOpen).some((m) => m.type === "getChatTurn" && m.gen === 1), "打开聊天行即请求单轮轨迹");
    window.receive({ type: "chatTurnUpdate", sessionId: "s1", gen: 1, item: {
      gen: 1, user: { text: "USER-TRACE-TEXT", truncated: false },
      steps: [{ idx: 2, type: 15, name: "view_file", args: '{"p":1}', thought: "THINK-TRACE", status: "", result: null, error: null }], count: 1 } });
    check(q(".g-rq-drawer").textContent.includes("USER-TRACE-TEXT") && q(".g-rq-drawer").textContent.includes("view_file") && q(".g-rq-drawer").textContent.includes("THINK-TRACE"), "轨迹内容应渲染");
    q('[data-f="rq:trtoggle"]').click();
    check(!q(".g-rq-drawer").textContent.includes("USER-TRACE-TEXT"), "取消勾选后收起轨迹内容");
    const sentBeforeReopen = window.sent.length;
    q('[data-f="rq:trtoggle"]').click();
    check(window.sent.slice(sentBeforeReopen).some((m) => m.type === "getChatTurn"), "再次勾选重新取数");
    // 语言服务器会话内容：同样默认请求，按时间匹配本轮用户输入与助手回复
    check(window.sent.some((m) => m.type === "getAgentState" && m.sessionId === "s1"), "打开聊天行即请求会话内容");
    window.receive({ type: "agentStateUpdate", sessionId: "s1", state: { ok: true,
      user: { text: "USER-LS-TEXT", truncated: false },
      reply: { text: "REPLY-LS-TEXT", thinking: "THINK-LS", truncated: false }, sampledAt: 1 } });
    check(q(".g-rq-drawer").textContent.includes("USER-LS-TEXT") && q(".g-rq-drawer").textContent.includes("REPLY-LS-TEXT"), "会话内容应渲染（含助手回复）");
    // 账号页：归档账号只读展示
    q('.g-rail [data-v="ac"]').click();
    window.receive({ type: "accountArchiveUpdate", archive: [{ id: "0123456789abcdef", name: "甲", email: "a***@e.com", plan: { id: "g1-pro" }, lastSeenAt: Date.now(), groups: [{ id: "gemini", five: { frac: 0.4, resetMs: null }, week: { frac: 0.8, resetMs: null } }] }] });
    check(document.body.textContent.includes("a***@e.com"), "账号页应显示归档账号（脱敏邮箱）");
    const account = { id: "0123456789abcdef", name: "Account A", email: "a@e.com", plan: { id: "g1-pro-tier", upgradeText: "Upgrade to Ultra" },
      status: "live", sampledAt: Date.now(), groups: [{ id: "gemini", week: { frac: 0, resetMs: null } }, { id: "3p", week: { frac: 0.64, resetMs: null } }] };
    update(monitor(null, null));
    window.receive({ type: "hostMetaUpdate", hostSource: "", sessionId: "", hostMeta: { account, accounts: [account], quota: { status: "live", groups: account.groups } } });
    check(document.querySelectorAll(".g-account-card").length === 1, "同一账号的实时与历史快照应合并");
    check(q(".g-account-card").textContent.includes("0%") && q(".g-account-card").textContent.includes("64%"), "周额度保留实测 0 且不读月积分");
    check(q('.g-account-card[data-tier="pro"] .g-account-badge')?.textContent === "PRO", "升级文案不得把 Pro 标成 Ultra");
    window.receive({ type: "hostMetaUpdate", hostSource: "", sessionId: "", hostMeta: null });
    window.receive({ type: "accountArchiveUpdate", ok: false, archive: null });
    check(document.querySelectorAll(".g-account-card").length === 1 && document.body.textContent.includes("Account A"), "刷新失败和解绑不得清空账号快照");
    check(window.prefs.page === "ac" && !JSON.stringify(window.prefs).includes("a@e.com"), "页面位置应持久化，账号数据不得进入 Webview 偏好");
    verdict.textContent = "导航、错误筛选、复制白名单、按天请求、单轮轨迹与账号档案已验证";
    verdict.dataset.result = "pass";
  } catch (err) { verdict.textContent = err.message; verdict.dataset.result = "fail"; }
}

test("Chromium 离线：完整监控面板只在绑定确认后跳转，请求页合并错误并仅复制白名单字段", { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const tempRoot = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, "agp-monitor-browser-"));
  try {
    const script = (s) => '<script nonce="fixture">' + s.replace(/<\/script/gi, "<\\/script") + "</script>";
    const scripts = ["../media/i18n.js", "../../shared/account-core.js", "../../shared/monitor-core.js", "../media/monitor-pages.js", "../media/monitor.js"];
    const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-fixture\'"><main id="app" data-host="ide"></main><output id="verdict"></output>'
      + script("(" + fakeHost + ")()") + scripts.map((f) => script(fs.readFileSync(path.resolve(__dirname, f), "utf8"))).join("") + script("(" + smoke + ")()");
    const file = path.join(dir, "fixture.html"); fs.writeFileSync(file, html);
    const out = spawnSync(process.env.AGP_TEST_CHROMIUM, ["--headless", "--disable-background-networking", "--disable-extensions", "--no-first-run",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + path.join(dir, "profile"), "--dump-dom", pathToFileURL(file).href],
      { windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    if (out.error) throw out.error;
    assert.equal(out.status, 0, (out.stderr || "").slice(-500));
    const result = out.stdout.match(/<output id="verdict"([^>]*)>([^<]*)<\/output>/);
    assert.ok(result && result[1].includes('data-result="pass"'), result ? result[2] || "浏览器未执行验收" : "浏览器未返回结果");
  } finally {
    // 只删除本次独立创建的临时配置目录。
    if (path.dirname(path.resolve(dir)) === tempRoot && path.basename(dir).startsWith("agp-monitor-browser-")) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
