"use strict";

// 全部进程操作由内存替身接管；临时目录内只有空占位文件，不启动或关闭真实程序。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { isDesktopClientDir, createDesktopLifecycle } = require("../lib/desktopLifecycle");

function fixture(t) {
  // 必须用 realpathSync.native：被测代码按 native 口径校验路径，CI（Windows runner）的 TEMP 是 8.3 短路径，非 native 版本不会展开短名，会导致路径比对失败
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "agp-life-"));
  const dir = path.join(root, "Desktop's [test]");
  fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
  fs.writeFileSync(path.join(dir, "resources", "app.asar"), "");
  const exe = path.join(dir, "Antigravity.exe");
  fs.writeFileSync(exe, "");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dir, exe };
}

const stopped = { state: "stopped", action: "inspected" };
const running = { state: "running", action: "inspected", instanceKey: "101:103" };
const opened = { state: "running", action: "opened" };

function simulate(exe, ...steps) {
  const calls = [];
  const api = createDesktopLifecycle(async (target, mode, key) => {
    assert.equal(target, exe);
    calls.push([mode, key]);
    const s = steps.shift();
    assert.ok(s, "意外的进程操作：" + mode);
    return s;
  });
  return { ...api, calls };
}

test("Windows PowerShell 5.1 可解析固定帮助脚本（只解析，不执行任何进程操作）", { skip: process.platform !== "win32" }, () => {
  const source = fs.readFileSync(require.resolve("../lib/desktopLifecycle"), "utf8");
  const script = source.match(/const WINDOWS_ACTION = String\.raw\x60([\s\S]*?)\x60;/);
  assert.ok(script);
  const parser = "$t=$null;$e=$null;$null=[Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$t,[ref]$e);if($e.Count){throw ($e -join '; ')}";
  execFileSync(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", parser],
    { input: script[1], windowsHide: true, timeout: 10000 });
});

test("只关闭不重开：未运行直接成功；运行中须有窗口身份且与确认时一致，只发正常关闭", async (t) => {
  const { dir, exe } = fixture(t);
  const a = simulate(exe, stopped);
  assert.deepEqual(await a.closeDesktop(dir), { ok: true, state: "stopped", action: "alreadyStopped" });
  assert.deepEqual(a.calls.map(([mode]) => mode), ["inspect"]);
  const b = simulate(exe, running, { state: "stopped", action: "closed" });
  assert.deepEqual(await b.closeDesktop(dir, { instanceKey: "101:103" }), { ok: true, state: "stopped", action: "closed" });
  assert.deepEqual(b.calls, [["inspect", undefined], ["close", "101:103"]]);
  const c = simulate(exe, running);
  assert.equal((await c.closeDesktop(dir, { instanceKey: "other" })).reason, "instanceChanged");
  assert.deepEqual(c.calls.map(([mode]) => mode), ["inspect"]);
  const d = simulate(exe, { state: "running", action: "inspected" });
  assert.equal((await d.closeDesktop(dir)).reason, "noWindow");
  const e = simulate(exe, running, { state: "running", action: "failed", reason: "closeTimeout" });
  assert.equal((await e.closeDesktop(dir)).reason, "closeTimeout");
  assert.equal((await simulate(exe).closeDesktop(".")).reason, "invalidClient");
});

test("目录校验：缺少桌面发行包、相对路径及 IDE 安装布局不触发任何进程操作", async (t) => {
  const { dir, exe } = fixture(t);
  assert.ok(isDesktopClientDir(dir));
  assert.equal(isDesktopClientDir("."), false);
  const api = simulate(exe);
  fs.mkdirSync(path.join(dir, "resources", "app"));
  const product = path.join(dir, "resources", "app", "product.json");
  fs.writeFileSync(product, "{}");
  assert.deepEqual(await api.inspectDesktop(dir), { state: "unknown", reason: "invalidClient" });
  fs.unlinkSync(product);
  fs.unlinkSync(path.join(dir, "resources", "app.asar"));
  assert.equal((await api.reopenDesktop(dir, { allowClose: true })).reason, "invalidClient");
  assert.deepEqual(api.calls, []);
});

test("探查返回调用方确认的实例标识；目录别名不具备关闭权限", async (t) => {
  const { root, dir, exe } = fixture(t);
  const alias = path.join(root, "alias");
  fs.symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const api = simulate(exe, running);
  assert.deepEqual(await api.inspectDesktop(dir), { state: "running", instanceKey: "101:103" });
  assert.equal(isDesktopClientDir(alias), false);
  assert.equal((await api.startDesktop(alias)).reason, "invalidClient");
  assert.deepEqual(api.calls, [["inspect", undefined]]);
});

test("只打开：未运行时启动；确认后已被用户打开则不关闭且不重复启动", async (t) => {
  const { dir, exe } = fixture(t);
  const a = simulate(exe, stopped, opened);
  assert.deepEqual(await a.startDesktop(dir), { ok: true, state: "running", action: "opened" });
  assert.deepEqual(a.calls.map(([mode]) => mode), ["inspect", "open"]);
  const b = simulate(exe, running);
  assert.equal((await b.startDesktop(dir)).action, "alreadyRunning");
  assert.deepEqual(b.calls, [["inspect", undefined]]);
  const race = simulate(exe, stopped, { state: "running", action: "alreadyRunning" });
  assert.equal((await race.startDesktop(dir)).action, "alreadyRunning");
  assert.deepEqual(race.calls.map(([mode]) => mode), ["inspect", "open"]);
});

test("仅对已确认路径和同一实例发起正常关闭，确认退出才重新打开", async (t) => {
  const { dir, exe } = fixture(t);
  const api = simulate(exe, running, { state: "stopped", action: "closed" }, opened);
  assert.deepEqual(await api.reopenDesktop(dir, { allowClose: true, instanceKey: "101:103" }), { ok: true, state: "running", action: "reopened" });
  assert.deepEqual(api.calls, [["inspect", undefined], ["close", "101:103"], ["open", undefined]]);
  const race = simulate(exe, running);
  assert.equal((await race.reopenDesktop(dir, { allowClose: true, instanceKey: "99:1" })).reason, "instanceChanged");
  assert.deepEqual(race.calls, [["inspect", undefined]]);
});

test("权限未知、无主窗口、关闭被拒、被取消、实例变化或超时均停止，不另开窗口", async (t) => {
  const { dir, exe } = fixture(t);
  for (const response of [{ state: "unknown", action: "failed", reason: "probeFailed" }, { state: "running", action: "inspected" }]) {
    const api = simulate(exe, response);
    assert.equal((await api.reopenDesktop(dir, { allowClose: true })).ok, false);
    assert.deepEqual(api.calls.map(([mode]) => mode), ["inspect"]);
  }
  for (const reason of ["noWindow", "closeRejected", "closeTimeout", "instanceChanged", "probeFailed"]) {
    const state = reason === "probeFailed" ? "unknown" : "running";
    const api = simulate(exe, running, { state, action: "failed", reason });
    assert.deepEqual(await api.reopenDesktop(dir, { allowClose: true }), { ok: false, state, action: "failed", reason });
    assert.deepEqual(api.calls.map(([mode]) => mode), ["inspect", "close"]);
  }
});

test("打开失败或另一个 IDE 窗口正启动，不自行重试或宣称已打开", async (t) => {
  const { dir, exe } = fixture(t);
  for (const reason of ["busy", "probeFailed", "startFailed"]) {
    const api = simulate(exe, stopped, { state: "unknown", action: "failed", reason });
    assert.deepEqual(await api.startDesktop(dir), { ok: false, state: "unknown", action: "failed", reason });
    assert.deepEqual(api.calls.map(([mode]) => mode), ["inspect", "open"]);
  }
});
