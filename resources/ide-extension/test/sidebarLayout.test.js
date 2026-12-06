"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { AnnouncementStore } = require("../../shared/announcement-core");

// 只实现本页用到的 DOM 操作；实际执行发布用脚本，不需要 Electron、浏览器或网络。
class El {
  constructor(tag) {
    this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {};
    this.events = {}; this.className = ""; this.hidden = false; this.disabled = false;
    this.classList = { toggle: (name, on) => {
      const classes = new Set(this.className.split(" ").filter(Boolean));
      if (on) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(" ");
    } };
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return (this.text || "") + this.children.map((c) => c.textContent).join(""); }
  setAttribute(key, value) { this.attrs[key] = String(value); if (key === "id") this.id = value; }
  getAttribute(key) { return this.attrs[key]; }
  append(...els) {
    for (let el of els) {
      if (!(el instanceof El)) { const s = String(el); el = new El("text"); el.textContent = s; }
      this.children.push(...(el.tag === "fragment" ? el.children : [el]));
    }
  }
  addEventListener(type, cb) { this.events[type] = cb; }
  // 与浏览器一致：批量替换子节点，不追加上一轮的会话列表。
  replaceChildren(...els) { this.textContent = ""; this.append(...els); }
  click() { if (!this.disabled) this.events.click?.({ target: this }); }
  focus() {}
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  querySelector(query) {
    for (const el of this.children) {
      if (query[0] === "#" ? el.id === query.slice(1) :
        query[0] === "." ? el.className.split(" ").includes(query.slice(1)) : el.tag === query) return el;
      const nested = el.querySelector(query); if (nested) return nested;
    }
    return null;
  }
  // monitor.js 重绘前后按 [data-scroll-key] 保存/恢复滚动位置：桩只需支持「按属性存在」与上面三种写法
  querySelectorAll(query) {
    const attr = /^\[([\w-]+)\]$/.exec(query)?.[1];
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        const hit = attr ? c.attrs[attr] !== undefined :
          query[0] === "#" ? c.id === query.slice(1) : query[0] === "." ? c.className.split(" ").includes(query.slice(1)) : c.tag === query;
        if (hit) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function mount(page, saved = null, host = "ide") {
  const app = new El("main"); app.dataset.host = host;
  const messages = [], window = new El("window");
  const document = {
    documentElement: new El("html"), getElementById: (id) => id === "app" ? app : app.querySelector("#" + id),
    createElement: (tag) => new El(tag), createElementNS: (_, tag) => new El(tag),
    createDocumentFragment: () => new El("fragment"), createTextNode: (s) => { const el = new El("text"); el.textContent = s; return el; },
  };
  const bridge = { postMessage: (m) => messages.push(m), getState: () => saved, setState: (s) => { saved = s; } };
  const source = fs.readFileSync(path.join(__dirname, "../media", page + ".js"), "utf8");
  vm.runInNewContext(source, { document, window, Node: El, Element: El, acquireVsCodeApi: () => bridge, setTimeout, clearTimeout });
  return { app, messages, saved: () => saved, send: (data) => window.events.message({ data }), find: (s) => app.querySelector(s) };
}

const published = Date.UTC(2026, 10, 20);
function announcement(ageMs, id = "first", trusted = true, publishedAtMs = published, offline = false) {
  const store = new AnnouncementStore({ now: () => published + ageMs });
  // 禁用认领存储读取，已检查时间故意设为「刚刚」，以暴露误用 lastCheckedAt 的行为。
  store.isClaimed = () => false;
  return store.buildViewModel({ cached: { trusted, claimKey: id, publishedAtMs }, lastCheckedAt: published + ageMs }, { offline });
}
const threeDays = 72 * 60 * 60 * 1000;

test("公告折叠以可信发布时间严格超过 72h 为界，离线缓存规则相同", () => {
  assert.equal(announcement(threeDays).defaultCollapsed, false);
  assert.equal(announcement(threeDays + 1).defaultCollapsed, true);
  assert.equal(announcement(threeDays + 1, "x", false).defaultCollapsed, false);
  assert.equal(announcement(threeDays + 1, "x", true, 0).defaultCollapsed, false);
  assert.equal(announcement(threeDays + 1, "x", true, published, true).defaultCollapsed, true);
});

for (const [page, toggle, update] of [["sidebar", "#sb-ann-toggle", "announcement"], ["monitor", "#ann-toggle", "announcementUpdate"]]) {
  test(page + "：旧公告手动展开后跨刷新/语言/重建保留，切到另一条恢复独立默认值", () => {
    let view = mount(page);
    const old = announcement(threeDays + 1);
    view.send({ type: "init", announcement: old });
    const expanded = () => view.find(toggle).getAttribute("aria-expanded");
    assert.equal(expanded(), "false");
    view.find(toggle).click();
    view.send({ type: update, announcement: old });
    view.send({ type: "lang", lang: "ru" });
    assert.equal(expanded(), "true");
    view = mount(page, view.saved());
    view.send({ type: "init", announcement: old });
    assert.equal(expanded(), "true");
    view.send({ type: update, announcement: announcement(threeDays + 1, "other") });
    assert.equal(expanded(), "false");
    view.send({ type: update, announcement: announcement(threeDays - 1, "fresh") });
    assert.equal(expanded(), "true");
  });
}

test("桌面完整监控继续只按既有手动偏好折叠，不采用 IDE 的历史公告规则", () => {
  const view = mount("monitor", { annCollapsed: false }, "desktop");
  view.send({ type: "init", announcement: announcement(threeDays + 1) });
  assert.equal(view.find("#ann-toggle").getAttribute("aria-expanded"), "true");
});

test("侧栏：公告在摘要上方，八个按钮后才是日志；折叠不生成日志 DOM，展开可读新行", () => {
  const view = mount("sidebar");
  view.send({ type: "init" });
  const cards = view.find(".sb-scroll").children;
  assert.equal(cards[0], view.find("#sb-ann-card"));
  assert.equal(cards[1], view.find(".mon-sb-card"));
  assert.equal(cards.at(-2), view.find(".actions"));
  assert.equal(cards.at(-2).children.length, 8);
  assert.equal(cards.at(-1), view.find(".logs-card"));
  const toggle = view.find("#log-toggle"), list = view.find("#logs-list");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  const line = { id: 1, ts: "10:30", level: "info", text: "offline sample" };
  view.send({ type: "logsAppend", lines: [line] });
  assert.equal(list.childElementCount, 0);
  toggle.click();
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.match(list.textContent, /offline sample/);
  assert.equal(view.find("#logs-body").hidden, false);
  toggle.click();
  assert.equal(view.find("#logs-body").hidden, true);
  view.find(".logs-card").querySelector(".mini").click();
  assert.equal(view.messages.at(-1).action, "openLogWindow");
});

test("窄侧栏按宿主与 ID 打开活跃会话，轮询不重复生成按钮", () => {
  const view = mount("sidebar");
  const row = { hostSource: "ide", sessionId: "active-01", shortId: "active-0" };
  const summary = { activeCount: 1, candidateCount: 2, activeSessions: [row] };
  view.send({ type: "init", monitorSummary: summary });
  const box = view.find("#mon-sb-active"), btn = box.querySelector("button");
  assert.equal(box.childElementCount, 1);
  btn.click();
  assert.equal(view.messages.at(-1).type, "openActiveSession");
  assert.equal(view.messages.at(-1).sessionId, row.sessionId);
  assert.equal(view.messages.at(-1).hostSource, row.hostSource);
  view.send({ type: "monitorSummary", summary });
  assert.equal(box.querySelector("button"), btn);
  view.send({ type: "monitorSummary", summary: { ...summary, activeCount: 0, activeSessions: [] } });
  assert.equal(box.childElementCount, 0);
});

test("日志：暂停状态下跨折叠、筛选、语言切换保持快照；继续时补齐增量", () => {
  const view = mount("sidebar");
  const line = (id, level) => ({ id, ts: "", level, text: "sample-" + id });
  view.send({ type: "init", logs: { lines: [line(1, "info"), line(2, "error")] } });
  view.find("#log-toggle").click();
  view.find("#log-pause").click();
  const level = view.find("#log-level"); level.value = "error"; level.events.change();
  view.find("#log-toggle").click();
  view.send({ type: "logsAppend", lines: [line(3, "error")] });
  view.send({ type: "lang", lang: "ru" });
  view.find("#log-toggle").click();
  const list = view.find("#logs-list");
  assert.match(list.textContent, /sample-2/);
  assert.doesNotMatch(list.textContent, /sample-[13]/);
  view.find("#log-pause").click();
  assert.match(list.textContent, /sample-3/);
  assert.doesNotMatch(list.textContent, /sample-1/);
});

test("桌面入口：增量状态只刷新卡片；检查中防连点，翻译启动已并入默认行为，入口改为 agy 临时代理终端", () => {
  const view = mount("sidebar");
  view.send({ type: "init", settings: { desktopClientInstalled: false, desktopMonitorState: "noClient" } });
  const main = view.find("#desktop-monitor-btn"), agy = view.find("#agy-term-btn");
  assert.equal(main.textContent, "client.hubDetect");
  // 原翻译启动按钮已移除；agy 终端不依赖桌面客户端，始终可点
  assert.equal(view.find("#i18n-launch-btn"), null);
  assert.equal(agy.disabled, false);
  assert.equal(agy.textContent, "agy.openTemp");
  for (const state of ["checking", "missing", "missingUnverified", "incomplete", "partialUnverified", "disabled", "ready", "copied", "conflict", "unknown"]) {
    view.send({ type: "settings", settings: { desktopMonitorState: state, desktopClientInstalled: true, desktopMonitorRevision: 3 } });
    assert.equal(view.find("#desktop-monitor-btn"), main);
    assert.equal(main.textContent, "client.hubDetect", "状态变化不再把只读按钮变为跨端写操作");
    assert.ok(require("../media/i18n").MESSAGES[view.find("#desktop-monitor-hint").textContent]);
    assert.equal(main.disabled, state === "checking");
  }
  main.click(); assert.equal(view.messages.at(-1).action, "refreshDesktopMonitor");
  agy.click(); assert.equal(view.messages.at(-1).action, "openAgyTerminal");
  // PowerShell 7 安装入口：不依赖桌面客户端，始终可点，点击只回传动作名
  const pwsh = view.find("#pwsh-install-btn");
  assert.equal(pwsh.disabled, false);
  assert.equal(pwsh.textContent, "pwsh.install");
  pwsh.click(); assert.equal(view.messages.at(-1).action, "installPwsh");
  // 宿主探测到 PowerShell 7 已安装：按钮显示「✅已安装」并禁用，再点击也不会发出安装动作
  view.send({ type: "settings", settings: { pwshInstalled: true, pwshPath: "C:/pwsh.exe" } });
  assert.equal(pwsh.textContent, "pwsh.installedBtn"); assert.equal(pwsh.disabled, true);
  const sent = view.messages.length; pwsh.click(); assert.equal(view.messages.length, sent);
  // 终端方式下拉：默认插件内终端，点击时随动作回传方式
  assert.ok(view.find("#agy-mode-sel"));
  agy.click(); assert.equal(view.messages.at(-1).action, "openAgyTerminal"); assert.equal(view.messages.at(-1).mode, "internal");
});
