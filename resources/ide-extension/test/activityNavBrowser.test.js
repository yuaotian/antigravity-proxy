"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function fixture() {
  window.errors = [];
  addEventListener("error", (e) => errors.push(e.message));
  addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
  window.__AGP_SUMMARY_HOST = { kind: "client" };
  window.__AGP_SUMMARY_BRIDGES = [{ kind: "desktop", port: 3332, token: "ab".repeat(16) }];
  window.fetch = async () => ({ ok: true, json: async () => ({ config: { clientAutoSide: false } }) });
  window.projects = ["one", "two"].map((id) => ({ project: { id, archived: false } }));
  window.host = { multiConvoLayout: { focusedPaneId: "p2" }, trajectorySummaries: { summaries: {} } };
  const core = {
    projectManagementService: { projectsStateProvider: { getState: () => projects } },
    cloudCodeService: { retrieveUserQuotaSummary: async () => ({}) },
    storageService: { get: (key) => {
      if (key !== "antigravity-multi-conversation-layout-v3-index") errors.push("读取其他存储项");
      return window.groupIndex;
    } },
  };
  const root = document.getElementById("root");
  root.__reactContainer$fixture = { memoizedProps: { value: { core }, store: { getState: () => host } } };
  window.clicks = [];
  window.bind = (pane, id) => {
    pane.querySelector('[data-testid="conversation-view"]').dataset.cascadeId = id;
    for (const el of pane.querySelectorAll("header,footer")) el.__reactFiber$fixture = { memoizedProps: { cascadeId: id } };
  };
  for (const [idx, id] of ["session-A", "session-B", "session-C"].entries()) {
    // 默认 CASCADE_CLIENT / 未指定来源也必须有当前窗口的原生行或窗格背书。
    host.trajectorySummaries.summaries[id] = { source: [18, 0, 1][idx], status: 2, annotations: {}, trajectoryMetadata: { projectId: idx ? "two" : "one" } };
    const row = document.createElement("div");
    row.dataset.testid = "conversation-row-sidebar";
    row.dataset.cascadeId = id;
    const link = document.createElement("a");
    link.href = "/c/" + id;
    link.textContent = "同名会话";
    link.addEventListener("click", () => { clicks.push(id); bind(document.getElementById("p1"), id); });
    row.append(link);
    document.querySelector("nav").append(row);
    if (idx === 2) continue;
    const tile = document.createElement("div"), pane = document.createElement("section");
    tile.dataset.tilingPane = "top";
    pane.id = pane.dataset.paneId = tile.dataset.paneId = "p" + (idx + 1);
    pane.toggleAttribute("data-pane-unfocused", !idx);
    pane.innerHTML = '<header class="@container/titlebar"><span>Title</span><div data-testid="pane-titlebar-toolbar"></div></header>'
      + '<div data-testid="conversation-view">Chat</div><textarea>draft</textarea><footer class="agy-composer-footer"><span></span><span></span></footer>';
    bind(pane, id);
    const onMouseDown = () => {
      host.multiConvoLayout.focusedPaneId = pane.id;
      document.querySelectorAll("section[data-pane-id]").forEach((el) => el.toggleAttribute("data-pane-unfocused", el !== pane));
    };
    pane.__reactFiber$fixture = { memoizedProps: { onMouseDown } };
    pane.addEventListener("mousedown", onMouseDown);
    tile.append(pane); root.append(tile);
  }
}

async function smoke() {
  const verdict = document.getElementById("verdict");
  const check = (ok, why) => { if (!ok) throw new Error(why); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 280));
  try {
    await settle();
    const { railPane } = window.__agpSummary;
    const button = (id) => document.querySelector('[data-agp-activity] button[data-agp-session-id="' + id + '"]');
    const open = (id, ctrlKey = false) => button(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey }));
    const p1 = document.getElementById("p1"), p2 = document.getElementById("p2");
    const A = "session-A", B = "session-B", C = "session-C";
    check(railPane()?.id === B, "应跟随第二个窗格");
    host.multiConvoLayout.focusedPaneId = "p1";
    check(!railPane(), "焦点信号冲突");
    host.multiConvoLayout.focusedPaneId = B;
    check(railPane()?.id === B, "宿主以会话 ID 指示焦点");
    p2.querySelector("footer").__reactFiber$fixture.memoizedProps.cascadeId = A;
    check(!railPane(), "输入区 ID 冲突");
    bind(p2, B);
    p2.querySelector('[data-testid="conversation-view"]').dataset.cascadeId = "conversation";
    check(!railPane(), "拒绝新对话占位");
    bind(p2, B);
    open(A, true);
    check(railPane()?.id === A && !clicks.length, "Ctrl 只聚焦，不点原生行");
    open(C, true);
    check(railPane()?.id === A && !clicks.length, "Ctrl 未打开时保持原状");
    const row = document.querySelector("nav").lastElementChild, link = row.firstChild;
    const entry = host.trajectorySummaries.summaries[C];
    projects[1].project.archived = true; open(C); projects[1].project.archived = false;
    entry.annotations.archived = true; open(C); entry.annotations.archived = false;
    link.setAttribute("aria-disabled", "true"); open(C); link.removeAttribute("aria-disabled");
    link.href = "/c/" + B; open(C); link.href = "/c/" + C;
    const edit = document.createElement("input"); row.append(edit); open(C); edit.remove();
    window.groupIndex = "{"; open(C);
    window.groupIndex = JSON.stringify([[C, A]]); open(C); delete window.groupIndex;
    const duplicate = row.cloneNode(true); row.after(duplicate); open(C);
    const editor = p1.querySelector("textarea");
    duplicate.setAttribute("aria-hidden", "true");
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    open(C);
    const press = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    button(C).dispatchEvent(press);
    check(press.defaultPrevented, "合成中按下切换按钮不应导致编辑器失焦");
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    open(C);
    check(!clicks.length && railPane()?.id === A, "归档、不可用行、重复、分组或输入法触发误跳");
    open(C);
    await settle();
    check(clicks.join() === C && railPane()?.id === C, "未按 ID 激活可用行并回读窗格：" + JSON.stringify({ clicks, path: link.pathname, id: railPane()?.id, note: document.querySelector(".agp-nav-status")?.textContent }));
    open(A);
    await settle();
    check(clicks.join() === [C, A].join() && railPane()?.id === A && editor.value === "draft", "没有返回原窗格或触碰了草稿");
    open(C, true);
    window.__agpSummary.destroy();
    check(!document.querySelector(".agp-nav-status"), "卸载残留导航提示");
    check(!errors.length, errors.join("; "));
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message) + " " + errors.join("; "); }
}

test("Chromium 离线：活动导航交叉校验焦点、原生行、归档、分组和输入法", { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "agp-nav-browser-"));
  try {
    const script = (s) => '<script nonce="fixture">' + s.replace(/<\/script/gi, "<\\/script") + "</script>";
    const read = (name) => fs.readFileSync(path.resolve(__dirname, name), "utf8");
    // 只在离线副本暴露内部判定结果，切换走页面真实点击入口。
    const page = read("../media/summary-page.js").replace("window.__agpSummary = Object.freeze({", "$& railPane,");
    const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-fixture\'; style-src \'unsafe-inline\'">'
      + '<main id="root"><aside><a href="/customizations">Settings</a></aside><nav data-testid="conversation-list-sidebar"></nav></main><output id="verdict"></output>'
      + script("(" + fixture + ")()") + script(read("../../shared/summary-core.js")) + script(page) + script("(" + smoke + ")()");
    const file = path.join(dir, "fixture.html");
    fs.writeFileSync(file, html);
    const out = spawnSync(process.env.AGP_TEST_CHROMIUM, ["--headless", "--disable-background-networking", "--disable-extensions", "--no-first-run",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + path.join(dir, "profile"),
      "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(file).href], { windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    assert.ifError(out.error);
    assert.equal(out.status, 0, (out.stderr || "").slice(-500));
    const result = out.stdout.match(/<output id="verdict"([^>]*)>([^<]*)<\/output>/);
    assert.ok(result && result[1].includes('data-result="pass"'), result?.[2] || "离线导航验收未完成");
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith("agp-nav-browser-")) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
