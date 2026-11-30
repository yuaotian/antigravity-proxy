"use strict";

// 将纯渲染层注入一个最小 DOM：不启动宿主、不访问网络、不读取用户会话。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../../shared/monitor-core.js");
const { createT } = require("../media/i18n.js");
const source = fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8");

function mount(days) {
  let root, renders = 0;
  const all = (node) => !node || typeof node !== "object" ? [] : [node, ...node.children.flatMap(all)];
  const find = (name) => all(root).find((n) => n.props["data-f"] === name);
  const document = { documentElement: { lang: "zh-CN" }, querySelector: (sel) => find(sel.split('"')[1]), activeElement: null };
  function node(tag, props, ...children) {
    return { tag, props, children: children.flat(Infinity).filter((v) => v != null), textContent: props.text || "", tabIndex: props.tabindex,
      setAttribute(k, v) { this.props[k] = v; }, focus() { document.activeElement = this; this.props.on?.focus?.(); } };
  }
  const window = {};
  vm.runInNewContext(source, { window, document, requestAnimationFrame: (fn) => fn() });
  const rerender = () => { root = pages.builders.ov(); renders += 1; };
  const pages = window.AGPMonitorPages.create({ h: node, svgEl: node, Core, t: createT("zh-cn"),
    state: { usage: { available: true, daily: { days } } }, rerender, host: "ide", post() {} });
  const byClass = (name) => all(root).filter((n) => (n.props.class || "").split(" ").includes(name));
  rerender();
  return { find, byClass, document, rerender, get renders() { return renders; } };
}

function day(date, reqs, cost, partial = false) {
  const hourly = Array(24).fill(0);
  hourly[23] = reqs;
  return { date, tsMs: Date.parse(date + "T00:00:00Z"), has: reqs > 0, reqs, errors: 0, total: reqs, input: reqs, cache: 0,
    output: 0, cost, costPartial: partial, ...(reqs ? { hourly } : {}) };
}

test("小时图：零值也可悬停，末格可点按，键盘焦点与重绘后的选择一致", () => {
  const view = mount([day("2026-03-01", 0, null), day("2026-03-02", 3, 1)]);
  const bins = view.byClass("g-hour-bin"), readout = view.byClass("g-hour-readout")[0];
  assert.equal(bins.length, 24);
  assert.equal(bins.filter((n) => n.tabIndex === 0).length, 1);
  bins[0].props.on.pointerenter();
  assert.match(readout.textContent, /2026-03-02 本地 00:00–00:59 · 0 次请求/);
  bins[23].props.on.click();
  assert.match(readout.textContent, /23:00–23:59 · 3 次请求/);
  assert.equal(bins[23].props["aria-pressed"], "true");
  bins[23].props.on.keydown({ key: "ArrowLeft", preventDefault() {} });
  assert.equal(view.document.activeElement, bins[22]);
  assert.equal(bins[22].tabIndex, 0);
  assert.equal(bins[23].tabIndex, -1);
  assert.equal(view.renders, 1, "小时交互不应重绘整页面");
  view.rerender();
  assert.match(view.byClass("g-hour-readout")[0].textContent, /22:00–22:59/);
  view.find("d:2026-03-01").props.on.click();
  assert.equal(view.byClass("g-hour-bin").length, 0, "无记录日不造 24 根零柱");
  assert.equal(view.document.activeElement, view.find("d:2026-03-01"));
});

test("趋势只看末三十天，部分已计价和完全未知不混同，峰值可定位正确日期", () => {
  const days = Array.from({ length: 31 }, (_, i) => day("2026-03-" + String(i + 1).padStart(2, "0"), 0, null));
  days[0] = day(days[0].date, 20, 99);
  days[1] = day(days[1].date, 3, 5, true);
  days[2] = day(days[2].date, 1, null);
  const view = mount(days);
  view.find("m:cost").props.on.click();
  const stats = () => view.byClass("g-trend-stats")[0].children.map((pair) => pair.children[1].textContent);
  assert.deepEqual(stats().slice(0, 2), ["$5.00", "2"]);
  assert.match(view.find("d:2026-03-02").props.title, /仅统计已知值/);
  assert.match(view.find("d:2026-03-03").props.class, /g-no-value/);
  assert.doesNotMatch(view.find("d:2026-03-04").props.class, /g-no-value/);
  view.byClass("g-peak-link")[0].props.on.click();
  assert.equal(view.document.activeElement, view.find("d:2026-03-02"));
  days[1] = day(days[1].date, 3, null);
  view.rerender();
  assert.deepEqual(stats().slice(0, 2), ["—", "2"]);
  assert.equal(view.byClass("g-peak-link").length, 0);
});
