// 更新链路单元测试：IDE 自身 DLL 比对与更新（ideDllUpdate）、插件自更新的调度与多窗口去重（updater）、
// 桌面监控插件在客户端未运行时的静默升级（desktopHub）。全部用内存替身与临时目录，不联网、不碰真实安装。
// 运行：node --test resources/ide-extension/test/updateFlow.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createIdeDllCheck, PROMPTED_KEY, SNOOZE_MS } = require("../lib/ideDllUpdate");
const { compareClientDll, updateClientDll } = require("../lib/clientPatch");
const { ExtensionUpdater } = require("../lib/updater");
const { createDesktopHub } = require("../lib/desktopHub");

const X64 = 0x8664;
const X86 = 0x014c;
/** @type {string[]} */
const tmpRoots = [];
const mkTmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpRoots.push(d); return d; };
test.after(() => { for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true }); });

/** 最小 PE 头（与 clientPatch.test.js 相同）：e_lfanew=0x80，"PE\0\0" 后紧跟 Machine；tag 让内容（哈希）不同 */
function makePe(machine, tag = "") {
  const buf = Buffer.alloc(512);
  buf.writeUInt32LE(0x80, 0x3c);
  Buffer.from([0x50, 0x45, 0x00, 0x00]).copy(buf, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  return Buffer.concat([buf, Buffer.from(tag)]);
}

/** 内存 globalState */
function memState() {
  const m = new Map();
  return { m, get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { m.set(k, v); } };
}

// ============================================================
// IDE 自身 DLL
// ============================================================

/** IDE 目录（Antigravity IDE.exe + 旧 version.dll）与插件内置 DLL；用真实的 compare / update */
function ideFixture(opts = {}) {
  const root = mkTmp("agp-ide-dll-");
  const ideDir = path.join(root, "Antigravity IDE");
  fs.mkdirSync(ideDir, { recursive: true });
  fs.writeFileSync(path.join(ideDir, "Antigravity IDE.exe"), makePe(opts.exeMachine || X64));
  if (opts.ideDll !== false) fs.writeFileSync(path.join(ideDir, "version.dll"), makePe(X64, opts.ideTag ?? "old"));
  const payloadDll = path.join(root, "payload-version.dll");
  fs.writeFileSync(payloadDll, makePe(opts.payloadMachine || X64, opts.payloadTag ?? "new"));
  const calls = { prompts: [], infos: [], errors: [], updated: 0, restarts: 0, updateArgs: [] };
  let clock = opts.now || 1_000_000;
  const state = memState();
  const check = createIdeDllCheck({
    installDir: ideDir,
    exeName: "Antigravity IDE.exe",
    payloadDll,
    compare: compareClientDll,
    update: (...a) => { calls.updateArgs.push(a[3]); return updateClientDll(...a); },
    state,
    ui: {
      showWarningMessage: async (msg, ...items) => { calls.prompts.push(msg); return opts.pick ? opts.pick(items) : undefined; },
      showInformationMessage: async (msg) => { calls.infos.push(msg); return undefined; },
      showErrorMessage: async (msg) => { calls.errors.push(msg); return undefined; },
    },
    t: (k, p) => (p && p.error ? `${k}:${p.error}` : k),
    log: () => {},
    onUpdated: async () => { calls.updated++; },
    restart: async () => { calls.restarts++; },
    now: () => clock,
  });
  return { check, calls, state, ideDir, payloadDll, advance: (ms) => { clock += ms; } };
}

test("IDE DLL：与内置不同才提示；点「稍后」后 12 小时内不再提示（手动除外），内置 DLL 变了或超时后再提示", async () => {
  const f = ideFixture();
  assert.equal(await f.check.check(), "later");
  assert.deepEqual(f.calls.prompts, ["ide.dllDiffers"]);
  assert.equal(f.state.get(PROMPTED_KEY).sha.length, 64);
  // 10 分钟后的复检：同一份内置 DLL 不重复打扰（多个窗口共用这条记录）
  f.advance(10 * 60 * 1000);
  assert.equal(await f.check.check(), "snoozed");
  assert.equal(f.calls.prompts.length, 1);
  // 手动触发不受限
  assert.equal(await f.check.check(true), "later");
  assert.equal(f.calls.prompts.length, 2);
  // 超过间隔再提示
  f.advance(SNOOZE_MS + 1);
  assert.equal(await f.check.check(), "later");
  assert.equal(f.calls.prompts.length, 3);
  // 内置 DLL 换了（插件升级）：立即再提示
  fs.writeFileSync(f.payloadDll, makePe(X64, "newer"));
  assert.equal(await f.check.check(), "later");
  assert.equal(f.calls.prompts.length, 4);
});

test("IDE DLL：点「更新并重启 IDE」→ 按 IDE 主程序校验架构、旧 DLL 改名保留、换入内置 DLL → 刷新状态并重启", async () => {
  const f = ideFixture({ pick: (items) => items[0] });
  assert.equal(await f.check.check(), "updated");
  assert.deepEqual(f.calls.updateArgs, ["Antigravity IDE.exe"]);
  assert.deepEqual(fs.readFileSync(path.join(f.ideDir, "version.dll")), fs.readFileSync(f.payloadDll));
  const kept = fs.readdirSync(f.ideDir).filter((n) => n.startsWith("version.dll.agp-old-"));
  assert.equal(kept.length, 1);
  assert.ok(fs.readFileSync(path.join(f.ideDir, kept[0])).toString().endsWith("old"));
  assert.equal(f.calls.updated, 1);
  assert.equal(f.calls.restarts, 1);
  // 换好以后再检：相同，不再提示
  assert.equal(await f.check.check(), "same");
  assert.equal(f.calls.prompts.length, 1);
  // 手动检查相同时给出“已是内置版本”
  assert.equal(await f.check.check(true), "same");
  assert.deepEqual(f.calls.infos, ["ide.dllUpToDate"]);
});

test("IDE DLL：架构不一致拒绝更新且不重启；缺失 / 相同 / 插件没带 DLL 都不提示；并发检测只弹一次", async () => {
  const arch = ideFixture({ pick: (items) => items[0], exeMachine: X86 });
  assert.equal(await arch.check.check(), "failed");
  assert.equal(arch.calls.restarts, 0);
  assert.ok(arch.calls.errors[0].startsWith("ide.dllArchMismatch"));
  assert.ok(fs.readFileSync(path.join(arch.ideDir, "version.dll")).toString().endsWith("old"));

  const missing = ideFixture({ ideDll: false });
  assert.equal(await missing.check.check(), "missing");
  const same = ideFixture({ ideTag: "x", payloadTag: "x" });
  assert.equal(await same.check.check(), "same");
  const noPayload = ideFixture();
  fs.unlinkSync(noPayload.payloadDll);
  assert.equal(await noPayload.check.check(), "noPayload");
  for (const x of [missing, same, noPayload]) assert.deepEqual(x.calls.prompts, []);

  // 启动检测与定时检测撞在一起：第二个直接返回 busy
  let release;
  const slow = ideFixture({ pick: () => new Promise((r) => { release = r; }) });
  const first = slow.check.check();
  assert.equal(await slow.check.check(), "busy");
  release(undefined);
  assert.equal(await first, "later");
  assert.equal(slow.calls.prompts.length, 1);
});

// ============================================================
// 插件自更新
// ============================================================

/** 最小 vscode 替身：配置读默认值（可覆盖），消息记录下来 */
function fakeVscode(config = {}) {
  const shown = [];
  return {
    shown,
    vscode: {
      workspace: { getConfiguration: () => ({ get: (k, d) => (k in config ? config[k] : d) }) },
      window: { showInformationMessage: async (m) => { shown.push(m); return undefined; }, showWarningMessage: async (m) => { shown.push(m); return undefined; }, showErrorMessage: async (m) => { shown.push(m); return undefined; } },
      commands: { executeCommand: async () => undefined },
      env: { openExternal: async () => true },
      Uri: { parse: (u) => u, file: (p) => p },
    },
  };
}

function makeUpdater(config, globalState = memState()) {
  const v = fakeVscode(config);
  const u = new ExtensionUpdater({
    vscode: /** @type {any} */ (v.vscode),
    context: /** @type {any} */ ({ extension: { packageJSON: { version: "2.6.14" } }, globalState, globalStorageUri: { fsPath: os.tmpdir() } }),
    info: /** @type {any} */ ({ installDir: os.tmpdir() }),
    t: (k) => k,
    log: () => {},
    getProxy: () => null,
  });
  return { u, shown: v.shown, globalState };
}

const release = (tag) => ({ tag, version: tag.replace(/^v/, ""), name: tag, body: "", htmlUrl: "https://example.invalid", publishedAt: "", assets: [{ name: `antigravity-proxy-${tag}-ide-extension-win-${process.arch === "ia32" ? "x86" : "x64"}.vsix`, size: 1, url: "https://example.invalid/a.vsix" }] });

test("插件自更新：默认自动更新、每 1 小时；每次启动都检查（不再按上次检查时间跳过）", (t) => {
  const { u } = makeUpdater({});
  assert.deepEqual([u.settings().mode, u.settings().intervalHours, u.settings().delaySeconds], ["auto", 1, 20]);
  assert.equal(makeUpdater({ "update.mode": "notify" }).u.settings().mode, "notify");
  assert.equal(makeUpdater({ "update.intervalHours": 0.2 }).u.settings().intervalHours, 1);
  // 调度：启动 20 秒后检查一次，之后每小时一次
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let checks = 0;
  u.check = async () => { checks++; return u.state; };
  u.start();
  t.mock.timers.tick(19_999);
  assert.equal(checks, 0);
  t.mock.timers.tick(1);
  assert.equal(checks, 1);
  t.mock.timers.tick(3600 * 1000);
  assert.equal(checks, 2);
  u.stop();
  // 第二次启动（例如刚重启 IDE）照样检查
  u.start();
  t.mock.timers.tick(20_000);
  assert.equal(checks, 3);
  u.stop();
});

test("插件自更新：同一新版本已由其它窗口装好时不重复下载，本窗口只提示一次重载（手动检查总是提示）", async () => {
  const shared = memState();
  const a = makeUpdater({}, shared);
  let downloads = 0;
  a.u.downloadAndInstall = async () => { downloads++; await shared.update("antigravityProxy.update.installedTag", "v2.6.15"); return a.u.state; };
  await a.u.applyRelease(release("v2.6.15"), "direct", false);
  assert.equal(downloads, 1);
  // 另一个窗口：同一 globalState
  const b = makeUpdater({}, shared);
  b.u.downloadAndInstall = async () => { downloads++; return b.u.state; };
  await b.u.applyRelease(release("v2.6.15"), "direct", false);
  await b.u.applyRelease(release("v2.6.15"), "direct", false);
  assert.equal(downloads, 1);
  assert.equal(b.u.getState().status, "installed");
  assert.equal(b.shown.filter((m) => m === "upd.installed").length, 1);
  await b.u.applyRelease(release("v2.6.15"), "direct", true);
  assert.equal(b.shown.filter((m) => m === "upd.installed").length, 2);
  // 更新的版本又出来了：照常下载
  await b.u.applyRelease(release("v2.6.16"), "direct", false);
  assert.equal(downloads, 2);
  // 只提示模式不自动下载
  const c = makeUpdater({ "update.mode": "notify" });
  c.u.downloadAndInstall = async () => { downloads++; return c.u.state; };
  await c.u.applyRelease(release("v2.6.17"), "direct", false);
  assert.equal(downloads, 2);
  assert.equal(c.shown.filter((m) => m === "upd.notifyBody").length, 1);
});

test("插件自更新：Release API 全部失败时改读校验清单兜底；两者都失败才报错", async () => {
  // API 失败、清单成功：用清单生成的 Release 继续走 applyRelease，来源记为清单所在的源
  const { u } = makeUpdater({});
  /** @type {string[]} */
  const urls = [];
  u.fetchReleaseVia = async (url) => {
    urls.push(url);
    if (url.includes("api.github.com")) return { release: null, source: "", error: "direct returned HTTP 403" };
    return { release: release("v2.6.99"), source: "gh-proxy.com", error: "" };
  };
  /** @type {any[]} */
  const applied = [];
  u.applyRelease = async (rel, source, manual) => { applied.push([rel.tag, source, manual]); };
  await u.check();
  assert.deepEqual(urls, [
    "https://api.github.com/repos/yuaotian/antigravity-proxy/releases/latest",
    "https://github.com/yuaotian/antigravity-proxy/releases/latest/download/SHA256SUMS.txt",
  ]);
  assert.deepEqual(applied, [["v2.6.99", "gh-proxy.com", false]]);

  // API 成功：不读清单
  const ok = makeUpdater({}).u;
  const okUrls = [];
  ok.fetchReleaseVia = async (url) => { okUrls.push(url); return { release: release("v2.6.99"), source: "direct", error: "" }; };
  ok.applyRelease = async () => {};
  await ok.check();
  assert.equal(okUrls.length, 1);

  // 两者都失败：进入 error 状态，错误信息取清单兜底的最后一个错误
  const bad = makeUpdater({}).u;
  bad.fetchReleaseVia = async (url) => ({ release: null, source: "", error: url.includes("api.github.com") ? "api failed" : "sums failed" });
  await bad.check();
  assert.equal(bad.getState().status, "error");
  assert.equal(bad.getState().error, "upd.checkFailed");
});

test("桌面插件自更新：Release API 失败时改读校验清单兜底；API 成功时不读清单；全是错误页时返回 null", async () => {
  const { createSelfUpdate } = require("../../desktop-plugin/self-update");
  const GR = require("../lib/githubRelease");
  const hex = "c".repeat(64);
  const sums = `${hex}  antigravity-proxy-v2.6.30-ide-extension-win-x64.vsix\n${hex}  antigravity-proxy-v2.6.30-ide-win-x64.zip\n`;
  const ok = (text) => ({ status: 200, body: Buffer.from(text) });
  /** 内存替身：记录请求地址与日志，不联网 */
  const make = (handler) => {
    /** @type {string[]} */
    const urls = [];
    /** @type {string[]} */
    const logs = [];
    const su = createSelfUpdate({
      home: mkTmp("agp-selfupd-"),
      request: async (url) => { urls.push(url); return handler(url); },
      download: async () => { throw new Error("not used"); },
      log: (t) => logs.push(t),
    });
    return { su, urls, logs };
  };

  // API 各路线（未配代理：gh-proxy.com、wget.la、直连）都 403 → 清单经第一个镜像取到
  const a = make((url) => (url.includes("api.github.com") ? { status: 403, body: Buffer.from("{}") } : ok(sums)));
  const rel = await a.su.fetchRelease();
  assert.equal(rel.tag, "v2.6.30");
  assert.equal(rel.body, "");
  assert.equal(GR.pickVsixAsset(rel.assets, "x64").url, "https://github.com/yuaotian/antigravity-proxy/releases/download/v2.6.30/antigravity-proxy-v2.6.30-ide-extension-win-x64.vsix");
  assert.equal(a.urls.filter((u) => u.includes("api.github.com")).length, 3);
  assert.equal(a.urls.at(-1), "https://gh-proxy.com/https://github.com/yuaotian/antigravity-proxy/releases/latest/download/SHA256SUMS.txt");
  assert.ok(a.logs.some((t) => t.includes("改读发布校验清单")));

  // API 成功：直接用，不读清单
  const b = make(() => ok(JSON.stringify({ tag_name: "v2.6.31", assets: [] })));
  assert.equal((await b.su.fetchRelease()).tag, "v2.6.31");
  assert.equal(b.urls.length, 1);

  // 所有源都返回 200 + 错误页：逐源换完后返回 null（API 3 个 + 清单 3 个）
  const c = make(() => ok("<html>error</html>"));
  assert.equal(await c.su.fetchRelease(), null);
  assert.equal(c.urls.length, 6);
});

// ============================================================
// 桌面监控插件静默升级
// ============================================================

/** 与 desktopHub.test.js 同构的替身；额外带已装版本与真实的安装包 plugin.json（autoUpgrade 用它做廉价比较） */
function hubFixture(options = {}) {
  const global = new Map();
  const calls = { repairs: 0, closes: 0, opens: 0, prompts: [], infos: [], inspects: 0 };
  const srcDir = mkTmp("agp-hub-src-");
  fs.writeFileSync(path.join(srcDir, "plugin.json"), JSON.stringify({ version: options.packaged || "2.6.15" }));
  let status = options.status || "conflict";
  let installed = options.installed || "2.6.13";
  const mismatch = () => (status === "conflict" ? { versionMismatch: { installed, packaged: options.packaged || "2.6.15", outdated: true } } : {});
  const ops = {
    findClientDirs: () => ["DESKTOP"],
    isDesktopClientDir: (p) => p === "DESKTOP",
    // 状态检测（不带安装包）只给版本；完整检测（带安装包）才给出版本落后
    detectDesktopPlugin: async (o) => ({ status: o && o.srcDir ? status : "installed", via: "", error: "", version: installed, ...(o && o.srcDir ? mismatch() : {}) }),
    installDesktopPlugin: async () => ({ ok: true, method: "agy", copied: [] }),
    repairDesktopPlugin: async () => {
      calls.repairs++;
      if (options.repairFails) return { ok: false, error: "EBUSY: locked" };
      status = "installed"; installed = options.packaged || "2.6.15";
      return { ok: true, backupDir: "BAK", replaced: ["server.js"], created: [] };
    },
    inspectDesktop: async () => { calls.inspects++; return options.process || { state: "stopped" }; },
    closeDesktop: async () => { calls.closes++; return { ok: true, state: "stopped", action: "closed" }; },
    reopenDesktop: async () => { calls.opens++; return { ok: true, action: "opened" }; },
  };
  const hub = createDesktopHub({
    vscode: /** @type {any} */ ({
      window: {
        showInformationMessage: async (k) => { calls.infos.push(k); return options.respond ? options.respond(k) : undefined; },
        showWarningMessage: async (k) => { calls.prompts.push(k); return options.respond ? options.respond(k) : undefined; },
        showErrorMessage: async (k) => { calls.prompts.push(k); return undefined; },
      },
      workspace: { getConfiguration: () => ({ get: () => true }) },
    }),
    context: /** @type {any} */ ({ globalState: { get: (k, d) => global.get(k) ?? d, update: async (k, v) => { global.set(k, v); } } }),
    ideInstallDir: "IDE", srcDir, t: (k) => k, log: () => {}, publish: () => {}, ops,
    // 默认没有客户端自更新状态；需要时由用例注入，避免读到本机真实状态文件
    update: options.update || { read: () => null, isBusy: () => false, alreadyApplied: () => false },
  });
  return { hub, calls, global };
}

test("桌面插件：版本落后时启动自检只提示，不再静默升级；点升级才关闭/修复/重开", async () => {
  const yes = (k) => (k === "client.hubUpgradeAvailable" ? "client.hubUpgrade" : k === "client.hubConfirmCloseFirst" ? "client.hubCloseAndInstall" : undefined);
  const f = hubFixture({ process: { state: "running", instanceKey: "w" }, respond: yes });
  await f.hub.check(false, true);
  assert.equal(f.calls.repairs, 1);
  assert.deepEqual(f.calls.prompts, ["client.hubUpgradeAvailable"]);
  // 关闭确认走信息框（showInformationMessage），不是警告框
  assert.ok(f.calls.infos.includes("client.hubConfirmCloseFirst"));
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.opens, 1);
  // 选「稍后」：只提示，不关闭、不修复、不重开
  const later = hubFixture({ respond: () => "common.later" });
  await later.hub.check(false, true);
  assert.equal(later.calls.repairs, 0);
  assert.equal(later.calls.closes + later.calls.opens, 0);
  assert.deepEqual(later.calls.prompts, ["client.hubUpgradeAvailable"]);
});

test("桌面插件：客户端运行中或状态不明时仍弹升级提示；对该版本选过「不再提醒」则什么都不做", async () => {
  for (const process of [{ state: "running", instanceKey: "w" }, { state: "unknown" }]) {
    const f = hubFixture({ process });
    await f.hub.check(false, true);
    assert.equal(f.calls.repairs, 0);
    assert.deepEqual(f.calls.prompts, ["client.hubUpgradeAvailable"]);
  }
  const ignored = hubFixture();
  ignored.global.set("antigravityProxy.client.upgradeIgnoredVersion", "2.6.15");
  await ignored.hub.check(false, true);
  assert.equal(ignored.calls.repairs + ignored.calls.inspects, 0);
  assert.deepEqual(ignored.calls.prompts, []);
});

test("桌面插件：客户端自更新进行中或已装好待重启时，IDE 不提示也不升级", async () => {
  const busy = hubFixture({ update: { read: () => ({ phase: "downloading", updatedAt: Date.now() }), isBusy: () => true, alreadyApplied: () => false } });
  await busy.hub.check(false, true);
  assert.equal(busy.calls.repairs, 0);
  assert.deepEqual(busy.calls.prompts, []);

  const applied = hubFixture({
    update: {
      read: () => ({ phase: "ready-to-restart", to: "2.6.15" }),
      isBusy: () => false,
      alreadyApplied: (_state, packaged) => packaged === "2.6.15",
    },
  });
  await applied.hub.check(false, true);
  assert.equal(applied.calls.repairs, 0);
  assert.deepEqual(applied.calls.prompts, []);
});

test("自更新残留清理：只保留刚装好的版本目录，非版本名的条目不碰", () => {
  const { pruneUpdates } = require("../lib/updater");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-updates-"));
  try {
    for (const n of ["v2.6.13", "v2.6.14", "v2.6.15", "notes"]) fs.mkdirSync(path.join(root, n));
    fs.writeFileSync(path.join(root, "v2.6.14", "a.vsix"), "x");
    pruneUpdates(root, "v2.6.15");
    assert.deepEqual(fs.readdirSync(root).sort(), ["notes", "v2.6.15"]);
    pruneUpdates(path.join(root, "missing"), "v1");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
