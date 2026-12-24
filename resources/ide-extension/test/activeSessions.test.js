"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// 注入脚本没有模块导出；在隔离环境中直接验证原投影函数，不访问宿主、用户会话或数据桥。
const page = fs.readFileSync(path.resolve(__dirname, "../media/summary-page.js"), "utf8");
const projection = page.slice(page.indexOf("  function activityProjectId("), page.indexOf("  const activeText ="));
const { projectActivities, activityGroups } = vm.runInNewContext(projection + "\n({projectActivities, activityGroups})", {
  ID_RE: /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/,
});
const start = 1700000000000;
const run = { source: 18, status: 2, stepCount: 10, lastUserInputTime: { seconds: BigInt(start / 1000) } };
function observe(summaries, opts = {}) {
  return projectActivities({ trajectorySummaries: { summaries, ...opts.local }, newConvoWorkspace: opts.pending },
    opts.projects, opts.previous || new Map(), opts.current || "", start + (opts.ms || 0), opts.healthy !== false, !!opts.resumed);
}

test("只显示当前窗口明确的桌面主会话，排除外部、归档、隐藏、子任务和待创建项目歧义", () => {
  const projects = new Map([["old", { archived: true }], ["A", { archived: false, name: "repo" }], ["B", { archived: false, name: "repo" }]]);
  const rows = observe({
    main01: { ...run, trajectoryMetadata: { projectId: "A" }, annotations: { title: "Title" } },
    main02: { ...run, trajectoryMetadata: { projectId: "B" }, get summary() { throw Error("不能读取首条输入"); } },
    main03: { ...run, trajectoryMetadata: { workspaceUris: ["file:///D:/Private/repo", "file:///D:/other"] }, annotations: { title: "D:/Private/repo" } },
    hidden: { ...run, trajectoryMetadata: { sourceMetadata: { hideFromConversationList: true } } },
    forked: { ...run, trajectoryMetadata: { isBattleModeFork: true } },
    sub001: { ...run, trajectoryMetadata: { parentConversationId: "main01", subagentSpec: {} } },
    side01: { ...run, trajectoryType: 22 },
    commit: { ...run, trajectoryType: 23 },
    ide001: { ...run, source: 1 },
    cli001: { ...run, source: 17 },
    closed: { ...run, annotations: { archived: true } },
    old001: { ...run, trajectoryMetadata: { projectId: "old" } },
    orphan: { ...run, trajectoryMetadata: { projectId: "missing" } },
    new001: run,
    MAIN01: run,
    history: { ...run, status: 1, latestExecutorTerminationReason: 1 },
  }, { projects, pending: { projectIdsByCascadeId: { new001: "old" } }, local: { externalSummaries: { ext001: run } } });
  assert.deepEqual([...rows.keys()], ["main01", "main02", "main03"]);
  assert.equal(activityGroups(rows, false).length, 3);
  assert.equal(rows.get("main01").title, "Title");
  assert.equal(rows.get("main02").title, "main02");
  assert.equal(rows.get("main03").title, "main03");
  assert.equal(rows.get("main03").name, "repo");
});

test("静默边界以事件为准：轮询不续时、步数变化续时、断桥及隐藏恢复不补算", () => {
  let previous;
  const read = (ms, row = run, opts = {}) => {
    previous = observe({ main01: row }, { previous, ms, ...opts });
    return previous.get("main01");
  };
  for (const [ms, status] of [[119999, "run"], [120000, "warn"], [299999, "warn"], [300000, "long"]]) {
    assert.equal(read(ms).status, status);
    assert.equal(previous.get("main01").lastActiveAt, start);
  }
  const next = { ...run, stepCount: 11 };
  assert.equal(read(300001, next).lastActiveAt, start + 300001);
  assert.equal(read(315000, next, { healthy: false }).status, "down");
  assert.equal(read(999000, next).status, "run");
  assert.equal(read(1119000, next).status, "warn");
  assert.equal(read(1500000, next, { resumed: true }).status, "run");
  assert.equal(observe({ main01: { source: 18, status: 4 } }, { ms: 600000 }).get("main01").lastActiveAt, null);
});

test("明确终态才记失败；等待只看标志，取消中、后台任务和请求错误互不混淆", () => {
  const previous = observe({ failed: run, halted: run, cancel: run, retry1: run, quiet1: run, wait01: run, wait02: run });
  const rows = observe({
    failed: { ...run, status: 1, latestExecutorTerminationReason: 1 },
    halted: { ...run, status: 1, latestExecutorTerminationReason: 2 },
    cancel: { ...run, status: 3, waitingSteps: [{}] },
    retry1: { ...run, status: 1, notFullyIdle: true, latestExecutorTerminationReason: 1, lastStepError: {} },
    quiet1: run,
    wait01: { ...run, waitingSteps: [{ get step() { throw Error("不能读取步骤正文"); } }] },
    wait02: run,
    child1: { ...run, trajectoryMetadata: { parentConversationId: "wait02", subagentSpec: {} }, waitingSteps: [{}] },
  }, { previous, ms: 300000, local: { indexes: { byParent: { wait02: { child1: true } } } } });
  assert.equal(rows.get("halted").status, "stopped");
  assert.equal(rows.get("cancel").status, "stopped");
  assert.equal(rows.get("retry1").status, "run");
  assert.equal(rows.has("child1"), false);
  assert.deepEqual(Array.from(activityGroups(rows, true)[0][1], (x) => x.status), ["fail", "wait", "wait", "long"]);
  assert.equal(activityGroups(rows, false).flatMap(([, list]) => list).length, rows.size);
});

test("已观察回合结束保留 120 秒，重启清空终态；离线后空闲不补造结束", () => {
  const previous = observe({ main01: run });
  const idle = { main01: { ...run, status: 1 } };
  const finished = observe(idle, { previous, ms: 1000 });
  assert.equal(finished.get("main01").endedAt, start + 1000);
  assert.equal(observe(idle, { previous: finished, ms: 120999 }).get("main01").status, "done");
  assert.equal(observe(idle, { previous: finished, ms: 121000 }).size, 0);
  const next = observe({ main01: { ...run, lastUserInputTime: { seconds: start / 1000 + 2 } } }, { previous: finished, ms: 3000 });
  assert.equal(next.get("main01").endedAt, null);
  assert.equal(next.get("main01").status, "run");
  const down = observe(idle, { previous, healthy: false });
  assert.equal(down.get("main01").status, "down");
  assert.equal(observe(idle, { previous: down }).size, 0);
  assert.equal(observe(idle, { current: "main01" }).get("main01").status, "idle");
});

test("悬停与焦点共同锁定行；失效目标立即拦截，释放后一次重排并保留滚动及折叠", async () => {
  const clicks = [], document = { activeElement: null };
  let paints = 0, hover = false;
  // 仅模拟本测试需要的 DOM 操作，保留节点引用，检验是否出现替换而非只检验最终文本。
  const h = (tag, attrs, ...kids) => ({
    tag, attrs: attrs || {}, kids: kids.flat().filter((x) => x?.tag), events: {},
    dataset: { agpSessionId: attrs?.["data-agp-session-id"] },
    get lastElementChild() { return this.kids.at(-1); },
    addEventListener(type, fn) { this.events[type] = fn; },
    setAttribute(key, val) { this.attrs[key] = val; },
    getAttribute(key) { return this.attrs[key]; },
    replaceChildren(...nodes) { this.kids = nodes; this.scrollTop = 0; paints++; },
    matches(selector) { return selector === ":hover" && hover; },
    contains(node) { return this === node || this.kids.some((x) => x.contains(node)); },
    closest() { return this; },
    all() { return [this, ...this.kids.flatMap((x) => x.all())]; },
    querySelector(name) { return this.all().find((x) => x.tag === name); },
    querySelectorAll() { return this.all().filter((x) => x.dataset.agpSessionId); },
  });
  const uiCode = page.slice(page.indexOf("  function activityProjectId("), page.indexOf("  function syncActivityList("));
  const { ui, draw } = vm.runInNewContext(uiCode + "\nactivityUi = buildActivityList(); ({ui: activityUi, draw(rows) { activityRows = rows; paintActivityList(activityUi); }})",
    { document, state: { lang: "zh" }, h, icon: () => h("svg"), fmtDur: String, queueMicrotask, navigateActivity: (...args) => clicks.push(args) });
  const { list } = ui;
  const previous = observe({ main01: run, main02: run });
  draw(previous);
  const [a, b] = list.querySelectorAll();
  list.scrollTop = 17;
  hover = true;
  const changed = observe({ main01: run, main02: { ...run, waitingSteps: [{}] } }, { previous });
  draw(changed);
  assert.equal(b.getAttribute("data-status"), "wait");
  assert.equal(list.querySelectorAll()[0], a);
  document.activeElement = a;
  hover = false;
  list.events.mouseleave({ relatedTarget: null });
  await Promise.resolve();
  assert.equal(paints, 1);
  draw(observe({ main01: { ...run, annotations: { archived: true } }, main02: run }, { previous: changed }));
  assert.equal(a.getAttribute("aria-disabled"), "true");
  list.events.click({ target: a });
  list.events.click({ target: b, ctrlKey: true });
  assert.deepEqual(clicks, [["main02", true]]);
  draw(changed);
  document.activeElement = null;
  list.events.focusout({ relatedTarget: null });
  await Promise.resolve();
  assert.equal(paints, 2);
  assert.equal(list.scrollTop, 17);
  assert.equal(list.querySelectorAll()[0].dataset.agpSessionId, "main02");
  list.kids[0].kids[0].onclick();
  ui.filter.onclick();
  assert.equal(list.kids.length, 1);
  assert.equal(list.kids[0].kids[1].attrs.hidden, true);
});
