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
  const calls = { installs: 0, repairs: 0, opens: [], closes: [], order: [], prompts: [], states: [] };
  let status = options.status || "missing";
  const ops = {
    findClientDirs: () => options.noDefault ? [] : ["DESKTOP"],
    isDesktopClientDir: p => ["DESKTOP", "CUSTOM"].includes(p),
    detectDesktopPlugin: async () => ({ status, via: status === "unconfirmed" ? "dir" : "", error: "", ...(options.versionMismatch && status === "conflict" ? { versionMismatch: options.versionMismatch } : {}) }),
    installDesktopPlugin: async () => {
      calls.installs++; calls.order.push("install");
      status = options.after || "installed";
      return options.result || { ok: true, method: "agy", copied: [] };
    },
    repairDesktopPlugin: async () => { calls.repairs++; calls.order.push("repair"); status = "installed"; return options.repair || { ok: true, backupDir: "BAK", replaced: ["server.js"], created: [] }; },
    inspectDesktop: async () => options.process || { state: "running", instanceKey: "window-id" },
    closeDesktop: async (dir, opts) => { calls.closes.push({ dir, ...opts }); calls.order.push("close"); return { ok: true, state: "stopped", action: "closed" }; },
    reopenDesktop: async (dir, opts) => { calls.opens.push({ dir, ...opts }); calls.order.push("open"); return { ok: true, action: "opened" }; },
  };
  const message = async (key, ...args) => { calls.prompts.push(key); return options.respond?.(key, args); };
  const hub = createDesktopHub({
    vscode: { window: { showInformationMessage: message, showWarningMessage: message, showErrorMessage: message,
      showOpenDialog: async () => options.selection ? [{ fsPath: options.selection }] : [] },
      workspace: { getConfiguration: () => ({ get: () => true }) } },
    context: { globalState: { get: (k, d) => global.get(k) ?? d, update: async (k, v) => { global.set(k,v); } } },
    ideInstallDir: "IDE", srcDir: "PAYLOAD", t: k => k, log: () => {}, publish: s => calls.states.push(s), ops,
    // 不读本机真实的客户端自更新状态，保证用例互不干扰
    update: { read: () => null, isBusy: () => false, alreadyApplied: () => false },
  });
  return { hub, calls, global, change: value => { status = value; } };
}

test("侧栏缺插件只安装一次；客户端在运行时先确认并关闭先前识别的窗口，装完再重开", async () => {
  const { hub, calls } = fixture({ respond: k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined });
  await hub.refresh();
  await Promise.all([click(hub), click(hub)]);
  assert.equal(calls.installs, 1);
  assert.equal(hub.settings().desktopMonitorState, "ready");
  assert.deepEqual(calls.closes, [{ dir: "DESKTOP", instanceKey: "window-id" }]);
  assert.deepEqual(calls.order, ["close", "install", "open"]);
  assert.deepEqual(calls.opens, [{ dir: "DESKTOP", allowClose: false }]);
  await click(hub);
  assert.equal(calls.opens.length, 1);
  assert.equal(calls.installs, 1);
});

test("关闭前取消则保持桌面运行、什么都不装；原先未运行则不用关闭，装完直接打开", async () => {
  const cancel = fixture();
  await cancel.hub.refresh(); await click(cancel.hub);
  assert.equal(cancel.calls.installs, 0); assert.deepEqual(cancel.calls.closes, []); assert.deepEqual(cancel.calls.opens, []);
  const stopped = fixture({ process: { state: "stopped" } });
  await stopped.hub.refresh(); await click(stopped.hub);
  assert.equal(stopped.calls.installs, 1); assert.deepEqual(stopped.calls.closes, []);
  assert.equal(stopped.calls.opens[0].allowClose, false);
});

test("点击检测只选择已有桌面目录，不安装或启用翻译", async () => {
  const { hub, calls } = fixture({ noDefault: true, selection: "CUSTOM" });
  assert.equal(hub.settings().desktopMonitorState, "noClient");
  await click(hub);
  assert.deepEqual(hub.settings(), {desktopClientInstalled: true, desktopMonitorState: "missing", desktopMonitorRevision: 1});
  assert.equal(calls.installs, 0);
});

test("安装提示和侧栏共用安装器；失败后可再检测，未确认不复检，只恢复先前的运行状态", async () => {
  const { hub, calls } = fixture({ respond: k => k === "client.pluginMissing" ? "client.installPlugin" : k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined,
    result: { ok:false, reason:"unconfirmed", error:"PATH" }, after: "unconfirmed" });
  await hub.check(false);
  assert.equal(hub.settings().desktopMonitorState, "copied");
  assert.equal(calls.installs, 1); assert.equal(calls.closes.length, 1);
  assert.deepEqual(calls.opens, [{ dir: "DESKTOP", allowClose: false }]); assert.ok(!calls.prompts.includes("client.hubVerified"));
  assert.ok(calls.prompts.includes("client.hubCopied\nPATH"));
});

test("CLI 未确认且目录缺失时不自动提示；按明确的安装按钮才尝试官方安装", async () => {
  const { hub, calls } = fixture({ status:"listUnknownMissing", respond: k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined });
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
  const { hub, calls, change } = fixture({ status:"installed", respond: k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined });
  await hub.refresh(); const old = hub.settings(); change("missing"); await hub.refresh();
  await hub.action(old.desktopMonitorState, old.desktopMonitorRevision);
  await hub.action("missing", old.desktopMonitorRevision + 1);
  await hub.action(); assert.equal(calls.installs, 0);
  await click(hub); assert.equal(calls.installs, 1);
});

test("安装并重开后自动复检：插件已启用且客户端进程在运行才报告已确认，否则给出具体状态", async () => {
  const ok = fixture({ respond: k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined });
  await ok.hub.refresh(); await click(ok.hub);
  assert.ok(ok.calls.prompts.includes("client.hubVerified"));
  const bad = fixture({ process: { state: "stopped" } });
  await bad.hub.refresh(); await click(bad.hub);
  assert.ok(bad.calls.prompts.includes("client.hubVerifyFailed"));
  assert.ok(!bad.calls.prompts.includes("client.hubVerified"));
});

test("冲突自动修复：客户端在运行先确认并关闭，修复后重开并复检；取消则什么都不动", async () => {
  const yes = k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined;
  const ok = fixture({ status: "conflict", respond: yes });
  await ok.hub.refresh();
  assert.equal(ok.hub.settings().desktopMonitorState, "conflict");
  await click(ok.hub);
  assert.deepEqual(ok.calls.order, ["close", "repair", "open"]);
  assert.ok(ok.calls.prompts.includes("client.hubConflictFixed")); assert.ok(ok.calls.prompts.includes("client.hubVerified"));
  const no = fixture({ status: "conflict" });
  await no.hub.refresh(); await click(no.hub);
  assert.equal(no.calls.repairs, 0); assert.deepEqual(no.calls.closes, []); assert.deepEqual(no.calls.opens, []);
});

test("冲突修复失败：给出日志，先前在运行的客户端被恢复运行，不做复检", async () => {
  const bad = fixture({ status: "conflict", repair: { ok: false, reason: "io", error: "LOG-BODY" }, respond: k => k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined });
  await bad.hub.refresh(); await click(bad.hub);
  assert.ok(bad.calls.prompts.some(p => p.startsWith("client.hubConflictFailed")));
  assert.deepEqual(bad.calls.opens, [{ dir: "DESKTOP", allowClose: false }]);
  assert.ok(!bad.calls.prompts.includes("client.hubVerified"));
});

test("启动自检：仅版本落后的冲突给出升级提示，点升级才先确认再关闭、备份修复、重开；不自动执行", async () => {
  const yes = (k) => (k === "client.hubUpgradeAvailable" ? "client.hubUpgrade" : k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined);
  const mismatch = { installed: "2.6.8", packaged: "2.6.10", outdated: true };
  const ok = fixture({ status: "conflict", versionMismatch: mismatch, respond: yes });
  await ok.hub.check(false);
  assert.ok(ok.calls.prompts.includes("client.hubUpgradeAvailable"));
  assert.equal(ok.calls.repairs, 1);
  assert.deepEqual(ok.calls.order, ["close", "repair", "open"]);
  // 选「稍后」：只提示，不关闭、不修复、不重开
  const later = fixture({ status: "conflict", versionMismatch: mismatch, respond: (k) => (k === "client.hubUpgradeAvailable" ? "common.later" : undefined) });
  await later.hub.check(false);
  assert.ok(later.calls.prompts.includes("client.hubUpgradeAvailable"));
  assert.equal(later.calls.repairs, 0);
  assert.deepEqual(later.calls.closes, []);
  assert.deepEqual(later.calls.opens, []);
  // 同一目标、同一安装包版本的启动提示不重复弹
  await later.hub.check(false);
  assert.equal(later.calls.prompts.filter((p) => p === "client.hubUpgradeAvailable").length, 1);
  // 已安装版本更新（非落后）或没有版本信息的冲突：不出升级提示，也不修复
  for (const versionMismatch of [{ installed: "2.7.0", packaged: "2.6.10", outdated: false }, undefined]) {
    const other = fixture({ status: "conflict", versionMismatch, respond: yes });
    await other.hub.check(false);
    assert.ok(!other.calls.prompts.includes("client.hubUpgradeAvailable"));
    assert.equal(other.calls.repairs, 0);
  }
});

test("启动自检 upgradeOnly：只提示版本落后的升级；缺失状态不弹窗（常规 check 才提示）；点升级仍先确认再修复", async () => {
  // 缺插件：启动自检不弹安装提示，保持原有的静默状态刷新
  const missing = fixture({ status: "missing" });
  await missing.hub.check(false, true);
  assert.deepEqual(missing.calls.prompts, []);
  assert.equal(missing.calls.installs, 0);
  const normal = fixture({ status: "missing" });
  await normal.hub.check(false);
  assert.ok(normal.calls.prompts.includes("client.pluginMissing"));
  // 版本落后：启动自检给出升级提示，选升级后先确认关闭客户端，再备份修复并重开
  const yes = (k) => (k === "client.hubUpgradeAvailable" ? "client.hubUpgrade" : k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined);
  const up = fixture({ status: "conflict", versionMismatch: { installed: "2.6.8", packaged: "2.6.10", outdated: true }, respond: yes });
  await up.hub.check(false, true);
  assert.ok(up.calls.prompts.includes("client.hubUpgradeAvailable"));
  assert.deepEqual(up.calls.order, ["close", "repair", "open"]);
  // 冲突但不是版本落后（内容被改动、没有版本信息）：启动自检不弹窗
  const other = fixture({ status: "conflict", respond: yes });
  await other.hub.check(false, true);
  assert.deepEqual(other.calls.prompts, []);
  assert.equal(other.calls.repairs, 0);
});

test("升级提示的「不再提醒」独立记录：只忽略该安装包版本，不受缺插件提示的「不再提醒」影响，安装包版本变化后重新提示", async () => {
  const mismatch = { installed: "2.6.8", packaged: "2.6.10", outdated: true };
  const opts = { status: "conflict", versionMismatch: mismatch, respond: (k) => (k === "client.hubUpgradeAvailable" ? "client.neverAsk" : undefined) };
  const f = fixture(opts);
  const upgradeCount = (x) => x.calls.prompts.filter((p) => p === "client.hubUpgradeAvailable").length;
  await f.hub.check(false, true);
  assert.equal(upgradeCount(f), 1);
  assert.equal(f.global.get("antigravityProxy.client.upgradeIgnoredVersion"), "2.6.10");
  // 缺插件提示用的「不再提醒」键没有被写入
  assert.equal(f.global.has("antigravityProxy.client.pluginNeverAsk"), false);
  assert.equal(f.calls.repairs, 0);
  // 同一安装包版本：启动自检不再弹
  await f.hub.check(false, true);
  assert.equal(upgradeCount(f), 1);
  // 手动检测不受忽略限制
  await f.hub.check(true);
  assert.equal(upgradeCount(f), 2);
  // 安装包版本变化：重新提示
  opts.versionMismatch = { installed: "2.6.8", packaged: "2.6.11", outdated: true };
  await f.hub.check(false, true);
  assert.equal(upgradeCount(f), 3);
  // 缺插件提示选过「不再提醒」：升级提示仍会出现
  const g = fixture({ status: "conflict", versionMismatch: mismatch });
  g.global.set("antigravityProxy.client.pluginNeverAsk", true);
  await g.hub.check(false, true);
  assert.equal(upgradeCount(g), 1);
  // 常规（非升级专用）的自检仍被它屏蔽
  const blocked = fixture({ status: "missing" });
  blocked.global.set("antigravityProxy.client.pluginNeverAsk", true);
  await blocked.hub.check(false);
  assert.deepEqual(blocked.calls.prompts, []);
});
