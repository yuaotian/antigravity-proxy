// 只跑真实入口编排；VS Code 对话框、插件目录、CLI 及桌面进程均为内存替身。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDesktopHub } = require("../lib/desktopHub");

function click(hub) {
  const { desktopMonitorState, desktopMonitorRevision } = hub.settings();
  return hub.action(desktopMonitorState, desktopMonitorRevision);
}

function fixture(options = {}) {
  const global = new Map();
  const calls = { installs: 0, opens: [], prompts: [], states: [] };
  let status = options.status || "missing";
  const ops = {
    findClientDirs: () => options.noDefault ? [] : ["DESKTOP"],
    isDesktopClientDir: p => ["DESKTOP", "CUSTOM"].includes(p),
    detectDesktopPlugin: async () => ({ status, via: status === "unconfirmed" ? "dir" : "", error: "" }),
    installDesktopPlugin: async () => {
      calls.installs++;
      status = options.after || "installed";
      return options.result || { ok: true, method: "agy", copied: [] };
    },
    inspectDesktop: async () => options.process || { state: "running", instanceKey: "window-id" },
    reopenDesktop: async (dir, opts) => { calls.opens.push({ dir, ...opts }); return { ok: true, action: "opened" }; },
  };
  const message = async (key, ...args) => { calls.prompts.push(key); return options.respond?.(key, args); };
  const hub = createDesktopHub({
    vscode: { window: { showInformationMessage: message, showWarningMessage: message, showErrorMessage: message,
      showOpenDialog: async () => options.selection ? [{ fsPath: options.selection }] : [] },
      workspace: { getConfiguration: () => ({ get: () => true }) } },
    context: { globalState: { get: (k, d) => global.get(k) ?? d, update: async (k, v) => { global.set(k,v); } } },
    ideInstallDir: "IDE", srcDir: "PAYLOAD", t: k => k, log: () => {}, publish: s => calls.states.push(s), ops,
  });
  return { hub, calls, change: value => { status = value; } };
}

test("侧栏缺插件只安装一次；确认只重启先前识别的桌面窗口", async () => {
  const { hub, calls } = fixture({ respond: k => k === "client.hubConfirmRestart" ? "client.hubRestart" : undefined });
  await hub.refresh();
  await Promise.all([click(hub), click(hub)]);
  assert.equal(calls.installs, 1);
  assert.equal(hub.settings().desktopMonitorState, "ready");
  assert.deepEqual(calls.opens, [{ dir: "DESKTOP", allowClose: true, instanceKey: "window-id" }]);
  await click(hub);
  assert.equal(calls.opens.length, 1);
  assert.equal(calls.installs, 1);
});

test("安装后取消保持桌面运行；原先未运行则按打开处理", async () => {
  const cancel = fixture();
  await cancel.hub.refresh(); await click(cancel.hub);
  assert.deepEqual(cancel.calls.opens, []);
  const stopped = fixture({ process: { state: "stopped" }, respond: k => k === "client.hubConfirmOpen" ? "client.hubOpen" : undefined });
  await stopped.hub.refresh(); await click(stopped.hub);
  assert.equal(stopped.calls.opens[0].allowClose, false);
});

test("点击检测只选择已有桌面目录，不安装或启用翻译", async () => {
  const { hub, calls } = fixture({ noDefault: true, selection: "CUSTOM" });
  assert.equal(hub.settings().desktopMonitorState, "noClient");
  await click(hub);
  assert.deepEqual(hub.settings(), {desktopClientInstalled: true, desktopTranslationAvailable: false, desktopMonitorState: "missing", desktopMonitorRevision: 1});
  assert.equal(calls.installs, 0);
});

test("安装提示和侧栏共用安装器；失败后可再检测，未确认不自动重开", async () => {
  const { hub, calls } = fixture({ respond: k => k === "client.pluginMissing" ? "client.installPlugin" : undefined,
    result: { ok:false, reason:"unconfirmed", error:"PATH" }, after: "unconfirmed" });
  await hub.check(false);
  assert.equal(hub.settings().desktopMonitorState, "copied");
  assert.equal(calls.installs, 1); assert.deepEqual(calls.opens, []);
  assert.ok(calls.prompts.includes("client.hubCopied\nPATH"));
});

test("CLI 未确认且目录缺失时不自动提示；按明确的安装按钮才尝试官方安装", async () => {
  const { hub, calls } = fixture({ status:"listUnknownMissing" });
  await hub.check();
  assert.equal(hub.settings().desktopMonitorState, "missingUnverified");
  assert.equal(calls.prompts.length, 0);
  await click(hub); assert.equal(calls.installs, 1);
});

test("按钮呈现后环境改变，不将打开误作安装；无窗口身份不发退出请求", async () => {
  const ready = fixture({ status:"installed" });
  await ready.hub.refresh(); ready.change("missing"); await click(ready.hub);
  assert.equal(ready.calls.installs, 0); assert.deepEqual(ready.calls.opens, []);
  const hidden = fixture({ process: { state:"running" }, respond: () => "client.hubRestart" });
  await hidden.hub.refresh(); await click(hidden.hub);
  assert.deepEqual(hidden.calls.opens, []);
  assert.ok(!hidden.calls.prompts.includes("client.hubConfirmRestart"));
});

test("后台已更新而页面尚未重绘，旧状态和错目标代次均只刷新不安装", async () => {
  const { hub, calls, change } = fixture({ status:"installed" });
  await hub.refresh(); const old = hub.settings(); change("missing"); await hub.refresh();
  await hub.action(old.desktopMonitorState, old.desktopMonitorRevision);
  await hub.action("missing", old.desktopMonitorRevision + 1);
  await hub.action(); assert.equal(calls.installs, 0);
  await click(hub); assert.equal(calls.installs, 1);
});
