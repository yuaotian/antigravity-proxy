// 客户端更新恢复器单测：脚本原文在 DLL 源码 src/ide/ClientUpdateRestorePs.hpp 的原始字符串里，
// 提取后在临时目录里用 Windows PowerShell 5.1 实际运行，模拟安装器「移走旧文件 → 解压新版本 → 退出」的过程。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const REPO = path.resolve(__dirname, "..", "..", "..");
const WIN = process.platform === "win32" && !!process.env.SystemRoot;
const PS51 = WIN ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function restoreScript() {
  const src = fs.readFileSync(path.join(REPO, "src", "ide", "ClientUpdateRestorePs.hpp"), "utf8");
  const open = src.indexOf('R"AGPPS(');
  const close = src.indexOf(')AGPPS"');
  assert.ok(open >= 0 && close > open, "缺少恢复器脚本");
  return src.slice(open + 'R"AGPPS('.length, close);
}

/** 等待 promise，超时返回 "timeout"（计时器 unref，不拖住测试进程） */
function within(promise, ms) {
  let timer;
  const limit = new Promise((r) => { timer = setTimeout(() => r("timeout"), ms); timer.unref(); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** 轮询直到条件成立；超时返回 false */
async function waitFor(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (fn()) return true;
  return fn();
}

/** 一直运行的占位进程（假的安装器 / 假的客户端），用完要 kill */
function idle(exe = process.execPath) {
  return spawn(exe, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
}

/** 布置：暂存目录（DLL + 配置 + 脚本）与安装目录（旧主程序 + 旧补丁） */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-restore-"));
  const guard = path.join(root, "client-guard");
  const install = path.join(root, "Programs", "antigravity");
  fs.mkdirSync(guard, { recursive: true });
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(guard, "version.dll"), "STASHED-DLL");
  fs.writeFileSync(path.join(guard, "config.json"), '{"proxy":{"port":7890}}');
  const script = path.join(guard, "restore-after-update.ps1");
  fs.writeFileSync(script, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(restoreScript(), "utf8")]));
  const exe = path.join(install, "Antigravity.exe");
  fs.writeFileSync(exe, "OLD-EXE");
  fs.writeFileSync(path.join(install, "version.dll"), "OLD-DLL");
  fs.writeFileSync(path.join(install, "config.json"), "{}");
  const logFile = path.join(root, "logs", "client-update-restore.log");
  const log = () => { try { return fs.readFileSync(logFile, "utf8"); } catch { return ""; } };
  const read = (name) => { try { return fs.readFileSync(path.join(install, name), "utf8"); } catch { return null; } };
  return { root, guard, install, script, exe, log, read, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function startRestorer(f, installerPid, forceRun) {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", f.script, "-InstallerPid", String(installerPid),
    "-InstallerName", "agp-no-such-installer", "-GuardDir", f.guard, "-InstallDir", f.install, "-Exe", f.exe];
  if (forceRun) args.push("-ForceRun");
  const p = spawn(PS51, args, { stdio: "ignore", windowsHide: true, cwd: f.guard });
  const exited = new Promise((r) => p.on("exit", r));
  return { p, exited };
}

test("恢复器脚本：Windows PowerShell 5.1 与 PowerShell 7 都能无错误解析", { skip: !WIN }, (t) => {
  const f = setup();
  t.after(f.cleanup);
  const check = `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${f.script.replace(/'/g, "''")}',[ref]$null,[ref]$e);[Console]::Out.Write($e.Count)`;
  assert.equal(execFileSync(PS51, ["-NoProfile", "-NonInteractive", "-Command", check], { encoding: "utf8" }).trim(), "0");
  let pwsh = "";
  try { pwsh = execFileSync("where.exe", ["pwsh.exe"], { encoding: "utf8" }).split(/\r?\n/)[0].trim(); } catch { /* 没装 PowerShell 7 */ }
  if (pwsh) assert.equal(execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", check], { encoding: "utf8" }).trim(), "0");
});

test("恢复器：旧文件清理阶段不写入；新主程序落地后放回 DLL 与配置，安装期间被删再放回；绝不覆盖已有文件；安装器退出后结束", { skip: !WIN, timeout: 60000 }, async (t) => {
  const f = setup();
  const installer = idle();
  t.after(() => { try { installer.kill(); } catch { /* 已退出 */ } f.cleanup(); });
  const r = startRestorer(f, installer.pid, false);
  assert.ok(await waitFor(() => f.log().includes("启动：安装器 PID " + installer.pid)), "恢复器没有启动：\n" + f.log());

  // 安装器开始移走旧文件：主程序还在且没变时 DLL 被移走，不能放回（否则会干扰安装器移动 / 删除）
  fs.rmSync(path.join(f.install, "version.dll"));
  fs.rmSync(path.join(f.install, "config.json"));
  await sleep(800);
  assert.equal(f.read("version.dll"), null);
  // 主程序也被移走：仍处于清理阶段
  fs.rmSync(f.exe);
  assert.ok(await waitFor(() => f.log().includes("旧版本文件已移走")), f.log());
  assert.equal(f.read("version.dll"), null);

  // 新版本主程序落地：立即放回暂存的 DLL 与配置
  fs.writeFileSync(f.exe, "NEW-EXE");
  assert.ok(await waitFor(() => f.read("version.dll") === "STASHED-DLL" && f.read("config.json") !== null), "没有恢复：\n" + f.log());
  assert.equal(f.read("config.json"), '{"proxy":{"port":7890}}');
  assert.equal(fs.existsSync(path.join(f.install, "version.dll.agp-restore")), false);

  // 安装期间又被删掉：再放回
  fs.rmSync(path.join(f.install, "version.dll"));
  assert.ok(await waitFor(() => f.read("version.dll") === "STASHED-DLL"), "没有再次恢复：\n" + f.log());

  // 已有文件绝不覆盖
  fs.writeFileSync(path.join(f.install, "config.json"), '{"user":1}');
  await sleep(600);
  assert.equal(f.read("config.json"), '{"user":1}');

  // 安装器退出：恢复器做最后检查后结束；没带 -ForceRun 不检查、不启动客户端
  installer.kill();
  assert.equal(await within(r.exited, 15000), 0);
  const log = f.log();
  assert.match(log, /安装器已退出，最后检查一次/);
  assert.match(log, /结束/);
  assert.doesNotMatch(log, /客户端已由安装器启动|代为启动/);
});

test("恢复器：安装器已退出时直接兜底恢复；带 -ForceRun 且客户端已由安装器拉起时不重复启动", { skip: !WIN, timeout: 60000 }, async (t) => {
  const f = setup();
  // 假的客户端：把 node.exe 复制成安装目录里的 Antigravity.exe 并运行（进程路径与 -Exe 一致）
  fs.copyFileSync(process.execPath, f.exe);
  const client = idle(f.exe);
  const installer = idle();
  t.after(() => { for (const p of [client, installer]) { try { p.kill(); } catch { /* 已退出 */ } } setTimeout(f.cleanup, 500); });
  await new Promise((r) => client.on("spawn", r));
  installer.kill();
  await new Promise((r) => installer.on("exit", r));
  fs.rmSync(path.join(f.install, "version.dll"));

  const r = startRestorer(f, installer.pid, true);
  assert.equal(await within(r.exited, 30000), 0);
  assert.equal(f.read("version.dll"), "STASHED-DLL");
  // 安装目录里原有的 config.json 保持不变
  assert.equal(f.read("config.json"), "{}");
  const log = f.log();
  assert.match(log, /已恢复 version\.dll/);
  assert.match(log, /客户端已由安装器启动/);
  assert.doesNotMatch(log, /代为启动/);
});
