"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../../shared/monitor-core.js");
const { createT } = require("../media/i18n.js");

const day = (back = 0) => {
  const d = new Date(); d.setDate(d.getDate() - back);
  return "" + d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
};
const chat = (extra = {}) => ({ sid: "session-1", gen: 1, title: "Chat title", model: "Model A", startMs: Date.now(), endMs: Date.now() + 100,
  ttftMs: 0, decodeMs: 100, input: 10, output: 5, cache: 0, error: false, ...extra });
const opt = (extra = {}) => ({ id: "0123456789abcdef", title: "Optimizer title", model: "Model B", at: Date.now(), endAt: Date.now() + 200,
  ms: 200, ok: true, status: 200, usage: { input: 10, output: 5, cache: 0 }, ...extra });

function harness() {
  const window = {};
  const document = { documentElement: { lang: "en" }, querySelector: () => null, querySelectorAll: () => [] };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8"), { window, document, Intl, Date });
  const h = (tag, props, ...kids) => ({ tag, props: props || {}, children: kids.flat(Infinity).filter((c) => c != null && c !== false) });
  const sent = [];
  let tree;
  const api = window.AGPMonitorPages.create({ host: "ide", h, svgEl: h, Core, t: createT("en"), state: { monitor: { bindState: "unbound" } },
    post: (msg) => sent.push(msg), rerender: () => { tree = api.builders.rq(); } });
  const render = () => { tree = api.builders.rq(); };
  const nodes = (predicate, node = tree) => node && typeof node === "object" ? (predicate(node) ? [node] : []).concat(...node.children.map((c) => nodes(predicate, c))) : [];
  const find = (key) => nodes((n) => n.props["data-f"] === key)[0];
  const click = (key) => { assert.ok(find(key), "缺少控件 " + key); find(key).props.on.click(); };
  const select = (key, value) => find(key).props.on.change({ target: { value } });
  const last = () => sent.filter((m) => m.type === "getRequestsDay").at(-1);
  const reply = (extra = {}) => api.applyRequestsDay({ date: last().date, requestId: last().requestId, chat: { rows: [] }, opt: [],
    days: [{ date: day(), count: 0, complete: true }, { date: day(1), count: 3, complete: true }], daysPartial: false, ...extra });
  render();
  return { api, sent, last, reply, find, click, select, nodes, text: () => JSON.stringify(tree), rows: () => nodes((n) => n.tag === "tr" && n.props["data-f"]) };
}

test("全部请求默认无需绑定；成功筛选保留聊天，标题搜索和筛选不留下旧服务端子集", () => {
  const p = harness();
  assert.equal(p.api.requestsAll(), true);
  assert.equal(p.last().date, day());
  p.reply({ chat: { rows: [chat(), chat({ gen: 2, error: true })] }, opt: [opt()] });
  assert.equal(p.rows().length, 3);
  p.select("rqall:ok", "ok");
  assert.equal(p.rows().length, 2);
  assert.ok(p.rows().some((n) => n.props["data-f"] === "rq:row:session-1:1"));
  p.select("rqall:ok", "err");
  assert.equal(p.rows().length, 1);
  p.select("rqall:ok", "");
  p.find("rqall:q").props.on.input({ target: { value: "optimizer title" } });
  assert.equal(p.rows().length, 1);
  assert.equal(p.rows()[0].props["data-f"], "rq:row:0123456789abcdef");
  p.click("rq:clear");
  assert.equal(p.rows().length, 3);
  assert.equal(p.sent.filter((m) => m.type === "getRequestsDay").length, 1);
});

test("首次今天确实为空才回退；30 天日历手选空日后刷新和筛选均不跳日", () => {
  const p = harness();
  p.reply();
  assert.equal(p.last().date, day(1));
  p.reply({ chat: { rows: [chat()] } });
  assert.match(p.text(), /No requests today/);
  p.click("rq:calendar");
  assert.equal(p.nodes((n) => String(n.props["data-f"] || "").startsWith("rq:day:")).length, 30);
  p.click("rq:day:" + day());
  assert.equal(p.last().date, day());
  const before = p.sent.length;
  p.reply();
  assert.equal(p.sent.length, before);
  assert.equal(p.rows().length, 0);
  assert.doesNotMatch(p.text(), /No requests today/);
  p.click("rq:reload");
  p.reply();
  assert.equal(p.last().date, day());
  p.select("rqall:ok", "ok");
  assert.equal(p.last().date, day());
});

test("取数失败、索引受限和未知来源均不当作当天为空；同日迟到回包丢弃", () => {
  for (const extra of [{ chat: null }, { opt: null }, { daysPartial: true }, { chat: { rows: [], truncated: true } }]) {
    const p = harness();
    p.reply(extra);
    assert.equal(p.sent.length, 1);
    assert.equal(p.last().date, day());
    p.click("rq:reload"); p.reply();
    assert.equal(p.sent.length, 2, "第一次失败后刷新不再触发自动选日");
  }
  const p = harness();
  p.reply({ chat: { rows: [chat()] } });
  p.click("rq:reload");
  const stale = p.last();
  p.click("rq:reload");
  p.reply({ chat: { rows: [chat({ model: "Fresh model" })] } });
  p.api.applyRequestsDay({ ...stale, chat: { rows: [chat({ model: "Stale model" })] }, opt: [], days: [] });
  assert.match(p.text(), /Fresh model/);
  assert.doesNotMatch(p.text(), /Stale model/);
});

test("正文到期继续显示元数据，旧记录不取正文；缺失详情不无限加载，错日期回包被忽略", () => {
  const p = harness();
  p.reply({ opt: [opt({ bodyAvailable: false, req: { systemChars: 7 }, res: { chars: 8, text: "PRIVATE-BODY" } })] });
  p.click("rq:row:0123456789abcdef");
  assert.equal(p.sent.some((m) => m.type === "getRequestLogItem"), false);
  assert.match(p.text(), /body expired/i);
  assert.equal(p.find("rq:tab:dialog").props.disabled, true);
  assert.doesNotMatch(p.text(), /PRIVATE-BODY/);
  p.click("rq:copyitem");
  assert.equal(p.sent.at(-1).type, "copy");
  assert.doesNotMatch(p.sent.at(-1).text, /PRIVATE-BODY/);
  p.click("rq:close");
  p.reply({ opt: [opt({ bodyAvailable: true })] });
  p.click("rq:row:0123456789abcdef");
  assert.equal(p.sent.at(-1).type, "getRequestLogItem");
  p.api.applyRequestItem({ id: "0123456789abcdef", date: day(1), item: { model: "Wrong date" } });
  assert.doesNotMatch(p.text(), /Wrong date/);
  p.api.applyRequestItem({ id: "0123456789abcdef", date: day(), item: null });
  assert.match(p.text(), /body expired/i);
});

test("会话定向入口保留当前会话模式；历史未采集与实测零计数分开", () => {
  const p = harness();
  p.reply({ chat: { rows: [chat()] }, days: [{ date: day(), count: 1, complete: true }, { date: day(1), count: 0, complete: true }, { date: day(2), count: 0, complete: false }] });
  p.click("rq:calendar");
  assert.doesNotMatch(p.find("rq:day:" + day(1)).props.class, /g-no-value/);
  assert.match(p.find("rq:day:" + day(2)).props.class, /g-no-value/);
  p.api.openRqMode(false, false);
  assert.equal(p.api.requestsAll(), false);
});

test("只取到一个来源时照常列出可用记录，并说明缺了哪类；两类都缺才显示无来源", () => {
  const p = harness();
  p.reply({ chat: null, opt: [opt()] });
  assert.equal(p.rows().length, 1);
  assert.match(p.text(), /Chat requests are unavailable/);
  assert.doesNotMatch(p.text(), /Optimizer records are unavailable/);
  p.click("rq:reload");
  p.reply({ chat: { rows: [chat()] }, opt: null });
  assert.equal(p.rows().length, 1);
  assert.match(p.text(), /Optimizer records are unavailable/);
  p.click("rq:reload");
  p.reply({ chat: null, opt: null });
  assert.equal(p.rows().length, 0);
  assert.doesNotMatch(p.text(), /are unavailable right now/, "两类都缺时只用「无来源」空态，不叠加部分来源说明");
});
