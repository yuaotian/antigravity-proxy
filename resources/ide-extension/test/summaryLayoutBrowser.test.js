"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// 在离线页面加载真实摘要脚本；只有标题栏，输入区由测试模拟宿主稍后挂载。
function fixture(client) {
  window.errors = [];
  addEventListener("error", (e) => errors.push(e.message));
  addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
  window.__AGP_SUMMARY_HOST = { kind: client ? "client" : "ide" };
  window.bridge = { kind: client ? "desktop" : "ide", port: 3332, token: "ab".repeat(16) };
  window.__AGP_SUMMARY_BRIDGES = [bridge];
  window.config = { clientTitlePlacement: "model", clientUsagePlacement: "titlebar" };
  window.fetch = async (url) => ({ ok: true, json: async () => url.endsWith("/v1/config") ? { config } : {} });
  if (document.getElementById("account-fixture")) {
    window.__APP_CONFIG__ = { csrfToken: "fixture" };
    window.observed = [];
    window.userAvailable = true;
    window.fetch = async (url, opts) => {
      if (url.endsWith("/GetUserStatus")) return { ok: userAvailable, json: async () => ({ userStatus: { name: "Sample", email: "sample@example.test" } }) };
      if (url.endsWith("/v1/host-meta")) observed.push(JSON.parse(opts.body));
      return { ok: true, json: async () => url.endsWith("/v1/config") ? { config } : {} };
    };
  }
  const dragBar = document.getElementById("drag-bar");
  if (dragBar) {
    const id = "fixture-session";
    dragBar.__reactFiber$fixture = { memoizedProps: { cascadeId: id } };
    const replies = {
      "/v1/config": { config: { clientTitlePlacement: "titlebar", clientUsagePlacement: "titlebar" } },
      "/v1/session": { session: { id, found: true, reqs: 2, last: { contextTokens: 35, contextLimit: 100 }, totals: { input: 50, output: 22, total: 72 } } },
      "/v1/today": { today: { reqs: 3, conversations: 1, totals: { input: 71, output: 22, total: 93 } } },
    };
    window.fetch = async (url) => ({ ok: true, json: async () => replies[new URL(url).pathname] || {} });
  }
  const railBar = document.getElementById("rail-bar");
  if (railBar) {
    const parent = "parent001", seconds = Math.floor(Date.now() / 1000), start = (seconds - 30) * 1000;
    const summaries = { [parent]: { source: 18, trajectoryMetadata: { workspaceUris: ["file:///E:/repo"] },
      annotations: { title: "Fixture", archived: false }, status: 2, stepCount: 9, lastModifiedTime: { seconds },
      lastUserInputTime: { seconds: seconds - 30 }, waitingSteps: [], hasRunningSubagents: true } };
    for (let n = 1; n <= 9; n++) summaries["child00" + n] = { stepCount: n, status: 2,
      trajectoryMetadata: { parentConversationId: parent, subagentSpec: { typeName: "fixture" }, createdAt: { seconds: seconds - 20 + n } } };
    document.getElementById("root").__reactContainer$fixture = { memoizedProps: { store: {
      getState: () => ({ trajectorySummaries: { summaries }, multiConvoLayout: { focusedPaneId: "pane01" } }),
    } } };
    railBar.__reactFiber$fixture = { memoizedProps: { cascadeId: parent } };
    window.railRequests = [];
    window.railParent = summaries[parent];
    window.config = { clientRailPinned: true, clientMcpDetail: true, lang: "zh" };
    window.railV1 = true;
    // 将超过首屏的记录拆成两页；只有主动请求更早页才能看到文件变更。
    window.fetch = async (url) => {
      const u = new URL(url), q = u.searchParams, id = q.get("id");
      railRequests.push(u);
      const child = id?.startsWith("child"), older = q.has("beforeIdx");
      const steps = child ? [15] : older ? [86, 8, 7, 15] : [21, 8, 15, 7];
      const rows = steps.map((type, i) => {
        const index = child ? 2 : (older ? 2 : 6) + i;
        const startedMs = start + 1000 * (child ? 10 + Number(id.at(-1)) : index);
        return { type, index, startedMs, completedMs: child ? null : startedMs + 300, running: child };
      }).reverse();
      const replies = {
        "/v1/config": { config, activityRailV1: railV1 },
        "/v1/session": { session: { id, found: true, reqs: 2, avg: { hitRate: 25 }, totals: { input: 30, cache: 10, output: 20, total: 60 } } },
        "/v1/progress": { progress: { rows, sampledAt: Date.now(), runStartIdx: 1, runStartedMs: child ? rows[0].startedMs : start,
          runCompletedMs: null, truncated: !child && !older, nextBeforeIdx: child || older ? null : 6 } },
        "/v1/token-breakdown": { tokenBreakdown: null },
        "/v1/mcp-calls": { mcpCalls: { rows: [{ index: 5, server: "fixture", tool: "synthetic_tool" }] } },
      };
      return { ok: true, json: async () => replies[u.pathname] || {} };
    };
  }
}

async function smoke(client) {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
    check(!errors.length, errors.join("; "));
  };
  const place = (kind, parent) => {
    const slot = q('[data-agp="' + kind + '"]');
    if (!parent) return check(!slot, kind + " 没有容器时不应留在旧位置");
    check(slot && slot.parentElement === parent && !slot.hidden, kind + " 未显示在 " + parent.id);
    check(slot.classList.contains("agp-at-bar") === (client && parent === q("#bar")), kind + " 样式与落点不匹配");
    if (client && parent === q("#bar")) {
      const gap = q("#toolbar").getBoundingClientRect().left - slot.getBoundingClientRect().right;
      check(gap >= 0 && gap <= 6, kind + " 单独显示时应紧贴工具栏，间距 " + gap);
    }
  };
  try {
    const bar = q("#bar"), toolbar = q("#toolbar"), footer = document.createElement("div");
    if (client) bar.style.justifyContent = "space-between";
    footer.className = "agy-composer-footer";
    const left = document.createElement("div"), right = document.createElement("div");
    left.id = "left"; right.id = "right";
    if (!client) {
      const title = q("#title");
      title.remove(); footer.append(left, right); q("main").append(footer);
      await settle();
      place("title", null); place("usage", right);
      bar.prepend(title); right.remove();
      await settle();
      place("title", title); place("usage", null);
      footer.append(right);
      await settle();
      place("title", title); place("usage", right);
      verdict.dataset.result = "pass";
      return;
    }
    await settle();
    place("title", null); place("usage", bar);
    footer.append(left); q("main").append(footer);
    await settle();
    place("title", null); place("usage", bar);
    footer.append(right);
    await settle();
    place("title", right); // 模型按钮还未就绪，沿用输入框右组回退。
    const model = document.createElement("button");
    model.dataset.testid = "model-selector-trigger"; model.textContent = "PRIVATE_MODEL";
    left.append(model); toolbar.remove();
    await settle();
    place("title", left); place("usage", null);
    q('.agp-k-title button').click();
    check(q(".agp-pop") && window.__agpSummary.debug().open.kind === "title", "工具栏缺失不应影响概览展开");
    q('.agp-k-title button').click();
    bar.append(toolbar);
    await settle();
    place("usage", bar);
    q('.agp-k-usage button').click();
    check(q(".agp-pop") && window.__agpSummary.debug().open.kind === "usage", "恢复后额度面板应能展开");
    q('.agp-k-usage button').click();

    // 只更新配置，不制造布局变更或等待 1 秒轮询。
    window.config = { clientTitlePlacement: "titlebar", clientUsagePlacement: "composer" };
    window.__agpSummary.setBridges([{ ...bridge, port: 3333 }]);
    await settle();
    place("title", bar); place("usage", right);
    footer.remove();
    await settle();
    place("title", bar); place("usage", null);
    q("main").append(footer);
    await settle();
    place("title", bar); place("usage", right);
    const info = window.__agpSummary.layout();
    check(info.configLoaded && info.panes[0].title === "bar" && info.panes[0].usage === "right", "布局诊断应反映真实位置");
    check(!JSON.stringify(info).includes("PRIVATE_MODEL") && !JSON.stringify(info).includes(bridge.token), "诊断不得含模型名或令牌");
    window.__agpSummary.setBridges([]);
    await settle();
    check(window.__agpSummary.layout().bridgeDown && !window.__agpSummary.layout().configLoaded, "断桥应清空配置状态");
    place("usage", bar);
    window.config = { clientTitleFloat: true, clientUsageFloat: true };
    window.__agpSummary.setBridges([bridge]);
    await settle();
    place("title", bar);
    check(q(".agp-k-usage").hidden && !q(".agp-k-usage button"), "双悬浮应保留一个入口");
    window.__agpSummary.setBridges([bridge, { ...bridge, port: 3334 }]);
    await settle();
    check(window.__agpSummary.layout().bridgeAmbiguous && q(".agp-k-title").hidden, "多桥不应选用不明来源");
    place("usage", bar);
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

// #216、#222：复现可拖动、鼠标穿透且均分剩余空间的标题栏，使用现场的宽度。
const dragHost = '<main><div id="drag-bar" class="@container/titlebar" style="display:flex;align-items:center;justify-content:space-between;width:1293px;overflow:hidden;pointer-events:none;-webkit-app-region:drag;app-region:drag">'
  + '<div id="blank" style="width:395px;min-width:84px;overflow:hidden;height:32px"><div><nav><ol style="width:395px"></ol></nav></div></div>'
  + '<div data-testid="pane-titlebar-toolbar" style="flex:0 0 196px"></div></div></main>';

async function titlebarSmoke() {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const button = (kind) => q("#drag-bar .agp-at-bar.agp-k-" + kind + " > button.agp-sum");
  const region = (el) => getComputedStyle(el).getPropertyValue("app-region") || getComputedStyle(el).getPropertyValue("-webkit-app-region");
  const center = (el) => {
    const r = el.getBoundingClientRect();
    check(r.width > 0 && r.height > 0, "命中目标应有可见尺寸");
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  };
  const opened = (kind) => {
    const pop = q(".agp-pop:not(.agp-speed)");
    check(button(kind).getAttribute("aria-expanded") === "true" && window.__agpSummary.debug().open?.kind === kind, "展开状态错误：" + kind);
    check(pop && pop.contains(center(pop)) && document.activeElement === pop, "弹层应可见、未被覆盖并获得焦点：" + kind);
  };
  const escape = (kind) => {
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    check(!q(".agp-pop") && document.activeElement === button(kind), "Esc 应收起并还焦到当前入口：" + kind);
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 260));
    check(button("title")?.textContent.includes("35%") && button("usage")?.textContent.includes("93"), "两个标题栏摘要都应显示合成数据");
    const bar = q("#drag-bar");
    const toolbar = q('[data-testid="pane-titlebar-toolbar"]');
    const adjacent = (left, right) => {
      const gap = right.getBoundingClientRect().left - left.getBoundingClientRect().right;
      check(gap >= 0 && gap <= 6, "标题栏摘要不应被均分或遮挡，间距 " + gap);
    };
    adjacent(button("title"), button("usage"));
    adjacent(button("usage"), toolbar);
    check(getComputedStyle(bar).pointerEvents === "none" && !bar.contains(center(q("#blank"))), "宿主空白区应维持穿透");
    if (!region(bar)) {
      const css = q("#agp-summary-style").textContent;
      check(/[.]agp-at-bar[^{}]*[{][^}]*app-region\s*:\s*no-drag/.test(css), "桌面标题栏摘要应声明 no-drag");
    }
    for (const kind of ["title", "usage", "title"]) {
      const btn = button(kind), target = center(btn);
      check(target?.closest("button") === btn, "标题栏中心未命中摘要：" + kind);
      // 普通 Chromium 只检查 CSS 约束，真实窗口拖动仍需 Electron 实机确认。
      if (region(bar)) check(region(bar) === "drag" && region(btn) === "no-drag", "仅摘要按钮应退出拖动区：" + kind);
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      opened(kind);
    }
    escape("title");
    // 键盘激活原生 button 产生 detail=0 的 click，不能只处理 pointerdown。
    button("usage").focus();
    document.activeElement.click();
    opened("usage"); escape("usage");
    const resize = async (width) => {
      bar.style.width = width + "px";
      window.dispatchEvent(new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 260));
      check(bar.scrollWidth <= bar.clientWidth + 1, "不应挤出标题栏右侧按钮：" + bar.scrollWidth + "/" + width);
      check(getComputedStyle(bar).justifyContent === "space-between", "不得改动宿主布局");
    };
    await resize(390);
    check(center(button("title")).closest("button") === button("title"), "窄窗应保留可点的概览入口");
    const nextToolbar = toolbar.cloneNode(true);
    toolbar.replaceWith(nextToolbar);
    await resize(1293);
    adjacent(button("title"), button("usage"));
    adjacent(button("usage"), nextToolbar);
    check(!errors.length, errors.join("; "));
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

// 左下角原生设置比两个无关入口更靠上，防止“按位置取最后一个含设置的按钮”误通过。
const sidebar = '<aside style="position:fixed;left:0;bottom:8px;width:180px">'
  + '<button id="native" style="display:flex">设置</button><button id="proxy">代理设置</button>'
  + '<div role="dialog"><button id="other">Settings</button></div></aside>';

async function identitySmoke() {
  const verdict = document.getElementById("verdict");
  const wait = () => new Promise((resolve) => setTimeout(resolve, 300));
  try {
    await wait();
    if (!observed.some((o) => o.account?.name === "Sample")) throw new Error("未收到初次身份采样");
    window.userAvailable = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await wait();
    if (observed.filter((o) => o.groups).at(-1)?.account !== null) throw new Error("采样失败仍保留旧身份");
    if (observed.some((o) => "calls" in o && "account" in o)) throw new Error("子任务心跳不应携带身份");
    window.userAvailable = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await wait();
    if (observed.filter((o) => o.groups).at(-1)?.account?.name !== "Sample") throw new Error("重新采样未恢复");
    if (errors.length) throw new Error(errors.join("; "));
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

async function accountSmoke(client) {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const visible = (el) => el && el.getClientRects().length > 0;
  const wait = async () => {
    await new Promise((resolve) => setTimeout(resolve, 750));
    check(!errors.length, errors.join("; "));
    check(visible(q("#proxy")) && visible(q("#other")), "误隐藏代理设置或对话框按钮");
  };
  try {
    let native = q("#native");
    if (!client) {
      await wait();
      check(visible(native) && !q(".agp-acc-host") && !q(".agp-acc"), "IDE 不应接管设置");
    } else {
      const clicks = [];
      for (const label of ["设置", "Settings", "Настройки"]) {
        if (label !== "设置") {
          const next = document.createElement("button");
          next.style.display = "flex";
          if (label === "Settings") next.setAttribute("aria-label", label);
          else next.textContent = label;
          native.replaceWith(next);
          native = next;
        }
        native.addEventListener("click", () => clicks.push(label));
        await wait();
        const row = q(".agp-acc-host"), chip = q("button.agp-acc"), gear = q("button.agp-acc-settings");
        check(row && document.querySelectorAll(".agp-acc-host").length === 1 && chip?.parentElement === row && gear?.parentElement === row, "账号和设置应是同一行的独立按钮：" + label);
        check(!visible(native) && visible(chip) && visible(gear) && gear.getAttribute("aria-label"), "仅在新入口就绪后隐藏原设置：" + label);
        const c = chip.getBoundingClientRect(), g = gear.getBoundingClientRect();
        check(c.right <= g.left && g.right <= q("aside").getBoundingClientRect().right + 1 && g.top < c.bottom && c.top < g.bottom, "窄侧栏中图标应在右侧且不重叠");
        check(!visible(q(".agp-acc-bar")) && visible(q(".agp-acc-pct")), "窄侧栏保留百分比，折叠进度条");
        q("aside").style.width = "215px";
        const wide = gear.getBoundingClientRect();
        check(visible(q(".agp-acc-bar")) && document.elementFromPoint(wide.left + wide.width / 2, wide.top + wide.height / 2)?.closest("button") === gear, "标准侧栏显示进度条，齿轮可独立点击");
        q("aside").style.width = "180px";
        const svg = gear.querySelector("svg");
        check(visible(svg) && svg.getBoundingClientRect().width > 0 && svg.querySelector("path")?.getTotalLength() > 0, "设置齿轮应可见且有图形");
        const count = clicks.length;
        chip.click();
        check(visible(q(".agp-acc-pop")) && clicks.length === count, "点击账号只打开浮层");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        check(!q(".agp-acc-pop") && document.activeElement === chip, "Esc 应关闭并归还账号按钮焦点");
        chip.click(); gear.click();
        check(!q(".agp-acc-pop") && clicks.length === count + 1 && clicks[count] === label, "齿轮仅触发当前原生设置一次：" + label);
      }
      // #210：未采样不等于已登出，只有主动核验后才可按短 ID 区分账号。
      const id = "aaaaaaaaaaaaaaaa", other = "bbbbbbbbbbbbbbbb";
      const vault = { supported: true, currentId: "", identityState: "unknown", canVerify: true, accounts: [{ id, name: "Fixture" }, { id: other, name: "Work" }] };
      const oldFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (!url.endsWith("/v1/account-vault")) return oldFetch(url, opts);
        if (opts.method === "POST") {
          check(JSON.parse(opts.body).action === "save", "应由用户主动核验");
          vault.identityState = "identified"; vault.currentId = id;
        }
        return { ok: true, json: async () => ({ vault, result: { ok: true } }) };
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
      q("button.agp-acc").click(); await settle();
      q('[data-fkey="acc-toggle"]').click();
      check(!q(".agp-acc-item") && q('[data-fkey="acc-save"]'), "未知身份不得列出可切换的其他账号");
      q('[data-fkey="acc-save"]').click(); await settle();
      check(!q('[data-id="' + id + '"]') && q('[data-id="' + other + '"]'), "核验后应排除当前账号");
      q('[data-fkey="acc-toggle"]').click();
      check(q(".agp-acc-pop-id").textContent.includes("Fixture"), "当前账号应显示已核验档案");
      q("button.agp-acc").click();
      window.fetch = oldFetch;
      // 即便宿主在两次扫描之间删掉了替代入口，原按钮也必须立即可用。
      for (const selector of [".agp-acc-settings", ".agp-acc-host"]) {
        q(selector).remove();
        check(visible(native), "原生设置没有立即恢复：" + selector);
        await wait();
        check(!visible(native) && visible(q(".agp-acc-host > button.agp-acc-settings svg")), "齿轮未自动回挂：" + selector);
      }
      window.__agpSummary.destroy();
      check(visible(native) && native.style.display === "flex" && !q(".agp-acc-host"), "销毁后恢复原设置及原样式");
      native.click();
      check(clicks.length === 4, "原生监听器应仍可使用");
    }
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

const railHost = '<div id="root"><main data-pane-id="pane01" style="width:740px;height:550px;display:flex;flex-direction:column">'
  + '<div id="rail-bar" class="@container/titlebar" style="display:flex;height:36px"><div>Fixture</div><div data-testid="pane-titlebar-toolbar"></div></div>'
  + '<section id="rail-chat" data-testid="conversation-view" data-cascade-id="parent001" style="display:flex;flex-direction:column;flex:1;min-height:0;width:100%;box-sizing:border-box;transition:padding-right 500ms">'
  + '<div id="messages" style="flex:1;min-height:0"></div><div data-testid="agent-input-box" style="height:64px">'
  + '<textarea></textarea><div class="agy-composer-footer" style="width:100%"><div></div><div><button aria-label="Stop">Stop</button></div></div>'
  + '</div></section></main></div>';

const activityDragHost = '<aside style="position:absolute;left:0;top:0;width:210px"><a href="/customizations">Settings</a></aside>'
  + railHost.replace("width:740px", "margin-left:220px;width:1020px");

async function activityDragSmoke() {
  const q = (s) => document.querySelector(s), verdict = q("#verdict");
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const wait = async (ms = 210) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    check(!errors.length, errors.join("; "));
  };
  const panel = () => q("[data-agp-activity]"), recall = () => q("[data-agp-recall]");
  const visible = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const saved = () => localStorage.getItem("agp.activity.position");
  const center = (el) => {
    check(visible(el), "拖动起点或召回入口不可见");
    const r = el.getBoundingClientRect();
    return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  };
  const pointer = (target, type, point) => target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerType: "mouse", isPrimary: true, pointerId: 7, button: 0,
    buttons: type === "pointerdown" || type === "pointermove" ? 1 : 0, ...point,
  }));
  const drag = async (from, to, finish = "pointerup") => {
    const handle = panel().querySelector(from);
    pointer(handle, "pointerdown", center(handle));
    pointer(window, "pointermove", to);
    await wait(40);
    check(visible(q("[data-agp-drop]")), "拖动中未显示吸附提示：" + from);
    if (finish === "Escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    else pointer(window, finish, to);
    // 取消后指针仍可能松开，迟到的 up 不应触发移动。
    if (finish !== "pointerup") pointer(window, "pointerup", to);
    else handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, ...to }));
    await wait();
    check(!visible(q("[data-agp-drop]")), "拖动结束应撤销吸附提示");
  };
  const position = (where) => {
    check(document.querySelectorAll("[data-agp-activity]").length === 1 && panel().dataset.position === where, "活动列表位置或数量错误：" + where);
    check(where === "left" ? panel().parentElement === document.body && visible(recall()) :
      q('[data-agp="nav"]').contains(panel()) && !visible(recall()) && !q("[data-agp-active-space]"), "列表挂载、召回或留位错误：" + where);
    check(!!panel().querySelector('[data-agp-session-id="parent001"]'), "移动时丢失了目标会话");
  };
  const resize = async (width) => {
    q("main").style.width = width + "px";
    window.dispatchEvent(new Event("resize")); await wait();
  };
  try {
    await wait(420);
    position("top");
    const chat = q("#rail-chat").getBoundingClientRect();
    const left = { clientX: chat.left + 48, clientY: chat.top + 90 };
    const initial = saved();
    for (const cancel of ["Escape", "pointercancel"]) {
      await drag("[data-agp-grip]", left, cancel);
      position("top");
      check(saved() === initial && visible(q(".agp-rail")), cancel + " 不应改写位置或关闭右栏");
    }
    await drag("[data-agp-collapse]", left);
    position("left");
    check(saved() === "left" && panel().querySelector("[data-agp-collapse]").getAttribute("aria-expanded") === "true", "拖动标题应保存位置，不误触折叠");
    check(q("[data-agp-active-space]") && q("[data-agp-rail-space]") && panel().dataset.layout === "reserve" && q(".agp-rail").dataset.layout === "reserve", "宽窗左右应同时留位");
    const body = q("#messages").getBoundingClientRect();
    check(body.width >= 400 && panel().getBoundingClientRect().right <= body.left && body.right <= q(".agp-rail").getBoundingClientRect().left, "双栏不能盖住正文或挤到 400px 以下");

    // 模拟宿主重挂侧栏；不克隆插件节点，验证召回入口能随原生锚点恢复。
    const native = q('a[href="/customizations"]');
    native.parentElement.replaceChildren(native.cloneNode(true)); await wait(320);
    position("left");
    await drag("[data-agp-grip]", center(recall()));
    position("top"); check(saved() === "top", "拖回后未保存顶部位置");
    q("[data-agp-grip]").click(); await wait();
    position("left"); check(saved() === "left", "单击把手未切至左侧");
    recall().click(); await wait();
    position("top"); check(saved() === "top", "召回未恢复顶部位置");
    q("[data-agp-grip]").click(); await wait();
    for (const width of [580, 420]) {
      await resize(width);
      const right = q(".agp-rail");
      check(!q("[data-agp-active-space]") && saved() === "left", "窄窗应释放左留位并保留位置偏好：" + width);
      if (width === 580) check(panel()?.dataset.layout === "float" && visible(recall()), "窄窗应显示左浮层和召回入口");
      else check(!visible(panel()) && visible(recall()), "极窄窗只保留召回入口");
      if (visible(panel()) && visible(right)) {
        const a = panel().getBoundingClientRect(), b = right.getBoundingClientRect();
        check(a.right <= b.left || a.bottom <= b.top || b.bottom <= a.top, "左右浮层相互遮挡：" + width);
      }
    }
    await resize(1020);
    position("left"); check(q("[data-agp-active-space]"), "恢复宽窗后未恢复留位");
    window.__agpSummary.destroy();
    check(!q("[data-agp-activity],[data-agp-drop],[data-agp-recall],[data-agp-active-space],[data-agp-rail-space]") && saved() === "left", "销毁应移除拖动界面和留位，但保留位置偏好");
    check(q("#messages").getBoundingClientRect().width === 1020, "卸载后未还原宿主正文宽度");
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

async function railStatesSmoke() {
  const verdict = document.getElementById("verdict");
  const q = (selector) => document.querySelector(selector);
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const refresh = async (patch) => {
    Object.assign(railParent, patch);
    window.dispatchEvent(new Event("resize"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    check(!errors.length, errors.join("; "));
    return q(".agp-rail")?.textContent || "";
  };
  try {
    await refresh({});
    check((await refresh({ waitingSteps: [{}] })).includes("待确认"), "未识别等待");
    const canceling = await refresh({ waitingSteps: [], status: 3, hasRunningSubagents: false });
    check(canceling.includes("停止中") && !canceling.includes("复盘"), "取消进行中不能报结束");
    await refresh({ status: 2 });
    const done = await refresh({ status: 1 });
    check(done.includes("本轮复盘") && done.includes("测试 · 未确认") && done.includes("用户验收 · 未确认"), "结束不代表通过或验收");
    await refresh({ status: 2 });
    check((await refresh({ status: 1, latestExecutorTerminationReason: 1 })).includes("执行失败"), "漏掉明确失败");
    window.__agpSummary.setBridges([]);
    const lost = await refresh({});
    check(lost.includes("观测中断") && !lost.includes("执行失败") && !q(".agp-subc"), "断桥应清空旧目标");
    window.config = { ...config, clientRailPinned: false };
    window.__agpSummary.setBridges([bridge]);
    q("main").style.width = "560px";
    document.body.classList.add("dark");
    const resumed = await refresh({ status: 2, latestExecutorTerminationReason: 0 });
    check(!resumed.includes("观测中断") && q(".agp-rail").dataset.layout === "float" && !q(".agp-rail.agp-light"), "断桥恢复/深色浮层");
    q("textarea").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    check(q(".agp-rail").hidden && !q("[data-agp-rail-space]"), "未固定时点击输入框应收起浮层");
    window.__agpSummary.destroy();
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message) + " " + errors.join("; "); }
}

async function railSmoke() {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s), all = (s) => Array.from(document.querySelectorAll(s));
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const wait = async (ms = 100) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    check(!errors.length, errors.join("; "));
  };
  const act = (name) => {
    const b = q('[data-act="' + name + '"]');
    check(b && !b.disabled && b.getClientRects().length, "缺少可见操作：" + name);
    b.focus(); b.click();
  };
  const escape = () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const calls = (name) => railRequests.filter((u) => u.pathname === "/v1/" + name);
  const older = () => calls("progress").filter((u) => u.searchParams.has("beforeIdx"));
  const space = () => q("[data-agp-rail-space]");
  const rail = () => q(".agp-rail:not([hidden])");
  const resize = async (width) => {
    q("main").style.width = width + "px";
    window.dispatchEvent(new Event("resize")); await wait(250);
  };
  try {
    await wait(450);
    check(rail()?.dataset.layout === "reserve" && space(), "宽窗应留位：" + rail()?.dataset.layout);
    check(q("#messages").getBoundingClientRect().width >= 400 && q("#messages").getBoundingClientRect().right <= rail().getBoundingClientRect().left, "留位后正文净宽或重叠不符合预期");
    const reserved = 740 - q("#messages").getBoundingClientRect().width;
    check(all(".agp-rail .agp-subc").length === 3, "直系子任务首屏应为 3 条");
    const kids = calls("session").map((u) => u.searchParams.get("id")).filter((id) => id.startsWith("child"));
    check(new Set(kids).size === 3, "首屏应只请求可见子项数值");
    const lanes = all('.agp-rail .agp-subc-bar[data-partial="true"] > i');
    check(lanes.length === 3 && new Set(lanes.map((el) => el.style.left)).size === 3, "三个运行片段应按真实起点共用时间轴");
    act("railCompact"); await wait();
    check(!q(".agp-rail .agp-subc-bar") && all(".agp-rail .agp-subc").length === 3, "紧凑列表只应隐藏时间轴");
    act("railCompact"); await wait();
    check(all(".agp-rail .agp-tl li[data-st]").length === 3, "执行记录首屏应为 3 组");
    act("railEarlier"); await wait();
    check(!older().length && all(".agp-rail .agp-tl li[data-st]").length === 4, "第一次展开应先显示已加载的组");
    act("railEarlier"); await wait();
    const p = older()[0]?.searchParams;
    check(older().length === 1 && p.get("id") === "parent001" && p.get("currentRun") === "1" && p.get("runStartIdx") === "1" && p.get("beforeIdx") === "6", "翻页应保留目标 ID 和本轮双游标");
    check(all(".agp-rail .agp-tl li[data-st]").length === 8, "翻页后应保留全部 8 组");
    act("railAll"); await wait();
    check(all(".agp-rail .agp-subc").length === 9, "展开后不应在第 8 个子项截断");
    act("railCompare"); await wait();
    check(rail()?.dataset.layout === "float" && !space(), "双任务对比应暂时撤销留位");
    const picks = () => all(".agp-rail select[data-pick]");
    const [a, b] = picks();
    check(picks().length === 2 && a.value !== b.value, "对比必须选择两个不同子项");
    check(Array.from(a.options).every((o) => o.value !== b.value || o.disabled), "对比槽位不可重复选择");
    const replacement = Array.from(a.options).find((o) => !o.disabled && o.value !== a.value).value;
    a.value = replacement; a.dispatchEvent(new Event("change", { bubbles: true })); await wait();
    check(picks()[0].value === replacement && picks()[1].value === b.value, "切换对比对象不应影响另一槽位");
    picks()[0].focus(); escape(); await wait();
    check(!picks().length && rail() && space(), "Esc 应只退出对比并恢复留位");
    act("railOverview"); await wait();
    check(calls("token-breakdown").length && calls("token-breakdown").every((u) => u.searchParams.get("metadataOnly") === "1"), "概览应强制使用纯元数据统计");
    act("activity"); await wait();
    check(!calls("mcp-calls").length, "展开侧栏、对比或概览不应自动读取工具详情");
    act("readMcp"); await wait();
    check(calls("mcp-calls").length === 1 && calls("mcp-calls")[0].searchParams.get("id") === "parent001", "主动读取仅限当前会话");
    check(q(".agp-pop")?.textContent.includes("synthetic_tool"), "手动请求的工具信息未显示");
    q(".agp-pop").focus(); escape(); await wait();
    check(!q(".agp-pop") && !rail()?.textContent.includes("synthetic_tool"), "关闭后工具信息应清空");
    await resize(580);
    check(rail()?.dataset.layout === "float" && !space(), "窄窗切为浮层时应撤销留位");
    check(rail().getBoundingClientRect().bottom <= q('[data-testid="agent-input-box"]').getBoundingClientRect().top, "浮层不应遮住输入框");
    q("textarea").focus(); escape(); await wait();
    check(rail(), "输入框 Esc 应留给宿主");
    q("#messages").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    check(rail(), "固定浮层不能因点击正文收起");
    // 用实测占位反推断点，仅让聊天区域净宽发生变化。
    for (const width of [401, 400, 399]) {
      await resize(width + reserved);
      const fit = width >= 400;
      check(rail()?.dataset.layout === (fit ? "reserve" : "float") && Boolean(space()) === fit, "聊天区域净宽断点出错：" + width);
      if (fit) check(q("#messages").getBoundingClientRect().width === width, "正文实际净宽不符：" + width);
    }
    await resize(740);
    check(rail()?.dataset.layout === "reserve" && space(), "恢复宽窗后应重建留位");
    // 旧桥会忽略 metadataOnly；切桥后不得沿用上一桥的能力或已读详情。
    const count = calls("token-breakdown").length;
    window.railV1 = false;
    window.config = { ...config, clientMcpDetail: false };
    window.__agpSummary.setBridges([{ ...bridge, port: 3333 }]); await wait(250);
    act("railOverview"); await wait();
    if (q('[data-act="activity"]')?.getAttribute("aria-expanded") === "false") act("activity");
    await wait();
    check(q(".agp-pop") && !q('[data-act="readMcp"]') && !q(".agp-pop").textContent.includes("synthetic_tool"), "禁用详情或切换桥后不应保留工具内容");
    check(calls("token-breakdown").length === count && calls("mcp-calls").length === 1, "旧桥概览不应触发可能读取正文的请求");
    q(".agp-pop").focus(); escape(); await wait();
    check(space(), "销毁前应仍处于宽窗留位状态");
    window.__agpSummary.destroy();
    check(!space() && !q(".agp-rail") && q("#messages").getBoundingClientRect().width === 740, "销毁后恢复全部宿主宽度");
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

for (const [name, client, scenario, content] of [
  ["活动会话拖动：左右留位、取消、拖回、召回、窄窗和卸载", true, activityDragSmoke, activityDragHost],
  ["桌面活动侧栏：本轮分页、九子任务、对比、隐私与留位恢复", true, railSmoke, railHost],
  ["桌面活动侧栏：等待、停止、复盘、断桥恢复及浮层关闭", true, railStatesSmoke, railHost],
  ["桌面摘要动态换位、点击、桥隔离与布局诊断", true, smoke],
  ["IDE 标题和输入区分别缺失、恢复", false, smoke],
  ["桌面标题栏穿透与拖动区：双摘要中心命中、互换、弹层可见和键盘焦点", true, titlebarSmoke, dragHost],
  ["桌面账号和原生设置同排、三语换绑、焦点与卸载恢复", true, accountSmoke, sidebar],
  ["#210：宿主账号读取失败后清理旧身份、恢复后重新上报", true, identitySmoke, '<main id="account-fixture"><div class="@container/titlebar"><div>Fixture</div><div data-testid="pane-titlebar-toolbar"></div></div></main>'],
  ["IDE 不接管原生设置", false, accountSmoke, sidebar],
]) test("Chromium 离线：" + name, { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "agp-summary-browser-"));
  try {
    const script = (s) => '<script nonce="fixture">' + s.replace(/<\/script/gi, "<\\/script") + "</script>";
    const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-fixture\'; style-src \'unsafe-inline\'">'
      + '<style>#bar,.agy-composer-footer{display:flex;width:1100px}#left,#right{width:540px}</style>'
      + (content || '<main><div id="bar" class="@container/titlebar"><div id="title"></div><div id="toolbar" data-testid="pane-titlebar-toolbar"></div></div></main>')
      + '<output id="verdict"></output>'
      + script("(" + fixture + ")(" + client + ")") + ["../../shared/summary-core.js", "../../shared/account-core.js", "../media/summary-page.js"].map((f) => script(fs.readFileSync(path.resolve(__dirname, f), "utf8"))).join("")
      + script("(" + scenario + ")(" + client + ")");
    const file = path.join(dir, "fixture.html");
    fs.writeFileSync(file, html);
    const out = spawnSync(process.env.AGP_TEST_CHROMIUM, ["--headless", "--disable-background-networking", "--disable-extensions", "--no-first-run",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + path.join(dir, "profile"),
      ...(content === activityDragHost || content === dragHost ? ["--window-size=1400,800"] : content === railHost ? ["--window-size=1000,760"] : []),
      "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(file).href], { windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    assert.ifError(out.error);
    assert.equal(out.status, 0, (out.stderr || "").slice(-500));
    const result = out.stdout.match(/<output id="verdict"([^>]*)>([^<]*)<\/output>/);
    assert.ok(result && result[1].includes('data-result="pass"'), result?.[2] || "摘要离线验收未完成");
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith("agp-summary-browser-")) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
